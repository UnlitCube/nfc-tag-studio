// NTAG203 in the tag contract (src/shared/tags.ts): spec, predicates, Type 2
// layout, factory image and the forbidden / protected units.
// Real tag (2026-11-22, Sony PaSoRi 4.0): CC E1 10 12 00 (same as NTAG213),
// pages 4-5 01 03 A0 10 44 03 00 FE, dynamic lock and counter 00.
import { describe, expect, it } from 'vitest';
import {
  TAG_KINDS,
  TAG_SPECS,
  factoryImage,
  isForbiddenUnit,
  isNtag,
  isNtag203,
  isProtectedUnit,
  isType2,
  kindFromCc,
  ntagBcc,
  ntagFactoryUserStart,
  ntagPages,
  regionOf,
  specFor,
  type2Layout,
  type TagKind,
} from '@shared/tags';

const UID = Uint8Array.from([0x04, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
const hex = (b: Uint8Array | number[]) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, '0')).join('');
const page = (img: Uint8Array, p: number) => hex(img.subarray(p * 4, p * 4 + 4));

describe('NTAG203 spec', () => {
  it('42 pages of 4 bytes, 144 user bytes from page 4, a 7-byte UID', () => {
    expect(TAG_KINDS).toContain('NTAG203');
    expect(specFor('NTAG203')).toMatchObject({
      kind: 'NTAG203',
      family: 'NTAG203',
      displayName: 'NTAG203',
      unit: 'page',
      unitSize: 4,
      unitCount: 42,
      userBytes: 144,
      userStartUnit: 4,
      uidBytes: 7,
    });
  });

  it('regions: UID + static lock, CC, user 4-39, dynamic lock 40, counter 41', () => {
    const r = TAG_SPECS.NTAG203.regions.map((x) => [x.id, x.start, x.end, x.protected]);
    expect(r).toEqual([
      ['uid', 0, 2, true],
      ['cc', 3, 3, true],
      ['user', 4, 39, false],
      ['dynlock', 40, 40, true],
      ['counter', 41, 41, true],
    ]);
    expect(regionOf('NTAG203', 41)?.id).toBe('counter');
    expect(regionOf('NTAG203', 42)).toBeNull();
  });
});

describe('predicates', () => {
  const table: [TagKind, boolean, boolean, boolean][] = [
    // kind, isNtag, isNtag203, isType2
    ['NTAG213', true, false, true],
    ['NTAG215', true, false, true],
    ['NTAG216', true, false, true],
    ['NTAG203', false, true, true],
    ['MIFARE_CLASSIC_1K', false, false, false],
    ['MIFARE_CLASSIC_4K', false, false, false],
    ['FELICA_LITE_S', false, false, false],
  ];
  it.each(table)('%s: isNtag %s, isNtag203 %s, isType2 %s', (kind, ntag, n203, t2) => {
    expect(isNtag(kind)).toBe(ntag);
    expect(isNtag203(kind)).toBe(n203);
    expect(isType2(kind)).toBe(t2);
  });

  it('every kind is covered by the table', () => {
    expect(new Set(table.map((t) => t[0]))).toEqual(new Set(TAG_KINDS));
  });
});

describe('type2Layout', () => {
  it.each(['NTAG213', 'NTAG215', 'NTAG216'] as const)('%s: the same pages as ntagPages, no counter page', (kind) => {
    const p = ntagPages(kind);
    expect(type2Layout(kind)).toEqual({
      pageCount: specFor(kind).unitCount,
      userFirst: 4,
      userLast: p.userLast,
      staticLockPage: 2,
      ccPage: 3,
      dynLockPage: p.dynLock,
      counterPage: null,
      config: { cfg0: p.cfg0, cfg1: p.cfg1, pwd: p.pwd, pack: p.pack },
    });
  });

  it('NTAG203: dynamic lock 40, counter 41, no configuration pages', () => {
    expect(type2Layout('NTAG203')).toEqual({
      pageCount: 42,
      userFirst: 4,
      userLast: 39,
      staticLockPage: 2,
      ccPage: 3,
      dynLockPage: 40,
      counterPage: 41,
      config: null,
    });
  });

  it('the user pages match the spec (userBytes / 4 pages from userStartUnit)', () => {
    for (const kind of TAG_KINDS.filter(isType2)) {
      const l = type2Layout(kind);
      const s = specFor(kind);
      expect(l.userFirst).toBe(s.userStartUnit);
      expect((l.userLast - l.userFirst + 1) * 4).toBe(s.userBytes);
      expect(l.pageCount).toBe(s.unitCount);
    }
  });

  it('throws for MIFARE Classic and FeliCa; ntagPages stays NTAG21x only', () => {
    expect(() => type2Layout('MIFARE_CLASSIC_1K')).toThrow();
    expect(() => type2Layout('FELICA_LITE_S')).toThrow();
    expect(() => ntagPages('NTAG203')).toThrow();
  });
});

describe('factoryImage NTAG203', () => {
  const img = factoryImage('NTAG203', UID);

  it('UID + BCC, internal 48, static lock 00, CC E1 10 12 00', () => {
    expect(img.length).toBe(42 * 4);
    const [bcc0, bcc1] = ntagBcc(UID);
    expect(hex(img.subarray(0, 9))).toBe(hex([0x04, 0x11, 0x22, bcc0, 0x33, 0x44, 0x55, 0x66, bcc1]));
    expect(page(img, 2)).toBe(hex([bcc1, 0x48, 0x00, 0x00]));
    expect(page(img, 3)).toBe('E1101200');
  });

  it('user memory: Lock Control TLV 01 03 A0 10 44 + empty NDEF, then 00', () => {
    expect(page(img, 4) + page(img, 5)).toBe('0103A010440300FE');
    expect(hex(ntagFactoryUserStart('NTAG203'))).toBe('0103A010440300FE');
    expect(img.subarray(6 * 4, 40 * 4).every((b) => b === 0)).toBe(true);
  });

  it('dynamic lock (40) and counter (41) are 00', () => {
    expect(page(img, 40)).toBe('00000000');
    expect(page(img, 41)).toBe('00000000');
  });

  it('a UID that is not 7 bytes is refused', () => {
    expect(() => factoryImage('NTAG203', Uint8Array.from([1, 2, 3, 4]))).toThrow();
  });

  it('the NTAG21x images are unchanged (NTAG213 TLV A0 0C 34, CFG0 on page 41)', () => {
    const n213 = factoryImage('NTAG213', UID);
    expect(page(n213, 4) + page(n213, 5)).toBe('0103A00C340300FE');
    expect(page(n213, 41)).toBe('040000FF');
  });
});

describe('forbidden / protected units of NTAG203', () => {
  it('pages 0-1 (UID) are forbidden, nothing else', () => {
    for (let u = 0; u < 42; u++) expect(isForbiddenUnit('NTAG203', u), `page ${u}`).toBe(u <= 1);
  });

  it('pages 0-3 (UID, static lock, CC), 40 (dynamic lock) and 41 (counter) are protected; 4-39 are not', () => {
    for (let u = 0; u < 42; u++) {
      const expected = u <= 3 || u >= 40;
      expect(isProtectedUnit('NTAG203', u), `page ${u}`).toBe(expected);
    }
  });
});

describe('identification by CC alone', () => {
  it('CC E1 10 12 00 still says NTAG213 (NTAG203 is told apart in identifyWith, not here)', () => {
    expect(kindFromCc(Uint8Array.from([0xe1, 0x10, 0x12, 0x00]))).toBe('NTAG213');
  });
});
