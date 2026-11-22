// Protected units and irreversible changes of an edit (src/shared/tag/risk.ts,
// design-cli-delta 変更 A): the gates of `nfcts write-units`. The judgement must be
// planWrites' own (plan.ts), plus the irreversible cases the plan only calls `warn`
// (CC OTP, CFGLCK, a MIFARE trailer no key can rewrite).
// Pure logic: no Electron, no reader. Run: node scripts/run-vitest.cjs run tests/cli-risk.test.ts
import { describe, expect, it } from 'vitest';
import { blankImage, classifyWriteRisk as fromIndex, planWrites } from '@shared/tag';
import { classifyWriteRisk } from '@shared/tag/risk';
import { encodeAccessBits, mifareTrailerBlock, ntagPages, specFor, type AccessBits, type TagKind } from '@shared/tags';
import type { TagImage } from '@shared/types';

const NTAG_UID = '04A1B2C3D4E5F6';
const MF_UID = 'A1B2C3D4';
const IDM = '0102030405060708';

function baseOf(kind: TagKind): TagImage {
  return blankImage(kind, kind.startsWith('NTAG') ? NTAG_UID : kind.startsWith('MIFARE') ? MF_UID : IDM);
}

/** edited = base with `bytes` written at (unit, offset). */
function edit(base: TagImage, changes: [unit: number, offset: number, bytes: number[]][]): Uint8Array {
  const size = specFor(base.kind).unitSize;
  const out = new Uint8Array(base.data);
  for (const [unit, offset, bytes] of changes) out.set(bytes, unit * size + offset);
  return out;
}

const access = (c: AccessBits['c']): number[] => Array.from(encodeAccessBits({ c, gpb: 0x69 }));
const DATA_OPEN: [number, number, number] = [0, 0, 0];

describe('classifyWriteRisk: NTAG21x', () => {
  const kind = 'NTAG213' as const;
  const p = ntagPages(kind); // dynLock 40, CFG0 41, CFG1 42, PWD 43, PACK 44

  it('a user page is neither protected nor irreversible', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[4, 0, [0x11, 0x22]]]))).toEqual({ protectedUnits: [], irreversible: [] });
  });

  it('page 2: setting a static lock bit is protected and irreversible', () => {
    const base = baseOf(kind);
    const r = classifyWriteRisk(kind, base, edit(base, [[2, 2, [0x10]]]));
    expect(r).toEqual({ protectedUnits: [2], irreversible: [{ unit: 2, code: 'LOCK_IRREVERSIBLE' }] });
  });

  it('page 2: an edit the plan will never write (UID check byte only / only clearing a lock bit) is not reported', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[2, 0, [0x00]]]))).toEqual({ protectedUnits: [], irreversible: [] });
    const locked = baseOf(kind);
    locked.data[2 * 4 + 2] = 0x10;
    expect(classifyWriteRisk(kind, locked, edit(locked, [[2, 2, [0x00]]]))).toEqual({ protectedUnits: [], irreversible: [] });
  });

  it('the CC page is OTP: any change is irreversible (the plan says only "warn" when it sets bits)', () => {
    const base = baseOf(kind);
    const setBits = edit(base, [[3, 3, [0x0f]]]);
    expect(planWrites(kind, base, setBits, { includeProtected: true }).warnings.find((w) => w.unit === 3)?.severity).toBe('warn');
    expect(classifyWriteRisk(kind, base, setBits)).toEqual({ protectedUnits: [3], irreversible: [{ unit: 3, code: 'CC_OTP' }] });
    const clearBit = edit(base, [[3, 0, [0xe0]]]); // E1 -> E0: an OTP bit cannot be cleared
    expect(classifyWriteRisk(kind, base, clearBit).irreversible).toEqual([{ unit: 3, code: 'CC_OTP' }]);
  });

  it('the dynamic lock page is irreversible', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[p.dynLock, 0, [0x01]]]))).toEqual({
      protectedUnits: [p.dynLock],
      irreversible: [{ unit: p.dynLock, code: 'LOCK_IRREVERSIBLE' }],
    });
  });

  it('CFG0 (AUTH0) and CFG1 (PROT, AUTHLIM) are protected, not irreversible', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[p.cfg0, 3, [0x10]]]))).toEqual({ protectedUnits: [p.cfg0], irreversible: [] });
    expect(classifyWriteRisk(kind, base, edit(base, [[p.cfg1, 0, [0x80 | 0x03]]]))).toEqual({ protectedUnits: [p.cfg1], irreversible: [] });
  });

  it('CFG1 setting CFGLCK is irreversible (CONFIG); a CFG1 change on a tag already CFGLCK-ed is not', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[p.cfg1, 0, [0x40]]]))).toEqual({
      protectedUnits: [p.cfg1],
      irreversible: [{ unit: p.cfg1, code: 'CONFIG' }],
    });
    const already = baseOf(kind);
    already.data[p.cfg1 * 4] = 0x40;
    expect(classifyWriteRisk(kind, already, edit(already, [[p.cfg1, 0, [0x40 | 0x80]]])).irreversible).toEqual([]);
  });

  it('PWD / PACK are protected, not irreversible (the password can be changed again)', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[p.pwd, 0, [0x1a, 0x2b, 0x3c, 0x4d]], [p.pack, 0, [0x12, 0x34]]]))).toEqual({
      protectedUnits: [p.pwd, p.pack],
      irreversible: [],
    });
  });

  it('a page locked on the tag is not reported (the plan refuses it as LOCKED)', () => {
    const base = baseOf(kind);
    base.data[2 * 4 + 2] = 0x10; // static lock of page 4
    const edited = edit(base, [[4, 0, [0x99]]]);
    expect(planWrites(kind, base, edited, { includeProtected: true }).forbiddenUnits).toEqual([4]);
    expect(classifyWriteRisk(kind, base, edited)).toEqual({ protectedUnits: [], irreversible: [] });
  });

  it('several units: ascending, each with its own reason', () => {
    const base = baseOf(kind);
    const edited = edit(base, [
      [p.pwd, 0, [0x1a, 0x2b, 0x3c, 0x4d]],
      [4, 0, [0x01]],
      [p.cfg1, 0, [0x40]],
      [3, 3, [0x0f]],
      [2, 3, [0x01]],
    ]);
    expect(classifyWriteRisk(kind, base, edited)).toEqual({
      protectedUnits: [2, 3, p.cfg1, p.pwd],
      irreversible: [
        { unit: 2, code: 'LOCK_IRREVERSIBLE' },
        { unit: 3, code: 'CC_OTP' },
        { unit: p.cfg1, code: 'CONFIG' },
      ],
    });
  });

  it('NTAG215 / NTAG216 use their own config pages', () => {
    for (const k of ['NTAG215', 'NTAG216'] as const) {
      const q = ntagPages(k);
      const base = baseOf(k);
      expect(classifyWriteRisk(k, base, edit(base, [[q.cfg1, 0, [0x40]]]))).toEqual({
        protectedUnits: [q.cfg1],
        irreversible: [{ unit: q.cfg1, code: 'CONFIG' }],
      });
    }
  });
});

describe('classifyWriteRisk: MIFARE Classic', () => {
  const kind = 'MIFARE_CLASSIC_1K' as const;
  const t = mifareTrailerBlock(1); // block 7

  it('a data block is neither protected nor irreversible; block 0 is forbidden (not reported)', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[4, 0, [0x42]]]))).toEqual({ protectedUnits: [], irreversible: [] });
    expect(classifyWriteRisk(kind, base, edit(base, [[0, 0, [0x00]]]))).toEqual({ protectedUnits: [], irreversible: [] });
  });

  it('a trailer that stays rewritable (new key B, or access "write with key B") is protected, not irreversible', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[t, 10, [0x11, 0x22, 0x33, 0x44, 0x55, 0x66]]]))).toEqual({ protectedUnits: [t], irreversible: [] });
    const writeB = edit(base, [[t, 6, access([DATA_OPEN, DATA_OPEN, DATA_OPEN, [0, 1, 1]])]]);
    expect(classifyWriteRisk(kind, base, writeB)).toEqual({ protectedUnits: [t], irreversible: [] });
    // data blocks read-only, but the trailer can still be rewritten with key A: reversible
    const dataRo = edit(base, [[t, 6, access([[0, 1, 0], [0, 1, 0], [0, 1, 0], [0, 0, 1]])]]);
    expect(classifyWriteRisk(kind, base, dataRo)).toEqual({ protectedUnits: [t], irreversible: [] });
  });

  it('a trailer no key can rewrite again closes the sector for good (TRAILER)', () => {
    const base = baseOf(kind);
    for (const c of [[1, 1, 0], [0, 1, 0], [1, 0, 1], [1, 1, 1]] as [number, number, number][]) {
      const edited = edit(base, [[t, 6, access([DATA_OPEN, DATA_OPEN, DATA_OPEN, c])]]);
      expect(planWrites(kind, base, edited, { includeProtected: true }).warnings.find((w) => w.unit === t)?.severity, c.join('')).toBe('warn');
      expect(classifyWriteRisk(kind, base, edited), c.join('')).toEqual({ protectedUnits: [t], irreversible: [{ unit: t, code: 'TRAILER' }] });
    }
  });

  // 2026-11-22 CLI review: 000 and 100 were judged by mifare.ts' TRAILER_TABLE ('A' / 'B'
  // there is who may write the KEYS) and passed as reversible. The datasheet's "access
  // bits: write" column is never for 000 / 010 / 100 / 110 / 111: with the data groups
  // read-only (010) and the trailer 000 or 100, that sector's data is read-only for good.
  it('access bits no key may write again (datasheet: all but 001 / 011 / 101) are irreversible: 000, 100, 110, 111, 010', () => {
    const base = baseOf(kind);
    const RO: [number, number, number] = [0, 1, 0];
    for (const c of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [1, 1, 1], [0, 1, 0]] as [number, number, number][]) {
      for (const data of [DATA_OPEN, RO]) {
        const edited = edit(base, [[t, 6, access([data, data, data, c])]]);
        expect(classifyWriteRisk(kind, base, edited), `${c.join('')} data ${data.join('')}`).toEqual({
          protectedUnits: [t],
          irreversible: [{ unit: t, code: 'TRAILER' }],
        });
      }
    }
  });

  it('001 / 011 (access bits rewritable with key A / B) stay reversible; 101 (keys frozen, the app never writes it again) does not', () => {
    const base = baseOf(kind);
    for (const c of [[0, 0, 1], [0, 1, 1]] as [number, number, number][]) {
      const edited = edit(base, [[t, 6, access([[0, 1, 0], [0, 1, 0], [0, 1, 0], c])]]);
      expect(classifyWriteRisk(kind, base, edited), c.join('')).toEqual({ protectedUnits: [t], irreversible: [] });
    }
    const keysFrozen = edit(base, [[t, 6, access([DATA_OPEN, DATA_OPEN, DATA_OPEN, [1, 0, 1]])]]);
    expect(classifyWriteRisk(kind, base, keysFrozen)).toEqual({ protectedUnits: [t], irreversible: [{ unit: t, code: 'TRAILER' }] });
  });

  it('a trailer already 000 / 100 on the tag: a new key with the same access bytes closes nothing more (not irreversible)', () => {
    for (const c of [[0, 0, 0], [1, 0, 0]] as [number, number, number][]) {
      const base = baseOf(kind);
      base.data.set(access([DATA_OPEN, DATA_OPEN, DATA_OPEN, c]), t * 16 + 6);
      const newKeyA = edit(base, [[t, 0, [0x11, 0x22, 0x33, 0x44, 0x55, 0x66]]]);
      expect(classifyWriteRisk(kind, base, newKeyA), c.join('')).toEqual({ protectedUnits: [t], irreversible: [] });
      // the same bytes but the trailer was not read: the safe side
      const unread: TagImage = { ...base, unitStatus: base.unitStatus.map((s, i) => (i === t ? 'error' : s)) };
      expect(classifyWriteRisk(kind, unread, newKeyA), `${c.join('')} unread`).toEqual({ protectedUnits: [t], irreversible: [{ unit: t, code: 'TRAILER' }] });
    }
  });

  it('a 4K 16-block sector trailer too', () => {
    const k = 'MIFARE_CLASSIC_4K' as const;
    const t32 = mifareTrailerBlock(32);
    const base = baseOf(k);
    expect(classifyWriteRisk(k, base, edit(base, [[t32, 6, access([DATA_OPEN, DATA_OPEN, DATA_OPEN, [1, 1, 1]])]]))).toEqual({
      protectedUnits: [t32],
      irreversible: [{ unit: t32, code: 'TRAILER' }],
    });
  });

  it('trailers the plan never writes are not reported: key A still the unknown 00, invalid access bits', () => {
    const unknownKeyA = baseOf(kind);
    unknownKeyA.data.fill(0, t * 16, t * 16 + 6); // as a real card returns it
    expect(classifyWriteRisk(kind, unknownKeyA, edit(unknownKeyA, [[t, 6, access([[0, 1, 0], DATA_OPEN, DATA_OPEN, [1, 1, 1]])]]))).toEqual({
      protectedUnits: [],
      irreversible: [],
    });
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[t, 6, [0x00, 0x00, 0x00]]]))).toEqual({ protectedUnits: [], irreversible: [] });
  });
});

describe('classifyWriteRisk: FeliCa Lite-S', () => {
  const kind = 'FELICA_LITE_S' as const;
  const MC = 15;
  const REG = 14;

  it('S_PAD blocks (incl. 3 / 7 / 11, not MIFARE trailers) are neither protected nor irreversible', () => {
    const base = baseOf(kind);
    for (const u of [0, 3, 7, 11, 13]) expect(classifyWriteRisk(kind, base, edit(base, [[u, 0, [0x5a]]])), String(u)).toEqual({ protectedUnits: [], irreversible: [] });
  });

  it('REG is protected for the command (design-cli-delta: "FeliCa の REG・MC"), not irreversible', () => {
    const base = baseOf(kind);
    expect(planWrites(kind, base, edit(base, [[REG, 0, [0x01]]]), { includeProtected: false }).protectedUnits).toEqual([]); // the screen's rule
    expect(classifyWriteRisk(kind, base, edit(base, [[REG, 0, [0x01]]]))).toEqual({ protectedUnits: [REG], irreversible: [] });
  });

  it('an MC change that protects nothing is protected, not irreversible', () => {
    const base = baseOf(kind);
    expect(classifyWriteRisk(kind, base, edit(base, [[MC, 3, [0x00]]]))).toEqual({ protectedUnits: [MC], irreversible: [] });
  });

  it('MC: a write-protect bit, a read-protect bit, or MC[2] leaving FF is irreversible (FELICA_MC, the plan says danger)', () => {
    const base = baseOf(kind);
    for (const ch of [
      [[MC, 8, [0x01]], [MC, 10, [0x01]]],
      [[MC, 6, [0x01]]],
      [[MC, 2, [0x00]]],
    ] as [number, number, number[]][][]) {
      expect(classifyWriteRisk(kind, base, edit(base, ch)), JSON.stringify(ch)).toEqual({ protectedUnits: [MC], irreversible: [{ unit: MC, code: 'FELICA_MC' }] });
    }
  });
});

describe('classifyWriteRisk: the same judgement as planWrites (no second copy)', () => {
  const cases: [TagKind, [number, number, number[]][]][] = [
    ['NTAG213', [[2, 2, [0x10]], [3, 3, [0x0f]], [40, 0, [0x01]], [41, 3, [0x10]], [42, 0, [0x40]], [43, 0, [1, 2, 3, 4]], [5, 0, [9]]]],
    ['NTAG213', [[0, 0, [0x00]], [2, 0, [0x00]]]],
    ['NTAG215', [[3, 0, [0xe0]], [130, 2, [0x01]]]],
    ['MIFARE_CLASSIC_1K', [[0, 0, [0]], [7, 6, access([DATA_OPEN, DATA_OPEN, DATA_OPEN, [1, 1, 0]])], [11, 6, [0, 0, 0]], [15, 10, [1, 2, 3, 4, 5, 6]], [4, 0, [1]]]],
    ['FELICA_LITE_S', [[15, 8, [0x03]], [14, 0, [1]], [3, 0, [1]]]],
  ];
  for (const [kind, changes] of cases) {
    it(`${kind}: ${JSON.stringify(changes.map((c) => c[0]))}`, () => {
      const base = baseOf(kind);
      const edited = edit(base, changes);
      const plan = planWrites(kind, base, edited, { includeProtected: true });
      const risk = classifyWriteRisk(kind, base, edited);
      // every unit the plan calls protected is protected here; nothing the plan forbids is
      for (const u of plan.protectedUnits) expect(risk.protectedUnits).toContain(u);
      for (const u of plan.forbiddenUnits) expect(risk.protectedUnits).not.toContain(u);
      // every danger the plan raises on a protected unit is irreversible here, under the plan's own code
      for (const w of plan.warnings) {
        if (w.severity === 'danger' && w.unit !== null && risk.protectedUnits.includes(w.unit)) {
          expect(risk.irreversible).toContainEqual({ unit: w.unit, code: w.code });
        }
      }
      // irreversible ⊆ protected, both ascending
      for (const c of risk.irreversible) expect(risk.protectedUnits).toContain(c.unit);
      expect([...risk.protectedUnits].sort((a, b) => a - b)).toEqual(risk.protectedUnits);
      expect(risk.irreversible.map((c) => c.unit)).toEqual([...risk.irreversible.map((c) => c.unit)].sort((a, b) => a - b));
    });
  }

  it('is exported from @shared/tag as well', () => {
    expect(fromIndex).toBe(classifyWriteRisk);
  });

  it('an edited image of the wrong size is a caller bug (throws)', () => {
    const base = baseOf('NTAG213');
    expect(() => classifyWriteRisk('NTAG213', base, new Uint8Array(10))).toThrow(/180 bytes/);
  });
});
