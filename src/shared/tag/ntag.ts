// NTAG21x configuration, lock state and password/counter write builders.
// Bit layouts follow the NXP NTAG213/215/216 data sheet (CFG0 / CFG1, static +
// dynamic lock bytes). See docs/research/ntag-mifare.md.
// The lock-state decoder and the "lock the user area" builder also take the NTAG203
// (the older NFC Forum Type 2 tag: static lock on page 2 like NTAG21x, dynamic lock
// on page 40, no CFG / PWD - see NTAG203_DYN_PAGE_BITS). The config / password /
// NFC-counter builders are NTAG21x only (ntagPages throws for the NTAG203).
// Pure TypeScript: no Node, no DOM.

import { hexToBytes } from '../hex';
import { type TagKind, isNtag203, ntagPages, type2Layout } from '../tags';
import type { UnitWrite } from '../types';

export interface NtagConfig {
  mirror: { conf: 'none' | 'uid' | 'counter' | 'both'; byte: number; page: number };
  strongModulation: boolean;
  /** First page protected by the password (0xFF = protection off). */
  auth0: number;
  /** true = read and write protected, false = write protected only. */
  prot: boolean;
  /** Config pages permanently locked (irreversible). */
  cfgLock: boolean;
  counterEnabled: boolean;
  counterPwdProtected: boolean;
  /** 0 = unlimited negative PWD_AUTH attempts, else 2^authLimit. */
  authLimit: number;
}

const CONF: NtagConfig['mirror']['conf'][] = ['none', 'uid', 'counter', 'both'];

// CFG1 byte 0 (ACCESS) bit masks.
const PROT = 0x80;
const CFGLCK = 0x40;
const RFUI_CFG1 = 0x20;
const NFC_CNT_EN = 0x10;
const NFC_CNT_PWD = 0x08;
const AUTHLIM = 0x07;
// CFG0 byte 0: RFUI bits (3, 1, 0) preserved on write.
const RFUI_CFG0 = 0x0b;
const STRG_MOD = 0x04; // CFG0 byte 0 bit 2

function cfgBytes(data: Uint8Array, page: number): Uint8Array {
  return data.slice(page * 4, page * 4 + 4);
}

export function readNtagConfig(kind: TagKind, data: Uint8Array): NtagConfig {
  const p = ntagPages(kind);
  const c0 = cfgBytes(data, p.cfg0);
  const c1 = cfgBytes(data, p.cfg1);
  const access = c1[0];
  return {
    mirror: { conf: CONF[(c0[0] >> 6) & 0x3], byte: (c0[0] >> 4) & 0x3, page: c0[2] },
    strongModulation: (c0[0] & STRG_MOD) !== 0,
    auth0: c0[3],
    prot: (access & PROT) !== 0,
    cfgLock: (access & CFGLCK) !== 0,
    counterEnabled: (access & NFC_CNT_EN) !== 0,
    counterPwdProtected: (access & NFC_CNT_PWD) !== 0,
    authLimit: access & AUTHLIM,
  };
}

/** CFG0 + CFG1 unit writes for `cfg` (keeps RFUI bytes from data). */
export function buildNtagConfigWrites(kind: TagKind, data: Uint8Array, cfg: NtagConfig): UnitWrite[] {
  const p = ntagPages(kind);
  const c0 = cfgBytes(data, p.cfg0);
  const c1 = cfgBytes(data, p.cfg1);
  const confBits = Math.max(0, CONF.indexOf(cfg.mirror.conf)) & 0x3;
  c0[0] = (((confBits << 6) | ((cfg.mirror.byte & 0x3) << 4) | (cfg.strongModulation ? STRG_MOD : 0)) | (c0[0] & RFUI_CFG0)) & 0xff;
  c0[2] = cfg.mirror.page & 0xff;
  c0[3] = cfg.auth0 & 0xff;
  c1[0] =
    ((cfg.prot ? PROT : 0) |
      (cfg.cfgLock ? CFGLCK : 0) |
      (c1[0] & RFUI_CFG1) |
      (cfg.counterEnabled ? NFC_CNT_EN : 0) |
      (cfg.counterPwdProtected ? NFC_CNT_PWD : 0) |
      (cfg.authLimit & AUTHLIM)) &
    0xff;
  // Safe write order within one (unauthenticated) pass. Writes apply in array
  // order and this builder emits no PWD_AUTH between them (DESIGN §3.1).
  //   - Arming password protection (the new AUTH0 covers the config pages) must
  //     put CFG0/AUTH0 LAST, like buildNtagPasswordWrites. Otherwise the later
  //     CFG1 write lands on an already-protected page and is rejected, leaving a
  //     half-applied, lock-out-prone state (AUTH0 set, PROT/AUTHLIM not).
  //   - Setting CFGLCK irreversibly locks CFG0+CFG1, so CFG1 must come LAST;
  //     otherwise the trailing CFG0 write is rejected.
  // Both at once cannot complete in a single pass (either order leaves one write
  // blocked), so reject it rather than emit a tag-bricking sequence.
  const cfg0Write: UnitWrite = { unit: p.cfg0, data: c0 };
  const cfg1Write: UnitWrite = { unit: p.cfg1, data: c1 };
  // After writing CFG0, CFG1 (page p.cfg1) is protected iff auth0 <= p.cfg1.
  const armsAuth0 = cfg.auth0 <= p.cfg1;
  if (armsAuth0 && cfg.cfgLock) {
    throw new Error('AUTH0 保護の有効化と CFGLCK は同時に書き込めません。別々に適用してください');
  }
  return armsAuth0 ? [cfg1Write, cfg0Write] : [cfg0Write, cfg1Write];
}

export interface NtagLockState {
  /** Pages locked by static or dynamic lock bits (NTAG203: page 41, the counter, too). */
  lockedPages: number[];
  /** CC page locked. */
  ccLocked: boolean;
  /** Static/dynamic block-lock bits set (lock bits themselves frozen). */
  blockLocked: boolean;
}

/**
 * NTAG203 dynamic lock bytes = page 40 (0x28) bytes 0-1 (bytes 2-3 are not used).
 * Source: NXP "NTAG203 NFC Forum Type 2 Tag compliant IC with 144 bytes user memory",
 * product data sheet Rev. 3.0 (17 October 2011), section 8.5.2 "Lock bytes", Figure 7
 * (titled "Lock bytes 3 and 4"; Table 6 calls them lock bytes 2 and 3):
 *   byte 0: bit 1 L 16-19, bit 2 L 20-23, bit 3 L 24-27, bit 5 L 28-31, bit 6 L 32-35,
 *           bit 7 L 36-39; bit 0 = block-locking of bits 1-3, bit 4 = block-locking of
 *           bits 5-7.
 *   byte 1: bit 4 locks the counter (page 41), bit 0 = block-locking of that bit;
 *           bits 1-3 and 5-7 are RFU.
 * 4 pages per bit - the factory Lock Control TLV 01 03 A0 10 44 says the same (16 lock
 * bits, 16 bytes each). Lock bits take effect at the next REQA / WUPA. Not checked on
 * a tag with lock bits set (2026-11-22: only an unlocked NTAG203 was read).
 */
const NTAG203_DYN_PAGE_BITS: readonly (readonly [bit: number, firstPage: number])[] = [
  [1, 16],
  [2, 20],
  [3, 24],
  [5, 28],
  [6, 32],
  [7, 36],
];
/** NTAG203 page 40 byte 0 bits 0 and 4: block-locking of the page-lock bits. */
const NTAG203_DYN_BL0 = 0x11;
/** NTAG203 page 40 byte 1 bit 4: locks the counter page (41). */
const NTAG203_DYN_COUNTER_LOCK = 0x10;
/** NTAG203 page 40 byte 1 bit 0: block-locking of the counter lock bit. */
const NTAG203_DYN_BL1 = 0x01;

/** Lock state of an NFC Forum Type 2 image (NTAG21x or NTAG203; throws for MIFARE / FeliCa). */
export function readNtagLockState(kind: TagKind, data: Uint8Array): NtagLockState {
  const layout = type2Layout(kind);
  const s = layout.staticLockPage * 4;
  const l0 = data[s + 2]; // static lock byte 0
  const l1 = data[s + 3]; // static lock byte 1
  const locked = new Set<number>();
  // Static lock bytes: the same bits on NTAG21x and NTAG203 (NTAG203 data sheet Fig 6).
  const ccLocked = (l0 & 0x08) !== 0;
  if (ccLocked) locked.add(3);
  for (let bit = 4; bit <= 7; bit++) if (l0 & (1 << bit)) locked.add(bit); // pages 4-7
  for (let bit = 0; bit <= 7; bit++) if (l1 & (1 << bit)) locked.add(8 + bit); // pages 8-15
  let blockLocked = (l0 & 0x07) !== 0; // static block-locking bits (LOCK0 bit 0-2)

  const dynOff = layout.dynLockPage * 4;
  if (isNtag203(kind)) {
    const d0 = data[dynOff];
    const d1 = data[dynOff + 1];
    for (const [bit, first] of NTAG203_DYN_PAGE_BITS) {
      if (d0 & (1 << bit)) for (let pg = first; pg < first + 4 && pg <= layout.userLast; pg++) locked.add(pg);
    }
    if ((d1 & NTAG203_DYN_COUNTER_LOCK) !== 0 && layout.counterPage !== null) locked.add(layout.counterPage);
    if ((d0 & NTAG203_DYN_BL0) !== 0 || (d1 & NTAG203_DYN_BL1) !== 0) blockLocked = true;
    return { lockedPages: Array.from(locked).sort((a, b) => a - b), ccLocked, blockLocked };
  }

  // NTAG21x dynamic lock bytes: bytes 0-2 of the dynamic-lock page carry the page-lock and
  // block-locking (BL) bits. Byte 3 is NOT a lock byte - it reads back as a fixed
  // constant (0xBD on NTAG213), so it must never be tested for lock bits.
  // (Verified 2026-11-12 on real NTAG213 hardware; see CLAUDE.md.)
  const dyn = [data[dynOff], data[dynOff + 1], data[dynOff + 2]];
  if (kind === 'NTAG213') {
    // Granularity 2 pages per bit (verified: byte0 bit0 locks pages 0x10-0x11):
    //   byte0 bit i    -> pages 16+2i .. 17+2i   (pages 16-31)
    //   byte1 bit j<4  -> pages 32+2j .. 33+2j   (pages 32-39)
    //   byte2 bit 0-5  = block-locking (BL) bits. byte1 b4-7 / byte2 b6-7 = RFUI.
    for (let bit = 0; bit < 8; bit++) {
      if (dyn[0] & (1 << bit)) {
        const first = 16 + bit * 2;
        locked.add(first);
        locked.add(first + 1);
      }
    }
    for (let bit = 0; bit < 4; bit++) {
      if (dyn[1] & (1 << bit)) {
        const first = 32 + bit * 2;
        locked.add(first);
        locked.add(first + 1);
      }
    }
    if ((dyn[2] & 0x3f) !== 0) blockLocked = true; // dynamic block-locking bits
  } else {
    // NTAG215/216: dynamic lock in blocks of 16 pages from page 16. Exact bit
    // positions not verified against hardware; follow the datasheet granularity.
    const gran = 16;
    for (let byteIdx = 0; byteIdx < 3; byteIdx++) {
      for (let bit = 0; bit < 8; bit++) {
        if (dyn[byteIdx] & (1 << bit)) {
          const first = 16 + (byteIdx * 8 + bit) * gran;
          for (let pg = first; pg < first + gran && pg <= layout.userLast; pg++) locked.add(pg);
        }
      }
    }
  }

  return { lockedPages: Array.from(locked).sort((a, b) => a - b), ccLocked, blockLocked };
}

/**
 * Password protection setup. Returns writes in safe order: PWD, PACK, CFG1 (PROT,
 * AUTHLIM), CFG0 (AUTH0) last. password = 8 hex, pack = 4 hex.
 */
export function buildNtagPasswordWrites(
  kind: TagKind,
  data: Uint8Array,
  opts: { password: string; pack: string; auth0: number; protectRead: boolean; authLimit: number },
): UnitWrite[] {
  const p = ntagPages(kind);
  const pwd = hexToBytes(opts.password);
  if (pwd.length !== 4) throw new Error('PWD は 4 バイト（16 進 8 桁）で指定します');
  const pack = hexToBytes(opts.pack);
  if (pack.length !== 2) throw new Error('PACK は 2 バイト（16 進 4 桁）で指定します');
  if (!Number.isInteger(opts.auth0) || opts.auth0 < 0 || opts.auth0 > 0xff) throw new Error('AUTH0 は 0〜255 です');
  if (!Number.isInteger(opts.authLimit) || opts.authLimit < 0 || opts.authLimit > 7) throw new Error('AUTHLIM は 0〜7 です');

  const packPage = cfgBytes(data, p.pack);
  packPage[0] = pack[0];
  packPage[1] = pack[1];

  const c1 = cfgBytes(data, p.cfg1);
  c1[0] = ((opts.protectRead ? PROT : 0) | (c1[0] & (CFGLCK | RFUI_CFG1 | NFC_CNT_EN | NFC_CNT_PWD)) | (opts.authLimit & AUTHLIM)) & 0xff;

  const c0 = cfgBytes(data, p.cfg0);
  c0[3] = opts.auth0 & 0xff;

  return [
    { unit: p.pwd, data: Uint8Array.from(pwd) },
    { unit: p.pack, data: packPage },
    { unit: p.cfg1, data: c1 },
    { unit: p.cfg0, data: c0 },
  ];
}

/** Disable protection (AUTH0 = 0xFF). Caller must authenticate with the current password. */
export function buildNtagRemovePasswordWrites(kind: TagKind, data: Uint8Array): UnitWrite[] {
  const p = ntagPages(kind);
  const c0 = cfgBytes(data, p.cfg0);
  c0[3] = 0xff;
  return [{ unit: p.cfg0, data: c0 }];
}

/** Enable/disable the NFC counter (CFG1 NFC_CNT_EN). */
export function buildNtagCounterWrites(kind: TagKind, data: Uint8Array, enabled: boolean): UnitWrite[] {
  const p = ntagPages(kind);
  const c1 = cfgBytes(data, p.cfg1);
  c1[0] = enabled ? (c1[0] | NFC_CNT_EN) & 0xff : c1[0] & ~NFC_CNT_EN & 0xff;
  return [{ unit: p.cfg1, data: c1 }];
}

/**
 * IRREVERSIBLE: set static + dynamic lock bits so the user area becomes read-only forever.
 * NTAG203: page 40 byte 0 = FF (every page-lock bit of pages 16-39 and their two
 * block-locking bits, NTAG203_DYN_PAGE_BITS); byte 1 (the counter lock and its
 * block-locking bit) and bytes 2-3 (not used) are kept as they are - the counter is
 * not part of the user area.
 */
export function buildNtagLockUserAreaWrites(kind: TagKind, data: Uint8Array): UnitWrite[] {
  // Static lock page (page 2): keep BCC1 + internal (bytes 0,1), set both lock bytes.
  const page2 = data.slice(2 * 4, 2 * 4 + 4);
  page2[2] = 0xff;
  page2[3] = 0xff;
  if (isNtag203(kind)) {
    const dynPage = type2Layout(kind).dynLockPage;
    const dyn203 = cfgBytes(data, dynPage);
    dyn203[0] = 0xff;
    return [
      { unit: 2, data: page2 },
      { unit: dynPage, data: dyn203 },
    ];
  }
  const p = ntagPages(kind);
  // Dynamic lock page: set lock bytes 0-2, keep byte 3 (BL / RFUI).
  const dyn = cfgBytes(data, p.dynLock);
  dyn[0] = 0xff;
  dyn[1] = 0xff;
  dyn[2] = 0xff;
  return [
    { unit: 2, data: page2 },
    { unit: p.dynLock, data: dyn },
  ];
}
