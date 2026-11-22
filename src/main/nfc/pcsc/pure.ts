// Pure, hardware-independent helpers for the PC/SC backend.
//
// Everything here is deterministic and free of `koffi`, Electron, native memory
// and DOM, so the unit tests exercise it without a reader. The parts that must
// touch winscard.dll / libpcsclite / PCSC.framework live in ./winscard.ts and
// are verified by the integrator on real hardware.
//
// Design invariant reminder (I1/I2): the backend only transmits APDUs; it never
// has a notion of writing a UID or of magic-card backdoors. It is a dumb pipe.

import type { ReaderInfo } from '@shared/types';
import type { ErrorCode } from '@shared/types';
import { bytesToHex } from '@shared/hex';
import { isLikelyContactlessReader } from '@shared/reader';
import { OpError } from '../../errors';

// ---------------------------------------------------------------------------
// PC/SC constants (shared by the Windows "W" API and pcsclite)
// ---------------------------------------------------------------------------

export const SCARD_SCOPE_SYSTEM = 2;

export const SCARD_SHARE_SHARED = 2;
export const SCARD_SHARE_EXCLUSIVE = 1;
export const SCARD_SHARE_DIRECT = 3;

/** No protocol (SCARD_SHARE_DIRECT handles: the reader itself, for SCardControl). */
export const SCARD_PROTOCOL_UNDEFINED = 0;
export const SCARD_PROTOCOL_T0 = 1;
export const SCARD_PROTOCOL_T1 = 2;
export const SCARD_PROTOCOL_T0_OR_T1 = SCARD_PROTOCOL_T0 | SCARD_PROTOCOL_T1; // 3

export const SCARD_LEAVE_CARD = 0;

/** dwCurrentState / dwEventState bit flags (SCARD_STATE_*). */
export const SCARD_STATE_UNAWARE = 0x0000;
export const SCARD_STATE_IGNORE = 0x0001;
export const SCARD_STATE_CHANGED = 0x0002;
export const SCARD_STATE_UNKNOWN = 0x0004;
export const SCARD_STATE_UNAVAILABLE = 0x0008;
export const SCARD_STATE_EMPTY = 0x0010;
export const SCARD_STATE_PRESENT = 0x0020;
export const SCARD_STATE_ATRMATCH = 0x0040;
export const SCARD_STATE_EXCLUSIVE = 0x0080;
export const SCARD_STATE_INUSE = 0x0100;
export const SCARD_STATE_MUTE = 0x0200;
export const SCARD_STATE_UNPOWERED = 0x0400;

/** Max ATR length in a SCARD_READERSTATE (rgbAtr[36]). */
export const MAX_ATR_SIZE = 36;

/**
 * The pseudo-reader that reports reader add / remove through
 * SCardGetStatusChange. Backslashes are literal: \\?PnP?\Notification.
 */
export const PNP_NOTIFICATION = '\\\\?PnP?\\Notification';

// ---------------------------------------------------------------------------
// PC/SC return codes (SCARD_* HRESULT-style LONGs, as unsigned 32-bit)
// ---------------------------------------------------------------------------

export const SCARD_S_SUCCESS = 0x00000000;
export const SCARD_F_INTERNAL_ERROR = 0x80100001;
export const SCARD_E_CANCELLED = 0x80100002;
export const SCARD_E_INVALID_HANDLE = 0x80100003;
export const SCARD_E_INVALID_PARAMETER = 0x80100004;
export const SCARD_E_NO_MEMORY = 0x80100006;
export const SCARD_E_INSUFFICIENT_BUFFER = 0x80100008;
export const SCARD_E_UNKNOWN_READER = 0x80100009;
export const SCARD_E_TIMEOUT = 0x8010000a;
export const SCARD_E_SHARING_VIOLATION = 0x8010000b;
export const SCARD_E_NO_SMARTCARD = 0x8010000c;
export const SCARD_E_UNKNOWN_CARD = 0x8010000d;
export const SCARD_E_PROTO_MISMATCH = 0x8010000f;
export const SCARD_E_NOT_READY = 0x80100010;
export const SCARD_E_INVALID_VALUE = 0x80100011;
export const SCARD_E_SYSTEM_CANCELLED = 0x80100012;
export const SCARD_F_COMM_ERROR = 0x80100013;
export const SCARD_F_UNKNOWN_ERROR = 0x80100014;
export const SCARD_E_NOT_TRANSACTED = 0x80100016;
export const SCARD_E_READER_UNAVAILABLE = 0x80100017;
export const SCARD_E_NO_SERVICE = 0x8010001d;
/** Windows value (winerror.h; pcsc-lite uses 0x8010001F). Only our own control() stub returns it. */
export const SCARD_E_UNSUPPORTED_FEATURE = 0x80100022;
export const SCARD_E_SERVICE_STOPPED = 0x8010001e;
export const SCARD_E_CARD_UNSUPPORTED = 0x8010001c;
export const SCARD_E_NO_READERS_AVAILABLE = 0x8010002e;
export const SCARD_E_COMM_DATA_LOST = 0x8010002f;
export const SCARD_W_UNSUPPORTED_CARD = 0x80100065;
export const SCARD_W_UNRESPONSIVE_CARD = 0x80100066;
export const SCARD_W_UNPOWERED_CARD = 0x80100067;
export const SCARD_W_RESET_CARD = 0x80100068;
export const SCARD_W_REMOVED_CARD = 0x80100069;

/** Normalise a koffi `long` return (signed 32-bit or 64-bit bigint) to u32. */
export function normalizeRv(rv: number | bigint): number {
  return Number(rv) >>> 0;
}

export function isOk(rv: number | bigint): boolean {
  return normalizeRv(rv) === SCARD_S_SUCCESS;
}

/** The PC/SC service itself is down / missing (not just "no readers"). */
export function isServiceUnavailableRv(rv: number | bigint): boolean {
  const c = normalizeRv(rv);
  return c === SCARD_E_NO_SERVICE || c === SCARD_E_SERVICE_STOPPED;
}

/**
 * The service is down only because no reader is connected. Windows 8+ starts
 * the Smart Card service (SCardSvr) when a reader is plugged in and stops it
 * after the last one is removed, so SCARD_E_NO_SERVICE / SERVICE_STOPPED is the
 * normal "no reader" state there - telling the operator "the service is stopped"
 * sends them to services.msc when they only need to plug the reader in
 * (2026-11-12 UX audit CARD-8). On Linux / macOS (pcscd) it does mean the
 * daemon is missing.
 */
export function serviceDownMeansNoReaders(rv: number | bigint, platform: string): boolean {
  return platform === 'win32' && isServiceUnavailableRv(rv);
}

/** No reader is connected (distinct from "no card on a reader"). */
export function isNoReadersRv(rv: number | bigint): boolean {
  const c = normalizeRv(rv);
  return c === SCARD_E_NO_READERS_AVAILABLE;
}

/** The card left the field / was reset mid-operation. */
export function isRemovedCardRv(rv: number | bigint): boolean {
  const c = normalizeRv(rv);
  return c === SCARD_W_REMOVED_CARD || c === SCARD_W_RESET_CARD || c === SCARD_W_UNPOWERED_CARD;
}

/** Human-readable name of a return code (for diagnostics; never secrets). */
export function rvName(rv: number | bigint): string {
  const c = normalizeRv(rv);
  return RV_NAMES[c] ?? `0x${c.toString(16).toUpperCase().padStart(8, '0')}`;
}

const RV_NAMES: Record<number, string> = {
  [SCARD_S_SUCCESS]: 'SCARD_S_SUCCESS',
  [SCARD_F_INTERNAL_ERROR]: 'SCARD_F_INTERNAL_ERROR',
  [SCARD_E_CANCELLED]: 'SCARD_E_CANCELLED',
  [SCARD_E_INVALID_HANDLE]: 'SCARD_E_INVALID_HANDLE',
  [SCARD_E_INVALID_PARAMETER]: 'SCARD_E_INVALID_PARAMETER',
  [SCARD_E_NO_MEMORY]: 'SCARD_E_NO_MEMORY',
  [SCARD_E_INSUFFICIENT_BUFFER]: 'SCARD_E_INSUFFICIENT_BUFFER',
  [SCARD_E_UNKNOWN_READER]: 'SCARD_E_UNKNOWN_READER',
  [SCARD_E_TIMEOUT]: 'SCARD_E_TIMEOUT',
  [SCARD_E_SHARING_VIOLATION]: 'SCARD_E_SHARING_VIOLATION',
  [SCARD_E_NO_SMARTCARD]: 'SCARD_E_NO_SMARTCARD',
  [SCARD_E_UNKNOWN_CARD]: 'SCARD_E_UNKNOWN_CARD',
  [SCARD_E_PROTO_MISMATCH]: 'SCARD_E_PROTO_MISMATCH',
  [SCARD_E_NOT_READY]: 'SCARD_E_NOT_READY',
  [SCARD_E_INVALID_VALUE]: 'SCARD_E_INVALID_VALUE',
  [SCARD_E_SYSTEM_CANCELLED]: 'SCARD_E_SYSTEM_CANCELLED',
  [SCARD_F_COMM_ERROR]: 'SCARD_F_COMM_ERROR',
  [SCARD_F_UNKNOWN_ERROR]: 'SCARD_F_UNKNOWN_ERROR',
  [SCARD_E_NOT_TRANSACTED]: 'SCARD_E_NOT_TRANSACTED',
  [SCARD_E_READER_UNAVAILABLE]: 'SCARD_E_READER_UNAVAILABLE',
  [SCARD_E_CARD_UNSUPPORTED]: 'SCARD_E_CARD_UNSUPPORTED',
  [SCARD_E_NO_SERVICE]: 'SCARD_E_NO_SERVICE',
  [SCARD_E_UNSUPPORTED_FEATURE]: 'SCARD_E_UNSUPPORTED_FEATURE',
  [SCARD_E_SERVICE_STOPPED]: 'SCARD_E_SERVICE_STOPPED',
  [SCARD_E_NO_READERS_AVAILABLE]: 'SCARD_E_NO_READERS_AVAILABLE',
  [SCARD_E_COMM_DATA_LOST]: 'SCARD_E_COMM_DATA_LOST',
  [SCARD_W_UNSUPPORTED_CARD]: 'SCARD_W_UNSUPPORTED_CARD',
  [SCARD_W_UNRESPONSIVE_CARD]: 'SCARD_W_UNRESPONSIVE_CARD',
  [SCARD_W_UNPOWERED_CARD]: 'SCARD_W_UNPOWERED_CARD',
  [SCARD_W_RESET_CARD]: 'SCARD_W_RESET_CARD',
  [SCARD_W_REMOVED_CARD]: 'SCARD_W_REMOVED_CARD',
};

/**
 * Map a PC/SC return code to an app ErrorCode (secrets never involved).
 * 2026-11-12 UX audit FIRST-10 / CARD-11: the code decides what the operator is
 * told to do, so
 *  - SHARING_VIOLATION = another application holds the reader -> READER_IN_USE
 *    ("close the other app"), not BUSY ("wait for this app's own operation");
 *  - UNRESPONSIVE_CARD = the tag does not answer (badly placed) -> CARD_UNRESPONSIVE
 *    ("re-place it"), not UNSUPPORTED_TAG (which made people throw good tags away).
 */
export function pcscErrorCode(rv: number | bigint): ErrorCode {
  const c = normalizeRv(rv);
  switch (c) {
    case SCARD_E_NO_SERVICE:
    case SCARD_E_SERVICE_STOPPED:
      return 'NO_SERVICE';
    case SCARD_E_NO_READERS_AVAILABLE:
    case SCARD_E_READER_UNAVAILABLE:
    case SCARD_E_UNKNOWN_READER:
      return 'NO_READER';
    case SCARD_E_NO_SMARTCARD:
    case SCARD_E_NOT_READY:
      return 'NO_CARD';
    case SCARD_W_REMOVED_CARD:
    case SCARD_W_RESET_CARD:
    case SCARD_W_UNPOWERED_CARD:
      return 'CARD_REMOVED';
    case SCARD_E_SHARING_VIOLATION:
      return 'READER_IN_USE';
    case SCARD_W_UNRESPONSIVE_CARD:
      return 'CARD_UNRESPONSIVE';
    case SCARD_E_CARD_UNSUPPORTED:
    case SCARD_W_UNSUPPORTED_CARD:
    case SCARD_E_UNKNOWN_CARD:
    case SCARD_E_PROTO_MISMATCH:
      return 'UNSUPPORTED_TAG';
    case SCARD_E_CANCELLED:
    case SCARD_E_SYSTEM_CANCELLED:
      return 'CANCELLED';
    case SCARD_E_TIMEOUT:
    case SCARD_F_COMM_ERROR:
    case SCARD_E_COMM_DATA_LOST:
    case SCARD_E_NOT_TRANSACTED:
      return 'READ_FAILED';
    case SCARD_E_INVALID_HANDLE:
    case SCARD_E_INVALID_PARAMETER:
    case SCARD_E_INVALID_VALUE:
    case SCARD_E_NO_MEMORY:
    case SCARD_F_INTERNAL_ERROR:
    case SCARD_F_UNKNOWN_ERROR:
      return 'INTERNAL';
    default:
      return 'INTERNAL';
  }
}

/** Build an OpError for a failed PC/SC call. `detail` carries only the code name. */
export function opErrorForPcsc(rv: number | bigint): OpError {
  return new OpError(pcscErrorCode(rv), rvName(rv));
}

// ---------------------------------------------------------------------------
// Reader-list (multi-string) parsing
// ---------------------------------------------------------------------------

/**
 * Parse a PC/SC multi-string of reader names. SCardListReadersW returns a
 * sequence of NUL-terminated UTF-16 strings ending in an extra NUL
 * ("R1\0R2\0\0"). `wchars` is the raw WCHAR buffer; `count` (optional) is the
 * valid wide-char length reported by pcchReaders. Empty names are dropped.
 */
export function parseReaderNamesW(wchars: Uint16Array | number[], count?: number): string[] {
  const n = count == null ? wchars.length : Math.min(count, wchars.length);
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < n; i++) {
    const code = wchars[i];
    if (code === 0) {
      if (cur.length > 0) {
        out.push(cur);
        cur = '';
      } else {
        // Double NUL -> end of list.
        break;
      }
    } else {
      cur += String.fromCharCode(code);
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * Parse a PC/SC multi-string of reader names from a single-byte (ANSI / UTF-8)
 * buffer, as libpcsclite's SCardListReaders returns on Linux / macOS.
 */
export function parseReaderNamesA(bytes: Uint8Array | number[], count?: number): string[] {
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  const n = count == null ? arr.length : Math.min(count, arr.length);
  const out: string[] = [];
  let start = 0;
  let i = 0;
  for (; i < n; i++) {
    if (arr[i] === 0) {
      if (i > start) {
        out.push(utf8Slice(arr, start, i));
      } else {
        break; // double NUL
      }
      start = i + 1;
    }
  }
  if (i > start && start < n) out.push(utf8Slice(arr, start, Math.min(i, n)));
  return out;
}

function utf8Slice(bytes: Uint8Array, start: number, end: number): string {
  const sub = bytes.subarray(start, end);
  if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(sub);
  let s = '';
  for (const b of sub) s += String.fromCharCode(b);
  return s;
}

// ---------------------------------------------------------------------------
// ATR + status -> ReaderInfo
// ---------------------------------------------------------------------------

/** Slice the valid ATR bytes out of a fixed 36-byte rgbAtr buffer. */
export function extractAtr(rgbAtr: Uint8Array | number[], cbAtr: number): Uint8Array {
  const arr = rgbAtr instanceof Uint8Array ? rgbAtr : Uint8Array.from(rgbAtr);
  const len = Math.max(0, Math.min(cbAtr, arr.length, MAX_ATR_SIZE));
  return arr.slice(0, len);
}

/** A card is present on the reader, per dwEventState. */
export function isPresent(eventState: number): boolean {
  return (eventState & SCARD_STATE_PRESENT) !== 0;
}

/** Another process holds the reader (SCARD_STATE_INUSE). */
export function isInUse(eventState: number): boolean {
  return (eventState & SCARD_STATE_INUSE) !== 0;
}

/**
 * SCARD_STATE_INUSE as the UI should see it ("another app is using the reader").
 * Windows sets the flag for ANY open handle - our own read included - and for a
 * moment while its smart-card plug-and-play probes a newly placed card. On the
 * real PaSoRi (2026-11-13) the raw flag flashed the warning ~0.3 s after every
 * read of ours. So: never while / just after OUR connection holds the reader
 * (`ours`), and only once it lasted two polls in a row. Pure.
 */
export function effectiveInUse(raw: boolean, ours: boolean, prevStreak: number): { inUse: boolean; streak: number } {
  if (!raw || ours) return { inUse: false, streak: 0 };
  const streak = prevStreak + 1;
  return { inUse: streak >= 2, streak };
}

/**
 * Card insertion/removal counter carried in the upper 16 bits of dwEventState
 * (Windows and pcsc-lite convention; the dev PC's token reported 0x00010422).
 * A tag replaced by another between two polls keeps PRESENT set, so presence
 * alone misses the swap - the counter (or the ATR) still changes.
 * NOTE: not yet verified with a real swap on a PaSoRi; callers treat a change
 * only as "possibly swapped" and confirm by reading the UID.
 */
export function eventCountOf(eventState: number): number {
  return (eventState >>> 16) & 0xffff;
}

/** The tag may have been replaced while the reader kept reporting PRESENT. */
export function cardSwapSuspected(
  before: { atr: Uint8Array; events: number | null },
  now: { atr: Uint8Array; events: number | null },
): boolean {
  if (before.events !== null && now.events !== null && before.events !== now.events) return true;
  if (before.atr.length > 0 && now.atr.length > 0) {
    if (before.atr.length !== now.atr.length) return true;
    for (let i = 0; i < now.atr.length; i++) if (before.atr[i] !== now.atr[i]) return true;
  }
  return false;
}

/**
 * Build the ReaderInfo snapshot for one reader from its name, dwEventState and
 * the ATR of the present card (null / empty when no card). `likelyContactless`
 * reuses the shared heuristic so USB security tokens are not treated as NFC
 * readers (I6).
 */
export function readerInfoFrom(
  name: string,
  eventState: number,
  atr: Uint8Array | null,
  platform: string = process.platform,
): ReaderInfo {
  const present = isPresent(eventState);
  const atrBytes = present && atr && atr.length > 0 ? atr : null;
  const info: ReaderInfo = {
    name,
    likelyContactless: isLikelyContactlessReader(name, atrBytes),
    cardPresent: present,
    inUse: isInUse(eventState),
    atr: atrBytes ? bytesToHex(atrBytes) : null,
    virtual: false,
  };
  // D16: set only when true (the contract says absent = false), so every other
  // reader's snapshot keeps its old shape.
  if (supportsRawSession(name, platform)) info.rawSession = true;
  return info;
}

/** Stable equality for a reader-list snapshot (to debounce 'readers' events). */
export function readerListEqual(a: ReaderInfo[], b: ReaderInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.name !== y.name ||
      x.likelyContactless !== y.likelyContactless ||
      x.cardPresent !== y.cardPresent ||
      x.inUse !== y.inUse ||
      x.atr !== y.atr ||
      x.virtual !== y.virtual ||
      (x.rawSession ?? false) !== (y.rawSession ?? false)
    ) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// APDU response / status word
// ---------------------------------------------------------------------------

/** The trailing SW1 SW2 of a response as a 16-bit value (0 when too short). */
export function statusWord(resp: Uint8Array): number {
  if (resp.length < 2) return 0;
  return (resp[resp.length - 2] << 8) | resp[resp.length - 1];
}

/** True when the response ends in 90 00. */
export function isSuccessSw(resp: Uint8Array): boolean {
  return statusWord(resp) === 0x9000;
}

// ---------------------------------------------------------------------------
// D16 (2026-11-22): raw session on the escape channel (Sony PaSoRi 4.0)
// ---------------------------------------------------------------------------
//
// Measured on the dev PC with a PaSoRi 4.0 ("SONY FeliCa Port/PaSoRi 4.0 0") and
// an NTAG213: a PC/SC part 3 transparent session only works over SCardControl
// (SCARD_CTL_CODE(3500) = 0x3136B0) on a SCARD_SHARE_DIRECT handle. Started over a
// shared handle (SCardTransmit), Windows drops that handle (REMOVED_CARD), End
// can no longer be sent, and the reader detects no tag until an End arrives over
// a direct handle. While the session is open Windows reports the reader EMPTY;
// ~0.4 s (385-410 ms) after End it reports the tag PRESENT again (same ATR) and
// then probes it for another ~0.4-0.7 s (DIRECT connects answer
// SHARING_VIOLATION, INUSE flashes several times).

/** The SCardControl function number of the PC/SC part 3 / CCID escape (SCARD_CTL_CODE(3500)). */
export const SCARD_CTL_ESCAPE = 3500;

/**
 * SCARD_CTL_CODE(n), the dwControlCode of SCardControl. Windows (winsmcrd.h):
 * CTL_CODE(FILE_DEVICE_SMARTCARD = 0x31, n, METHOD_BUFFERED, FILE_ANY_ACCESS) =
 * (0x31 << 16) | (n << 2) - 3500 gives 0x3136B0, the value measured to work on the
 * PaSoRi 4.0 (2026-11-22). pcsc-lite (reader.h): 0x42000000 + n (unused: raw
 * sessions are Windows-only, see supportsRawSession).
 */
export function scardCtlCode(n: number, platform: string): number {
  return platform === 'win32' ? ((0x31 << 16) | (n << 2)) >>> 0 : (0x42000000 + n) >>> 0;
}

const RAW_SESSION_NAME = /PaSoRi\s*4\.0|RC-S300/i;

/**
 * The reader can open a raw session (ReaderInfo.rawSession): a Sony PaSoRi 4.0
 * (RC-S300) on Windows. Decided by NAME only - the escape channel is never probed,
 * so a USB token / YubiKey never receives an SCardControl (I6) - and the name must
 * also look like an NFC reader. PaSoRi 3.0 (RC-S380) answers 6A 81 to every raw
 * wrap (2026-11-09) and does not match. Linux / macOS: false (Winscard.control is
 * bound on Windows only).
 */
export function supportsRawSession(name: string, platform: string): boolean {
  return platform === 'win32' && RAW_SESSION_NAME.test(name) && isLikelyContactlessReader(name, null);
}

/** Start transparent session: FF C2 00 00 02 81 00 (answer C0 03 00 90 00 90 00). */
export const RAW_SESSION_START = Uint8Array.of(0xff, 0xc2, 0x00, 0x00, 0x02, 0x81, 0x00);
/** End transparent session: FF C2 00 00 02 82 00. */
export const RAW_SESSION_END = Uint8Array.of(0xff, 0xc2, 0x00, 0x00, 0x02, 0x82, 0x00);
/**
 * Switch Protocol to ISO/IEC 14443-A layer 3: FF C2 00 02 04 8F 02 00 03 (~20 ms,
 * answer C0 03 00 90 00 8F 01 00 90 00). It re-selects the tag; from then on the
 * reader adds / checks CRC-A. Without it, exchanges after Start sometimes carry a
 * CRC-A and sometimes not (state left over from an earlier session), so the
 * backend always switches before handing the session out.
 */
export const RAW_SWITCH_A_LAYER3 = Uint8Array.of(0xff, 0xc2, 0x00, 0x02, 0x04, 0x8f, 0x02, 0x00, 0x03);

/**
 * FF C2 00 00 (start / end a session) = 'manage', FF C2 00 02 (switch protocol) =
 * 'switch'. Over a SHARED connection to a raw-session reader both lock the reader
 * up (above), so the backend refuses them there; inside a raw session only the
 * switch is allowed (Start / End belong to the backend).
 */
export function rawSessionFrameKind(apdu: Uint8Array): 'manage' | 'switch' | null {
  if (apdu.length < 4 || apdu[0] !== 0xff || apdu[1] !== 0xc2 || apdu[2] !== 0x00) return null;
  if (apdu[3] === 0x00) return 'manage';
  if (apdu[3] === 0x02) return 'switch';
  return null;
}

/**
 * The generic error status data object of a PC/SC part 3 response,
 * C0 03 <position> <SW1> <SW2>: `pos` = which data object of the command failed
 * (0 = none), `sw` = 0x9000 when it succeeded (measured: 0x6401 = no answer from
 * the tag, 0x6300 = the tag's answer failed the reader's checks). null when the
 * response carries no C0 object or its BER-TLV is malformed. The trailing SW1 SW2
 * of the whole response (statusWord) is separate: it is 90 00 even when C0
 * reports a failure.
 */
export function c0Status(resp: Uint8Array): { pos: number; sw: number } | null {
  if (resp.length < 2) return null;
  const end = resp.length - 2;
  let i = 0;
  while (i < end) {
    let tag = resp[i++];
    if ((tag & 0x1f) === 0x1f) {
      // multi-byte tag (e.g. 5F 46, the timer): continuation bytes have bit 8 set
      let more = true;
      while (more) {
        if (i >= end) return null;
        const b = resp[i++];
        tag = ((tag << 8) | b) >>> 0;
        more = (b & 0x80) !== 0;
      }
    }
    if (i >= end) return null;
    let len = resp[i++];
    if (len === 0x81) {
      if (i >= end) return null;
      len = resp[i++];
    } else if (len === 0x82) {
      if (i + 1 >= end) return null;
      len = (resp[i] << 8) | resp[i + 1];
      i += 2;
    } else if (len > 0x7f) {
      return null;
    }
    if (i + len > end) return null;
    if (tag === 0xc0 && len === 3) return { pos: resp[i], sw: (resp[i + 1] << 8) | resp[i + 2] };
    i += len;
  }
  return null;
}

/** A session-management frame (Start / Switch / End) succeeded: SW 90 00 and C0 status 90 00. */
export function rawFrameOk(resp: Uint8Array): boolean {
  return statusWord(resp) === 0x9000 && c0Status(resp)?.sw === 0x9000;
}

/**
 * Upper bound for the reader to report the tag again after End (measured
 * 385-410 ms, 2026-11-22). Past it the tag is taken as really gone (card-removed).
 */
export const RAW_SESSION_RETURN_MS = 2500;

/**
 * After End, the tag must be reported PRESENT this long without a break before
 * the mask is released (2026-11-22, real PaSoRi 4.0 in the app: right after the
 * tag came back, Windows reported it EMPTY once more - the next raw session then
 * found no tag. A first PRESENT is not proof the reader has settled).
 */
export const RAW_RETURN_STABLE_MS = 800;

/**
 * A reader's raw session: open, or ended at `closedAt` (epoch ms) and waiting for
 * PRESENT; `presentSince` = since when it has been PRESENT without a break.
 */
export type RawSessionPhase = { phase: 'open' } | { phase: 'closing'; closedAt: number; presentSince?: number };

/**
 * What the poll does with a reader that has (or just had) a raw session of ours,
 * given its presence in this poll. Windows reports the reader EMPTY for the whole
 * session and ~0.4 s after End, so the backend keeps showing the reader as it was
 * before the session:
 *  - 'mask'    keep the pre-session presence / ATR, emit nothing (session open,
 *              or ended but the tag not reported again yet);
 *  - 'release' the tag is reported again after End: stop masking and take the
 *              current state as the new baseline (no card-inserted);
 *  - 'expire'  still EMPTY `limitMs` after End: stop masking and let the normal
 *              diff report card-removed (the tag was really taken away).
 */
export function rawSessionMaskDecision(
  s: RawSessionPhase,
  presentNow: boolean,
  now: number,
  limitMs: number = RAW_SESSION_RETURN_MS,
  stableMs: number = RAW_RETURN_STABLE_MS,
): 'mask' | 'release' | 'expire' {
  if (s.phase === 'open') return 'mask';
  if (presentNow) {
    // PRESENT must hold for stableMs (the caller tracks presentSince). Past the
    // limit plus that window, a present tag is released whatever it did before.
    if (s.presentSince !== undefined && now - s.presentSince >= stableMs) return 'release';
    if (now - s.closedAt >= limitMs + stableMs) return 'release';
    return stableMs <= 0 ? 'release' : 'mask';
  }
  return now - s.closedAt >= limitMs ? 'expire' : 'mask';
}

/** Track the unbroken PRESENT run of a closing raw-session mask (mutates `s`). */
export function noteRawReturnPresence(s: RawSessionPhase, presentNow: boolean, now: number): void {
  if (s.phase !== 'closing') return;
  if (!presentNow) delete s.presentSince;
  else if (s.presentSince === undefined) s.presentSince = now;
}

/** Win32 ERROR_INVALID_FUNCTION, as SCardControl's return value (see isEscapeUnsupportedRv). */
export const WIN32_ERROR_INVALID_FUNCTION = 0x00000001;
/** Win32 ERROR_NOT_SUPPORTED, as SCardControl's return value (see isEscapeUnsupportedRv). */
export const WIN32_ERROR_NOT_SUPPORTED = 0x00000032;

/**
 * D16-INV-7 (2026-11-22): return codes with which SCardControl says "this reader /
 * driver does not take the escape command" - a property of the PC, not a passing
 * condition of the tag or of Windows: SCARD_E_UNSUPPORTED_FEATURE (also our own
 * stub when SCardControl is not bound), SCARD_E_INVALID_PARAMETER,
 * SCARD_E_NOT_TRANSACTED, and the Win32 ERROR_INVALID_FUNCTION / ERROR_NOT_SUPPORTED
 * that drivers without escape support are reported to return (the Microsoft CCID
 * class driver needs the EscapeCommandEnable registry value - not measured here;
 * the Sony driver on the dev PC accepts the escape). A tag that does not answer,
 * SHARING_VIOLATION or a removed card is NOT in this set.
 */
export function isEscapeUnsupportedRv(rv: number | bigint): boolean {
  const c = normalizeRv(rv);
  return (
    c === SCARD_E_UNSUPPORTED_FEATURE ||
    c === SCARD_E_INVALID_PARAMETER ||
    c === SCARD_E_NOT_TRANSACTED ||
    c === WIN32_ERROR_INVALID_FUNCTION ||
    c === WIN32_ERROR_NOT_SUPPORTED
  );
}

/**
 * PCSC-2 (2026-11-22): return codes of the recovery End's DIRECT connect that are
 * worth trying again on a later poll (another process holds the reader, the reader
 * is busy for a moment, or a native fault turned into SCARD_F_INTERNAL_ERROR),
 * instead of leaving a possibly locked-up reader alone for the rest of the context.
 */
export function isRawRecoveryRetryRv(rv: number | bigint): boolean {
  const c = normalizeRv(rv);
  return (
    c === SCARD_E_SHARING_VIOLATION ||
    c === SCARD_E_NOT_READY ||
    c === SCARD_E_TIMEOUT ||
    c === SCARD_E_READER_UNAVAILABLE ||
    c === SCARD_F_COMM_ERROR ||
    c === SCARD_F_INTERNAL_ERROR
  );
}

/**
 * Return codes a SHARED SCardConnect may give right after one of our raw sessions,
 * while Windows re-detects and probes the tag (measured 2026-11-22: shared
 * connections worked ~1 s after End and got REMOVED_CARD before; DIRECT ones got
 * SHARING_VIOLATION for ~0.4 s after PRESENT came back). Retried for a short while
 * instead of failing the operation.
 */
export function isRawSettleTransientRv(rv: number | bigint): boolean {
  const c = normalizeRv(rv);
  return (
    c === SCARD_E_SHARING_VIOLATION ||
    c === SCARD_W_REMOVED_CARD ||
    c === SCARD_W_RESET_CARD ||
    c === SCARD_E_NO_SMARTCARD
  );
}
