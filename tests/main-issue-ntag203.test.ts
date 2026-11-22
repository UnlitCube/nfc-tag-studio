// The issue engine on the REAL NfcService and the virtual reader with NTAG203 tags
// (2026-11-22): an NDEF template is laid out in the Type 2 user area from page 4 (never
// the MIFARE layout), a data schema at page 4, and a run that asks for NTAG password
// protection is refused before any tag (an NTAG203 has no password). No PC/SC.
// Run: node scripts/run-vitest.cjs run tests/main-issue-ntag203.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import type { IssueEvent, IssueJob, IssueLogEntry, NdefRecordDraft } from '../src/shared/types';
import { SCHEMA_FORMAT, SCHEMA_VERSION } from '../src/shared/schema/types';
import { readImageNdef } from '../src/shared/ndef';
import { bytesToUintBE } from '../src/shared/hex';
import { createIssueEngine, type IssueEngine } from '../src/main/issue/engine';
import { createNfcService } from '../src/main/nfc/service';
import type { NfcService } from '../src/main/nfc/contract';
import { OpError } from '../src/main/errors';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function memLog() {
  const entries: IssueLogEntry[] = [];
  return {
    entries,
    async append(e: IssueLogEntry) {
      entries.push(e);
    },
    list() {
      return [...entries].reverse();
    },
    issuedUids() {
      return new Set(entries.filter((e) => e.result === 'ok').map((e) => e.uid));
    },
    async clear() {
      entries.length = 0;
    },
  };
}

class Events {
  list: IssueEvent[] = [];
  private cursor = 0;
  emit = (e: IssueEvent): void => {
    this.list.push(structuredClone(e));
  };
  async next<T extends IssueEvent['type']>(type: T, ms = 5000): Promise<Extract<IssueEvent, { type: T }>> {
    const t0 = Date.now();
    for (;;) {
      for (let i = this.cursor; i < this.list.length; i++) {
        if (this.list[i].type === type) {
          this.cursor = i + 1;
          return this.list[i] as Extract<IssueEvent, { type: T }>;
        }
      }
      if (Date.now() - t0 > ms) throw new Error(`timeout waiting for "${type}"; events: ${this.list.map((e) => e.type).join(', ')}`);
      await sleep(5);
    }
  }
}

const OPTIONS: IssueJob['options'] = { verify: true, skipDuplicateUid: true, requireBlank: false, ntagProtect: null, mifareKeyIds: [], sound: false };

function ndefJob(): IssueJob {
  const records: NdefRecordDraft[] = [{ kind: 'uri', uri: 'https://example.com/t/{{seq:4}}' }];
  return { id: 'job-203', name: '203', kind: 'NTAG203', template: { type: 'ndef', records }, sequence: { start: 7, step: 1, next: 7 }, rows: null, rowIndex: 0, options: { ...OPTIONS }, limit: null };
}

function schemaJob(): IssueJob {
  return {
    id: 'job-203s',
    name: '203s',
    kind: 'NTAG203',
    template: {
      type: 'schema',
      inputs: {},
      schema: {
        format: SCHEMA_FORMAT,
        version: SCHEMA_VERSION,
        id: 'emp',
        name: 'emp',
        description: '',
        tagKinds: ['NTAG203'],
        area: { mode: 'raw', startUnit: 4 },
        size: 4,
        fields: [{ id: 'emp', label: 'emp', type: 'uint', offset: 0, length: 4, source: { kind: 'sequence', offset: 0 }, endian: 'be' }],
        createdAt: '2026-11-22T00:00:00.000Z',
        updatedAt: '2026-11-22T00:00:00.000Z',
      },
    },
    sequence: { start: 42, step: 1, next: 42 },
    rows: null,
    rowIndex: 0,
    options: { ...OPTIONS },
    limit: null,
  };
}

let svc: NfcService | null = null;
let engine: IssueEngine | null = null;

function makeEngine(s: NfcService, ev: Events): IssueEngine {
  let n = 0;
  engine = createIssueEngine({ nfc: s, log: memLog(), emit: ev.emit, newId: () => `id${++n}`, now: () => new Date(), lang: () => 'ja' });
  return engine;
}

afterEach(async () => {
  await engine?.stopAndWait(3000);
  engine = null;
  await svc?.dispose();
  svc = null;
});

describe('issue engine on NTAG203 tags (real service, virtual reader)', () => {
  it('an NDEF template: issued in the Type 2 user area (pages 4-39 only), read back as the URL with the number', async () => {
    svc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => true }, { pcsc: false });
    await svc.setSimulator({ enabled: true, kind: 'NTAG203' });
    const ev = new Events();
    makeEngine(svc, ev).start(ndefJob());
    await ev.next('waiting');
    await svc.simulatorTap(true);
    const ok = await ev.next('success', 5000);
    expect(ok.entry.seq).toBe(7);
    const img = await svc.readTag({});
    expect(img.kind).toBe('NTAG203');
    const ndef = readImageNdef(img);
    expect(ndef.state).toBe('records');
    expect(JSON.stringify(ndef)).toContain('example.com/t/0007');
    // Never past the user area: the dynamic lock and the counter stay as they were.
    expect(Array.from(img.data.subarray(40 * 4, 42 * 4))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('a data schema: the number at page 4', async () => {
    svc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => true }, { pcsc: false });
    await svc.setSimulator({ enabled: true, kind: 'NTAG203' });
    const ev = new Events();
    makeEngine(svc, ev).start(schemaJob());
    await ev.next('waiting');
    await svc.simulatorTap(true);
    const ok = await ev.next('success', 5000);
    expect(ok.entry.seq).toBe(42);
    const img = await svc.readTag({});
    expect(Number(bytesToUintBE(img.data.subarray(16, 20)))).toBe(42);
  });

  it('NTAG password protection asked for an NTAG203 run: refused before any tag (never issued unprotected without a word)', async () => {
    svc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => true }, { pcsc: false });
    const ev = new Events();
    const job = ndefJob();
    job.options.ntagProtect = { password: '12345678', pack: '0000', protectRead: false };
    let code = '';
    try {
      makeEngine(svc, ev).start(job);
    } catch (e) {
      code = e instanceof OpError ? e.code : String(e);
    }
    expect(code).toBe('INVALID_INPUT');
    expect(ev.list).toHaveLength(0);
    // The same job for an NTAG213 starts (the protection is NTAG21x's).
    makeEngine(svc, ev).start({ ...job, kind: 'NTAG213' });
    await ev.next('started');
  });
});
