// Reader driver resolution + raw NFC-A command tunnelling. Owner: agent "main-nfc".
//
// A PC/SC reader exposes contactless tags, but the way raw NTAG commands are sent
// differs per reader. driver.ts picks a mode from the reader name and frames raw
// commands for it:
//   - acr122:      PN53x "Direct Transmit"  FF 00 00 00 Lc  D4 42 <cmd>
//                  response D5 43 <status> <payload> + SW
//   - transparent: PC/SC 2.02 Part 3 transparent exchange  FF C2 00 01 Lc <objects>
//                  request object 95 = data to send; response objects C0 (status:
//                  failing object index + SW1 SW2), 92 (valid bits in the last
//                  byte), 96 (response status), 97 (ICC answer)
//   - storage:     storage-card pseudo-APDUs only (no raw commands at all)
//
// D16 (2026-11-22): a 'storage' reader may still offer a RAW SESSION (Sony PaSoRi
// 4.0): the backend opens it (CardConnection.rawSession) only for an operation
// that needs raw commands, and ReaderIo then speaks transparent frames only -
// see the ReaderIo notes below.
//
// ReaderIo wraps a CardConnection so ntag.ts / mifare.ts can speak in storage
// primitives (getUid/readBinary/updateBinary/loadKey/authenticate) and, where the
// driver or the connection allows, raw() NTAG frames.

import type { ErrorCode, ReaderDriverMode, ResolvedDriver } from '@shared/types';
import { VIRTUAL_READER_NAME } from '@shared/reader';
import { bytesEqual, bytesToHex } from '@shared/hex';
import { isNtag, kindFromVersion, ntagPages, type TagKind } from '@shared/tags';
import { OpError } from '../errors';
import type { CardConnection } from './backend';
import {
  apduAuthenticate,
  apduGetUid,
  apduLoadKey,
  apduReadBinary,
  apduSelectFelicaService,
  apduUpdateBinary,
  isSuccessSw,
  NTAG_ACK,
  NTAG_CMD,
  ntagAnswerLength,
  ntagRead,
  ntagUidFromHeader,
  ntagWrite,
  parseTransparentObjects,
  splitResponse,
  stripCrcA,
  swHex,
  swMeansDenied,
  transparentExchange,
  TRANSPARENT_SWITCH_A3,
  type MifareKeyType,
  type Sw,
  type TransparentObjects,
} from './apdu';
import { isLinkLost } from './unit-ops';

// ACR122U / Touchatag and other PN532-based readers.
const ACR122_NAME = /(ACR122|ACR1222|ACM122|PN53[0-9]|Touchatag|Tikitag)/i;
// Readers whose firmware exposes a PC/SC transparent session (or an equivalent
// escape) for raw NFC-A: ACR1252/1255/1281/1552/1555, Identiv/SCM, HID.
// NOTE: the Sony PaSoRi (RC-S3xx / "Sony FeliCa Port") is NOT here, and must not
// be added:
//  - PaSoRi 3.0 (measured 2026-11-09): accepts storage-card commands (FF CA get
//    UID, FF B0 read binary with Le=0x10, FF D6 update binary) but rejects both
//    the ACR122 "Direct Transmit" wrap and the FF C2 transparent wrap for raw NTAG
//    commands (GET_VERSION -> 6A 81).
//  - PaSoRi 4.0 (measured 2026-11-22): a transparent exchange with no session
//    answers C0 03 01 63 01; the raw commands work only inside a session opened
//    with SCardControl on a SCARD_SHARE_DIRECT handle. Starting that session over
//    the shared handle (SCardTransmit) kills the handle and leaves the reader
//    detecting no tag. So the 4.0 stays 'storage' too and gets raw commands
//    through ReaderInfo.rawSession / CardConnection.rawSession (D16).
// Sony readers resolve to 'storage', where NTAG kind is identified from the CC
// (page 3) rather than GET_VERSION.
const TRANSPARENT_NAME =
  /(ACR1251|ACR1252|ACR1255|ACR1256|ACR1281|ACR1283|ACR1552|ACR1555|Identiv|SCM\s*Micro|SCL01|SCL3711|uTrust\s*3[57]|CLOUD\s*2700|OMNIKEY.*(5022|5x22|5427|CL)|SpringCard|Duali|Elatec|TWN4)/i;

/** Pick a driver from the reader name alone (used when driverMode = 'auto'). */
export function estimateDriver(readerName: string): ResolvedDriver {
  // The built-in virtual reader behaves like a full PN532 (raw commands work).
  if (readerName === VIRTUAL_READER_NAME) return 'acr122';
  if (ACR122_NAME.test(readerName)) return 'acr122';
  if (TRANSPARENT_NAME.test(readerName)) return 'transparent';
  // Unknown readers fall back to storage-only (read/write, no raw commands).
  return 'storage';
}

/** Resolve a driver mode against a reader name ('auto' -> estimateDriver). */
export function resolveDriver(readerName: string, mode: ReaderDriverMode): ResolvedDriver {
  return mode === 'auto' ? estimateDriver(readerName) : mode;
}

export function supportsRawCommands(driver: ResolvedDriver): boolean {
  return driver === 'acr122' || driver === 'transparent';
}

/** Frame a raw NFC-A command for the driver. Throws for storage (no raw channel). */
export function wrapRawCommand(driver: ResolvedDriver, cmd: Uint8Array): Uint8Array {
  if (driver === 'acr122') {
    // FF 00 00 00 Lc  D4 42 <cmd>   (Lc counts D4 42 + cmd)
    const lc = cmd.length + 2;
    return Uint8Array.from([0xff, 0x00, 0x00, 0x00, lc & 0xff, 0xd4, 0x42, ...cmd]);
  }
  if (driver === 'transparent') {
    // FF C2 00 01 Lc  95 <len> <cmd>   (object 95 = "data to transmit to the ICC")
    return transparentExchange(cmd);
  }
  throw new OpError('READ_FAILED', 'driver has no raw command channel');
}

/**
 * A NTAG answers with a 4-bit NAK (carried as one byte) when it refuses a
 * command - e.g. a READ of a password-protected page, or a failed PWD_AUTH. The
 * only valid single-byte raw answer is the WRITE / PWD_AUTH ACK (0x0A); any other
 * single-byte answer is a NAK.
 */
function isNtagNak(payload: Uint8Array): boolean {
  return payload.length === 1 && payload[0] !== NTAG_ACK;
}

/**
 * The tag's answer inside a transparent-exchange response (C0 = 90 00 only).
 *
 * 2026-11-22 (D16): C0 is <index of the failing object> <SW1> <SW2> (PC/SC 2.02
 * Part 3; measured on a PaSoRi 4.0: success C0 03 00 90 00, a NAK / ACK the
 * reader cannot frame C0 03 01 63 00, no answer C0 03 01 64 01, no session
 * C0 03 01 63 01). Before, val[1] (= SW1 0x90 on success) was read as "status, 0
 * = ok", so every real success was a READ_FAILED - the simulator and the tests
 * used a made-up C0 03 00 00 00 and stayed green (CLAUDE.md "a kinder simulator
 * is a false green").
 *  - 92 = 4 with a 1-byte 97 is a 4-bit answer: ACK (0x0A) or NAK (ACCESS_DENIED).
 *  - 96 other than 00 00 is a transmission (parity / CRC) error: READ_FAILED.
 *  - 97 loses a trailing CRC-A when `cmd` says how long the answer is (stripCrcA).
 */
function transparentAnswer(o: TransparentObjects, cmd: Uint8Array | undefined): Uint8Array {
  if (!o.status) throw new OpError('READ_FAILED', 'no transparent status object');
  if (!isSuccessSw(o.status.sw)) throw new OpError('READ_FAILED', `transparent status ${swHex(o.status.sw)}`);
  if (o.respStatus && o.respStatus.some((b) => b !== 0)) {
    throw new OpError('READ_FAILED', `transparent response status ${bytesToHex(o.respStatus)}`);
  }
  if (!o.icc) throw new OpError('READ_FAILED', 'no ICC response object');
  if (o.icc.length === 1 && o.lastBits === 4) {
    if ((o.icc[0] & 0x0f) === NTAG_ACK) return Uint8Array.of(NTAG_ACK);
    throw new OpError('ACCESS_DENIED', 'tag NAK');
  }
  if (o.lastBits === null && isNtagNak(o.icc)) throw new OpError('ACCESS_DENIED', 'tag NAK');
  return stripCrcA(o.icc, cmd ? ntagAnswerLength(cmd) : null);
}

/**
 * Unwrap a raw-command response to the tag's own payload (no SW, no framing).
 * A tag NAK (protected page / failed auth) throws OpError('ACCESS_DENIED') so the
 * caller reports the page 'denied' rather than a generic read 'error'; a real
 * transport/framing failure throws OpError('READ_FAILED'). `cmd` (the command
 * that was sent) lets the transparent answer drop a trailing CRC-A.
 */
export function unwrapRawResponse(driver: ResolvedDriver, resp: Uint8Array, cmd?: Uint8Array): Uint8Array {
  const { data, sw } = splitResponse(resp);
  if (!isSuccessSw(sw)) throw new OpError('READ_FAILED', `raw SW ${swHex(sw)}`);
  if (driver === 'acr122') {
    if (data.length < 3 || data[0] !== 0xd5 || data[1] !== 0x43) {
      throw new OpError('READ_FAILED', 'unexpected PN532 response frame');
    }
    const status = data[2] & 0x3f; // PN532 error code (0 = ok)
    const payload = data.slice(3);
    if (isNtagNak(payload)) throw new OpError('ACCESS_DENIED', 'tag NAK');
    if (status !== 0) throw new OpError('READ_FAILED', `PN532 status ${status}`);
    return payload;
  }
  if (driver === 'transparent') return transparentAnswer(parseTransparentObjects(data), cmd);
  throw new OpError('READ_FAILED', 'driver has no raw command channel');
}

// ---------------------------------------------------------------------------
// D16: raw session (Sony PaSoRi 4.0)
// ---------------------------------------------------------------------------

/**
 * Answer timer of every exchange in a raw session (µs). An NTAG answers in a few
 * ms (READ ~4.5 ms, WRITE ~8 ms through the reader, measured 2026-11-22); a tag
 * that is IDLE (after a NAK) or a wrong PWD_AUTH never answers, and without a
 * timer the reader waited ~1 s for it.
 */
export const RAW_SESSION_TIMEOUT_US = 50_000;

/** The NTAG commands a raw session may send (apdu.ts builders only; I1/I2: no UID / backdoor commands). */
const SESSION_COMMANDS: ReadonlySet<number> = new Set<number>([
  NTAG_CMD.READ,
  NTAG_CMD.FAST_READ,
  NTAG_CMD.WRITE,
  NTAG_CMD.GET_VERSION,
  NTAG_CMD.PWD_AUTH,
  NTAG_CMD.READ_CNT,
  NTAG_CMD.READ_SIG,
]);

/**
 * PWD pages of all the NTAG21x models (0x2B / 0x85 / 0xE5): a WRITE there makes a
 * remembered PWD_AUTH stale. Used only while the model is unknown (see
 * ReaderIo.writesPassword) - on an NTAG215 / 216, 0x2B (and 0x85) are user memory.
 */
const NTAG_PWD_PAGES_ANY: ReadonlySet<number> = new Set<number>((['NTAG213', 'NTAG215', 'NTAG216'] as const).map((k) => ntagPages(k).pwd));

/**
 * The NTAG21x models (CFG0 / CFG1 pages of a model that is not known: ReaderIo.mayHideHeader).
 * Not NTAG203 (2026-11-22): it has no CFG pages and never gets a raw session with a password.
 */
const NTAG_KINDS: readonly TagKind[] = ['NTAG213', 'NTAG215', 'NTAG216'];

/**
 * D16-RAW-4: the commands a raw session sends ONCE more (after the re-selection)
 * when they got no answer / a NAK - reads only, so a one-off receive error at the
 * edge of the field is not taken for "protected". Never PWD_AUTH (a wrong password
 * must reach the tag once: AUTHLIM) nor READ_CNT (a counter that is off NAKs it
 * every time).
 */
const SESSION_RETRY_ONCE: ReadonlySet<number> = new Set<number>([NTAG_CMD.READ, NTAG_CMD.FAST_READ, NTAG_CMD.GET_VERSION, NTAG_CMD.READ_SIG]);

const EMPTY = new Uint8Array(0);
const SW_OK: Sw = { sw1: 0x90, sw2: 0x00 };
/** What a refused READ looks like to readBinarySw callers (swMeansDenied). */
const SW_DENIED: Sw = { sw1: 0x69, sw2: 0x82 };
const SW_NO_DIAGNOSIS: Sw = { sw1: 0x6f, sw2: 0x00 };

/** Refuse, before sending, anything a raw session must never carry. */
function assertSessionCommand(cmd: Uint8Array): void {
  if (cmd.length === 0 || !SESSION_COMMANDS.has(cmd[0])) throw new OpError('INTERNAL', 'command not allowed in a raw session');
  // I1/I2: the UID pages are never written (the service's policy refuses them first).
  if (cmd[0] === NTAG_CMD.WRITE && (cmd[1] ?? 0) <= 1) throw new OpError('FORBIDDEN_UNIT', `page ${cmd[1] ?? 0}`);
}

/**
 * I/O helper bound to one open card connection + resolved driver. Storage
 * primitives work on every driver; raw() requires acr122 / transparent, or a raw
 * session.
 *
 * Raw session (conn.rawSession, D16 - a PaSoRi 4.0 with the 'storage' driver):
 * every primitive is a transparent exchange - the storage pseudo-APDUs answer
 * 69 85 there and are never sent. Measured 2026-11-22 (PaSoRi 4.0 + NTAG213):
 *  - success: C0 03 00 90 00 92 01 00 96 02 00 00 97 <len> <answer> 90 00;
 *  - a WRITE ACK and a NAK both come back as C0 03 0x 63 00 (the 4-bit answer
 *    has no CRC and the reader reports an error). Only the tag's state tells
 *    them apart: after an ACK it is still ACTIVE (the next READ answers), after
 *    a NAK it is IDLE (the next command gets 64 01). So a WRITE that "failed" is
 *    followed by a READ of the same page: it answers = ACK.
 *  - after a NAK / no answer the tag is IDLE until it is selected again (Switch
 *    Protocol A layer 3). Selecting drops the PWD_AUTH state, so a PWD_AUTH that
 *    already SUCCEEDED on this connection is sent once more (never a password
 *    that failed: an AUTHLIM tag locks out for good after a few wrong ones).
 *    A protection written meanwhile (AUTH0 / PROT) applies from the re-selection.
 *  - the selection fails when the tag left: CARD_REMOVED.
 * Review D16 (2026-11-22, not measured - reasoned from the measured answers):
 *  - the re-selection may pick ANOTHER tag (the first one left the field, a second
 *    one is there; the DIRECT handle never notices a removal). So after every
 *    re-selection READ 00 is compared with the UID this connection read first
 *    (getUid), BEFORE the password is re-sent: another UID is CARD_REMOVED - no
 *    password, no more pages for that tag (D16-INV-1 / RAW-3).
 *  - a READ / GET_VERSION / READ_SIG that failed is sent once more after the
 *    re-selection; only a second failure is a NAK (D16-RAW-4).
 *  - a WRITE answered 64 01 (no answer at all - not the 63 00 of a 4-bit frame)
 *    is sent once more when the tag is still ACTIVE; a second 64 01 is
 *    WRITE_FAILED, never an ACK (D16-INV-2).
 *  - a WRITE to the PWD page forgets the remembered PWD_AUTH before it is sent
 *    (D16-RAW-2), and the PWD page is the one of the tag's model as GET_VERSION
 *    said on this connection; without that answer, the PWD page of any NTAG21x
 *    model (a model given by hand - setNtagKind - may be wrong: review B-3).
 * Second review D16 (2026-11-22):
 *  - a re-selection that found no tag or another tag (or a getUid that saw another
 *    UID) LOSES the tag for this connection: from then on nothing is sent and
 *    every call throws that CARD_REMOVED again (B-1: a caller that swallowed it -
 *    the identification's GET_VERSION, the extras - went on with the other tag).
 *  - READ 00 after a re-selection that does not give the UID is tried once more
 *    after another selection; still nothing is CARD_REMOVED, except after a WRITE
 *    of AUTH0 <= 3 (CFG0) / PROT = 1 (CFG1) on this connection (a new AUTH0 <= 2
 *    with PROT = 1 hides the UID from the re-selection on): then the tag is selected once more and the
 *    operation goes on unconfirmed (B-2).
 *  - measured on a PaSoRi 4.0 + NTAG213 (AUTH0 = 0x10, PROT = 1, no PWD_AUTH): a
 *    READ that crosses AUTH0 is NOT refused - from AUTH0 on it returns the pages
 *    from page 0 (READ 0D = pages 0D 0E 0F + page 0), the way a READ wraps at the
 *    end of the memory; a READ that starts at AUTH0 or later is a NAK. So a WRITE
 *    ACK told by the READ of the same page is right even next to AUTH0 (review
 *    B-6 does not happen), and readNtag marks the wrapped pages 'denied'.
 */
/**
 * Sony PaSoRi 4.0 over the STORAGE transport (measured 2026-11-22, NTAG213 with
 * PROT = 1, AUTH0 = 0x10): a password-protected page answers FF B0 / FF D6 with
 * 6A 82 (a PaSoRi 3.0 answers 63 00), and the tag then stays IDLE for the rest of
 * the connection - every later FF B0, even of an open page, is 6A 82 too, while
 * FF CA still answers from the reader's cache. SCardReconnect LEAVE / RESET do not
 * wake it; a new connection (or UNPOWER) does. So on this reader a 6A 82 is the
 * tag's refusal, a presence probe after it proves nothing, and a read-back after
 * it needs a new connection (ReaderIo.refusalIdled).
 */
const STORAGE_REFUSAL_IDLES_NAME = /PaSoRi\s*4\.0|RC-S300/i;

/** The reader's storage transport leaves the tag IDLE after a refusal (Sony PaSoRi 4.0). */
export function storageRefusalIdlesTag(readerName: string): boolean {
  return STORAGE_REFUSAL_IDLES_NAME.test(readerName);
}

export class ReaderIo {
  readonly driver: ResolvedDriver;
  private readonly conn: CardConnection;
  /** Storage transport on a reader whose refusal leaves the tag IDLE (storageRefusalIdlesTag). */
  private readonly idlesOnRefusal: boolean;
  /**
   * Such a refusal happened on this connection: the tag is IDLE now, so nothing
   * read on this connection after it can be trusted (a read-back needs a new
   * connection).
   */
  refusalIdled = false;
  /**
   * D16: the PWD_AUTH frame that succeeded on this connection (raw session only),
   * re-sent after a re-selection. Never logged, never in an error (I4).
   */
  private sessionAuth: Uint8Array | null = null;
  /** D16-INV-1: the UID this connection read first (raw session: READ 00), compared after each re-selection. */
  private sessionUid: Uint8Array | null = null;
  /** D16-RAW-5: the NTAG model the service identified (setNtagKind). */
  private declaredKind: TagKind | null = null;
  /** D16-RAW-5: the NTAG model GET_VERSION reported on this connection (raw session). */
  private versionKind: TagKind | null = null;
  /** Review B-2: a WRITE that may hide READ 00 (CFG0 AUTH0 <= 3 / CFG1 PROT) was sent on this connection (mayHideHeader). */
  private cfgWritten = false;
  /**
   * Review B-1: the tag of this connection is lost (a re-selection found no tag or
   * another one; getUid saw another UID). Nothing is sent any more: every call
   * throws this again.
   */
  private lost: { code: ErrorCode; detail?: string } | null = null;

  /**
   * opts.refusalIdlesTag: the reader's storage transport leaves the tag IDLE after
   * a refusal. Default: judged from the reader name (storageRefusalIdlesTag); the
   * service also sets it for a reader with ReaderInfo.rawSession (the PaSoRi 4.0
   * look-alike of the simulator keeps the virtual reader's name).
   */
  constructor(conn: CardConnection, driver: ResolvedDriver, opts: { refusalIdlesTag?: boolean } = {}) {
    this.conn = conn;
    this.driver = driver;
    this.idlesOnRefusal =
      conn.rawSession !== true && !supportsRawCommands(driver) && (opts.refusalIdlesTag ?? storageRefusalIdlesTag(conn.readerName));
  }

  /** A refusal on this storage connection leaves the tag IDLE (Sony PaSoRi 4.0): no presence probe after one. */
  get refusalIdlesTag(): boolean {
    return this.idlesOnRefusal;
  }

  /**
   * The reader keeps the FeliCa service selected last (SELECT FILE) for every later
   * connection, card and app (measured 2026-11-22 on a Sony PaSoRi 4.0 - the same reader
   * family as refusalIdlesTag). felica.ts leaves it on the read-only service after a write.
   */
  get keepsFelicaService(): boolean {
    return this.idlesOnRefusal;
  }

  /** 6A 82 on a reader whose refusal idles the tag is the tag's refusal (see storageRefusalIdlesTag). */
  private idlingRefusal(sw: Sw): boolean {
    if (!this.idlesOnRefusal || sw.sw1 !== 0x6a || sw.sw2 !== 0x82) return false;
    this.refusalIdled = true;
    return true;
  }

  /**
   * Review B-1: this connection lost its tag (raw session: a re-selection found no
   * tag or another tag). Every call throws CARD_REMOVED (or the link-lost code
   * seen) without sending anything; the caller needs a new connection.
   */
  get tagLost(): boolean {
    return this.lost !== null;
  }

  /** Remember the loss (the first one wins) and hand the error back for `throw`. */
  private loseTag(e: OpError): OpError {
    this.lost ??= { code: e.code, detail: e.detail };
    return e;
  }

  private throwIfLost(): void {
    if (this.lost) throw new OpError(this.lost.code, this.lost.detail);
  }

  /** Every frame to the reader goes through here: none once the tag is lost. */
  private async transmit(apdu: Uint8Array): Promise<Uint8Array> {
    this.throwIfLost();
    return this.conn.transmit(apdu);
  }

  /** D16: this connection is a raw session (CardConnection.rawSession). */
  get rawSession(): boolean {
    return this.conn.rawSession === true;
  }

  get rawCommands(): boolean {
    return supportsRawCommands(this.driver) || this.rawSession;
  }

  /**
   * D16-RAW-5: the model of the tag on this connection, as the service identified
   * it (call it after the identification). It may be a model given by hand, so it
   * does NOT decide the PWD page (review B-3: a hand-picked NTAG215 on a real
   * NTAG213 kept the password over the real PWD page 0x2B and re-sent it after it
   * was overwritten - an AUTHLIM try): only GET_VERSION on this session does, and
   * without it a WRITE to the PWD page of any NTAG21x model forgets the remembered
   * PWD_AUTH (forgetting a password that is still good costs at most a refusal
   * later in this operation). It does narrow the CFG0 / CFG1 pages of review B-2
   * (the side that ends in CARD_REMOVED when it is wrong).
   */
  setNtagKind(kind: TagKind | null): void {
    this.declaredKind = kind && isNtag(kind) ? kind : null;
  }

  async getUid(): Promise<Uint8Array> {
    this.throwIfLost();
    if (this.rawSession) {
      // FF CA answers 69 85 in a session: the UID comes from pages 0-2 (READ 00).
      let header: Uint8Array;
      try {
        header = await this.sessionRaw(ntagRead(0));
      } catch (e) {
        if (isLinkLost(e)) throw e;
        throw new OpError('READ_FAILED', 'could not read UID');
      }
      const uid = ntagUidFromHeader(header);
      if (!uid) throw new OpError('READ_FAILED', 'UID check bytes do not match');
      // D16-INV-1: later on this connection (ensureTagPresent), another tag is not "still there".
      if (this.sessionUid && !bytesEqual(uid, this.sessionUid)) throw this.loseTag(new OpError('CARD_REMOVED', 'a different tag'));
      this.sessionUid ??= uid;
      return uid;
    }
    const { data, sw } = splitResponse(await this.transmit(apduGetUid()));
    if (!isSuccessSw(sw)) throw new OpError('READ_FAILED', 'could not read UID');
    return data;
  }

  /**
   * FF B0 that never throws for a refusing status word: returns the data and the
   * SW, so a caller can tell "the reader / card answered no" (any SW) from "no
   * answer at all" (the transport throws: CARD_REMOVED, CARD_UNRESPONSIVE, ...).
   * In a raw session: READ <block> (16 bytes); a NAK is SW 69 82.
   */
  async readBinarySw(block: number, length: number): Promise<{ data: Uint8Array; sw: Sw }> {
    this.throwIfLost();
    if (this.rawSession) {
      try {
        const chunk = await this.sessionRaw(ntagRead(block));
        return { data: length > 0 && chunk.length > length ? chunk.subarray(0, length) : chunk, sw: SW_OK };
      } catch (e) {
        if (isLinkLost(e)) throw e;
        if (e instanceof OpError && e.code === 'ACCESS_DENIED') return { data: EMPTY, sw: SW_DENIED };
        return { data: EMPTY, sw: SW_NO_DIAGNOSIS };
      }
    }
    let { data, sw } = splitResponse(await this.transmit(apduReadBinary(block, length)));
    // 6C XX = wrong Le; the reader wants exactly XX bytes. Some readers (e.g. the
    // Sony PaSoRi RC-S3xx) only accept a 16-byte FF B0 read and reject a 4-byte
    // page read with 6C 10. Re-issue with the reader-suggested Le, then slice back
    // to the requested length. (Measured 2026-11-09 on a PaSoRi 3.0 + NTAG215.)
    if (sw.sw1 === 0x6c && sw.sw2 !== 0x00) {
      ({ data, sw } = splitResponse(await this.transmit(apduReadBinary(block, sw.sw2))));
    }
    if (this.idlingRefusal(sw)) return { data: EMPTY, sw: SW_DENIED };
    return { data: isSuccessSw(sw) && data.length > length ? data.subarray(0, length) : data, sw };
  }

  async readBinary(block: number, length: number): Promise<Uint8Array> {
    const { data, sw } = await this.readBinarySw(block, length);
    if (isSuccessSw(sw)) return data;
    if (swMeansDenied(sw)) throw new OpError('ACCESS_DENIED', `block ${block}`);
    throw new OpError('READ_FAILED', `block ${block}`);
  }

  async updateBinary(block: number, data: Uint8Array): Promise<void> {
    this.throwIfLost();
    if (this.rawSession) {
      // One NTAG WRITE per 4-byte page; the ACK is checked as described above.
      if (data.length !== 4) throw new OpError('WRITE_FAILED', `page ${block} needs 4 bytes`);
      let ack: Uint8Array;
      try {
        ack = await this.sessionRaw(ntagWrite(block, data));
      } catch (e) {
        if (e instanceof OpError && e.code === 'READ_FAILED') throw new OpError('WRITE_FAILED', `page ${block}`);
        throw e;
      }
      if (!(ack.length >= 1 && ack[0] === NTAG_ACK)) throw new OpError('WRITE_FAILED', `page ${block}`);
      return;
    }
    const { sw } = await this.updateBinarySw(block, data);
    if (isSuccessSw(sw)) return;
    // An idling 6A 82 comes back as SW_DENIED (69 82): denied too.
    if (swMeansDenied(sw)) throw new OpError('ACCESS_DENIED', `block ${block}`);
    throw new OpError('WRITE_FAILED', `block ${block}`);
  }

  /**
   * FF D6 that never throws for a refusing status word (storage transport only): the
   * response data and the SW, like readBinarySw - a FeliCa card on a Sony PaSoRi 4.0
   * answers a refusal with its two status flags as the data (felica.ts). A 6A 82 that
   * idles the tag comes back as SW_DENIED.
   */
  async updateBinarySw(block: number, data: Uint8Array): Promise<{ data: Uint8Array; sw: Sw }> {
    this.throwIfLost();
    if (this.rawSession) throw new OpError('WRITE_FAILED', 'not available in a raw session');
    const r = splitResponse(await this.transmit(apduUpdateBinary(block, data)));
    if (this.idlingRefusal(r.sw)) return { data: EMPTY, sw: SW_DENIED };
    return r;
  }

  /**
   * The FeliCa service code this connection last selected (selectFelicaService); null =
   * none. The reader itself keeps a selection across connections (apduSelectFelicaService).
   */
  felicaService: number | null = null;

  /**
   * SELECT FILE of a FeliCa service code (storage transport only; a raw driver names
   * the service in each FeliCa frame). true = the reader took it.
   */
  async selectFelicaService(service: number): Promise<boolean> {
    this.throwIfLost();
    if (this.rawSession || supportsRawCommands(this.driver)) return false;
    const { sw } = splitResponse(await this.transmit(apduSelectFelicaService(service)));
    if (!isSuccessSw(sw)) return false;
    this.felicaService = service;
    return true;
  }

  async loadKey(slot: number, key: Uint8Array): Promise<void> {
    this.throwIfLost();
    if (this.rawSession) throw new OpError('READ_FAILED', 'not available in a raw session');
    const { sw } = splitResponse(await this.transmit(apduLoadKey(slot, key)));
    if (!isSuccessSw(sw)) throw new OpError('AUTH_FAILED', 'load key failed');
  }

  /** Returns true on a successful authentication, false on a wrong key. */
  async authenticate(block: number, keyType: MifareKeyType, slot: number): Promise<boolean> {
    this.throwIfLost();
    if (this.rawSession) throw new OpError('READ_FAILED', 'not available in a raw session');
    const { sw } = splitResponse(await this.transmit(apduAuthenticate(block, keyType, slot)));
    return isSuccessSw(sw);
  }

  /** Send a raw NFC-A frame and return the tag's payload. Requires a raw driver or a raw session. */
  async raw(cmd: Uint8Array): Promise<Uint8Array> {
    this.throwIfLost();
    if (this.rawSession) return this.sessionRaw(cmd);
    if (!supportsRawCommands(this.driver)) throw new OpError('READ_FAILED', 'raw commands unavailable on this reader');
    return unwrapRawResponse(this.driver, await this.transmit(wrapRawCommand(this.driver, cmd)), cmd);
  }

  // --- raw session (D16) -----------------------------------------------------

  /** One timed exchange; the parsed answer objects. Throws only for the transport / the outer SW. */
  private async sessionExchange(cmd: Uint8Array): Promise<TransparentObjects> {
    const { data, sw } = splitResponse(await this.transmit(transparentExchange(cmd, RAW_SESSION_TIMEOUT_US)));
    if (!isSuccessSw(sw)) throw new OpError('READ_FAILED', `raw session SW ${swHex(sw)}`);
    return parseTransparentObjects(data);
  }

  private async sessionRaw(cmd: Uint8Array): Promise<Uint8Array> {
    assertSessionCommand(cmd);
    if (cmd[0] === NTAG_CMD.WRITE) return this.sessionWrite(cmd);
    const first = await this.sessionTry(cmd);
    if ('answer' in first) return this.accepted(cmd, first.answer);
    // A password that worked on this connection and is refused now is stale: the
    // re-selection must not send it again (AUTHLIM).
    if (cmd[0] === NTAG_CMD.PWD_AUTH && this.sessionAuth && bytesEqual(this.sessionAuth, cmd)) this.sessionAuth = null;
    // The tag refused (NAK) or did not answer: it is IDLE until selected again.
    await this.recover();
    // D16-RAW-4: a one-off receive error is not "protected" - reads get one more try.
    if (!SESSION_RETRY_ONCE.has(cmd[0])) throw first.refused;
    const second = await this.sessionTry(cmd);
    if ('answer' in second) return this.accepted(cmd, second.answer);
    await this.recover();
    throw second.refused;
  }

  /**
   * One command: the tag's answer, or `refused` (a NAK - framed by the reader or
   * C0 63 00 - or no answer, C0 64 01: the tag is IDLE now). Throws for the
   * transport, the outer SW, or a garbled answer (96 / no 97: READ_FAILED).
   */
  private async sessionTry(cmd: Uint8Array): Promise<{ answer: Uint8Array } | { refused: OpError }> {
    const o = await this.sessionExchange(cmd);
    if (!o.status || !isSuccessSw(o.status.sw)) return { refused: new OpError('ACCESS_DENIED', 'tag NAK') };
    try {
      return { answer: transparentAnswer(o, cmd) };
    } catch (e) {
      // A NAK the reader did frame (4-bit 97) leaves the tag IDLE as well.
      if (e instanceof OpError && e.code === 'ACCESS_DENIED') return { refused: e };
      throw e;
    }
  }

  /** What a successful answer teaches this connection: the PWD_AUTH to re-send, the model. */
  private accepted(cmd: Uint8Array, answer: Uint8Array): Uint8Array {
    if (cmd[0] === NTAG_CMD.PWD_AUTH && answer.length >= 2) this.sessionAuth = cmd.slice();
    if (cmd[0] === NTAG_CMD.GET_VERSION) {
      const k = kindFromVersion(answer);
      if (k && isNtag(k)) this.versionKind = k;
    }
    return answer;
  }

  /**
   * D16-RAW-5 / review B-3: does a WRITE to `page` change the password? The PWD
   * page of the model GET_VERSION named on this connection - the tag's own answer.
   * Without it, the PWD page of ANY NTAG21x model, whatever setNtagKind said (a
   * model given by hand may be wrong; the safe side is to forget the password).
   */
  private writesPassword(page: number): boolean {
    if (this.versionKind) return ntagPages(this.versionKind).pwd === page;
    return NTAG_PWD_PAGES_ANY.has(page);
  }

  /**
   * Review B-2: may this WRITE hide READ 00 from the next selection on? A CFG0 page
   * with AUTH0 (byte 3) <= 3, or a CFG1 page with PROT (byte 0 bit 7) set - READ 00
   * without the password is refused / loses its check bytes when AUTH0 <= 2 and
   * PROT = 1 (one page of margin: AUTH0 = 3 is inferred to answer, not measured).
   * Pages: the model of GET_VERSION, else the one the service named (setNtagKind),
   * else any NTAG21x model. A wrong model here only misses the page - READ 00 that
   * stops answering is then CARD_REMOVED (the safe side).
   */
  private mayHideHeader(page: number, data: Uint8Array): boolean {
    const known = this.versionKind ?? this.declaredKind;
    return (known ? [known] : NTAG_KINDS).some((k) => {
      const p = ntagPages(k);
      return (page === p.cfg0 && data[3] <= 3) || (page === p.cfg1 && (data[0] & 0x80) !== 0);
    });
  }

  /**
   * One WRITE (measured: an ACK and a NAK are both C0 .. 63 00; the tag's state
   * tells them apart - see the class notes).
   *  - 63 00 (a 4-bit frame came back) + the next READ answers = ACK; it does not
   *    answer = NAK (re-select, ACCESS_DENIED).
   *  - 64 01 (nothing came back) + the next READ answers: the WRITE may never have
   *    reached the tag (or only its ACK was lost) - send it once more and judge
   *    that answer the same way; a second 64 01 is WRITE_FAILED, never an ACK
   *    (D16-INV-2: PWD / PACK are not read back, so an ACK assumed here would be
   *    reported as written). 64 01 and no READ either: WRITE_FAILED (unknown).
   */
  private async sessionWrite(cmd: Uint8Array): Promise<Uint8Array> {
    const page = cmd[1];
    // D16-RAW-2: forget the remembered password BEFORE a WRITE that may replace it.
    // When the ACK cannot be told afterwards, the old password must not go out
    // again after the re-selection (on a changed PWD it is a wrong try: AUTHLIM).
    if (this.writesPassword(page)) this.sessionAuth = null;
    // Review B-2: from the next selection on, a new AUTH0 / PROT may hide READ 00 (sent = maybe written).
    if (this.mayHideHeader(page, cmd.subarray(2, 6))) this.cfgWritten = true;
    for (let attempt = 0; ; attempt++) {
      const o = await this.sessionExchange(cmd);
      if (o.status && isSuccessSw(o.status.sw)) {
        // The reader framed the tag's 4-bit answer itself (92 = 4): ACK, or a NAK.
        try {
          return transparentAnswer(o, cmd);
        } catch (e) {
          if (e instanceof OpError && e.code === 'ACCESS_DENIED') await this.recover();
          throw e;
        }
      }
      const noAnswer = !!o.status && o.status.sw.sw1 === 0x64 && o.status.sw.sw2 === 0x01;
      if (await this.answersRead(page)) {
        if (!noAnswer) return Uint8Array.of(NTAG_ACK); // the tag is still ACTIVE: ACK
        if (attempt === 0) continue;
        throw new OpError('WRITE_FAILED', `page ${page}: no answer to the WRITE`);
      }
      // The tag is IDLE (it NAKed), or it left.
      await this.recover();
      throw noAnswer ? new OpError('WRITE_FAILED', `page ${page}: no answer to the WRITE`) : new OpError('ACCESS_DENIED', 'tag NAK');
    }
  }

  /** Does the tag answer a READ of `page` now (= it is still ACTIVE)? */
  private async answersRead(page: number): Promise<boolean> {
    try {
      const o = await this.sessionExchange(ntagRead(page));
      if (!o.status || !isSuccessSw(o.status.sw)) return false;
      if (o.respStatus && o.respStatus.some((b) => b !== 0)) return false;
      return !!o.icc && o.icc.length >= 16;
    } catch (e) {
      if (isLinkLost(e)) throw e;
      return false;
    }
  }

  /** Switch Protocol A layer 3: select the tag again. false = no tag answered. */
  private async reselect(): Promise<boolean> {
    try {
      const { data, sw } = splitResponse(await this.transmit(TRANSPARENT_SWITCH_A3));
      if (!isSuccessSw(sw)) return false;
      const o = parseTransparentObjects(data);
      return !!o.status && isSuccessSw(o.status.sw);
    } catch (e) {
      if (isLinkLost(e)) throw e;
      return false;
    }
  }

  /**
   * READ 00 right after a selection (no PWD_AUTH yet: the selection dropped it),
   * compared with `uid`. 'unknown' = no answer, a NAK, or check bytes that do not
   * match (the tag is IDLE again after the first two). A header whose page 0 is
   * well formed (BCC0) but names other UID bytes is 'other' even when BCC1 is off.
   * (Measured 2026-11-22: without PWD_AUTH, READ 00 answers when AUTH0 >= 3 - pages
   * 0-2 and the wrap to page 0; with AUTH0 = 1 / 2 the wrap spoils BCC1 and with
   * AUTH0 = 0 it is a NAK - inferred, not measured.)
   */
  private async headerUid(uid: Uint8Array): Promise<'same' | 'other' | 'unknown'> {
    let header: Uint8Array | null = null;
    try {
      const r = await this.sessionTry(ntagRead(0));
      if ('answer' in r) header = r.answer;
    } catch (e) {
      if (isLinkLost(e)) throw e;
    }
    if (!header) return 'unknown';
    const now = ntagUidFromHeader(header);
    if (now) return bytesEqual(now, uid) ? 'same' : 'other';
    const page0Ok = header.length >= 4 && (0x88 ^ header[0] ^ header[1] ^ header[2]) === header[3];
    if (page0Ok && !(header[0] === uid[0] && header[1] === uid[1] && header[2] === uid[2])) return 'other';
    return 'unknown';
  }

  /**
   * Select the tag again and make sure it is the SAME tag (D16-INV-1 / RAW-3): READ
   * 00 must give the UID this connection read first. Another UID is CARD_REMOVED -
   * the caller then sends that tag no password and no more pages. No tag answers
   * the selection: CARD_REMOVED.
   * Review B-2: READ 00 that gives no UID (no answer, a NAK, check bytes off) is
   * read once more after another selection (a one-off error at the edge of the
   * field). Still no UID: CARD_REMOVED - unless a WRITE of AUTH0 <= 3 / PROT = 1
   * (mayHideHeader) was sent on this connection (a new AUTH0 <= 2 with PROT = 1
   * applies from the re-selection and hides READ 00; a session cannot even start
   * on such a tag, getUid fails): then select it once more and go on, WHICH tag
   * answered not confirmed.
   * Nothing read yet on this connection (no getUid): nothing to compare with.
   */
  private async reselectSame(): Promise<void> {
    const uid = this.sessionUid;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await this.reselect())) throw new OpError('CARD_REMOVED', 'tag did not answer the re-selection');
      if (!uid) return;
      const seen = await this.headerUid(uid);
      if (seen === 'same') return;
      if (seen === 'other') throw new OpError('CARD_REMOVED', 'a different tag answered the re-selection');
      // 'unknown': the tag is IDLE again (or never woke) - select once more, read once more.
    }
    if (!this.cfgWritten) throw new OpError('CARD_REMOVED', 'the tag gave no UID after the re-selection');
    if (!(await this.reselect())) throw new OpError('CARD_REMOVED', 'tag did not answer the re-selection');
  }

  /**
   * The tag refused (NAK) or did not answer: it is IDLE. Select it again (the same
   * tag: reselectSame) and re-send a PWD_AUTH that succeeded on this connection
   * (once; a refusal forgets it and selects once more without a password).
   * No tag to select, or another tag: CARD_REMOVED - and the tag is lost for this
   * connection (review B-1: nothing more is sent, every call throws it again).
   */
  private async recover(): Promise<void> {
    try {
      await this.reselectSame();
      const auth = this.sessionAuth;
      if (!auth) return;
      let ok = false;
      try {
        const o = await this.sessionExchange(auth);
        ok = !!o.status && isSuccessSw(o.status.sw) && !!o.icc && o.icc.length >= 2;
      } catch (e) {
        if (isLinkLost(e)) throw e;
      }
      if (!ok) {
        this.sessionAuth = null;
        await this.reselectSame();
      }
    } catch (e) {
      if (isLinkLost(e)) throw this.loseTag(e);
      throw e;
    }
  }
}
