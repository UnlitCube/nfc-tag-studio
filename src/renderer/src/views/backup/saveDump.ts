// Encode a tag image as a dump file (pure; no React / DOM / IPC). Owner: agent
// renderer-backup. The one path for "save to file" so the backup screen and any
// other screen (e.g. the binary editor) write the same bytes and names.
//
// Keys and passwords are never part of a dump (I4): every save clears them first
// with redactSecrets (MIFARE key A / unreadable key B, NTAG PWD / PACK). The rule
// and its reasons are in src/shared/tag/redact.ts (moved there on 2026-11-22 so the
// `nfcts read` command clears the same bytes; re-exported here unchanged).
import { FILE_FILTERS } from '@shared/api';
import type { FileFilter } from '@shared/api';
import { utf8ToBytes } from '@shared/hex';
import { exportBin, exportFlipper, redactSecrets, serializeProject } from '@shared/tag';
import type { TagImage } from '@shared/types';

export { redactSecrets } from '@shared/tag';

export type SaveFormat = 'project' | 'bin' | 'flipper';

export interface EncodedDump {
  bytes: Uint8Array;
  filter: FileFilter;
  ext: string;
  /** Units whose key / password bytes were cleared to 00 in the file (empty for a tag as read). */
  redacted: number[];
}

export function encodeDump(img: TagImage, format: SaveFormat, meta: { note: string; appVersion: string; savedAt: string }): EncodedDump {
  const { image, redacted } = redactSecrets(img);
  if (format === 'project') {
    return { bytes: serializeProject(image, meta), filter: FILE_FILTERS.project, ext: 'nfcdump', redacted };
  }
  if (format === 'bin') return { bytes: exportBin(image), filter: FILE_FILTERS.bin, ext: 'bin', redacted };
  return { bytes: utf8ToBytes(exportFlipper(image)), filter: FILE_FILTERS.flipper, ext: 'nfc', redacted };
}

/** Default file name: NTAG215_04A1B2C3D4E5F6_20261112-140230.nfcdump */
export function dumpFileName(img: TagImage, ext: string, stamp: string): string {
  return `${img.kind}_${img.uid}_${stamp}.${ext}`;
}

/** What a save put into the file, to tell later whether the open document is still that (E2E-UX-7). */
export interface SavedSnapshot {
  kind: TagImage['kind'];
  uid: string;
  /** The bytes as written to the file (keys / passwords cleared). */
  data: Uint8Array;
}

export function savedSnapshot(img: TagImage): SavedSnapshot {
  const { image } = redactSecrets(img);
  return { kind: image.kind, uid: image.uid.toUpperCase(), data: new Uint8Array(image.data) };
}

/**
 * Whether any of `images` (the open document's edited image and its original) holds
 * exactly what was saved. Compared by content, not by doc.revision: opening the
 * saved file again is the same content (E2E-UX-7). The read status is not compared
 * (.bin / Flipper files do not keep it; unreadable units are 00 either way).
 */
export function matchesSaved(snap: SavedSnapshot, images: TagImage[]): boolean {
  return images.some((img) => {
    if (img.kind !== snap.kind || img.uid.toUpperCase() !== snap.uid) return false;
    const { image } = redactSecrets(img);
    if (image.data.length !== snap.data.length) return false;
    for (let i = 0; i < snap.data.length; i++) if (image.data[i] !== snap.data[i]) return false;
    return true;
  });
}
