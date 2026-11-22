// NFC Forum Type 2 (NTAG21x, NTAG203) read / write. Owner: agent "main-nfc".
//
// Reading: GET_VERSION identifies the model; pages are read 4 at a time with the
// native READ (raw drivers, or a raw session - D16) or FF B0 read-binary (storage
// driver). Pages that a password protects and that we cannot authenticate are
// left zero-filled and marked 'denied'. A tag that leaves the reader mid-read
// rejects the whole read with CARD_REMOVED (2026-11-12 UX audit CARD-4: a
// half-read image must never be returned as a success). The NFC counter and the
// originality signature are display-only extras (raw commands only).
//
// D16 (2026-11-22, Sony PaSoRi 4.0 raw session): the same code runs; ReaderIo
// re-selects the tag after each NAK (a NAKing NTAG goes IDLE and answers nothing
// until it is selected again) and re-sends a PWD_AUTH that already succeeded, so
// the reads after a refused page / a refused READ_CNT keep going. Review D16: it
// also re-sends a failed READ once and checks after each re-selection that the
// same tag (UID) answers. The service can see whether the password was taken
// (NtagOpOptions.onAuthResult) and spare a tag a password it already refused
// (skipAuth); it tells ReaderIo the model (setNtagKind).
// Second review D16: the tag gone (link lost) is never swallowed here - not by
// GET_VERSION nor by the extras (in a session it may mean another tag answered);
// and the pages a READ wrapped to page 0 at AUTH0 are 'denied' (hideAuth0Wrap).
//
// Writing: one 4-byte page per native WRITE / FF D6 update-binary, strictly in
// the order the caller planned (UnitWrite[]). Policy (forbidden / protected /
// invalid access bits) is enforced by the service before we are called. A tag
// that leaves mid-write stops the loop (`aborted`, `notAttempted`).
//
// NTAG203 (2026-11-22, the older NFC Forum Type 2 tag - isType2, not isNtag): the
// same page reads and writes, 42 pages. It has no AUTH0 (no hideAuth0Wrap), no
// password (a password for it is refused before any PWD_AUTH: ntag203PasswordRefusal)
// and no GET_VERSION / READ_CNT / READ_SIG (none is sent to it: its extras stay null).
// Its CC (E1 10 12 00) and ATR are the same as an NTAG213's: probeNtag203 tells them
// apart by the read from page 40, which wraps to pages 0-1 on an NTAG203.

import type { TagKind } from '@shared/tags';
import { isNtag203, isType2, NTAG203_COUNTER_PAGE, NTAG203_DYN_LOCK_PAGE, specFor } from '@shared/tags';
import type { NtagExtras, UnitStatus, UnitWrite } from '@shared/types';
import { bytesEqual, bytesToHex, hexToBytes } from '@shared/hex';
import { OpError } from '../errors';
import { isSuccessSw, NTAG_ACK, ntagGetVersion, ntagPwdAuth, ntagRead, ntagReadCnt, ntagReadSig, ntagWrite, swMeansDenied } from './apdu';
import type { ReaderIo } from './driver';
import { isLinkLost, PresenceGuard, readChunk, runUnitWrites, type UnitWriteOutcome } from './unit-ops';

export type { UnitWriteOutcome } from './unit-ops';

export interface NtagReadResult {
  data: Uint8Array;
  unitStatus: UnitStatus[];
  extras: NtagExtras;
}

/**
 * GET_VERSION (8 bytes) or null when unavailable (storage driver or no answer).
 * The tag gone (CARD_REMOVED and the other link-lost codes) is thrown, never
 * null: in a raw session that is also "another tag answered the re-selection",
 * and swallowing it let the identification go on with that other tag (second
 * review D16 B-1).
 */
export async function ntagGetVersionBytes(io: ReaderIo): Promise<Uint8Array | null> {
  if (!io.rawCommands) return null;
  try {
    const v = await io.raw(ntagGetVersion());
    return v.length >= 8 ? v.slice(0, 8) : null;
  } catch (e) {
    if (isLinkLost(e)) throw e;
    return null;
  }
}

/**
 * PWD_AUTH exactly once per operation - never retried here or in readChunk: an
 * NTAG with AUTHLIM set locks its protected area for good after a few wrong
 * passwords. (In a raw session ReaderIo re-sends it after a re-selection only
 * when it already succeeded on that connection, D16.)
 * opts.skipAuth: send none (the service saw this password refused by this tag);
 * opts.onAuthResult: told what became of the one that was sent.
 */
async function ntagPwdAuthenticate(io: ReaderIo, opts: NtagOpOptions): Promise<void> {
  const password = opts.password;
  if (!password) return;
  // A storage reader without a raw session (PaSoRi 3.0) cannot send PWD_AUTH.
  // Never skip the password silently: the operator would be told the pages "need
  // a password" although they gave it (2026-11-12 review R-UX-1, D11). The
  // service refuses earlier; this is the backstop for any other caller.
  if (!io.rawCommands) throw new OpError('READER_NO_AUTH', 'storage driver: no PWD_AUTH');
  // D16-RAW-1 / INV-3: a password this tag already refused is not tried again (AUTHLIM).
  if (opts.skipAuth) return;
  let pwd: Uint8Array;
  try {
    pwd = hexToBytes(password);
  } catch {
    return; // unparseable: nothing sent, protected pages stay 'denied'
  }
  if (pwd.length !== 4) return;
  let result: 'ok' | 'rejected';
  try {
    const pack = await io.raw(ntagPwdAuth(pwd));
    result = pack.length >= 2 ? 'ok' : 'rejected';
  } catch (e) {
    if (isLinkLost(e)) throw e;
    // Wrong password (NAK / no answer), or an answer that did not arrive: the
    // protected pages stay 'denied'. Counted as refused - the safe side for
    // AUTHLIM. (A raw session has re-selected the tag already, so the reads that
    // follow answer.)
    result = 'rejected';
  }
  opts.onAuthResult?.(result);
}

/** Read one page (4 bytes). Uses native READ (returns 4 pages) or FF B0. */
export async function readNtagPage(io: ReaderIo, page: number): Promise<Uint8Array> {
  const chunk = io.rawCommands ? await io.raw(ntagRead(page)) : await io.readBinary(page, 16);
  if (chunk.length < 4) throw new OpError('ACCESS_DENIED', `page ${page}`);
  return chunk.subarray(0, 4);
}

/**
 * The presence check of R-MAIN-3 for NTAG: re-read `page` (one this tag already
 * answered, e.g. the CC page the identification read). Storage readers only -
 * on a raw driver a refusal is the tag's own NAK (it answered, so it is there),
 * and a probe after a NAK would hit a tag that went back to IDLE.
 */
function ntagGuard(io: ReaderIo, probePage: number | null | undefined): PresenceGuard {
  // Sony PaSoRi 4.0 (storage): a refusal leaves the tag IDLE, so the probe would
  // fail although the tag is there (2026-11-22) - take refusals at face value.
  if (io.rawCommands || io.refusalIdlesTag || probePage === null || probePage === undefined) return new PresenceGuard(null);
  return new PresenceGuard(async () => {
    const { data, sw } = await io.readBinarySw(probePage, 16);
    return isSuccessSw(sw) && data.length >= 4;
  });
}

export interface NtagOpOptions {
  password?: string;
  /**
   * A page this tag is known to answer (storage readers: the CC page 3 when the
   * identification read it). Enables the "did the tag leave?" check on refusals.
   * null / undefined = no check.
   */
  probePage?: number | null;
  /**
   * D16-RAW-1 / INV-3: the service knows this tag (UID) already refused this
   * password: send no PWD_AUTH. The protected pages are then refused like any
   * page without the password (read: 'denied'; write: ACCESS_DENIED).
   */
  skipAuth?: boolean;
  /**
   * What became of the PWD_AUTH this operation sent: 'ok' (the tag answered with
   * its PACK) or 'rejected' (no PACK: a wrong password, or an answer that was lost
   * - counted as refused, the safe side for AUTHLIM). Not called when none was
   * sent (no password, skipAuth, not 4 bytes of hex) or when the tag left.
   */
  onAuthResult?: (result: 'ok' | 'rejected') => void;
}

/**
 * The refusal of a password for an NTAG203 (no PWD_AUTH, no protection to open):
 * thrown before anything is sent to the tag with it. The code is INVALID_INPUT
 * for now - the contract (ErrorCode) has no "this tag kind has no password" code
 * yet; the detail says what happened (no password, no key in it - I4).
 */
export function ntag203PasswordRefusal(): OpError {
  return new OpError('INVALID_INPUT', 'NTAG203 has no password: nothing was sent with it');
}

/** No GET_VERSION / NFC counter / signature (NTAG203, or a storage reader). */
const NO_EXTRAS: NtagExtras = { version: null, counter: null, signature: null };

/**
 * Read the whole image of an NFC Forum Type 2 tag (NTAG21x or NTAG203). An NTAG203
 * reads 42 pages (the last group of 4 ends at page 41; what the READ returns after it
 * - pages 0-1 again - is cut off like the wrap at the end of every NTAG), gets no
 * PWD_AUTH (a password for it is refused) and no extras.
 */
export async function readNtag(io: ReaderIo, kind: TagKind, opts: NtagOpOptions): Promise<NtagReadResult> {
  if (!isType2(kind)) throw new OpError('INTERNAL', 'readNtag called for a kind that is not NFC Forum Type 2');
  const spec = specFor(kind);
  const pages = spec.unitCount;
  const data = new Uint8Array(pages * 4);
  const unitStatus: UnitStatus[] = new Array(pages).fill('unread');
  const guard = ntagGuard(io, opts.probePage);

  // NTAG203: no PWD_AUTH ever (the service refuses earlier; this is the backstop).
  if (isNtag203(kind) && opts.password) throw ntag203PasswordRefusal();
  await ntagPwdAuthenticate(io, opts);

  for (let page = 0; page < pages; page += 4) {
    const count = Math.min(4, pages - page);
    // Throws CARD_REMOVED (whole read fails) when the tag left the reader.
    const r = await readChunk(io, async () => {
      const chunk = io.rawCommands ? await io.raw(ntagRead(page)) : await io.readBinary(page, 16);
      if (chunk.length < count * 4) throw new OpError('ACCESS_DENIED', `page ${page}`);
      return chunk;
    });
    if (r.status === 'ok') data.set(r.data.subarray(0, count * 4), page * 4);
    for (let q = 0; q < count; q++) unitStatus[page + q] = r.status;
    // A refused chunk on a storage reader: protected, or the tag just left? (R-MAIN-3)
    if (r.status !== 'ok') await guard.refused();
  }
  await guard.finish();
  if (isNtag203(kind)) return { data, unitStatus, extras: { ...NO_EXTRAS } };
  // Pages that are really pages 0-2 again (a READ that crossed AUTH0) are not this tag's pages.
  hideAuth0Wrap(data, unitStatus);

  const extras = await readNtagExtras(io);
  return { data, unitStatus, extras };
}

/**
 * NTAG203 or NTAG213? Both have the CC E1 10 12 00 and the same storage ATR
 * (measured 2026-11-22 on a real NTAG203 + Sony PaSoRi 4.0), so the identification
 * asks once more: the 16 bytes from page 40 (FF B0 00 28 10 / READ 28).
 *  - An NTAG203 has 42 pages: the read returns pages 40, 41 and then WRAPS to pages
 *    0, 1 (the UID with its check byte BCC0) - measured: FF B0 00 28 10 and READ 28
 *    both -> 40 41 + 0 1, 90 00.
 *  - An NTAG213 has 45: pages 40-43 (dynamic lock, CFG0, CFG1, PWD read as 00).
 *    With PROT = 1 and AUTH0 <= 0x28 the read is refused (NTAG203 never refuses a
 *    read): NTAG213. With PROT = 1 and AUTH0 = 0x2A the READ wraps after page 41
 *    exactly like an NTAG203's (pages 40, 41 + 0, 1); then page 41 is its CFG0,
 *    whose byte 3 (AUTH0) is 0x2A - the NTAG203's counter page has nothing in byte 3
 *    (00 on the real tag) - so a wrap with 0x2A there is an NTAG213.
 * Returns 'unknown' when the read could not decide (no answer that says either -
 * a transport error, another status word, fewer than 16 bytes): the identification
 * then retries rather than guess between the two. The tag gone is thrown.
 * `uid` = the 7-byte UID (FF CA); another length cannot be compared: NTAG213 (the
 * old behaviour).
 * NOTE: on a Sony PaSoRi 4.0 storage transport a refused read leaves the tag IDLE
 * for the rest of the connection (io.refusalIdled): the caller reopens before going on.
 */
export async function probeNtag203(io: ReaderIo, uid: Uint8Array): Promise<'NTAG203' | 'NTAG213' | 'unknown'> {
  if (uid.length !== 7) return 'NTAG213';
  let data: Uint8Array;
  let sw: { sw1: number; sw2: number };
  try {
    ({ data, sw } = await io.readBinarySw(NTAG203_DYN_LOCK_PAGE, 16));
  } catch (e) {
    if (isLinkLost(e)) throw e;
    return 'unknown';
  }
  if (swMeansDenied(sw)) return 'NTAG213';
  if (!isSuccessSw(sw) || data.length < 16) return 'unknown';
  const bcc0 = 0x88 ^ uid[0] ^ uid[1] ^ uid[2];
  const header = [uid[0], uid[1], uid[2], bcc0, uid[3], uid[4], uid[5], uid[6]];
  if (!header.every((b, i) => data[8 + i] === b)) return 'NTAG213';
  // Pages 40, 41 + 0, 1: an NTAG203 - unless "page 41" is an NTAG213's CFG0 with AUTH0 = 0x2A.
  return data[(NTAG203_COUNTER_PAGE - NTAG203_DYN_LOCK_PAGE) * 4 + 3] === 0x2a ? 'NTAG213' : 'NTAG203';
}

/**
 * Measured 2026-11-22 (Sony PaSoRi 4.0 raw session + NTAG213, AUTH0 = 0x10,
 * PROT = 1, no PWD_AUTH): a READ that crosses AUTH0 is NOT refused. From AUTH0 on
 * it answers the pages from page 0 again - READ 0D = pages 0D 0E 0F + page 0, READ
 * 0E = 0E 0F + pages 0 1 - the way a READ wraps at the end of the memory (AUTH0
 * acts as the end); a READ that starts at AUTH0 or later is a NAK. So when AUTH0 is
 * not a multiple of 4, the last 'ok' chunk before the first 'denied' one ends
 * with 1-3 pages that are really pages 0-2 (the UID), and they went into the image
 * as 'ok'. Any reader and driver (a storage FF B0 is a READ inside the reader: the
 * same answer is expected there, not measured).
 *
 * Those k pages (k = 1-3) are marked 'denied' and zero-filled when they equal pages
 * 0..k-1 of the image as read. The LARGEST matching k wins: with AUTH0 = 1 the
 * first chunk is page 0 four times, so every k matches and only k = 3 is right
 * (AUTH0 = 2: 0 1 0 1 -> k = 2; AUTH0 = 3: 0 1 2 0 -> k = 1). A chance match denies
 * readable pages - the safe side (they are shown as needing the password, never
 * as data that is not on the tag). No 'denied' chunk (read to the end, or the
 * password was taken): nothing to do - the wrap at the end of the memory is cut
 * off by the read loop already.
 */
export function hideAuth0Wrap(data: Uint8Array, unitStatus: UnitStatus[]): void {
  const firstDenied = unitStatus.indexOf('denied');
  // The chunks of readNtag start at multiples of 4; the one before must have been read.
  if (firstDenied < 4 || firstDenied % 4 !== 0) return;
  for (let q = firstDenied - 4; q < firstDenied; q++) if (unitStatus[q] !== 'ok') return;
  for (let k = 3; k >= 1; k--) {
    const from = (firstDenied - k) * 4;
    if (!bytesEqual(data.subarray(from, firstDenied * 4), data.subarray(0, k * 4))) continue;
    for (let q = firstDenied - k; q < firstDenied; q++) unitStatus[q] = 'denied';
    data.fill(0, from, firstDenied * 4);
    return;
  }
}

/**
 * GET_VERSION, READ_CNT (counter 2) and READ_SIG when raw commands work. A tag
 * with the NFC counter off NAKs READ_CNT (measured 2026-11-22 on a factory
 * NTAG213 through a PaSoRi 4.0 session: C0 .. 63 00, then the tag is IDLE) - the
 * counter is then null, and in a raw session ReaderIo has re-selected the tag so
 * READ_SIG still answers. The tag gone (link lost - in a session also "another tag
 * answered the re-selection") fails the whole read instead: another tag's
 * signature / counter never lands in this tag's image (second review D16 B-1).
 */
async function readNtagExtras(io: ReaderIo): Promise<NtagExtras> {
  let version: string | null = null;
  let counter: number | null = null;
  let signature: string | null = null;
  if (io.rawCommands) {
    const v = await ntagGetVersionBytes(io);
    if (v) version = bytesToHex(v);
    try {
      const c = await io.raw(ntagReadCnt(0x02));
      if (c.length >= 3) counter = c[0] | (c[1] << 8) | (c[2] << 16); // 3-byte little-endian
    } catch (e) {
      if (isLinkLost(e)) throw e;
      counter = null;
    }
    try {
      const s = await io.raw(ntagReadSig());
      if (s.length >= 32) signature = bytesToHex(s.subarray(0, 32));
    } catch (e) {
      if (isLinkLost(e)) throw e;
      signature = null;
    }
  }
  return { version, counter, signature };
}

/**
 * Write pages in order. Uses FAST_READ nowhere; each page is one WRITE/FF D6.
 * Returns which units were written and which failed (never throws for a single
 * failed page - the service aggregates the result). When the tag leaves the
 * reader the loop stops: `aborted` is set and the untried pages are listed.
 */
export async function writeNtagPages(io: ReaderIo, writes: UnitWrite[], opts: NtagOpOptions): Promise<UnitWriteOutcome> {
  try {
    await ntagPwdAuthenticate(io, opts);
  } catch (e) {
    // The tag left before the first page: nothing was written.
    if (isLinkLost(e)) return { written: [], failed: [], aborted: e.code, notAttempted: writes.map((w) => w.unit) };
    throw e;
  }

  return runUnitWrites(
    writes,
    async (w) => {
      if (w.data.length !== 4) throw new OpError('WRITE_FAILED', `page ${w.unit} needs 4 bytes`);
      if (io.rawCommands) {
        const ack = await io.raw(ntagWrite(w.unit, w.data));
        if (!(ack.length >= 1 && ack[0] === NTAG_ACK)) throw new OpError('WRITE_FAILED', `page ${w.unit}`);
      } else {
        await io.updateBinary(w.unit, w.data);
      }
    },
    undefined,
    ntagGuard(io, opts.probePage),
  );
}
