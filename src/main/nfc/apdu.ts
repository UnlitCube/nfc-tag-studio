// APDU / command byte builders for NFC tag I/O. Owner: agent "main-nfc".
//
// Two command families live here:
//  - PC/SC "storage card" pseudo-APDUs (FF CA / FF B0 / FF D6 / FF 82 / FF 86):
//    these are understood by the reader firmware and work on every contactless
//    PC/SC reader. MIFARE Classic and the storage-driver fallback use them.
//  - NTAG21x native NFC-A command frames (READ, FAST_READ, WRITE, GET_VERSION,
//    PWD_AUTH, READ_CNT, READ_SIG): the raw bytes the tag itself sees. They are
//    tunnelled through the reader by driver.ts (acr122 / transparent / a raw
//    session, D16).
//  - PC/SC 2.02 Part 3 transparent-exchange frames (FF C2) and their answer
//    objects (C0 / 92 / 96 / 97), plus CRC-A.
//
// Pure byte helpers: no Node, no DOM, no secrets kept here.

/** Status word (SW1 SW2) that ends a PC/SC response. */
export interface Sw {
  sw1: number;
  sw2: number;
}

/** Split a PC/SC response into its data part and the trailing SW1 SW2. */
export function splitResponse(resp: Uint8Array): { data: Uint8Array; sw: Sw } {
  if (resp.length < 2) {
    // No status word at all -> treat as a hard failure (SW 0000).
    return { data: resp.slice(0), sw: { sw1: 0x00, sw2: 0x00 } };
  }
  return {
    data: resp.slice(0, resp.length - 2),
    sw: { sw1: resp[resp.length - 2], sw2: resp[resp.length - 1] },
  };
}

export function isSuccessSw(sw: Sw): boolean {
  return sw.sw1 === 0x90 && sw.sw2 === 0x00;
}

/** True when a failing SW means "authentication / access condition not met". */
export function swMeansDenied(sw: Sw): boolean {
  // 6982 security status not satisfied, 6985 conditions of use not satisfied,
  // 6986 command not allowed, 63xx operation failed (ACS auth/read failure).
  if (sw.sw1 === 0x69 && (sw.sw2 === 0x82 || sw.sw2 === 0x85 || sw.sw2 === 0x86)) return true;
  if (sw.sw1 === 0x63) return true;
  return false;
}

export function swHex(sw: Sw): string {
  const h = (b: number): string => b.toString(16).toUpperCase().padStart(2, '0');
  return h(sw.sw1) + h(sw.sw2);
}

// ---------------------------------------------------------------------------
// PC/SC storage-card pseudo-APDUs
// ---------------------------------------------------------------------------

/** Get the card UID (FF CA 00 00 00). */
export function apduGetUid(): Uint8Array {
  return Uint8Array.from([0xff, 0xca, 0x00, 0x00, 0x00]);
}

/** Read `le` bytes starting at `block` (FF B0 00 blk le). */
export function apduReadBinary(block: number, le: number): Uint8Array {
  return Uint8Array.from([0xff, 0xb0, 0x00, block & 0xff, le & 0xff]);
}

/** Write `data` to `block` (FF D6 00 blk Lc data). */
export function apduUpdateBinary(block: number, data: Uint8Array): Uint8Array {
  return Uint8Array.from([0xff, 0xd6, 0x00, block & 0xff, data.length & 0xff, ...data]);
}

/**
 * PC/SC part 3 SELECT FILE for a FeliCa card on a storage reader: the service code
 * (little-endian) the reader's FF B0 / FF D6 use from now on (FF A4 00 01 02 lo hi).
 * Measured 2026-11-22 on a Sony PaSoRi 4.0 + FeliCa Lite-S: the reader keeps the
 * selection across connections, SCardReconnect, power-down and the card being lifted
 * and placed again (for every card and app); it answers 90 00 even
 * for a service the card does not have (the card refuses the next FF B0 / FF D6).
 */
export function apduSelectFelicaService(service: number): Uint8Array {
  return Uint8Array.from([0xff, 0xa4, 0x00, 0x01, 0x02, service & 0xff, (service >> 8) & 0xff]);
}

/** Load a 6-byte MIFARE key into a volatile reader key slot (FF 82 00 slot 06 key). */
export function apduLoadKey(slot: number, key: Uint8Array): Uint8Array {
  if (key.length !== 6) throw new Error('MIFARE key must be 6 bytes');
  return Uint8Array.from([0xff, 0x82, 0x00, slot & 0xff, 0x06, ...key]);
}

export type MifareKeyType = 'A' | 'B';

export function mifareKeyTypeByte(keyType: MifareKeyType): number {
  return keyType === 'A' ? 0x60 : 0x61;
}

/**
 * General Authenticate for a MIFARE block using a previously loaded key slot
 * (FF 86 00 00 05  01 00 blk keyType slot).
 */
export function apduAuthenticate(block: number, keyType: MifareKeyType, slot: number): Uint8Array {
  return Uint8Array.from([0xff, 0x86, 0x00, 0x00, 0x05, 0x01, 0x00, block & 0xff, mifareKeyTypeByte(keyType), slot & 0xff]);
}

// ---------------------------------------------------------------------------
// NTAG21x native NFC-A command frames
// ---------------------------------------------------------------------------

export const NTAG_CMD = {
  READ: 0x30,
  FAST_READ: 0x3a,
  WRITE: 0xa2,
  GET_VERSION: 0x60,
  PWD_AUTH: 0x1b,
  READ_CNT: 0x39,
  READ_SIG: 0x3c,
} as const;

/** NTAG 4-bit ACK, returned (as one byte) after a successful WRITE / PWD_AUTH. */
export const NTAG_ACK = 0x0a;

/** READ: 16 bytes (4 pages) starting at `page`. */
export function ntagRead(page: number): Uint8Array {
  return Uint8Array.from([NTAG_CMD.READ, page & 0xff]);
}

/** FAST_READ: pages `start`..`end` inclusive. */
export function ntagFastRead(start: number, end: number): Uint8Array {
  return Uint8Array.from([NTAG_CMD.FAST_READ, start & 0xff, end & 0xff]);
}

/** WRITE: one 4-byte page. */
export function ntagWrite(page: number, data: Uint8Array): Uint8Array {
  if (data.length !== 4) throw new Error('NTAG WRITE needs exactly 4 bytes');
  return Uint8Array.from([NTAG_CMD.WRITE, page & 0xff, data[0], data[1], data[2], data[3]]);
}

export function ntagGetVersion(): Uint8Array {
  return Uint8Array.from([NTAG_CMD.GET_VERSION]);
}

/** PWD_AUTH: 4-byte password; the tag answers with the 2-byte PACK on success. */
export function ntagPwdAuth(pwd: Uint8Array): Uint8Array {
  if (pwd.length !== 4) throw new Error('PWD_AUTH needs exactly 4 bytes');
  return Uint8Array.from([NTAG_CMD.PWD_AUTH, pwd[0], pwd[1], pwd[2], pwd[3]]);
}

/** READ_CNT: read one of the 3 NFC counters (counter 0..2). 3 bytes LE. */
export function ntagReadCnt(counter: number): Uint8Array {
  return Uint8Array.from([NTAG_CMD.READ_CNT, counter & 0xff]);
}

/** READ_SIG: 32-byte originality signature (display only). */
export function ntagReadSig(): Uint8Array {
  return Uint8Array.from([NTAG_CMD.READ_SIG, 0x00]);
}

/**
 * Length of the tag's answer to an NTAG command, without CRC (null = unknown /
 * a 4-bit ACK or NAK). READ 16, FAST_READ 4 per page, GET_VERSION 8, READ_SIG 32,
 * READ_CNT 3, PWD_AUTH 2 (the PACK).
 */
export function ntagAnswerLength(cmd: Uint8Array): number | null {
  switch (cmd[0]) {
    case NTAG_CMD.READ:
      return 16;
    case NTAG_CMD.FAST_READ:
      return cmd.length >= 3 && cmd[2] >= cmd[1] ? (cmd[2] - cmd[1] + 1) * 4 : null;
    case NTAG_CMD.GET_VERSION:
      return 8;
    case NTAG_CMD.READ_SIG:
      return 32;
    case NTAG_CMD.READ_CNT:
      return 3;
    case NTAG_CMD.PWD_AUTH:
      return 2;
    default:
      return null;
  }
}

/**
 * NTAG21x page 0-2 header -> the 7-byte UID, or null when a check byte is wrong
 * (ISO/IEC 14443-3 cascade level 2: BCC0 = 88 ^ UID0 ^ UID1 ^ UID2 in byte 3,
 * BCC1 = UID3 ^ UID4 ^ UID5 ^ UID6 in byte 8). Used where FF CA is unavailable
 * (a raw session answers it 69 85, D16).
 */
export function ntagUidFromHeader(b: Uint8Array): Uint8Array | null {
  if (b.length < 9) return null;
  if ((0x88 ^ b[0] ^ b[1] ^ b[2]) !== b[3]) return null;
  if ((b[4] ^ b[5] ^ b[6] ^ b[7]) !== b[8]) return null;
  return Uint8Array.from([b[0], b[1], b[2], b[4], b[5], b[6], b[7]]);
}

// ---------------------------------------------------------------------------
// ISO/IEC 14443-3 CRC-A
// ---------------------------------------------------------------------------

/** CRC-A (ISO/IEC 14443-3 Annex B, initial value 0x6363) of the first `len` bytes, LSB first. */
export function crcA(data: Uint8Array, len: number = data.length): [number, number] {
  let crc = 0x6363;
  for (let i = 0; i < len; i++) {
    let b = (data[i] ^ crc) & 0xff;
    b = (b ^ (b << 4)) & 0xff;
    crc = ((crc >> 8) ^ (b << 8) ^ (b << 3) ^ (b >> 4)) & 0xffff;
  }
  return [crc & 0xff, (crc >> 8) & 0xff];
}

/**
 * Drop a trailing CRC-A from a tag answer - only when the answer is exactly 2
 * bytes longer than `expected` and those 2 bytes ARE its CRC-A. Measured
 * 2026-11-22 on a Sony PaSoRi 4.0: in a transparent session the ICC object (97)
 * sometimes carries the CRC (GET_VERSION 97 0A ... 80 91, READ 97 12, READ_SIG
 * 97 22) and sometimes not (97 08 / 10 / 20), depending on the state a previous
 * session left - so it is checked, never assumed.
 */
export function stripCrcA(answer: Uint8Array, expected: number | null): Uint8Array {
  if (expected === null || answer.length !== expected + 2) return answer;
  const [lo, hi] = crcA(answer, expected);
  return answer[expected] === lo && answer[expected + 1] === hi ? answer.slice(0, expected) : answer;
}

// ---------------------------------------------------------------------------
// PC/SC 2.02 Part 3 transparent exchange (FF C2)
// ---------------------------------------------------------------------------

/**
 * Switch Protocol to ISO/IEC 14443-A layer 3 (FF C2 00 02 04 8F 02 00 03). In a
 * PaSoRi 4.0 raw session this (re)selects the tag: the reader then adds / checks
 * CRC-A, and a tag that went IDLE after a NAK answers again (measured
 * 2026-11-22, ~20 ms; answer C0 03 00 90 00 8F 01 00 90 00). D16.
 */
export const TRANSPARENT_SWITCH_A3: Readonly<Uint8Array> = Uint8Array.from([0xff, 0xc2, 0x00, 0x02, 0x04, 0x8f, 0x02, 0x00, 0x03]);

/**
 * Transparent Exchange: FF C2 00 01 Lc [5F 46 04 <timer µs, 4 bytes LE>] 95 <len> <cmd>.
 * The timer object bounds the wait for the tag's answer (measured 2026-11-22 on a
 * PaSoRi 4.0: a wrong PWD_AUTH - no answer - took ~1 s without it, 23 ms with
 * 20000 µs; with the timer the failing object index in C0 becomes 02).
 */
export function transparentExchange(cmd: Uint8Array, timeoutUs?: number): Uint8Array {
  const timer =
    timeoutUs === undefined
      ? []
      : [0x5f, 0x46, 0x04, timeoutUs & 0xff, (timeoutUs >>> 8) & 0xff, (timeoutUs >>> 16) & 0xff, (timeoutUs >>> 24) & 0xff];
  const body = [...timer, 0x95, cmd.length & 0xff, ...cmd];
  return Uint8Array.from([0xff, 0xc2, 0x00, 0x01, body.length & 0xff, ...body]);
}

/** The data objects of a transparent-exchange answer (PC/SC 2.02 Part 3). */
export interface TransparentObjects {
  /**
   * C0 generic error status: the index of the object that failed (0 = none) and
   * SW1 SW2 (90 00 = done). null = no (well-formed) C0. When several are present
   * the first failing one wins.
   */
  status: { index: number; sw: Sw } | null;
  /** 92: number of valid bits in the last byte of 97 (0 = all 8; 4 = a 4-bit ACK / NAK). */
  lastBits: number | null;
  /** 96: response status (00 00 = no parity / CRC error). */
  respStatus: Uint8Array | null;
  /** 97: the tag's answer. */
  icc: Uint8Array | null;
}

/**
 * Parse the BER-TLV objects of a transparent answer (data part, SW removed).
 * Multi-byte tags (5F 46 ...) and 81 / 82 lengths are understood; a truncated
 * object ends the parse and is not returned.
 */
export function parseTransparentObjects(data: Uint8Array): TransparentObjects {
  const out: TransparentObjects = { status: null, lastBits: null, respStatus: null, icc: null };
  let i = 0;
  while (i < data.length) {
    let tag = data[i++];
    if ((tag & 0x1f) === 0x1f) {
      // multi-byte tag: continuation bytes have bit 8 set
      while (i < data.length && data[i] & 0x80) tag = (tag << 8) | data[i++];
      if (i >= data.length) break;
      tag = (tag << 8) | data[i++];
    }
    if (i >= data.length) break;
    let len = data[i++];
    if (len === 0x81) {
      if (i >= data.length) break;
      len = data[i++];
    } else if (len === 0x82) {
      if (i + 1 >= data.length) break;
      len = (data[i] << 8) | data[i + 1];
      i += 2;
    } else if (len > 0x80) {
      break;
    }
    if (i + len > data.length) break;
    const val = data.slice(i, i + len);
    i += len;
    if (tag === 0xc0) {
      if (val.length !== 3) continue;
      const st = { index: val[0], sw: { sw1: val[1], sw2: val[2] } };
      if (!out.status || (isSuccessSw(out.status.sw) && !isSuccessSw(st.sw))) out.status = st;
    } else if (tag === 0x92) {
      if (val.length >= 1) out.lastBits = val[0];
    } else if (tag === 0x96) {
      out.respStatus = val;
    } else if (tag === 0x97) {
      out.icc = val;
    }
  }
  return out;
}
