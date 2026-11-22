// IssueEngine.issueOnce on the REAL NfcService with the virtual reader (design-cli
// §5.4): the app's timings (identification settle, the default 400 ms removal
// settle window). PC/SC is never started (no APDU to the dev PC's readers / tokens).
// The scripted-reader cases (half-written, rejections, BUSY, ...) are in
// tests/issue-engine.test.ts ("issueOnce").
import { afterEach, describe, expect, it } from 'vitest';
import type { IssueEvent, IssueJob, IssueLogEntry, ReaderStatus } from '../src/shared/types';
import { SCHEMA_FORMAT, SCHEMA_VERSION } from '../src/shared/schema/types';
import { bytesToUintBE } from '../src/shared/hex';
import { createIssueEngine, type IssueEngine } from '../src/main/issue/engine';
import { createNfcService } from '../src/main/nfc/service';
import type { NfcService } from '../src/main/nfc/contract';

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
    issuedUids(jobId?: string) {
      return new Set(entries.filter((e) => e.result === 'ok' && (!jobId || e.jobId === jobId)).map((e) => e.uid));
    },
    async clear() {
      entries.length = 0;
    },
  };
}

function statusWhere(s: NfcService, pred: (st: ReaderStatus) => boolean, ms = 4000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    if (pred(s.getStatus())) return resolve(s.getStatus());
    const t = setTimeout(() => {
      off();
      reject(new Error(`status never matched (cardState ${s.getStatus().cardState})`));
    }, ms);
    const off = s.onStatus((st) => {
      if (!pred(st)) return;
      clearTimeout(t);
      off();
      resolve(st);
    });
  });
}

function job(start: number): IssueJob {
  return {
    id: 'tpl-svc',
    name: 'svc',
    kind: 'NTAG215',
    template: {
      type: 'schema',
      schema: {
        format: SCHEMA_FORMAT,
        version: SCHEMA_VERSION,
        id: 'emp',
        name: '社員ID',
        description: '',
        tagKinds: ['NTAG215'],
        area: { mode: 'raw', startUnit: 4 },
        size: 4,
        fields: [{ id: 'emp', label: '社員ID', type: 'uint', offset: 0, length: 4, source: { kind: 'sequence', offset: 0 }, endian: 'be' }],
        createdAt: '2026-11-22T00:00:00.000Z',
        updatedAt: '2026-11-22T00:00:00.000Z',
      },
      inputs: {},
    },
    sequence: { start, step: 1, next: start },
    rows: null,
    rowIndex: 0,
    options: { verify: true, skipDuplicateUid: true, requireBlank: false, ntagProtect: null, mifareKeyIds: [], sound: false },
    limit: null,
  };
}

let svc: NfcService | null = null;
let engine: IssueEngine | null = null;

afterEach(async () => {
  await engine?.stopAndWait(3000);
  engine = null;
  await svc?.dispose();
  svc = null;
});

function make() {
  svc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => false }, { pcsc: false });
  const log = memLog();
  const screen: IssueEvent[] = [];
  let n = 0;
  engine = createIssueEngine({ nfc: svc, log, emit: (e) => screen.push(e), newId: () => `id${++n}`, now: () => new Date(), lang: () => 'ja' });
  return { s: svc, e: engine, log, screen };
}

async function seqOnTag(s: NfcService): Promise<number> {
  const img = await s.readTag({});
  return Number(bytesToUintBE(img.data.subarray(16, 20)));
}

describe('issueOnce on the real service (virtual reader)', () => {
  it('present-or-next with --wait 0 right after placing: the identification is waited for, then the tag is issued', async () => {
    const { s, e, screen } = make();
    await s.simulatorNewTag('NTAG215'); // identification still running
    const r = await e.issueOnce(job(7), { signal: new AbortController().signal, placement: 'present-or-next', waitMs: 0 });
    expect(r.outcome).toBe('issued');
    expect(r.entry?.seq).toBe(7);
    expect(await seqOnTag(s)).toBe(7);
    expect(screen).toEqual([]); // the window's channel never sees it
  }, 15_000);

  it("'new': the tag there at the start stays unwritten until it really left (400 ms settle); the next tag is issued", async () => {
    const { s, e } = make();
    await s.simulatorNewTag('NTAG215');
    const first = (await statusWhere(s, (st) => st.cardState === 'ready')).card!.uid;
    const events: IssueEvent[] = [];
    const p = e.issueOnce(job(1), { signal: new AbortController().signal, placement: 'new', waitMs: 8000, onEvent: (ev) => events.push(ev) });
    // a short drop-out of the same tag is not a removal
    await s.simulatorTap(false);
    await sleep(60);
    await s.simulatorTap(true);
    await sleep(900);
    expect(events.some((ev) => ev.type === 'writing')).toBe(false);
    // really taken off, then a new tag
    await s.simulatorTap(false);
    await sleep(600);
    await s.simulatorNewTag('NTAG215');
    const r = await p;
    expect(r.outcome).toBe('issued');
    expect(r.tag?.uid).not.toBe(first);
  }, 20_000);

  it('nothing on the reader with --wait 0: NO_CARD at once', async () => {
    const { s, e } = make();
    await s.setSimulator({ enabled: true, kind: 'NTAG215' });
    await statusWhere(s, (st) => st.cardState === 'absent');
    const t0 = Date.now();
    const r = await e.issueOnce(job(1), { signal: new AbortController().signal, placement: 'present-or-next', waitMs: 0 });
    expect(r.code).toBe('NO_CARD');
    expect(Date.now() - t0).toBeLessThan(1000);
  }, 15_000);
});
