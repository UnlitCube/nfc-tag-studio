// Display helpers for NFC Forum Type 2 tags (NTAG21x and NTAG203): the lock bytes
// and the NTAG203 counter page, as they are in an image. Pure (no React / store),
// shared by the binary editor's parameter panel, the home summary and the full
// reset plan.
//
// Only the BYTES are read here. Which page a dynamic lock bit locks is the shared
// decoder's business (src/shared/tag - readNtagLockState / lockedUnitsOf); for the
// NTAG203 this file says only whether any bit is set.
import { isNtag203, isType2, type2Layout } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import type { TagImage } from '@shared/types';

export interface Type2LockBytes {
  /** Page 2 bytes 2-3: static lock bytes 0-1 (the same place on NTAG21x and NTAG203). */
  staticLock: [number, number];
  /**
   * The dynamic lock bytes: NTAG203 page 40 bytes 0-1 (bytes 2-3 are not used);
   * NTAG21x bytes 0-2 of its dynamic lock page (byte 3 is not a lock byte - it reads
   * back as a fixed value, 0xBD on the NTAG213).
   */
  dynamicLock: number[];
  /** Any static lock bit set (one-way). */
  staticSet: boolean;
  /** Any dynamic lock bit set (one-way). */
  dynamicSet: boolean;
}

/** The lock bytes of a Type 2 image (null for MIFARE / FeliCa). */
export function type2LockBytes(kind: TagKind, data: Uint8Array): Type2LockBytes | null {
  if (!isType2(kind)) return null;
  const l = type2Layout(kind);
  const s = l.staticLockPage * 4;
  const d = l.dynLockPage * 4;
  const staticLock: [number, number] = [data[s + 2] ?? 0, data[s + 3] ?? 0];
  const dynamicLock = Array.from(data.subarray(d, d + (isNtag203(kind) ? 2 : 3)));
  return {
    staticLock,
    dynamicLock,
    staticSet: staticLock.some((b) => b !== 0),
    dynamicSet: dynamicLock.some((b) => b !== 0),
  };
}

/**
 * The lock state of a Type 2 tag as read, for a summary: 'none' / 'set' (some lock
 * bit is set - one-way), or null when it cannot be told (not Type 2, or the static /
 * dynamic lock page was not read).
 */
export function type2LockSummary(img: TagImage): 'none' | 'set' | null {
  if (!isType2(img.kind)) return null;
  const l = type2Layout(img.kind);
  if (img.unitStatus[l.staticLockPage] !== 'ok' || img.unitStatus[l.dynLockPage] !== 'ok') return null;
  const b = type2LockBytes(img.kind, img.data)!;
  return b.staticSet || b.dynamicSet ? 'set' : 'none';
}

/**
 * NTAG203 page 41 bytes 0-1: the 16-bit one-way counter, as stored (null for other
 * kinds). Shown as bytes: the byte order of its value was not checked on a tag.
 */
export function ntag203CounterBytes(kind: TagKind, data: Uint8Array): [number, number] | null {
  if (!isNtag203(kind)) return null;
  const page = type2Layout(kind).counterPage!;
  return [data[page * 4] ?? 0, data[page * 4 + 1] ?? 0];
}
