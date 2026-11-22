// Virtual reader + virtual tag (the built-in simulator). Owner: agent "main-nfc".
//
// The simulator is a full ReaderBackend: it hands out CardConnections whose
// transmit() interprets APDUs at the same level real hardware does, so every
// layer above (tag ops, issue engine) runs unchanged against it. It understands
//   - storage pseudo-APDUs:  FF CA / FF B0 / FF D6 / FF 82 / FF 86
//   - acr122 raw framing:    FF 00 00 00 Lc D4 42 <cmd>
//   - transparent raw:       FF C2 00 01 Lc 95 <len> <cmd>  (answered in the
//     PC/SC Part 3 form a real reader uses: C0 03 00 90 00 92 01 <bits> 96 02 00 00 97 ..)
// and emulates NTAG21x (READ/FAST_READ/WRITE/GET_VERSION/PWD_AUTH/READ_CNT/
// READ_SIG, with password protection), NTAG203 (READ/WRITE only, 42 pages, a READ
// from page 40 wraps to pages 0-1, GET_VERSION NAKed, the one-way counter on page 41 -
// 2026-11-22) and MIFARE Classic (per-sector key check). A Type 2 READ / FF B0 that
// starts past the last page is refused (NAK / 69 82; 6A 82 on the PaSoRi 4.0 look-alike).
//
// D16 (2026-11-22): setRawSession(true) makes the virtual reader a Sony PaSoRi
// 4.0 look-alike: ReaderInfo.rawSession, connect(.., { rawSession: true }) hands
// out a raw-session connection with the measured answers (VirtualSessionConnection),
// and the shared connection refuses raw frames the way the 4.0 does. Its name still
// resolves to 'acr122' in the 'auto' driver mode - set the driver mode to 'storage'
// to drive it like a real PaSoRi 4.0.
//
// Invariants honoured as "hardware": UID (NTAG pages 0-1, MIFARE block 0) is
// never writable; there is no UID-changing command; MIFARE blocks open only when
// the loaded key matches the sector trailer. Like real tags, NTAG PWD / PACK read
// back as 00 and a new AUTH0 / PROT takes effect from the next connection;
// MIFARE trailers hide Key A (and Key B per the access bits).

import type { ReaderInfo, SimulatorState } from '@shared/types';
import type { TagKind } from '@shared/tags';
import {
  factoryImage,
  isFelica,
  isForbiddenUnit,
  isMifare,
  isNtag,
  isNtag203,
  isType2,
  mifareIsTrailer,
  mifareSectorOfBlock,
  mifareTrailerBlock,
  ntagPages,
  specFor,
  FELICA_LITE_S_SYSTEM_CODE,
  NTAG203_COUNTER_PAGE,
} from '@shared/tags';
import { decodeFelicaMc, FELICA_SERVICE_RO, FELICA_SERVICE_RW } from '@shared/felica';
import { bytesToHex } from '@shared/hex';
import { VIRTUAL_READER_NAME } from '@shared/reader';
import { OpError } from '../errors';
import type { BackendEvent, CardConnection, ConnectOptions, ReaderBackend } from './backend';
import { NTAG_ACK, NTAG_CMD } from './apdu';
import { mifareTrailerReadbackMask } from './mifare';

const EMPTY = new Uint8Array(0);

/**
 * Transport status the simulator reports for a tag NAK. Real readers surface the
 * 4-bit NTAG NAK (protected-page READ, failed PWD_AUTH) with a NON-ZERO transport
 * status, not a clean status-0 short read, so we model it the same way. driver.ts
 * recognises the NAK nibble in the payload and maps it to ACCESS_DENIED
 * regardless of this status byte, so a protected page is reported 'denied' (not a
 * generic read 'error') on the raw drivers too.
 */
const NTAG_NAK_STATUS = 0x01;

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

let uidSeq = 0;

/** A pseudo-unique UID: byte 0 = 0x04 (NXP), the rest derived from a counter. */
function makeUid(bytes: number): Uint8Array {
  const u = new Uint8Array(bytes);
  const n = ++uidSeq;
  u[0] = 0x04;
  for (let i = 1; i < bytes; i++) u[i] = (n * 41 + i * 97 + 0x10) & 0xff;
  return u;
}

/** PC/SC Part 3 storage-card pseudo-ATR carrying the card-name hint. */
function storageAtr(kind: TagKind): Uint8Array {
  // FeliCa: standard byte 0x11; others: standard 0x03 + card-name hint.
  const standard = isFelica(kind) ? 0x11 : 0x03;
  const cardName = isFelica(kind) ? 0x0000 : isMifare(kind) ? (kind === 'MIFARE_CLASSIC_1K' ? 0x0001 : 0x0002) : 0x0003;
  const body = [0x3b, 0x8f, 0x80, 0x01, 0x80, 0x4f, 0x0c, 0xa0, 0x00, 0x00, 0x03, 0x06, standard, (cardName >> 8) & 0xff, cardName & 0xff, 0x00, 0x00, 0x00, 0x00];
  let tck = 0;
  for (let i = 1; i < body.length; i++) tck ^= body[i];
  return Uint8Array.from([...body, tck]);
}

/**
 * GET_VERSION bytes (8) matching @shared/tags kindFromVersion; null = the tag has no
 * GET_VERSION (NTAG203: measured 2026-11-22 through a PaSoRi 4.0 session, no answer
 * but the 4-bit frame C0 .. 63 00 - modelled as a NAK).
 */
function ntagVersion(kind: TagKind): Uint8Array | null {
  if (!isNtag(kind)) return null;
  const storageByte = kind === 'NTAG213' ? 0x0f : kind === 'NTAG215' ? 0x11 : 0x13;
  return Uint8Array.from([0x00, 0x04, 0x04, 0x02, 0x01, 0x00, storageByte, 0x03]);
}

/**
 * A WRITE to the NTAG203 one-way counter (page 41, bytes 0-1; NTAG203 data sheet, NOT
 * measured): while the counter is 0000 the first WRITE sets it (0001-FFFF); after that a
 * WRITE adds its value (0001-000F) and the counter never goes back. Anything else (0000,
 * a larger step, past FFFF) is NAKed. Bytes 2-3 are not kept. Byte order: byte 0 = low
 * (assumed). false = NAK, nothing changed.
 */
function ntag203CounterWrite(tag: VirtualTag, data: Uint8Array): boolean {
  const off = NTAG203_COUNTER_PAGE * 4;
  const now = tag.image[off] | (tag.image[off + 1] << 8);
  const v = data[0] | (data[1] << 8);
  let next: number;
  if (now === 0) {
    if (v === 0) return false;
    next = v;
  } else {
    if (v < 1 || v > 0x0f || now + v > 0xffff) return false;
    next = now + v;
  }
  tag.image.set([next & 0xff, (next >> 8) & 0xff, 0x00, 0x00], off);
  return true;
}

/**
 * One NFC Forum Type 2 page WRITE as the tag takes it (the UID pages and the
 * password protection are checked by the caller): NTAG203's counter page is one-way
 * (ntag203CounterWrite); every other page is stored. false = NAK.
 */
function type2WritePage(tag: VirtualTag, page: number, data: Uint8Array): boolean {
  if (page >= tag.image.length / 4) return false;
  if (isNtag203(tag.kind) && page === NTAG203_COUNTER_PAGE) return ntag203CounterWrite(tag, data);
  tag.image.set(data.subarray(0, 4), page * 4);
  return true;
}

class VirtualTag {
  readonly kind: TagKind;
  readonly uid: Uint8Array;
  readonly image: Uint8Array;
  /** Set by a correct PWD_AUTH; reset when a fresh RF session (connect) begins. */
  ntagAuthed = false;
  /** Wrong PWD_AUTH frames this tag received (tests: a wrong password is sent once only). */
  pwdAuthFailures = 0;
  /** The opcode of every raw NFC-A command this tag received (tests: what an NTAG203 is sent). */
  rawOpcodes: number[] = [];

  constructor(kind: TagKind, uid?: Uint8Array) {
    this.kind = kind;
    // The kind's own UID length (NTAG21x / NTAG203 7, MIFARE 4, FeliCa IDm 8).
    this.uid = uid ?? makeUid(specFor(kind).uidBytes);
    this.image = factoryImage(kind, this.uid);
  }

  get uidHex(): string {
    return bytesToHex(this.uid);
  }
}

/** NTAG AUTH0 / PROT as the tag latched them at its last activation (null = not an NTAG). */
type NtagCfg = { auth0: number; readProtected: boolean } | null;

function ntagReadProtectedBy(cfg: NtagCfg, authed: boolean, page: number): boolean {
  return !!cfg && !authed && cfg.readProtected && page >= cfg.auth0;
}

function ntagWriteProtectedBy(cfg: NtagCfg, authed: boolean, page: number): boolean {
  return !!cfg && !authed && page >= cfg.auth0;
}

function readWrap(tag: VirtualTag, byteOffset: number, len: number): Uint8Array {
  const img = tag.image;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = img[(byteOffset + i) % img.length];
  return out;
}

/**
 * NTAG READ / FAST_READ / FF B0 of `len` bytes from `page`, as a real tag answers:
 *  - the PWD and PACK pages always read back as 00 (NTAG21x datasheet; also
 *    tags.ts / inspect.ts), so the simulator never hides a real-hardware verify
 *    mismatch (R-WRITE-2);
 *  - past the last page the read wraps to page 0 (datasheet);
 *  - `cfg` read-protecting (PROT = 1) and no PWD_AUTH (`authed` false): AUTH0 is
 *    that end - the pages from AUTH0 on are pages 0, 1, 2 again (measured
 *    2026-11-22, PaSoRi 4.0 session + NTAG213, AUTH0 = 0x10: READ 0D = 0D 0E 0F +
 *    page 0, READ 0E = 0E 0F + pages 0 1). The caller NAKs a read that STARTS at a
 *    protected page. Before, the protected pages' own bytes came back here (kinder
 *    than the hardware: a false green for readNtag's hideAuth0Wrap).
 */
function ntagReadPagesOf(tag: VirtualTag, page: number, len: number, cfg: NtagCfg = null, authed = true): Uint8Array {
  // NTAG21x: PWD / PACK read as 00. NTAG203 has neither (42 pages; a READ from page 40
  // wraps to pages 0-1 after page 41 - measured 2026-11-22, PaSoRi 4.0).
  const p = isNtag(tag.kind) ? ntagPages(tag.kind) : null;
  const pages = tag.image.length / 4;
  const end = cfg && cfg.readProtected && !authed && cfg.auth0 > 0 && cfg.auth0 < pages ? cfg.auth0 : pages;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const pg = (page + Math.floor(i / 4)) % end;
    out[i] = p && (pg === p.pwd || pg === p.pack) ? 0x00 : tag.image[pg * 4 + (i % 4)];
  }
  return out;
}

/** A READ / FF B0 that STARTS past the last page: a real Type 2 tag NAKs it (NTAG203 READ 2A / FF B0 00 2C, measured 2026-11-22). */
function type2PastEnd(tag: VirtualTag, page: number): boolean {
  return isType2(tag.kind) && page >= tag.image.length / 4;
}

/** BER-TLV data objects of an FF C2 request body (1- or 2-byte tags, short lengths). */
function requestObjects(body: Uint8Array): { tag: number; val: Uint8Array }[] {
  const out: { tag: number; val: Uint8Array }[] = [];
  let i = 0;
  while (i < body.length) {
    let tag = body[i++];
    if ((tag & 0x1f) === 0x1f && i < body.length) tag = (tag << 8) | body[i++];
    if (i >= body.length) break;
    const len = body[i++];
    if (i + len > body.length) break;
    out.push({ tag, val: body.subarray(i, i + len) });
    i += len;
  }
  return out;
}

/** BER-TLV object with a short or 81-form length. */
function tlv(tag: number, val: ArrayLike<number>): number[] {
  const len = val.length < 0x80 ? [val.length] : [0x81, val.length & 0xff];
  return [tag, ...len, ...Array.from(val)];
}

/** PC/SC Part 3 answer carrying the tag's bytes: C0 = 90 00, 92 = valid bits of the last byte, 96 = no error, 97 = answer. */
function transparentIcc(payload: ArrayLike<number>, lastBits = 0): Uint8Array {
  return resp([0xc0, 0x03, 0x00, 0x90, 0x00, 0x92, 0x01, lastBits, 0x96, 0x02, 0x00, 0x00, ...tlv(0x97, payload)], 0x90, 0x00);
}

/** PC/SC Part 3 failure: C0 03 <index of the failing object> SW1 SW2 (+ the outer 90 00). */
function transparentFail(index: number, sw1: number, sw2: number): Uint8Array {
  return resp([0xc0, 0x03, index & 0xff, sw1, sw2], 0x90, 0x00);
}

/** PC/SC Part 3 "done" with no tag answer (Start / End session). */
function transparentDone(extra: number[] = []): Uint8Array {
  return resp([0xc0, 0x03, 0x00, 0x90, 0x00, ...extra], 0x90, 0x00);
}

function resp(data: ArrayLike<number>, sw1: number, sw2: number): Uint8Array {
  const out = new Uint8Array(data.length + 2);
  out.set(Array.from(data), 0);
  out[data.length] = sw1;
  out[data.length + 1] = sw2;
  return out;
}

const SW_OK = { sw1: 0x90, sw2: 0x00 };
const SW_DENIED = { sw1: 0x69, sw2: 0x82 };
const SW_WRONG_LEN = { sw1: 0x67, sw2: 0x00 };
const SW_AUTH_FAIL = { sw1: 0x63, sw2: 0x00 };
const SW_UNSUPPORTED = { sw1: 0x6d, sw2: 0x00 };

class VirtualConnection implements CardConnection {
  readonly readerName = VIRTUAL_READER_NAME;
  readonly atr: Uint8Array;
  private readonly backend: SimulatorBackend;
  private readonly loadedKeys = new Map<number, Uint8Array>();
  private authedSector = -1;
  private closed = false;
  /**
   * PaSoRi 4.0 mode, storage transport (measured 2026-11-22): after a refused
   * (password-protected) NTAG page the tag stays IDLE for the rest of this
   * connection - every FF B0 / FF D6 answers 6A 82 until a new connection.
   */
  private ntagIdle = false;
  /**
   * NTAG AUTH0 / PROT as the tag latched them when this RF session began. A real
   * NTAG applies a new CFG0/CFG1 only after it is activated again (measured
   * 2026-11-12 on an NTAG213 + PaSoRi: protection takes effect after a
   * reconnect), so a password setup written in one session does not lock its own
   * read-back (2026-11-12 review R-WRITE-2).
   */
  private readonly ntagCfg: { auth0: number; readProtected: boolean } | null;

  constructor(backend: SimulatorBackend, tag: VirtualTag) {
    this.backend = backend;
    this.atr = storageAtr(tag.kind);
    this.ntagCfg = isNtag(tag.kind) ? ntagAuthConfig(tag) : null;
    // setIdleWake: opened too soon after a connection that left the tag IDLE - still IDLE.
    this.ntagIdle = isType2(tag.kind) && backend.stillIdle;
  }

  async transmit(apdu: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new OpError('CARD_REMOVED', 'connection closed');
    const tag = this.backend.tag;
    if (!tag || !this.backend.present || this.backend.jammed) throw new OpError('CARD_REMOVED', 'no tag on the virtual reader');
    if (this.backend.rawSessionReader) {
      const refused = this.pasori4Shared(apdu);
      if (refused) return refused;
    }
    return this.interpret(tag, apdu);
  }

  /**
   * D16: what a Sony PaSoRi 4.0 does with raw frames on a SHARED connection
   * (measured 2026-11-22): a transparent exchange without a session answers
   * C0 03 01 63 01; starting a session (FF C2 00 00 .. 81 00) over it is
   * accepted, but Windows then drops the handle (the next transmit is
   * REMOVED_CARD) and the reader detects no tag until an End arrives over a
   * direct connection - modelled as the backend being jammed until a raw session
   * ends or the reader is unplugged (setEnabled(false)). A Switch Protocol
   * (FF C2 00 02) over it is treated the same (not measured). The ACR122 wrap
   * answers 6A 81 (as on a PaSoRi 3.0; not measured on a 4.0). null = not a raw frame.
   */
  private pasori4Shared(apdu: Uint8Array): Uint8Array | null {
    if (apdu[0] !== 0xff) return null;
    if (apdu[1] === 0x00) return resp(EMPTY, 0x6a, 0x81);
    if (apdu[1] !== 0xc2 || apdu[2] !== 0x00) return null;
    if (apdu[3] === 0x01) return transparentFail(1, 0x63, 0x01);
    const isStart = apdu[3] === 0x00 && apdu[5] === 0x81;
    if (isStart || apdu[3] === 0x02) {
      this.closed = true;
      this.backend.jam();
    }
    return transparentDone();
  }

  async disconnect(): Promise<void> {
    if (!this.closed && this.ntagIdle) this.backend.idledConnectionClosed();
    this.closed = true;
  }

  // --- APDU dispatch ---------------------------------------------------------

  private interpret(tag: VirtualTag, apdu: Uint8Array): Uint8Array {
    if (apdu.length >= 2 && apdu[0] === 0xff) {
      switch (apdu[1]) {
        case 0xca: // Get UID
          return resp(tag.uid, SW_OK.sw1, SW_OK.sw2);
        case 0xb0: // Read Binary
          return this.readBinary(tag, apdu[3] ?? 0, apdu[4] ?? 0);
        case 0xd6: // Update Binary
          return this.updateBinary(tag, apdu[3] ?? 0, apdu.subarray(5, 5 + (apdu[4] ?? 0)));
        case 0xa4: // SELECT FILE (a FeliCa service code; the PaSoRi 4.0 look-alike only)
          return this.selectFile(apdu);
        case 0x82: // Load Key
          this.loadedKeys.set(apdu[3] ?? 0, apdu.subarray(5, 5 + (apdu[4] ?? 0)).slice());
          return resp(EMPTY, SW_OK.sw1, SW_OK.sw2);
        case 0x86: // General Authenticate
          return this.authenticate(tag, apdu);
        case 0x00: // ACR122 direct transmit
          return this.acr122(tag, apdu);
        case 0xc2: // transparent exchange
          return this.transparent(tag, apdu);
        default:
          return resp(EMPTY, SW_UNSUPPORTED.sw1, SW_UNSUPPORTED.sw2);
      }
    }
    return resp(EMPTY, SW_UNSUPPORTED.sw1, SW_UNSUPPORTED.sw2);
  }

  /**
   * SELECT FILE FF A4 00 01 02 <service code LE>. PaSoRi 4.0 (measured 2026-11-22,
   * FeliCa Lite-S): 90 00 for any service code - the card is not asked - and the
   * reader keeps it across connections (SimulatorBackend.felicaService). Other
   * modes: not supported (a PaSoRi 3.0 writes FeliCa blocks with no SELECT FILE; how it
   * answers one was not measured).
   */
  private selectFile(apdu: Uint8Array): Uint8Array {
    this.backend.felicaSelects++;
    if (!this.backend.rawSessionReader || apdu.length < 7 || apdu[2] !== 0x00 || apdu[3] !== 0x01 || apdu[4] !== 0x02) {
      return resp(EMPTY, SW_UNSUPPORTED.sw1, SW_UNSUPPORTED.sw2);
    }
    this.backend.felicaService = apdu[5] | (apdu[6] << 8);
    return resp(EMPTY, SW_OK.sw1, SW_OK.sw2);
  }

  // --- storage primitives ----------------------------------------------------

  /** READ / FF B0 as the tag answers on this connection: without PWD_AUTH a read-protected AUTH0 wraps to page 0. */
  private ntagReadPages(tag: VirtualTag, page: number, len: number): Uint8Array {
    return ntagReadPagesOf(tag, page, len, this.ntagCfg, tag.ntagAuthed);
  }

  private readBinary(tag: VirtualTag, block: number, le: number): Uint8Array {
    // A Sony PaSoRi only reads 16 bytes per FF B0 and answers another Le with
    // 6C 10 (measured 2026-11-09 on a 3.0; the 4.0 does the same). Only in the
    // PaSoRi 4.0 mode, so the default virtual reader keeps accepting any Le.
    if (this.backend.rawSessionReader && le !== 0x10 && !isFelica(tag.kind)) return resp(EMPTY, 0x6c, 0x10);
    const length = le === 0 ? 16 : le;
    if (isFelica(tag.kind)) {
      // Storage readers (Sony PaSoRi, measured 2026-11-12) map FF B0 00 <block> 10
      // to a FeliCa Read Without Encryption of that real block number; a block the
      // card refuses comes back as SW 91 00.
      if (this.backend.rawSessionReader) {
        // PaSoRi 4.0 (measured 2026-11-22): read with the selected service; a refusal
        // is the card's status flags + 62 8A (A6 = a service that cannot read it,
        // A8 = no such block). Lite-S reads with 0x000B and 0x0009.
        const svc = this.backend.felicaService;
        if (svc !== FELICA_SERVICE_RO && svc !== FELICA_SERVICE_RW) return resp([0x01, 0xa6], 0x62, 0x8a);
        // With 0x0009 the read-only system blocks D_ID / WCNT / CRC_CHECK answer A8 (measured).
        if (svc === FELICA_SERVICE_RW && (block === 0x83 || block === 0x90 || block === 0xa0)) return resp([0x01, 0xa8], 0x62, 0x8a);
        const b4 = this.felicaBlock(tag, block);
        if (!b4 || length !== 16) return resp([0x01, 0xa8], 0x62, 0x8a);
        return resp(b4, SW_OK.sw1, SW_OK.sw2);
      }
      const blk = this.felicaBlock(tag, block);
      if (!blk || length !== 16) return resp(EMPTY, 0x91, 0x00);
      return resp(blk, SW_OK.sw1, SW_OK.sw2);
    }
    if (isMifare(tag.kind)) {
      if (this.authedSector !== mifareSectorOfBlock(block)) return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2);
      const raw = readWrap(tag, block * 16, length);
      // Real hardware never returns the trailer's Key A (reads back as 00), and
      // hides Key B unless the access conditions allow it. Match that so the
      // simulator does not paper over a real-hardware verify mismatch.
      const out = mifareIsTrailer(block) ? mifareTrailerReadbackMask(raw) : raw;
      return resp(out, SW_OK.sw1, SW_OK.sw2);
    }
    if (this.backend.rawSessionReader) {
      // PaSoRi 4.0 storage (measured 2026-11-22, NTAG213 with AUTH0 = 0x10, PROT = 1,
      // not authenticated): FF B0 starting AT a protected page answers 6A 82 and leaves
      // the tag IDLE for this connection (see ntagIdle); FF B0 that only CROSSES AUTH0
      // (00 0D / 0E / 0F) answers 90 00 with the pages from AUTH0 on wrapped to page 0,
      // and the tag stays active - the same as a READ in a session. readNtag's
      // hideAuth0Wrap turns the wrapped tail into 'denied'.
      if (this.ntagIdle) return resp(EMPTY, 0x6a, 0x82);
      if (this.backend.takeLostStorageFrame(block)) {
        this.ntagIdle = true; // a one-off miss (tests: loseStorageFrames)
        return resp(EMPTY, 0x6a, 0x82);
      }
      // A read that starts past the end (NTAG203 FF B0 00 2C 10: 6A 82, measured) or at a protected page.
      if (type2PastEnd(tag, block) || this.ntagReadProtected(tag, block)) {
        this.ntagIdle = true;
        return resp(EMPTY, 0x6a, 0x82);
      }
    }
    // Default virtual reader: refused the way a protected page is (69 82).
    if (type2PastEnd(tag, block) || this.ntagReadProtected(tag, block)) return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2);
    return resp(this.ntagReadPages(tag, block, length), SW_OK.sw1, SW_OK.sw2);
  }

  private updateBinary(tag: VirtualTag, block: number, data: Uint8Array): Uint8Array {
    if (isFelica(tag.kind)) {
      // FF D6 00 <block> 10 <16B> -> FeliCa Write Without Encryption (storage readers).
      if (data.length !== 16) return resp(EMPTY, SW_WRONG_LEN.sw1, SW_WRONG_LEN.sw2);
      if (this.backend.rawSessionReader) {
        // PaSoRi 4.0 (measured 2026-11-22): writes with the selected service - refused
        // (01 A6 63 8A) unless SELECT FILE picked 0x0009; a block it cannot write is
        // 01 A8 63 8A (measured for a read-only system block; a block write-protected
        // by MC was not measured - assumed the same).
        if (this.backend.felicaService !== FELICA_SERVICE_RW) return resp([0x01, 0xa6], 0x63, 0x8a);
        return this.felicaWriteBlock(tag, block, data) ? resp(EMPTY, SW_OK.sw1, SW_OK.sw2) : resp([0x01, 0xa8], 0x63, 0x8a);
      }
      return this.felicaWriteBlock(tag, block, data) ? resp(EMPTY, SW_OK.sw1, SW_OK.sw2) : resp(EMPTY, 0x91, 0x00);
    }
    if (isMifare(tag.kind)) {
      if (block === 0) return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2); // manufacturer block
      if (this.authedSector !== mifareSectorOfBlock(block)) return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2);
      if (data.length !== 16) return resp(EMPTY, SW_WRONG_LEN.sw1, SW_WRONG_LEN.sw2);
      tag.image.set(data.subarray(0, 16), block * 16);
      return resp(EMPTY, SW_OK.sw1, SW_OK.sw2);
    }
    if (isForbiddenUnit(tag.kind, block)) return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2); // UID pages
    if (this.backend.rawSessionReader) {
      // PaSoRi 4.0: 6A 82 for a protected page, and the tag stays IDLE (see ntagIdle).
      if (this.ntagIdle) return resp(EMPTY, 0x6a, 0x82);
      if (this.backend.takeLostStorageFrame(block) || this.ntagWriteProtected(tag, block)) {
        this.ntagIdle = true;
        return resp(EMPTY, 0x6a, 0x82);
      }
    }
    if (this.ntagWriteProtected(tag, block)) return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2);
    if (data.length < 4) return resp(EMPTY, SW_WRONG_LEN.sw1, SW_WRONG_LEN.sw2);
    // The tag NAKs a page past its end or a counter WRITE it does not take (NTAG203).
    if (!type2WritePage(tag, block, data)) {
      if (this.backend.rawSessionReader) {
        this.ntagIdle = true;
        return resp(EMPTY, 0x6a, 0x82);
      }
      return resp(EMPTY, SW_DENIED.sw1, SW_DENIED.sw2);
    }
    return resp(EMPTY, SW_OK.sw1, SW_OK.sw2);
  }

  private authenticate(tag: VirtualTag, apdu: Uint8Array): Uint8Array {
    // FF 86 00 00 05  01 00 <block> <keyType> <slot>
    if (!isMifare(tag.kind)) return resp(EMPTY, SW_AUTH_FAIL.sw1, SW_AUTH_FAIL.sw2);
    const block = apdu[7] ?? 0;
    const keyTypeByte = apdu[8] ?? 0x60;
    const slot = apdu[9] ?? 0;
    const key = this.loadedKeys.get(slot);
    if (!key || key.length !== 6) return resp(EMPTY, SW_AUTH_FAIL.sw1, SW_AUTH_FAIL.sw2);
    const sector = mifareSectorOfBlock(block);
    const trailer = mifareTrailerBlock(sector) * 16;
    const want = keyTypeByte === 0x61 ? tag.image.subarray(trailer + 10, trailer + 16) : tag.image.subarray(trailer, trailer + 6);
    if (bytesEq(key, want)) {
      this.authedSector = sector;
      return resp(EMPTY, SW_OK.sw1, SW_OK.sw2);
    }
    return resp(EMPTY, SW_AUTH_FAIL.sw1, SW_AUTH_FAIL.sw2);
  }

  // --- NTAG password protection ---------------------------------------------

  private ntagReadProtected(tag: VirtualTag, page: number): boolean {
    return isNtag(tag.kind) && ntagReadProtectedBy(this.ntagCfg, tag.ntagAuthed, page);
  }

  private ntagWriteProtected(tag: VirtualTag, page: number): boolean {
    return isNtag(tag.kind) && ntagWriteProtectedBy(this.ntagCfg, tag.ntagAuthed, page);
  }

  // --- raw NFC-A framing -----------------------------------------------------

  private acr122(tag: VirtualTag, apdu: Uint8Array): Uint8Array {
    // FF 00 00 00 Lc  D4 42 <cmd>   (Lc counts D4 42 + cmd)
    if (apdu[5] !== 0xd4 || apdu[6] !== 0x42) return resp(EMPTY, SW_UNSUPPORTED.sw1, SW_UNSUPPORTED.sw2);
    const cmd = apdu.subarray(7, 5 + (apdu[4] ?? 0));
    const r = this.rawCommand(tag, cmd);
    return resp([0xd5, 0x43, r.status, ...Array.from(r.payload)], SW_OK.sw1, SW_OK.sw2);
  }

  private transparent(tag: VirtualTag, apdu: Uint8Array): Uint8Array {
    // FF C2 00 01 Lc  [5F 46 04 <timer>]  95 <len> <cmd>
    if (apdu[2] !== 0x00 || apdu[3] !== 0x01) return resp(EMPTY, SW_UNSUPPORTED.sw1, SW_UNSUPPORTED.sw2);
    const objs = requestObjects(apdu.subarray(5, 5 + (apdu[4] ?? 0)));
    const at = objs.findIndex((o) => o.tag === 0x95);
    if (at < 0) return transparentFail(1, 0x6a, 0x80);
    const r = this.rawCommand(tag, objs[at].val);
    // Real-reader form (2026-11-22, D16): the old C0 03 00 <status> 00 is not what
    // a reader sends, and driver.ts read it back the same wrong way (a false green).
    if (r.status !== 0 && r.payload.length === 0) return transparentFail(at + 1, 0x64, 0x01); // no answer
    // A 1-byte ACK / NAK is a 4-bit frame (92 = 4).
    const fourBit = r.payload.length === 1 && (r.status !== 0 || r.payload[0] === NTAG_ACK);
    return transparentIcc(r.payload, fourBit ? 4 : 0);
  }

  /** Interpret one native NFC-A command. status 0 = ok, non-zero = transport error. */
  private rawCommand(tag: VirtualTag, cmd: Uint8Array): { status: number; payload: Uint8Array } {
    if (cmd.length === 0) return { status: 0x01, payload: EMPTY };
    if (isFelica(tag.kind)) return { status: 0, payload: this.felicaCommand(tag, cmd) };
    if (isMifare(tag.kind)) return { status: 0x01, payload: EMPTY }; // raw NFC-A not modelled for MIFARE
    // KNOWN GAP (review D16-RAW-8, older than D16, not fixed): on this SHARED
    // connection (acr122 / transparent framing) the tag stays ACTIVE after a NAK /
    // a wrong PWD_AUTH and answers the next READ. A real NTAG goes IDLE after a NAK
    // (measured through a PaSoRi 4.0 session, 2026-11-22) and those drivers have no
    // re-selection, so on a real ACR122 the reads after a refused page or a wrong
    // password probably fail ('error', not 'ok' / 'denied' as here - not measured,
    // no ACR122 at hand). READ_CNT also answers 00 00 00 with the counter off (a
    // real tag NAKs). Kinder than the hardware: do not read a green test of these
    // paths as proof for a real raw reader. The raw-session model
    // (VirtualSessionConnection) does go IDLE.
    const nak = (): { status: number; payload: Uint8Array } => ({ status: NTAG_NAK_STATUS, payload: Uint8Array.from([0x00]) });
    tag.rawOpcodes.push(cmd[0]);
    // NTAG203 knows READ and WRITE only (no GET_VERSION / FAST_READ / PWD_AUTH / READ_CNT /
    // READ_SIG - its data sheet; GET_VERSION measured 2026-11-22): every other command NAKs.
    if (isNtag203(tag.kind) && cmd[0] !== NTAG_CMD.READ && cmd[0] !== NTAG_CMD.WRITE) return nak();
    switch (cmd[0]) {
      case NTAG_CMD.GET_VERSION: {
        const v = ntagVersion(tag.kind);
        return v ? { status: 0, payload: v } : nak();
      }
      case NTAG_CMD.READ: {
        const page = cmd[1] ?? 0;
        if (type2PastEnd(tag, page) || this.ntagReadProtected(tag, page)) return nak();
        return { status: 0, payload: this.ntagReadPages(tag, page, 16) };
      }
      case NTAG_CMD.FAST_READ: {
        const start = cmd[1] ?? 0;
        const end = cmd[2] ?? 0;
        if (this.ntagReadProtected(tag, start)) return nak();
        // Not the AUTH0 wrap of READ: what a real FAST_READ over AUTH0 does is not measured (KNOWN GAP).
        return { status: 0, payload: ntagReadPagesOf(tag, start, (end - start + 1) * 4) };
      }
      case NTAG_CMD.WRITE: {
        const page = cmd[1] ?? 0;
        if (isForbiddenUnit(tag.kind, page) || this.ntagWriteProtected(tag, page)) return nak();
        if (!type2WritePage(tag, page, cmd.subarray(2, 6))) return nak();
        return { status: 0, payload: Uint8Array.from([NTAG_ACK]) };
      }
      case NTAG_CMD.PWD_AUTH: {
        const pwd = cmd.subarray(1, 5);
        const p = ntagPages(tag.kind);
        const tagPwd = tag.image.subarray(p.pwd * 4, p.pwd * 4 + 4);
        if (bytesEq(pwd, tagPwd)) {
          tag.ntagAuthed = true;
          return { status: 0, payload: tag.image.subarray(p.pack * 4, p.pack * 4 + 2).slice() };
        }
        return nak();
      }
      case NTAG_CMD.READ_CNT:
        return { status: 0, payload: Uint8Array.from([0x00, 0x00, 0x00]) }; // counters disabled by default
      case NTAG_CMD.READ_SIG:
        return { status: 0, payload: ntagSignature(tag) };
      default:
        return { status: 0x01, payload: EMPTY };
    }
  }

  /** Read a FeliCa block number from the image (grid blocks) or synthesize a
   * read-only system block. Returns null when the block is not modelled. */
  private felicaBlock(tag: VirtualTag, block: number): Uint8Array | null {
    const spec = specFor(tag.kind);
    const unit = (spec.blockMap ?? []).indexOf(block);
    if (unit >= 0) return tag.image.subarray(unit * 16, unit * 16 + 16).slice();
    const out = new Uint8Array(16);
    switch (block) {
      case 0x82: // ID = IDm(8) + DFC(2) + reserved (a real Lite-S, 2026-11-22: IDm then 00)
        out.set(tag.uid.subarray(0, 8), 0);
        return out;
      case 0x85: // SYS_C
        out[0] = (FELICA_LITE_S_SYSTEM_CODE >> 8) & 0xff;
        out[1] = FELICA_LITE_S_SYSTEM_CODE & 0xff;
        return out;
      case 0x86: // CKV
      case 0x90: // WCNT
      case 0x92: // STATE
        return out;
      default:
        return null;
    }
  }

  /** Emulate FeliCa Lite-S Polling / Read / Write Without Encryption. Returns the
   * FeliCa response frame ([len, respCode, ...]); an empty frame means no reply. */
  private felicaCommand(tag: VirtualTag, packet: Uint8Array): Uint8Array {
    // packet = [len, cmd, ...]
    const cmd = packet[1];
    const frame = (payload: number[]): Uint8Array => Uint8Array.from([payload.length + 1, ...payload]);
    if (cmd === 0x00) {
      // Polling: [len,00, sys(2), reqCode, timeSlot] -> [len,01, IDm(8), PMm(8), (sysC)]
      const reqCode = packet[4] ?? 0x00;
      const pmm = new Uint8Array(8).fill(0xff);
      const body = [0x01, ...tag.uid.subarray(0, 8), ...pmm];
      if (reqCode === 0x01) body.push((FELICA_LITE_S_SYSTEM_CODE >> 8) & 0xff, FELICA_LITE_S_SYSTEM_CODE & 0xff);
      return frame(body);
    }
    if (cmd === 0x06) {
      // Read Without Encryption: [len,06, IDm(8), nSvc, svc(2), nBlk, blkList...]
      const nBlk = packet[13] ?? 0;
      const blocks: number[] = [];
      let off = 14;
      for (let i = 0; i < nBlk; i++) {
        // 2-byte element: [0x80, blockNo]
        blocks.push(packet[off + 1] ?? 0);
        off += 2;
      }
      const datas: number[] = [];
      for (const b of blocks) {
        const blk = this.felicaBlock(tag, b);
        if (!blk) return frame([0x07, ...tag.uid.subarray(0, 8), 0x01, 0xa8]); // status error
        datas.push(...Array.from(blk));
      }
      return frame([0x07, ...tag.uid.subarray(0, 8), 0x00, 0x00, blocks.length, ...datas]);
    }
    if (cmd === 0x08) {
      // Write Without Encryption: [len,08, IDm(8), nSvc, svc(2), nBlk, blkList(2), data(16)]
      const block = packet[15] ?? 0;
      const data = packet.subarray(16, 32);
      const spec = specFor(tag.kind);
      const unit = (spec.blockMap ?? []).indexOf(block);
      if (unit < 0) return frame([0x09, ...tag.uid.subarray(0, 8), 0x01, 0xa8]); // not writable
      if (!this.felicaWriteBlock(tag, block, data)) return frame([0x09, ...tag.uid.subarray(0, 8), 0x02, 0xa8]); // read-only
      return frame([0x09, ...tag.uid.subarray(0, 8), 0x00, 0x00]);
    }
    return EMPTY;
  }

  /** Write one FeliCa block of the grid, honouring the MC write-protect mask. false = refused. */
  private felicaWriteBlock(tag: VirtualTag, block: number, data: Uint8Array): boolean {
    const spec = specFor(tag.kind);
    const unit = (spec.blockMap ?? []).indexOf(block);
    if (unit < 0 || data.length < 16) return false;
    // Enforce the MC per-block write-permission bitmap for user blocks (0x00-0x0E).
    if (block <= 0x0e) {
      const mcUnit = (spec.blockMap ?? []).indexOf(0x88);
      const mc = decodeFelicaMc(tag.image.subarray(mcUnit * 16, mcUnit * 16 + 16));
      if (!mc.writable[block]) return false;
    }
    tag.image.set(data.subarray(0, 16), unit * 16);
    return true;
  }
}

/** NTAG AUTH0 (CFG0 byte 3) and PROT (CFG1 bit 7) as stored in the tag's memory now. */
function ntagAuthConfig(tag: VirtualTag): { auth0: number; readProtected: boolean } {
  const p = ntagPages(tag.kind);
  const cfg0 = tag.image.subarray(p.cfg0 * 4, p.cfg0 * 4 + 4);
  const cfg1 = tag.image.subarray(p.cfg1 * 4, p.cfg1 * 4 + 4);
  return { auth0: cfg0[3], readProtected: (cfg1[0] & 0x80) !== 0 };
}

/** Deterministic 32-byte "originality signature" (display only; not a real ECC sig). */
function ntagSignature(tag: VirtualTag): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = (tag.uid[i % tag.uid.length] ^ (i * 7 + 0x5a)) & 0xff;
  return out;
}

/** How the tag answered one native command in a raw session. */
type SessionAnswer = { kind: 'data'; payload: Uint8Array } | { kind: 'ack' } | { kind: 'nak' } | { kind: 'silent' };

/**
 * D16: a raw session on the virtual PaSoRi 4.0 (connect(.., { rawSession: true })),
 * answering the way the real one did (measured 2026-11-22, PaSoRi 4.0 + NTAG213):
 *  - only FF C2 frames; storage pseudo-APDUs (FF CA / FF B0 / ...) answer 69 85;
 *  - a tag answer: C0 03 00 90 00 92 01 00 96 02 00 00 97 <len> <bytes> 90 00,
 *    without CRC (the reader sometimes leaves it on - stripCrcA is tested on the
 *    measured bytes instead);
 *  - a WRITE ACK and every NAK: C0 03 <i> 63 00 (i = index of the 95 object: 02
 *    behind the timer object 5F 46); after a NAK the tag is IDLE and every command
 *    gets C0 03 <i> 64 01 until a Switch Protocol A layer 3 selects it again;
 *  - a wrong PWD_AUTH: no answer (64 01) and IDLE; a counter that is off: READ_CNT NAK;
 *  - a new AUTH0 / PROT applies from the next selection (Switch), no lift needed;
 *  - an object other than the timer and 95 (e.g. the CRC flag 90 02): 6A 80;
 *  - after End: C0 03 01 63 01 (no session); after a second Start: 6A 80 until a Switch.
 * The tag leaving meanwhile: no answer (64 01) and the Switch fails (not
 * measured - the real reader's codes for that case are unknown). A tag replaced
 * meanwhile (newTag): no answer until the Switch, which selects the NEW tag (the
 * re-selection check of ReaderIo, D16-INV-1). Frames lost on the air (64 01 with
 * the tag still ACTIVE): SimulatorBackend.loseRawSessionFrames (tests).
 * KNOWN GAP (review D16-RAW-9, low): a WRITE honours only the UID pages and
 * AUTH0 / PROT - not the static / dynamic lock bits, CFGLCK, nor the OTP (OR)
 * write of the CC and lock bytes; a real NTAG NAKs a WRITE to a locked page and
 * ORs an OTP page, this model ACKs and overwrites.
 * A READ that crosses a read-protected AUTH0 without PWD_AUTH answers the pages
 * from page 0 from AUTH0 on (measured 2026-11-22 on a PaSoRi 4.0: READ 0D with
 * AUTH0 = 0x10 = 0D 0E 0F + page 0), on every connection of the simulator (the
 * raw frames of the shared connection and the storage FF B0 too - not measured
 * there; the PaSoRi 4.0 look-alike's storage FF B0 refuses such a read with 6A 82
 * instead, see VirtualConnection.readBinary). Still a gap: FAST_READ over AUTH0
 * (not measured, not used by the app).
 */
class VirtualSessionConnection implements CardConnection {
  readonly readerName = VIRTUAL_READER_NAME;
  readonly rawSession = true;
  readonly atr: Uint8Array;
  private readonly backend: SimulatorBackend;
  private closed = false;
  private sessionOpen = true;
  /** The tag the last Switch selected (null = not selected since a Start / End). */
  private selected: VirtualTag | null;
  /** The selected tag answers (false = IDLE after a NAK / no answer, or muted by a layer-2 switch). */
  private active = true;
  private authed = false;
  private cfg: NtagCfg;

  constructor(backend: SimulatorBackend, tag: VirtualTag) {
    this.backend = backend;
    this.atr = storageAtr(tag.kind);
    this.selected = tag;
    this.cfg = isNtag(tag.kind) ? ntagAuthConfig(tag) : null;
  }

  async transmit(apdu: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new OpError('CARD_REMOVED', 'connection closed');
    if (!this.backend.readerConnected) throw new OpError('CARD_REMOVED', 'the virtual reader went away');
    if (apdu.length < 5 || apdu[0] !== 0xff || apdu[1] !== 0xc2) return resp(EMPTY, 0x69, 0x85);
    if (apdu[2] !== 0x00) return resp(EMPTY, 0x6a, 0x86);
    const objs = requestObjects(apdu.subarray(5, 5 + apdu[4]));
    switch (apdu[3]) {
      case 0x00:
        return this.manage(objs);
      case 0x01:
        return this.exchange(objs);
      case 0x02:
        return this.switchProtocol(objs);
      default:
        return resp(EMPTY, 0x6a, 0x86);
    }
  }

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true; // the backend sends End
    this.backend.rawSessionEnded();
  }

  /** FF C2 00 00: 81 00 = Start, 82 00 = End. */
  private manage(objs: { tag: number; val: Uint8Array }[]): Uint8Array {
    const o = objs[0];
    if (o?.tag === 0x81) {
      this.sessionOpen = true;
      this.selected = null;
      return transparentDone();
    }
    if (o?.tag === 0x82) {
      this.sessionOpen = false;
      this.selected = null;
      return transparentDone();
    }
    return transparentFail(1, 0x6a, 0x81);
  }

  /** FF C2 00 02 8F 02 00 03 = ISO/IEC 14443-A layer 3 (select again); 8F 02 00 02 = layer 2 (the tag goes silent). */
  private switchProtocol(objs: { tag: number; val: Uint8Array }[]): Uint8Array {
    const o = objs[0];
    if (!this.sessionOpen) return transparentFail(1, 0x63, 0x01);
    if (o?.tag !== 0x8f || o.val.length !== 2 || o.val[0] !== 0x00 || (o.val[1] !== 0x03 && o.val[1] !== 0x02)) {
      return transparentFail(1, 0x6a, 0x81);
    }
    const tag = this.backend.tag;
    if (!this.backend.present || !tag || isFelica(tag.kind)) {
      this.selected = null;
      return transparentFail(1, 0x64, 0x01);
    }
    this.selected = tag;
    this.authed = false;
    this.cfg = isNtag(tag.kind) ? ntagAuthConfig(tag) : null; // a new AUTH0 / PROT applies from here
    this.active = o.val[1] === 0x03;
    return transparentDone([0x8f, 0x01, 0x00]);
  }

  /** FF C2 00 01 [5F 46 04 <timer>] 95 <len> <cmd>. */
  private exchange(objs: { tag: number; val: Uint8Array }[]): Uint8Array {
    let at = -1;
    for (let i = 0; i < objs.length; i++) {
      if (objs[i].tag === 0x95) {
        at = i;
        break;
      }
      if (objs[i].tag !== 0x5f46) return transparentFail(i + 1, 0x6a, 0x80); // e.g. the CRC flag 90 02: refused
    }
    if (at < 0) return transparentFail(1, 0x6a, 0x80);
    const index = at + 1;
    if (!this.sessionOpen) return transparentFail(index, 0x63, 0x01);
    if (!this.selected) return transparentFail(index, 0x6a, 0x80);
    const tag = this.backend.tag;
    if (!this.backend.present || tag !== this.selected) this.active = false; // left / replaced
    if (!this.active) return transparentFail(index, 0x64, 0x01);
    const lost = this.backend.takeLostRawFrame(objs[at].val);
    if (lost === 'command') return transparentFail(index, 0x64, 0x01); // never reached the tag: nothing happened
    const a = this.command(this.selected, objs[at].val);
    if (lost === 'answer') {
      // The tag acted (and NAKed / went silent, if it did) but the reader heard nothing.
      if (a.kind === 'nak' || a.kind === 'silent') this.active = false;
      return transparentFail(index, 0x64, 0x01);
    }
    switch (a.kind) {
      case 'data':
        return transparentIcc(a.payload);
      case 'ack':
        return transparentFail(index, 0x63, 0x00); // the 4-bit ACK has no CRC: the reader reports an error
      case 'nak':
        this.active = false;
        return transparentFail(index, 0x63, 0x00);
      case 'silent':
        this.active = false;
        return transparentFail(index, 0x64, 0x01);
    }
  }

  /** One native NFC-A command to the selected tag. */
  private command(tag: VirtualTag, cmd: Uint8Array): SessionAnswer {
    if (cmd.length === 0) return { kind: 'silent' };
    if (!isType2(tag.kind)) return { kind: 'nak' }; // MIFARE Classic: nothing without Crypto1 (not modelled)
    tag.rawOpcodes.push(cmd[0]);
    const pages = tag.image.length / 4;
    // NTAG203 (measured 2026-11-22 through a PaSoRi 4.0 session: GET_VERSION -> C0 .. 63 00,
    // READ 2A -> no data): READ and WRITE only, 42 pages; anything else NAKs.
    if (!isNtag(tag.kind)) {
      if (cmd[0] === NTAG_CMD.READ) {
        const page = cmd[1] ?? 0;
        if (cmd.length !== 2 || page >= pages) return { kind: 'nak' };
        return { kind: 'data', payload: ntagReadPagesOf(tag, page, 16) };
      }
      if (cmd[0] === NTAG_CMD.WRITE) {
        const page = cmd[1] ?? 0;
        if (cmd.length !== 6 || isForbiddenUnit(tag.kind, page) || !type2WritePage(tag, page, cmd.subarray(2, 6))) return { kind: 'nak' };
        return { kind: 'ack' };
      }
      return { kind: 'nak' };
    }
    const p = ntagPages(tag.kind);
    switch (cmd[0]) {
      case NTAG_CMD.GET_VERSION:
        return { kind: 'data', payload: ntagVersion(tag.kind)! };
      case NTAG_CMD.READ: {
        const page = cmd[1] ?? 0;
        if (cmd.length !== 2 || page >= pages || ntagReadProtectedBy(this.cfg, this.authed, page)) return { kind: 'nak' };
        // Measured: a READ that crosses a read-protected AUTH0 wraps to page 0 there (ntagReadPagesOf).
        return { kind: 'data', payload: ntagReadPagesOf(tag, page, 16, this.cfg, this.authed) };
      }
      case NTAG_CMD.FAST_READ: {
        const start = cmd[1] ?? 0;
        const end = cmd[2] ?? 0;
        if (cmd.length !== 3 || end < start || end >= pages || ntagReadProtectedBy(this.cfg, this.authed, start)) return { kind: 'nak' };
        return { kind: 'data', payload: ntagReadPagesOf(tag, start, (end - start + 1) * 4) };
      }
      case NTAG_CMD.WRITE: {
        const page = cmd[1] ?? 0;
        if (cmd.length !== 6 || page >= pages || isForbiddenUnit(tag.kind, page) || ntagWriteProtectedBy(this.cfg, this.authed, page)) {
          return { kind: 'nak' };
        }
        tag.image.set(cmd.subarray(2, 6), page * 4);
        return { kind: 'ack' };
      }
      case NTAG_CMD.PWD_AUTH: {
        const tagPwd = tag.image.subarray(p.pwd * 4, p.pwd * 4 + 4);
        if (cmd.length === 5 && bytesEq(cmd.subarray(1, 5), tagPwd)) {
          this.authed = true;
          return { kind: 'data', payload: tag.image.slice(p.pack * 4, p.pack * 4 + 2) };
        }
        tag.pwdAuthFailures++;
        return { kind: 'silent' };
      }
      case NTAG_CMD.READ_CNT: {
        // Counter 2 only, and only with NFC_CNT_EN (ACCESS bit 4); NFC_CNT_PWD_PROT (bit 3) needs PWD_AUTH.
        const access = tag.image[p.cfg1 * 4];
        const on = (access & 0x10) !== 0;
        const pwdProt = (access & 0x08) !== 0;
        if (cmd[1] !== 0x02 || !on || (pwdProt && !this.authed)) return { kind: 'nak' };
        return { kind: 'data', payload: Uint8Array.from([0x00, 0x00, 0x00]) };
      }
      case NTAG_CMD.READ_SIG:
        return { kind: 'data', payload: ntagSignature(tag) };
      default:
        return { kind: 'nak' };
    }
  }
}

/** The simulator backend. Also exposes control methods used by the service. */
export class SimulatorBackend implements ReaderBackend {
  readonly id = 'simulator' as const;
  private enabled = false;
  present = false;
  tag: VirtualTag | null = null;
  private listener: ((e: BackendEvent) => void) | null = null;
  /** D16: the virtual reader poses as a Sony PaSoRi 4.0 (ReaderInfo.rawSession). */
  private rawSessionOn = false;
  /** D16: a session was started over a shared connection: the reader detects no tag (see pasori4Shared). */
  private jammedFlag = false;
  private sessionsOpened = 0;
  private sessionsOpen = 0;
  /** Tests (loseRawSessionFrames): frames the next raw-session exchanges of an opcode lose. */
  private lostRawFrames: { opcode: number; arg: number | undefined; mode: 'command' | 'answer' }[] = [];
  /** Tests (loseStorageFrames): FF B0 / FF D6 the PaSoRi 4.0 look-alike's shared connection answers 6A 82 once (undefined = any page). */
  private lostStorageFrames: (number | undefined)[] = [];
  /**
   * PaSoRi 4.0 look-alike: the FeliCa service code the reader has selected (SELECT
   * FILE), kept across connections like the real reader. It starts on the read-only
   * service, so FF D6 is refused until 0x0009 is selected. Tests may set it to play
   * another app that left a service selected.
   */
  felicaService: number = FELICA_SERVICE_RO;
  /** SELECT FILE frames received (tests: a PaSoRi 3.0-like reader never gets one). */
  felicaSelects = 0;

  async start(listener: (e: BackendEvent) => void): Promise<void> {
    this.listener = listener;
    this.emitReaders();
  }

  async stop(): Promise<void> {
    this.listener = null;
  }

  async refresh(): Promise<void> {
    this.emitReaders();
  }

  readers(): ReaderInfo[] {
    return this.enabled ? [this.readerInfo()] : [];
  }

  async connect(readerName: string, opts?: ConnectOptions): Promise<CardConnection> {
    if (readerName !== VIRTUAL_READER_NAME) throw new OpError('NO_READER', 'not the virtual reader');
    if (opts?.rawSession) {
      if (!this.rawSessionOn) throw new OpError('READ_FAILED', 'no raw session on this reader');
      // Start + Switch Protocol A layer 3: only an NFC-A tag answers the switch.
      if (!this.enabled || !this.present || !this.tag || isFelica(this.tag.kind)) throw new OpError('NO_CARD', 'no NFC-A tag on the virtual reader');
      this.tag.ntagAuthed = false;
      this.sessionsOpened++;
      this.sessionsOpen++;
      return new VirtualSessionConnection(this, this.tag);
    }
    if (!this.enabled || !this.present || !this.tag || this.jammedFlag) throw new OpError('NO_CARD', 'no tag on the virtual reader');
    this.tag.ntagAuthed = false; // a new RF session resets NTAG authentication
    return new VirtualConnection(this, this.tag);
  }

  // --- D16: PaSoRi 4.0 look-alike --------------------------------------------

  /**
   * Make the virtual reader pose as a Sony PaSoRi 4.0 (true) or the default
   * PN532-like reader (false). Tests only. With it on, drive the service with the
   * 'storage' driver mode (the name still resolves to 'acr122' in 'auto').
   */
  setRawSession(on: boolean): void {
    if (this.rawSessionOn === on) return;
    this.rawSessionOn = on;
    this.felicaService = FELICA_SERVICE_RO;
    if (!on) this.unjam();
    this.emitReaders();
  }

  /** The virtual reader poses as a PaSoRi 4.0. */
  get rawSessionReader(): boolean {
    return this.rawSessionOn;
  }

  /** The reader is jammed (a session started over a shared connection). */
  get jammed(): boolean {
    return this.jammedFlag;
  }

  /** The virtual reader is plugged in. */
  get readerConnected(): boolean {
    return this.enabled;
  }

  /** Raw sessions opened so far / open now (tests: which operations opened one). */
  get rawSessionsOpened(): number {
    return this.sessionsOpened;
  }

  get rawSessionsOpen(): number {
    return this.sessionsOpen;
  }

  /**
   * Tests only (review D16-INV-8): the next `count` raw-session exchanges whose
   * NTAG command starts with `opcode` lose a frame on the air and are answered
   * C0 .. 64 01 (no answer) while the tag stays ACTIVE. 'command' = the tag never
   * got the command (nothing happens: a WRITE writes nothing); 'answer' = the tag
   * executed it, the reader heard nothing (a WRITE is written, its ACK is lost).
   * `arg`: only commands whose 2nd byte (the page of a READ / WRITE) is this.
   * Not measured on a real reader - it models the edge of the field.
   */
  loseRawSessionFrames(opcode: number, count: number, mode: 'command' | 'answer', arg?: number): void {
    for (let i = 0; i < count; i++) this.lostRawFrames.push({ opcode, arg, mode });
  }

  /** @internal VirtualSessionConnection: the lost frame (if any) planned for this exchange. */
  takeLostRawFrame(cmd: Uint8Array): 'command' | 'answer' | null {
    const i = this.lostRawFrames.findIndex((f) => f.opcode === cmd[0] && (f.arg === undefined || f.arg === cmd[1]));
    if (i < 0) return null;
    return this.lostRawFrames.splice(i, 1)[0].mode;
  }

  /**
   * Tests only (second review D16, B-4 / B-5): on the PaSoRi 4.0 look-alike
   * (setRawSession), the next `count` FF B0 / FF D6 of an NTAG on a SHARED
   * connection (`block`: only that page) answer 6A 82 although the page is open,
   * and the tag stays IDLE for the rest of that connection - the tag did not
   * answer once (the edge of the field). On the real 4.0 an IDLE tag answers 6A 82
   * (measured 2026-11-22); what a one-off miss returns is NOT measured. A new
   * connection wakes the tag, as after a real refusal. FF D6 writes nothing.
   */
  loseStorageFrames(count: number, block?: number): void {
    for (let i = 0; i < count; i++) this.lostStorageFrames.push(block);
  }

  /** setIdleWake: ms (0 = off) and until when a new connection still finds the tag IDLE. */
  private idleWakeMs = 0;
  private idleUntil = 0;

  /**
   * Tests only (NTAG203 work, 2026-11-22): on the PaSoRi 4.0 look-alike, a tag a refusal
   * left IDLE stays IDLE for a connection opened less than `ms` after the idled one was
   * closed. Measured on the real 4.0 (2026-11-22, CLAUDE.md): a connection opened ~1 ms
   * after the refused one still finds the tag IDLE (FF B0 -> 6A 82); 50 ms and more wakes
   * it. Off (0) by default: the other tests reconnect at once by design.
   */
  setIdleWake(ms: number): void {
    this.idleWakeMs = Math.max(0, ms);
    this.idleUntil = 0;
  }

  /** @internal VirtualConnection: a connection whose tag was IDLE was closed. */
  idledConnectionClosed(): void {
    if (this.idleWakeMs > 0) this.idleUntil = Date.now() + this.idleWakeMs;
  }

  /** @internal VirtualConnection: a connection opened now finds the tag still IDLE (setIdleWake). */
  get stillIdle(): boolean {
    return this.rawSessionOn && this.idleWakeMs > 0 && Date.now() < this.idleUntil;
  }

  /** @internal VirtualConnection: a planned one-off 6A 82 for this FF B0 / FF D6 (loseStorageFrames). */
  takeLostStorageFrame(block: number): boolean {
    const i = this.lostStorageFrames.findIndex((b) => b === undefined || b === block);
    if (i < 0) return false;
    this.lostStorageFrames.splice(i, 1);
    return true;
  }

  /** @internal VirtualConnection: a session was started over the shared connection. */
  jam(): void {
    if (this.jammedFlag) return;
    const hadCard = this.present && !!this.tag;
    this.jammedFlag = true;
    this.emitReaders();
    if (hadCard) this.listener?.({ type: 'card-removed', reader: VIRTUAL_READER_NAME });
  }

  /** @internal VirtualSessionConnection: the session ended (End over the direct connection). */
  rawSessionEnded(): void {
    this.sessionsOpen = Math.max(0, this.sessionsOpen - 1);
    this.unjam();
  }

  private unjam(): void {
    if (!this.jammedFlag) return;
    this.jammedFlag = false;
    this.emitReaders();
    if (this.enabled && this.present && this.tag) {
      this.listener?.({ type: 'card-inserted', reader: VIRTUAL_READER_NAME, atr: storageAtr(this.tag.kind) });
    }
  }

  // --- control (service -> simulator) ---------------------------------------

  get state(): SimulatorState {
    return {
      enabled: this.enabled,
      kind: this.tag?.kind ?? 'NTAG215',
      present: this.present,
      uid: this.tag?.uidHex ?? '',
    };
  }

  setEnabled(enabled: boolean, kind?: TagKind): void {
    // Turning the virtual reader off takes its tag away: say so (card-removed), or
    // the service keeps showing the virtual tag and issue mode waits for a removal
    // that never comes (2026-11-12 UX audit CARD-5).
    const hadCard = !enabled && this.enabled && this.present && !!this.tag && !this.jammedFlag;
    this.enabled = enabled;
    if (enabled) {
      if (!this.tag || (kind && kind !== this.tag.kind)) this.tag = new VirtualTag(kind ?? this.tag?.kind ?? 'NTAG215');
    } else {
      this.present = false;
      this.jammedFlag = false; // unplugging resets a jammed PaSoRi 4.0
    }
    if (hadCard) this.listener?.({ type: 'card-removed', reader: VIRTUAL_READER_NAME });
    this.emitReaders();
    if (enabled && this.present && this.tag && !this.jammedFlag) {
      this.listener?.({ type: 'card-inserted', reader: VIRTUAL_READER_NAME, atr: storageAtr(this.tag.kind) });
    }
  }

  tap(present: boolean): void {
    if (!this.enabled || !this.tag) return;
    if (this.present === present) return;
    this.present = present;
    this.emitReaders();
    if (this.jammedFlag) return; // a jammed reader detects nothing
    if (present) this.listener?.({ type: 'card-inserted', reader: VIRTUAL_READER_NAME, atr: storageAtr(this.tag.kind) });
    else this.listener?.({ type: 'card-removed', reader: VIRTUAL_READER_NAME });
  }

  newTag(kind: TagKind): void {
    const hadCard = this.present && !!this.tag;
    this.enabled = true;
    this.tag = new VirtualTag(kind);
    this.present = true;
    this.emitReaders();
    if (this.jammedFlag) return; // a jammed reader detects nothing
    if (hadCard) this.listener?.({ type: 'card-removed', reader: VIRTUAL_READER_NAME });
    this.listener?.({ type: 'card-inserted', reader: VIRTUAL_READER_NAME, atr: storageAtr(kind) });
  }

  // --- `nfcts --sim-state` (keep the virtual tag across processes) ---------

  /** The virtual tag as a SimTagState (null when there is none). Key A / PWD bytes are stored as the tag holds them. */
  exportTag(): SimTagState | null {
    if (!this.tag) return null;
    return { format: SIM_STATE_FORMAT, version: SIM_STATE_VERSION, kind: this.tag.kind, uid: this.tag.uidHex, data: bytesToHex(this.tag.image) };
  }

  /**
   * Replace the virtual tag with `state` (from exportTag / parseSimState). Presence is
   * unchanged; a tag that is on the reader is reported as taken off and put back.
   */
  loadTag(state: SimTagState): void {
    const hadCard = this.enabled && this.present && !!this.tag && !this.jammedFlag;
    const tag = new VirtualTag(state.kind, hexToBytesStrict(state.uid));
    tag.image.set(hexToBytesStrict(state.data));
    this.tag = tag;
    if (!hadCard) return;
    this.listener?.({ type: 'card-removed', reader: VIRTUAL_READER_NAME });
    this.emitReaders();
    this.listener?.({ type: 'card-inserted', reader: VIRTUAL_READER_NAME, atr: storageAtr(tag.kind) });
  }

  private readerInfo(): ReaderInfo {
    const seen = this.present && !!this.tag && !this.jammedFlag;
    return {
      name: VIRTUAL_READER_NAME,
      likelyContactless: true,
      cardPresent: seen,
      inUse: false,
      atr: seen && this.tag ? bytesToHex(storageAtr(this.tag.kind)) : null,
      virtual: true,
      ...(this.rawSessionOn ? { rawSession: true } : {}),
    };
  }

  private emitReaders(): void {
    this.listener?.({ type: 'readers', readers: this.readers() });
  }
}

export function createSimulatorBackend(): SimulatorBackend {
  return new SimulatorBackend();
}

// ---------------------------------------------------------------------------
// `nfcts --sim-state <file>`: the virtual tag (kind, UID, memory) kept across
// processes, so a caller's CI can "write, then read in another call" without a
// reader (design-cli §2.1). Added 2026-11-22 for the command (agent cli-commands).
// ---------------------------------------------------------------------------

export const SIM_STATE_FORMAT = 'nfc-tag-studio/sim-state' as const;
export const SIM_STATE_VERSION = 1 as const;

export interface SimTagState {
  format: typeof SIM_STATE_FORMAT;
  version: typeof SIM_STATE_VERSION;
  kind: TagKind;
  /** Uppercase hex, specFor(kind).uidBytes bytes. */
  uid: string;
  /** Uppercase hex of the whole memory (unitCount * unitSize bytes). */
  data: string;
}

function hexToBytesStrict(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(hex)) throw new OpError('INVALID_INPUT', 'not hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function serializeSimState(s: SimTagState): string {
  return `${JSON.stringify({ format: s.format, version: s.version, kind: s.kind, uid: s.uid, data: s.data }, null, 2)}\n`;
}

/** A sim-state file's text -> the state, or why not (never throws). */
export function parseSimState(text: string): { ok: true; state: SimTagState } | { ok: false; error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { ok: false, error: 'not JSON' };
  }
  if (typeof v !== 'object' || v === null) return { ok: false, error: 'not an object' };
  const o = v as Record<string, unknown>;
  if (o.format !== SIM_STATE_FORMAT) return { ok: false, error: 'format' };
  if (o.version !== SIM_STATE_VERSION) return { ok: false, error: 'version' };
  if (typeof o.kind !== 'string' || !(o.kind in TAG_SPECS_FOR_STATE)) return { ok: false, error: 'kind' };
  const kind = o.kind as TagKind;
  const spec = specFor(kind);
  if (typeof o.uid !== 'string' || !/^[0-9A-Fa-f]+$/.test(o.uid) || o.uid.length !== spec.uidBytes * 2) return { ok: false, error: 'uid' };
  if (typeof o.data !== 'string' || !/^[0-9A-Fa-f]+$/.test(o.data) || o.data.length !== spec.unitCount * spec.unitSize * 2) return { ok: false, error: 'data' };
  return { ok: true, state: { format: SIM_STATE_FORMAT, version: SIM_STATE_VERSION, kind, uid: o.uid.toUpperCase(), data: o.data.toUpperCase() } };
}

const TAG_SPECS_FOR_STATE: Record<TagKind, true> = {
  NTAG213: true,
  NTAG215: true,
  NTAG216: true,
  NTAG203: true,
  MIFARE_CLASSIC_1K: true,
  MIFARE_CLASSIC_4K: true,
  FELICA_LITE_S: true,
};
