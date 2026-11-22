// Pure helpers for the NDEF view (no React / DOM). Owner: agent "renderer-ndef".
// Kept separate from the view so the read / write-planning logic can be unit
// tested (tests/renderer-ndef/**).
//
// readImageNdef() / planNdefWrite() and their helpers moved to the shared
// @shared/ndef (src/shared/ndef/writePlan.ts) on 2026-11-22, so the `nfcts`
// commands plan the same NDEF writes as this screen (design-cli §9.1). They are
// re-exported here unchanged; the rest of this file is the view's own helpers.
import type { UnitWrite } from '@shared/types';
import type { TagKind } from '@shared/tags';
import { isType2 } from '@shared/tags';
import { tlvCapacity } from '@shared/ndef';

export { supportsNdef, mifareNdefBlocks, type2NdefAreaBytes, tlvCapacity, readImageNdef, planNdefWrite } from '@shared/ndef';
export type { ImageNdef, NdefPlanError, NdefWritePlan } from '@shared/ndef';

export interface WriteKindResolution {
  /** Kind to plan the write (and size the capacity meter) for. */
  kind: TagKind;
  /**
   * Set when the operator's selected kind disagrees with the kind detected from
   * the card physically on the reader.
   */
  mismatch: { selected: TagKind; detected: TagKind } | null;
}

/**
 * Resolve the tag kind the capacity meter (and any plan) must follow.
 *
 * `selectedKind` is what the operator is composing for; `detectedKind` is the
 * kind of the tag physically on the reader (null when none / unknown). The real
 * chip owns its memory layout, so the detected kind is authoritative when known.
 */
export function resolveWriteKind(selectedKind: TagKind, detectedKind: TagKind | null): WriteKindResolution {
  if (detectedKind && detectedKind !== selectedKind) {
    return { kind: detectedKind, mismatch: { selected: selectedKind, detected: detectedKind } };
  }
  return { kind: detectedKind ?? selectedKind, mismatch: null };
}

/** Format bytes as grouped uppercase hex: [0x03, 0xAB] -> "03 AB". */
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/**
 * Split the first `byteLen` bytes of a Type 2 user `area` into 4-byte page
 * writes starting at page `startUnit`. (Kept for callers that write a whole TLV
 * without diffing; the NDEF view itself uses planNdefWrite.)
 */
export function userAreaToPages(area: Uint8Array, startUnit: number, byteLen: number): UnitWrite[] {
  const pages = Math.ceil(Math.max(0, byteLen) / 4);
  const writes: UnitWrite[] = [];
  for (let i = 0; i < pages; i++) {
    writes.push({ unit: startUnit + i, data: area.slice(i * 4, i * 4 + 4) });
  }
  return writes;
}

/** Message bytes vs. the capacity of `kind` as shipped (spec CC). null = unknown for this kind (MIFARE depends on its MAD). */
export function nominalCapacity(kind: TagKind): number | null {
  if (!isType2(kind)) return null;
  // CC byte 2 x 8: NTAG213 and NTAG203 0x12 (144), NTAG215 0x3E (496), NTAG216 0x6D (872).
  const ccBytes = kind === 'NTAG213' || kind === 'NTAG203' ? 144 : kind === 'NTAG215' ? 496 : 872;
  return tlvCapacity(ccBytes);
}
