// NTAG203 in the renderer (2026-11-22): the screens treat it as an NFC Forum Type 2
// tag (pages, CC, NDEF TLV area, lock bits) but never as an NTAG21x (no CFG, PWD,
// PACK, password, GET_VERSION, signature or NFC counter). 42 pages: UID 0-1 (never
// written), static lock 2, CC 3, user 4-39 (144 B), dynamic lock 40 and the one-way
// counter 41 - pages 2, 3, 40 and 41 are protected and every change to them is
// irreversible.
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { blankImage } from '@shared/tag';
import { encodeDrafts, tlvCapacity } from '@shared/ndef';
import { specFor } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import type { CardInfo, ReaderStatus, TagImage, UnitWrite } from '@shared/types';
import { DEFAULT_SETTINGS } from '@shared/types';
import { useAppStore } from '../src/renderer/src/store/app';
import type { TagDoc } from '../src/renderer/src/store/app';
import {
  copyCompareRange,
  initializeImage,
  isUidCheckByte,
  keepReadOnlyUnits,
  needsLockConfirmForWrites,
  planHexWrite,
  protectionUnits,
  rangeTouchesForbidden,
  restoreLockedBytes,
} from '../src/renderer/src/views/hex/model';
import { inspectUnit, structureSpans } from '../src/renderer/src/views/hex/inspect';
import { FlagEditor } from '../src/renderer/src/views/hex/FlagEditor';
import type { FlagEditorProps } from '../src/renderer/src/views/hex/FlagEditor';
import { HexView } from '../src/renderer/src/views/hex/HexView';
import { ntag203CounterBytes, type2LockBytes, type2LockSummary } from '../src/renderer/src/lib/type2';
import { planFactoryReset } from '../src/renderer/src/views/factory/model';
import { eraseModes, planErase } from '../src/renderer/src/views/erase/model';
import { nominalCapacity, planNdefWrite, readImageNdef } from '../src/renderer/src/views/ndef/ndefPages';
import { detailsReadOffered, docSummary } from '../src/renderer/src/components/shell/readerModel';
import { duplicateUnits, startChecks } from '../src/renderer/src/views/issue/model';
import type { StartCheckInput } from '../src/renderer/src/views/issue/model';
import { helpContent } from '../src/renderer/src/views/help/helpContent';

const K = 'NTAG203' as const;
const UID_A = '04A1B2C3D4E5F6';
const UID_B = '04C32485E647A8';

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const units = (ws: UnitWrite[]) => ws.map((w) => w.unit);

function apply(img: TagImage, writes: UnitWrite[]): TagImage {
  const size = specFor(img.kind).unitSize;
  const data = new Uint8Array(img.data);
  for (const w of writes) data.set(w.data, w.unit * size);
  return { ...img, data, unitStatus: [...img.unitStatus] };
}

/** A factory NTAG203 with a URL record written the way the NDEF editor writes it. */
function withUrl(uid = UID_A): TagImage {
  const blank = blankImage(K, uid);
  const p = planNdefWrite(blank, encodeDrafts([{ kind: 'uri', uri: 'https://example.com/ntag203' }]));
  if (!p.ok) throw new Error(`cannot plan NDEF on NTAG203: ${p.reason}`);
  return apply(blank, p.writes);
}

/** Set bytes of one page (a copy). */
function withPage(img: TagImage, page: number, bytes: number[]): TagImage {
  const data = new Uint8Array(img.data);
  data.set(bytes, page * 4);
  return { ...img, data, unitStatus: [...img.unitStatus] };
}

function doc(img: TagImage): TagDoc {
  return {
    image: { ...img, data: new Uint8Array(img.data) },
    original: { ...img, data: new Uint8Array(img.data), unitStatus: [...img.unitStatus] },
    source: { type: 'card', uid: img.uid },
    revision: 1,
  };
}

// ---------------------------------------------------------------------------
// Binary editor model
// ---------------------------------------------------------------------------

describe('binary editor: NTAG203 is a Type 2 tag', () => {
  it('page 2 bytes 0-1 (BCC1, internal) are read-only bytes, like on NTAG21x', () => {
    expect(isUidCheckByte(K, 8)).toBe(true);
    expect(isUidCheckByte(K, 9)).toBe(true);
    expect(isUidCheckByte(K, 10)).toBe(false);
    expect(rangeTouchesForbidden(K, 8, 9)).toBe(true);
    expect(rangeTouchesForbidden(K, 10, 11)).toBe(false);
    expect(rangeTouchesForbidden(K, 16, 40)).toBe(false);
  });

  it('restoreLockedBytes / keepReadOnlyUnits never change the UID pages or page 2 bytes 0-1 (I1)', () => {
    const img = blankImage(K, UID_A);
    const edited = new Uint8Array(img.data).fill(0x55);
    const r = restoreLockedBytes(K, edited, img.data);
    expect(Array.from(r.subarray(0, 10))).toEqual(Array.from(img.data.subarray(0, 10)));
    expect(r[10]).toBe(0x55); // static lock bytes are a protected area, not forbidden
    // Even with protected areas editable, bytes 8-9 stay as read.
    const k = keepReadOnlyUnits(K, edited, img.data, { locked: new Set(), protectedEditable: true });
    expect(k.changed).toBe(true);
    expect(Array.from(k.data.subarray(0, 10))).toEqual(Array.from(img.data.subarray(0, 10)));
    expect(k.data[10]).toBe(0x55);
    expect(k.data[41 * 4]).toBe(0x55); // the counter page is protected (editable here), not forbidden
  });

  it('"initialize the data area" clears pages 4-39 only, keeps the Lock Control TLV, and never touches pages 0-3, 40, 41', () => {
    // The factory Lock Control TLV (pages 4-5) followed by data up to page 39.
    let img = blankImage(K, UID_A);
    img.data.fill(0xaa, 21, 40 * 4);
    img = withPage(img, 40, [0x02, 0x00, 0x00, 0x00]);
    img = withPage(img, 41, [0x05, 0x00, 0x00, 0x00]);
    const next = initializeImage(K, img.data);
    // TLV 01 03 A0 10 44 kept, then 03 00 FE
    expect(Array.from(next.subarray(16, 24))).toEqual([0x01, 0x03, 0xa0, 0x10, 0x44, 0x03, 0x00, 0xfe]);
    expect(next.subarray(24, 40 * 4).every((b) => b === 0)).toBe(true);
    expect(Array.from(next.subarray(0, 16))).toEqual(Array.from(img.data.subarray(0, 16)));
    expect(Array.from(next.subarray(40 * 4, 42 * 4))).toEqual(Array.from(img.data.subarray(40 * 4, 42 * 4)));
  });

  it('protection units are the static and dynamic lock pages; the copy compares only their lock bytes', () => {
    expect(protectionUnits(K)).toEqual([2, 40]);
    expect(copyCompareRange(K, 2, 4)).toEqual([2, 4]);
    expect(copyCompareRange(K, 40, 4)).toEqual([0, 2]); // NTAG203 page 40 bytes 2-3 are not used
    expect(copyCompareRange(K, 41, 4)).toEqual([0, 4]);
    expect(copyCompareRange('NTAG213', 40, 4)).toEqual([0, 3]);
  });

  it('a copy onto another NTAG203 writes the data area only: no UID, no lock, CC or counter page', () => {
    const src = withPage(withUrl(UID_A), 41, [0x07, 0x00, 0x00, 0x00]);
    const target = blankImage(K, UID_B);
    const hp = planHexWrite({ kind: K, mode: 'copy', original: src, data: src.data, target, includeProtected: false });
    expect(hp.plan.writes.length).toBeGreaterThan(0);
    for (const u of units(hp.plan.writes)) expect(u >= 4 && u <= 39, `page ${u}`).toBe(true);
    // The counter differs but was not edited: never copied implicitly (I5).
    expect(hp.notCopied.protected).toContain(41);
  });

  it('writing the counter start value is irreversible: it needs the typed lock word', () => {
    const base = blankImage(K, UID_A);
    const data = new Uint8Array(base.data);
    data.set([0x01, 0x00], 41 * 4);
    const hp = planHexWrite({ kind: K, mode: 'same', original: base, data, includeProtected: true });
    expect(units(hp.plan.writes)).toEqual([41]);
    expect(needsLockConfirmForWrites(hp.plan)).toBe(true);
  });

  it('a counter that already started is not written, and the plan says so (excluded.counter)', () => {
    const base = withPage(blankImage(K, UID_A), 41, [0x03, 0x00, 0x00, 0x00]);
    const data = new Uint8Array(base.data);
    data.set([0x09, 0x00], 41 * 4);
    const hp = planHexWrite({ kind: K, mode: 'same', original: base, data, includeProtected: true });
    expect(hp.plan.writes).toEqual([]);
    expect(hp.excluded.counter).toEqual([41]);
  });
});

describe('inspector: NTAG203 pages', () => {
  it('the TLV structure of the user area is shown (Lock Control TLV, NDEF, terminator)', () => {
    const kinds = structureSpans(K, blankImage(K, UID_A).data, 'ja').map((s) => s.kind);
    expect(kinds).toContain('tlv-lock');
    expect(kinds).toContain('tlv-ndef');
    expect(kinds).toContain('terminator');
  });

  it('page 41 is the counter, page 40 the dynamic lock, page 3 the CC - no CFG / password groups', () => {
    const data = withPage(blankImage(K, UID_A), 41, [0x12, 0x34, 0x00, 0x00]).data;
    const c = inspectUnit(K, data, 41, 'ja');
    expect(c.groups.map((g) => g.label)).toEqual(['カウンタ（16 ビット）']);
    expect(c.groups[0].fields[0].value).toBe('12 34');
    expect(c.isProtected).toBe(true);
    const d = inspectUnit(K, data, 40, 'en');
    expect(d.groups.map((g) => g.label)).toEqual(['Dynamic lock bytes']);
    expect(inspectUnit(K, data, 3, 'en').groups.map((g) => g.label)).toEqual(['Capability Container (CC)']);
    expect(inspectUnit(K, data, 10, 'en').summary).toMatch(/User data area/);
    const labels = [2, 3, 40, 41].flatMap((u) => inspectUnit(K, data, u, 'en').groups.map((g) => g.label));
    expect(labels.join(' ')).not.toMatch(/CFG|Password/);
  });

  it('static lock bits on page 2 list the pages they lock', () => {
    const data = withPage(blankImage(K, UID_A), 2, [0, 0, 0x18, 0x01]).data; // keep bytes 0-1 irrelevant here
    const s = inspectUnit(K, data, 2, 'en');
    const locked = s.groups[0].fields.find((f) => f.name === 'Locked pages');
    expect(locked?.value).toBe('3, 4, 8');
  });
});

// ---------------------------------------------------------------------------
// Lock / counter display helpers
// ---------------------------------------------------------------------------

describe('lib/type2', () => {
  it('reads the lock bytes and the counter as stored', () => {
    let img = blankImage(K, UID_A);
    expect(type2LockBytes(K, img.data)).toEqual({ staticLock: [0, 0], dynamicLock: [0, 0], staticSet: false, dynamicSet: false });
    expect(type2LockSummary(img)).toBe('none');
    img = withPage(img, 40, [0x00, 0x10, 0xff, 0xff]); // bytes 2-3 are not lock bytes on NTAG203
    expect(type2LockBytes(K, img.data)?.dynamicLock).toEqual([0x00, 0x10]);
    expect(type2LockSummary(img)).toBe('set');
    expect(type2LockSummary(withPage(blankImage(K, UID_A), 40, [0, 0, 0xff, 0xff]))).toBe('none');
    expect(ntag203CounterBytes(K, withPage(img, 41, [0xab, 0xcd, 0, 0]).data)).toEqual([0xab, 0xcd]);
    expect(ntag203CounterBytes('NTAG213', img.data)).toBeNull();
    expect(type2LockBytes('MIFARE_CLASSIC_1K', new Uint8Array(1024))).toBeNull();
  });

  it('an unread lock page: the lock state is not known', () => {
    const img = blankImage(K, UID_A);
    img.unitStatus[40] = 'unread';
    expect(type2LockSummary(img)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Full reset / erase
// ---------------------------------------------------------------------------

describe('full reset: NTAG203 resets the user memory only', () => {
  it('a factory tag: nothing to write, nothing to report (no password pages to rewrite)', () => {
    const plan = planFactoryReset(blankImage(K, UID_A));
    expect(plan.block).toBeNull();
    expect(plan.writes).toEqual([]);
    expect(plan.unknowable).toEqual([]);
    expect(plan.alreadyFactory).toBe(true);
    expect(plan.issues).toEqual([]);
    expect(plan.reactivate).toBe(false);
  });

  it('user data goes back to the factory content; pages 0-3, 40 and 41 are never written', () => {
    const tag = withUrl();
    const plan = planFactoryReset(tag);
    expect(plan.block).toBeNull();
    expect(plan.writes.length).toBeGreaterThan(0);
    for (const u of units(plan.writes)) expect(u >= 4 && u <= 39, `page ${u}`).toBe(true);
    const after = apply(tag, plan.writes);
    expect(Array.from(after.data)).toEqual(Array.from(blankImage(K, UID_A).data));
    expect(plan.areas).toEqual([{ area: 'data', units: units(plan.writes) }]);
  });

  it('lock bits, a started counter and a changed CC are reported, not written', () => {
    let tag = withUrl();
    tag = withPage(tag, 2, [tag.data[8], tag.data[9], 0x10, 0x00]); // static lock: page 4
    tag = withPage(tag, 41, [0x05, 0x00, 0x00, 0x00]);
    tag = withPage(tag, 3, [0xe1, 0x10, 0x12, 0x0f]); // CC write access changed
    const plan = planFactoryReset(tag);
    expect(plan.issues.map((i) => i.code).sort()).toEqual(['cc-kept', 'counter-oneway', 'lock-bits', 'locked-units'].sort());
    for (const u of units(plan.writes)) expect([2, 3, 40, 41]).not.toContain(u);
    // page 4 is locked by the static lock bit: reported as locked, not written
    expect(units(plan.writes)).not.toContain(4);
  });

  it('pages that were not read are left as they are', () => {
    const tag = withUrl();
    tag.unitStatus[6] = 'unread';
    const plan = planFactoryReset(tag);
    expect(plan.issues).toContainEqual({ code: 'unread', units: [6] });
    expect(units(plan.writes)).not.toContain(6);
  });
});

describe('erase: NTAG203', () => {
  it('offers both ranges and never writes pages 0-3, 40 or 41', () => {
    expect(eraseModes(K)).toEqual(['ndef', 'all']);
    let tag = withUrl();
    tag = withPage(tag, 40, [0x00, 0x00, 0x00, 0x00]);
    tag = withPage(tag, 41, [0x05, 0x00, 0x00, 0x00]);
    for (const m of ['ndef', 'all'] as const) {
      const p = planErase(tag, m);
      expect(p.ok, m).toBe(true);
      if (!p.ok) continue;
      expect(p.writes.length, m).toBeGreaterThan(0);
      for (const u of units(p.writes)) expect(u >= 4 && u <= 39, `${m}: page ${u}`).toBe(true);
      const after = apply(tag, p.writes);
      expect(readImageNdef(after).state, m).toBe('empty');
      expect(Array.from(after.data.subarray(40 * 4))).toEqual(Array.from(tag.data.subarray(40 * 4)));
    }
  });

  it('a factory tag is already erased in both ranges', () => {
    const blank = blankImage(K, UID_A);
    for (const m of ['ndef', 'all'] as const) {
      const p = planErase(blank, m);
      expect(p.ok && p.writes.length, m).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// NDEF, batch issue, home summary
// ---------------------------------------------------------------------------

describe('NDEF / batch issue / home summary', () => {
  it('the NDEF capacity meter uses the 144-byte area (CC 0x12)', () => {
    expect(nominalCapacity(K)).toBe(tlvCapacity(144));
    expect(nominalCapacity(K)).toBe(nominalCapacity('NTAG213'));
  });

  it('batch issue: an NDEF template is allowed; duplicate mode copies pages 4-39 only', () => {
    const reader: ReaderStatus = {
      service: 'ok',
      serviceMessage: null,
      readers: [{ name: 'R1', likelyContactless: true, cardPresent: false, inUse: false, atr: null, virtual: false }],
      selectedReader: null,
      activeReader: 'R1',
      activeReason: 'auto-first',
      driverMode: 'auto',
      card: null,
      cardState: 'absent',
      cardError: null,
      ignoredRealReader: null,
      busy: null,
      simulator: { enabled: false, kind: 'NTAG213', present: false, uid: '' },
    };
    const base: StartCheckInput = {
      reader,
      busyOp: null,
      template: 'ndef',
      templateReady: true,
      kind: K,
      seqOk: true,
      limitOk: true,
      csv: null,
      rowStart: 0,
      csvColumns: [],
      badRows: null,
      mifareKeys: 0,
      badPassword: false,
      sourceUid: null,
    };
    expect(startChecks(base).filter((c) => c.level === 'block').map((c) => c.code)).toEqual([]);
    expect(startChecks({ ...base, kind: 'FELICA_LITE_S' }).map((c) => c.code)).toContain('ndef-kind');
    expect(duplicateUnits(K)).toEqual(range(4, 39));
  });

  it('home summary: 144 bytes, NDEF, lock state, and "no password feature"', () => {
    const s = docSummary(doc(blankImage(K, UID_A)), null);
    expect(s.userBytes).toBe(144);
    expect(s.unit).toBe('page');
    expect(s.ndefApplicable).toBe(true);
    expect(s.ndefRecords).toBe(0);
    expect(s.locks).toBe('none');
    expect(s.noPassword).toBe(true);
    expect(docSummary(doc(withUrl()), null).ndefRecords).toBe(1);
    expect(docSummary(doc(withPage(blankImage(K, UID_A), 40, [0x02, 0, 0, 0])), null).locks).toBe('set');
    // NTAG21x: the lock row too, but it has a password feature.
    const n = docSummary(doc(blankImage('NTAG213', UID_A)), null);
    expect(n.locks).toBe('none');
    expect(n.noPassword).toBe(false);
    expect(docSummary(doc(blankImage('MIFARE_CLASSIC_1K', '0A1B2C3D')), null).locks).toBeNull();
  });

  it('"Look closer" (GET_VERSION / READ_SIG / READ_CNT) is never offered for an NTAG203', () => {
    const card = (kind: TagKind): CardInfo => ({
      readerName: 'P4',
      uid: UID_A,
      atr: '3B8F8001804F0CA0000003060300030000000068',
      kind,
      kindSource: 'cc',
      version: null,
      rawCommands: false,
      rawSession: true,
      driver: 'storage',
      detectedAt: 1,
    });
    const st = (kind: TagKind): ReaderStatus => ({
      service: 'ok',
      serviceMessage: null,
      readers: [{ name: 'P4', likelyContactless: true, cardPresent: true, inUse: false, atr: null, virtual: false }],
      selectedReader: null,
      activeReader: 'P4',
      activeReason: 'auto-card',
      driverMode: 'auto',
      card: card(kind),
      cardState: 'ready',
      cardError: null,
      ignoredRealReader: null,
      busy: null,
      simulator: { enabled: false, kind: 'NTAG213', present: false, uid: '' },
      activeRawSession: true,
    });
    expect(detailsReadOffered(st('NTAG213'))).toBe(true);
    expect(detailsReadOffered(st(K))).toBe(false);
  });

  it('help names the NTAG203 in both languages', () => {
    for (const lang of ['ja', 'en'] as const) {
      const text = JSON.stringify(helpContent(lang));
      expect(text, lang).toContain('NTAG203');
    }
  });
});

// ---------------------------------------------------------------------------
// Rendered (SSR): the parameter panel and the binary editor
// ---------------------------------------------------------------------------

function syncStore() {
  // zustand renders the INITIAL state on the server: copy the live state into it.
  Object.assign(useAppStore.getInitialState(), useAppStore.getState());
}

beforeEach(() => {
  useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, language: 'ja', advancedMode: true }, doc: null, reader: null, busyOp: null, lastWrite: null });
});

describe('FlagEditor render: NTAG203 shows the locks and the counter only', () => {
  function flags(data: Uint8Array): string {
    syncStore();
    const props: FlagEditorProps = {
      kind: K,
      data,
      original: data,
      unit: 4,
      advanced: true,
      protectedEditable: true,
      onEnableProtected: () => {},
      busy: false,
      onApply: () => {},
      confirm: async () => false,
    };
    return renderToStaticMarkup(createElement(FlagEditor, props));
  }

  it('no password, AUTH0, AUTHLIM, mirror or CFGLCK controls - the lock and counter bytes as they are', () => {
    const data = withPage(withPage(blankImage(K, UID_A), 40, [0x02, 0x00, 0, 0]), 41, [0x0a, 0x00, 0, 0]).data;
    const html = flags(data);
    expect(html).toContain('data-testid="flags-ntag203"');
    expect(html).not.toContain('flags-auth0');
    expect(html).not.toContain('flags-pw-panel');
    expect(html).not.toContain('CFGLCK');
    expect(html).not.toMatch(/<input|<select/);
    expect(html).toMatch(/data-testid="flags-ntag203-static">00 00</);
    expect(html).toMatch(/data-testid="flags-ntag203-dynamic">02 00</);
    expect(html).toMatch(/data-testid="flags-ntag203-counter">0A 00</);
    expect(html).toContain('パスワードや設定（CFG）のページはありません');
  });
});

describe('HexView render: NTAG203', () => {
  it('colours the counter page, names it in the legend, and offers no password field', () => {
    useAppStore.getState().openImage(blankImage(K, UID_A), { type: 'card', uid: UID_A });
    syncStore();
    const html = renderToStaticMarkup(createElement(HexView));
    expect(html).toContain('region-counter');
    expect(html).toContain('カウンタ（片方向・16 ビット）');
    expect(html).toContain('region-dynlock');
    expect(html).not.toContain('data-testid="hex-pw"');
    expect(html).not.toContain('パスワードを入力');
    expect(html).toContain('data-testid="flags-ntag203"');
  });
});
