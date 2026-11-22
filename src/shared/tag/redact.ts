// Clear the key / password bytes of a tag image (pure; no Node / DOM). Moved from
// the renderer's views/backup/saveDump.ts on 2026-11-22 so the `nfcts read`
// command clears the same bytes as "save to file" (design-cli §9.1, I4).
// saveDump.ts re-exports it unchanged.
//
// Keys and passwords are never part of a dump or a command's output (I4). A tag as
// READ holds none (MIFARE key A reads back as 00, key B only where it is plain
// data; NTAG PWD / PACK read back as 00), but an EDITED image can: the parameter
// editor asks for key A in the trailer, a PWD page can be edited in advanced mode
// (review R-UX-3, 2026-11-12). So every save clears them first (redactSecrets):
//   - MIFARE Classic trailers: key A (bytes 0-5) -> 00 always; key B (10-15) -> 00
//     unless the access bits make it readable (000 / 001 / 010: then it is data,
//     never usable as a key, and real hardware hands it out on every read).
//     Invalid access bits: key B -> 00 too (cannot tell).
//   - NTAG21x: the PWD and PACK pages -> 00. (NTAG203: nothing - it has no password.)
//   - FeliCa Lite-S: the editable grid holds no key (the card key is write-only).
// A file opened again and written back is safe: a trailer with key A 00 is left out
// of the write plan (KEY_A_UNKNOWN), and PWD / PACK read back as 00 on the tag too.
import { isMifare, isNtag, mifareIsTrailer, ntagPages, parseAccessBits, specFor } from '../tags';
import type { AccessBits } from '../tags';
import type { TagImage } from '../types';

/** Key B of a trailer is plain data (readable) only in trailer access conditions 000, 001, 010. */
function keyBReadable(access: AccessBits): boolean {
  const [c1, c2, c3] = access.c[3];
  return c1 === 0 && !(c2 === 1 && c3 === 1);
}

/**
 * A copy of `img` with the key / password bytes cleared (see the header), plus the
 * units that changed. Returns `img` itself when nothing had to be cleared.
 */
export function redactSecrets(img: TagImage): { image: TagImage; redacted: number[] } {
  const spec = specFor(img.kind);
  const data = new Uint8Array(img.data);
  const redacted: number[] = [];
  const clear = (unit: number, from: number, to: number): boolean => {
    const off = unit * spec.unitSize;
    let changed = false;
    for (let i = off + from; i < off + to && i < data.length; i++) {
      if (data[i] !== 0) {
        data[i] = 0;
        changed = true;
      }
    }
    return changed;
  };
  if (isNtag(img.kind)) {
    const p = ntagPages(img.kind);
    for (const u of [p.pwd, p.pack]) if (clear(u, 0, spec.unitSize)) redacted.push(u);
  } else if (isMifare(img.kind)) {
    for (let b = 0; b < spec.unitCount; b++) {
      if (!mifareIsTrailer(b)) continue;
      let changed = clear(b, 0, 6);
      const access = parseAccessBits(data.subarray(b * 16, b * 16 + 16));
      if (!access || !keyBReadable(access)) changed = clear(b, 10, 16) || changed;
      if (changed) redacted.push(b);
    }
  }
  return { image: redacted.length > 0 ? { ...img, data } : img, redacted };
}
