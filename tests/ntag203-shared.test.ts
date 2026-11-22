// NTAG203 in the shared logic (src/shared/**, 2026-11-22): the NFC Forum Type 2
// behaviour the NTAG21x and the NTAG203 share (NDEF TLV area, lock bits, the write
// plan and its risks, the issue / schema user area, dumps) and what the NTAG203 does
// not have (CFG / PWD / PACK, GET_VERSION, signature, NFC counter).
// Page 40 lock bits: NXP NTAG203 product data sheet Rev. 3.0 (17 October 2011),
// section 8.5.2, Figure 7. Page 41: the 16-bit one-way counter (section 8.6).
import { describe, expect, it } from 'vitest';
import { factoryImage, specFor } from '@shared/tags';
import type { TagImage, UnitStatus, UnitWrite } from '@shared/types';
import {
  blankImage,
  buildNtagLockUserAreaWrites,
  buildNtagPasswordWrites,
  classifyWriteRisk,
  detectDumpFormat,
  exportBin,
  exportFlipper,
  importBin,
  importFlipper,
  isBlankDataArea,
  lockedUnitsOf,
  planWrites,
  readNtagConfig,
  readNtagLockState,
  redactSecrets,
} from '@shared/tag';
import { buildType2UserArea, defaultCc, encodeDrafts, planNdefWrite, readImageNdef, supportsNdef, type2Capacity } from '@shared/ndef';
import { SCHEMA_FORMAT, SCHEMA_VERSION, buildSchemaWrites, schemaAreaFromImage, schemaPresets, validateSchema } from '@shared/schema';
import type { DataSchema } from '@shared/schema';
import { findBadRows } from '@shared/issue/check';
import { cardTypeFromAtr } from '@shared/cardType';
import { hexToBytes } from '@shared/hex';

const UID = '04A1B2C3D4E5F6';
const hex = (b: Uint8Array | number[]) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, '0')).join('');
const page = (d: Uint8Array, p: number) => hex(d.subarray(p * 4, p * 4 + 4));
const units = (ws: UnitWrite[]) => ws.map((w) => w.unit);

/** A factory NTAG203 as read (every page ok), with optional page overrides (hex). */
function tag(pages: Record<number, string> = {}, status: Record<number, UnitStatus> = {}): TagImage {
  const img = blankImage('NTAG203', UID);
  for (const [p, h] of Object.entries(pages)) img.data.set(hexToBytes(h), Number(p) * 4);
  for (const [p, s] of Object.entries(status)) img.unitStatus[Number(p)] = s;
  return img;
}

function withPages(img: TagImage, pages: Record<number, string>): Uint8Array {
  const d = new Uint8Array(img.data);
  for (const [p, h] of Object.entries(pages)) d.set(hexToBytes(h), Number(p) * 4);
  return d;
}

function apply(img: TagImage, writes: UnitWrite[]): TagImage {
  const data = new Uint8Array(img.data);
  for (const w of writes) data.set(w.data, w.unit * 4);
  return { ...img, data };
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ---------------------------------------------------------------------------
// Lock bits (readNtagLockState / lockedUnitsOf)
// ---------------------------------------------------------------------------

describe('NTAG203 lock state (page 2 static lock, page 40 dynamic lock)', () => {
  it('a factory tag has nothing locked', () => {
    expect(readNtagLockState('NTAG203', tag().data)).toEqual({ lockedPages: [], ccLocked: false, blockLocked: false });
  });

  // Data sheet Figure 7, page 40 byte 0: bit 1 L 16-19, bit 2 L 20-23, bit 3 L 24-27,
  // bit 5 L 28-31, bit 6 L 32-35, bit 7 L 36-39 (bits 0 and 4: block-locking).
  it.each([
    [1, 16],
    [2, 20],
    [3, 24],
    [5, 28],
    [6, 32],
    [7, 36],
  ])('page 40 byte 0 bit %i locks the 4 pages from %i (and only them)', (bit, first) => {
    const st = readNtagLockState('NTAG203', tag({ 40: hex([1 << bit, 0, 0, 0]) }).data);
    expect(st.lockedPages).toEqual(range(first, first + 3));
    expect(st.blockLocked).toBe(false);
  });

  it('the block-locking bits (byte 0 bits 0 and 4, byte 1 bit 0) lock no page', () => {
    for (const lockBytes of ['01000000', '10000000', '00010000']) {
      const st = readNtagLockState('NTAG203', tag({ 40: lockBytes }).data);
      expect(st.lockedPages, lockBytes).toEqual([]);
      expect(st.blockLocked, lockBytes).toBe(true);
    }
  });

  it('page 40 byte 1 bit 4 locks the counter (page 41); the RFU bits and bytes 2-3 mean nothing', () => {
    expect(readNtagLockState('NTAG203', tag({ 40: '00100000' }).data).lockedPages).toEqual([41]);
    const rfu = readNtagLockState('NTAG203', tag({ 40: '00EEFFFF' }).data);
    expect(rfu).toEqual({ lockedPages: [], ccLocked: false, blockLocked: false });
  });

  it('every page-lock bit together locks 16-39, never the configuration-like pages 40-41', () => {
    const st = readNtagLockState('NTAG203', tag({ 40: 'EE000000' }).data);
    expect(st.lockedPages).toEqual(range(16, 39));
  });

  it('the static lock bytes are read as on the NTAG21x (CC, pages 4-15, block-locking)', () => {
    const st = readNtagLockState('NTAG203', tag({ 2: hex([0x00, 0x48, 0x18, 0x01]) }).data);
    expect(st.ccLocked).toBe(true);
    expect(st.lockedPages).toEqual([3, 4, 8]);
    expect(readNtagLockState('NTAG203', tag({ 2: hex([0x00, 0x48, 0x02, 0x00]) }).data).blockLocked).toBe(true);
  });

  it('lockedUnitsOf judges only lock pages that were read', () => {
    expect(lockedUnitsOf('NTAG203', tag({ 40: '02100000' }))).toEqual([16, 17, 18, 19, 41]);
    expect(lockedUnitsOf('NTAG203', tag({ 40: '02100000' }, { 40: 'denied' }))).toEqual([]);
  });

  it('"lock the user area" sets the static bytes and page 40 byte 0, keeping the counter unlocked', () => {
    const img = tag();
    const writes = buildNtagLockUserAreaWrites('NTAG203', img.data);
    expect(units(writes)).toEqual([2, 40]);
    const after = apply(img, writes).data;
    expect(page(after, 2).slice(0, 4)).toBe(page(img.data, 2).slice(0, 4)); // BCC1 + internal kept
    expect(page(after, 40)).toBe('FF000000');
    const st = readNtagLockState('NTAG203', after);
    expect(st.lockedPages).toEqual(range(3, 39));
    expect(st.lockedPages).not.toContain(41);
  });

  it('the NTAG21x-only builders refuse the NTAG203 (no CFG / PWD pages)', () => {
    expect(() => readNtagConfig('NTAG203', tag().data)).toThrow();
    expect(() => buildNtagPasswordWrites('NTAG203', tag().data, { password: '11223344', pack: 'AABB', auth0: 4, protectRead: false, authLimit: 0 })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Write plan (planWrites) and write risk (classifyWriteRisk)
// ---------------------------------------------------------------------------

describe('NTAG203 write plan', () => {
  it('a user page is a plain write; pages 0-1 (UID) are never written', () => {
    const base = tag();
    const plan = planWrites('NTAG203', base, withPages(base, { 0: '05000000', 1: '05000000', 10: 'A5A5A5A5' }), { includeProtected: true });
    expect(units(plan.writes)).toEqual([10]);
    expect(plan.forbiddenUnits).toEqual([0, 1]);
    expect(plan.warnings.filter((w) => w.code === 'UID_READONLY').map((w) => w.unit)).toEqual([0, 1]);
  });

  it('pages 2, 3 and 40 are protected and irreversible, like the NTAG21x lock / CC pages', () => {
    const base = tag();
    const edited = withPages(base, { 2: hex([0xff, 0xff, 0x10, 0x00]), 3: 'E1101201', 40: '02000000' });
    const off = planWrites('NTAG203', base, edited, { includeProtected: false });
    expect(off.writes).toEqual([]);
    expect(off.protectedUnits).toEqual([2, 3, 40]);
    const on = planWrites('NTAG203', base, edited, { includeProtected: true });
    // Page 2: the UID check byte and the internal byte always come from the tag (I1).
    expect(on.writes.find((w) => w.unit === 2)?.data).toEqual(Uint8Array.from([base.data[8], base.data[9], 0x10, 0x00]));
    expect(on.warnings.find((w) => w.unit === 2 && w.code === 'LOCK_IRREVERSIBLE')?.severity).toBe('danger');
    expect(on.warnings.find((w) => w.unit === 40)?.code).toBe('LOCK_IRREVERSIBLE');
    expect(on.warnings.find((w) => w.unit === 3)?.code).toBe('CC_OTP');
    const risk = classifyWriteRisk('NTAG203', base, edited);
    expect(risk.protectedUnits).toEqual([2, 3, 40]);
    expect(risk.irreversible).toEqual([
      { unit: 2, code: 'LOCK_IRREVERSIBLE' },
      { unit: 3, code: 'CC_OTP' },
      { unit: 40, code: 'LOCK_IRREVERSIBLE' },
    ]);
  });

  it('clearing a set lock bit is not possible: danger, and page 2 is not written', () => {
    const base = tag({ 2: hex([0x00, 0x48, 0x10, 0x00]) });
    const plan = planWrites('NTAG203', base, withPages(base, { 2: hex([0x00, 0x48, 0x00, 0x00]) }), { includeProtected: true });
    expect(plan.writes).toEqual([]);
    expect(plan.forbiddenUnits).toEqual([2]);
    expect(plan.warnings.some((w) => w.unit === 2 && w.severity === 'danger')).toBe(true);
  });

  it('the counter (page 41) at 0: writing its start value is protected, danger and irreversible', () => {
    const base = tag();
    const edited = withPages(base, { 41: '05000000' });
    const off = planWrites('NTAG203', base, edited, { includeProtected: false });
    expect(off.writes).toEqual([]);
    expect(off.protectedUnits).toEqual([41]);
    const on = planWrites('NTAG203', base, edited, { includeProtected: true });
    expect(units(on.writes)).toEqual([41]);
    expect(on.warnings.find((w) => w.unit === 41)).toMatchObject({ code: 'COUNTER', severity: 'danger' });
    expect(classifyWriteRisk('NTAG203', base, edited)).toEqual({ protectedUnits: [41], irreversible: [{ unit: 41, code: 'COUNTER' }] });
  });

  it('a started counter is never written: a write would be added to it, not set', () => {
    const base = tag({ 41: '03000000' });
    const plan = planWrites('NTAG203', base, withPages(base, { 41: '07000000' }), { includeProtected: true });
    expect(plan.writes).toEqual([]);
    expect(plan.forbiddenUnits).toEqual([41]);
    expect(plan.warnings).toEqual([expect.objectContaining({ unit: 41, code: 'COUNTER', severity: 'warn' })]);
    expect(classifyWriteRisk('NTAG203', base, withPages(base, { 41: '07000000' }))).toEqual({ protectedUnits: [], irreversible: [] });
  });

  it('a counter that was not read is not written either (its state is unknown)', () => {
    const base = tag({}, { 41: 'error' });
    const plan = planWrites('NTAG203', base, withPages(base, { 41: '01000000' }), { includeProtected: true });
    expect(plan.writes).toEqual([]);
    expect(plan.forbiddenUnits).toEqual([41]);
  });

  it('pages locked on the tag (page 40) are left out: user pages and the counter', () => {
    const base = tag({ 40: '04100000' }); // L 20-23 + counter lock
    const plan = planWrites('NTAG203', base, withPages(base, { 19: '11111111', 20: '22222222', 41: '01000000' }), { includeProtected: true });
    expect(units(plan.writes)).toEqual([19]);
    expect(plan.forbiddenUnits).toEqual([20, 41]);
    expect(plan.warnings.filter((w) => w.code === 'LOCKED').map((w) => w.unit)).toEqual([20, 41]);
  });

  it('order: data first, then the counter, then the lock pages', () => {
    const base = tag();
    const plan = planWrites('NTAG203', base, withPages(base, { 2: hex([0, 0, 0x10, 0]), 40: '02000000', 41: '01000000', 30: 'AAAAAAAA', 5: 'BBBBBBBB' }), {
      includeProtected: true,
    });
    expect(units(plan.writes)).toEqual([5, 30, 41, 2, 40]);
  });

  it('an edit of every page plans without throwing (no NTAG21x CFG page is looked up)', () => {
    const base = tag();
    const edited = new Uint8Array(base.data.length).fill(0x5a);
    expect(() => planWrites('NTAG203', base, edited, { includeProtected: true })).not.toThrow();
    expect(() => classifyWriteRisk('NTAG203', base, edited)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// NDEF (supportsNdef, TLV area, planNdefWrite, readImageNdef)
// ---------------------------------------------------------------------------

describe('NTAG203 NDEF', () => {
  const url = (u: string) => encodeDrafts([{ kind: 'uri', uri: u }]);

  it('is an NDEF tag: 144-byte area from page 4 (CC E1 10 12 00)', () => {
    expect(supportsNdef('NTAG203')).toBe(true);
    expect(type2Capacity('NTAG203')).toBe(141);
    expect(hex(defaultCc('NTAG203'))).toBe('E1101200');
    const area = buildType2UserArea('NTAG203', url('https://example.com/'));
    expect(area.length).toBe(144);
    expect(area[0]).toBe(0x03);
  });

  it('a factory tag reads as an empty NDEF (Lock Control TLV 01 03 A0 10 44, then 03 00 FE)', () => {
    expect(readImageNdef(tag())).toEqual({ state: 'empty' });
    expect(isBlankDataArea('NTAG203', tag().data)).toBe(true);
  });

  it('writing a URL plans only user pages (never 2, 3, 40, 41), and reads back', () => {
    const base = tag({ 41: '00000000' }); // as NTAG213 page 41 = CFG0 this would be "AUTH0 = 0"
    const plan = planNdefWrite(base, url('https://example.com/ntag203'));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    for (const u of units(plan.writes)) expect(u >= 4 && u <= 39, `page ${u}`).toBe(true);
    const after = apply(base, plan.writes);
    const ndef = readImageNdef(after);
    expect(ndef.state).toBe('records');
    expect(isBlankDataArea('NTAG203', after.data)).toBe(false);
  });

  it('a message that does not fit the 144-byte area is refused', () => {
    const plan = planNdefWrite(tag(), url(`https://example.com/${'a'.repeat(140)}`));
    expect(plan).toMatchObject({ ok: false, reason: 'too-large', capacity: 141 });
  });

  it('pages locked by page 40 are refused (locked); a message that stays before them is fine', () => {
    const base = tag({ 40: '02000000' }); // pages 16-19 locked
    expect(planNdefWrite(base, url(`https://example.com/${'b'.repeat(60)}`))).toMatchObject({ ok: false, reason: 'locked' });
    expect(planNdefWrite(base, url('https://e.jp/')).ok).toBe(true);
  });

  it('an unread page inside the NDEF makes it unreadable', () => {
    const after = apply(tag(), (planNdefWrite(tag(), url('https://example.com/ntag203')) as { writes: UnitWrite[] }).writes);
    after.unitStatus = after.unitStatus.slice();
    after.unitStatus[5] = 'denied';
    expect(readImageNdef(after)).toEqual({ state: 'unreadable' });
  });
});

// ---------------------------------------------------------------------------
// Issue / schema (the user area of a batch issue)
// ---------------------------------------------------------------------------

describe('NTAG203 batch issue and schemas', () => {
  const ndefSchema: DataSchema = {
    format: SCHEMA_FORMAT,
    version: SCHEMA_VERSION,
    id: 'n203',
    name: 'n203',
    description: '',
    tagKinds: ['NTAG203'],
    area: { mode: 'ndef', recordType: 'external', type: 'example.com:id' },
    size: 4,
    fields: [{ id: 'v', label: 'v', type: 'uint', offset: 0, length: 4, source: { kind: 'fixed', value: '258' }, endian: 'be' }],
    createdAt: '',
    updatedAt: '',
  };

  it('an NDEF schema writes the Type 2 user area (pages 4-39) and is read back from it', () => {
    const base = tag();
    const writes = buildSchemaWrites(ndefSchema, 'NTAG203', base.data, Uint8Array.from([0, 0, 1, 2]));
    expect(writes.length).toBeGreaterThan(0);
    for (const u of units(writes)) expect(u >= 4 && u <= 39, `page ${u}`).toBe(true);
    expect(schemaAreaFromImage(ndefSchema, apply(base, writes))).toEqual(Uint8Array.from([0, 0, 1, 2]));
  });

  it('a raw schema may not reach page 40 (dynamic lock)', () => {
    const raw = { ...ndefSchema, area: { mode: 'raw', startUnit: 38 }, size: 12 } as DataSchema;
    expect(() => buildSchemaWrites(raw, 'NTAG203', tag().data, new Uint8Array(12))).toThrow();
    const { issues } = validateSchema(raw, 'NTAG203');
    expect(issues.some((i) => i.code === 'PROTECTED_AREA')).toBe(true);
  });

  it('the NTAG presets are offered for the NTAG203 and fit it', () => {
    const ntag = schemaPresets('2026-11-22T00:00:00Z').filter((p) => p.tagKinds.includes('NTAG213'));
    expect(ntag.length).toBeGreaterThan(0);
    for (const p of ntag) {
      expect(p.tagKinds).toContain('NTAG203');
      expect(validateSchema(p, 'NTAG203').issues.filter((i) => i.severity === 'error')).toEqual([]);
    }
  });

  it('a bad-row check measures an NDEF template against the 141-byte capacity', () => {
    const big = findBadRows({
      template: { type: 'ndef', records: [{ kind: 'uri', uri: `https://example.com/${'c'.repeat(150)}` }] },
      kind: 'NTAG203',
      rows: null,
      rowStart: 0,
      next: 1,
      step: 1,
      now: new Date(2026, 10, 22),
    });
    expect(big.count).toBe(1);
    expect(big.first[0]).toMatchObject({ type: 'too-big', cap: 141 });
    const small = findBadRows({
      template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/{{seq}}' }] },
      kind: 'NTAG203',
      rows: null,
      rowStart: 0,
      next: 1,
      step: 1,
      now: new Date(2026, 10, 22),
    });
    expect(small.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Dumps, secrets, card type
// ---------------------------------------------------------------------------

describe('NTAG203 dumps', () => {
  it('a 168-byte raw image is an NTAG203 (UID from pages 0-1)', () => {
    const bin = exportBin(tag());
    expect(bin.length).toBe(168);
    expect(detectDumpFormat('tag.bin', bin)).toBe('bin');
    const img = importBin(bin);
    expect(img.kind).toBe('NTAG203');
    expect(img.uid).toBe(UID);
    expect(img.unitStatus.length).toBe(42);
  });

  it('Flipper: "NTAG/Ultralight type: NTAG203", 42 pages, no made-up GET_VERSION; round trip', () => {
    const src = tag({ 10: 'DEADBEEF' });
    const text = exportFlipper(src);
    expect(text).toContain('NTAG/Ultralight type: NTAG203');
    expect(text).toContain('Pages total: 42');
    expect(text).toContain('Mifare version: 00 00 00 00 00 00 00 00');
    const back = importFlipper(text);
    expect(back.kind).toBe('NTAG203');
    expect(back.uid).toBe(UID);
    expect(back.data).toEqual(src.data);
    expect(back.ntag).toBeUndefined();
    // Without the type line, 42 pages say NTAG203.
    const noType = importFlipper(text.replace('NTAG/Ultralight type: NTAG203\n', ''));
    expect(noType.kind).toBe('NTAG203');
  });

  it('has no secrets to clear (no PWD / PACK)', () => {
    const img = tag({ 41: '05000000', 39: 'FFFFFFFF' });
    expect(redactSecrets(img)).toEqual({ image: img, redacted: [] });
  });

  it('the ATR (the same as an NTAG213) says an NFC Forum Type 2 memory tag', () => {
    // Read from a real NTAG203 on a Sony PaSoRi 4.0 (2026-11-22).
    const atr = hexToBytes('3B8F8001804F0CA0000003060300030000000068');
    const t = cardTypeFromAtr(atr, 7);
    expect(t).toMatchObject({ form: 'memory', product: 'type2', nfcType: 2, radio: 'iso14443a' });
  });

  it('the factory image is what blankImage gives (shared with the simulator and the full reset)', () => {
    expect(blankImage('NTAG203', UID).data).toEqual(factoryImage('NTAG203', hexToBytes(UID)));
    expect(specFor('NTAG203').unitCount * 4).toBe(168);
  });
});
