// `nfcts issue` / `nfcts check-template` (design-cli §5, design-cli-delta 変更 C.3) on
// the REAL NfcService with the virtual reader (PC/SC never started: no APDU to the
// dev PC's readers / tokens) and the real issue log in a temp userData. The
// context is built here by hand (the executor / context builder are another
// agent's); resolveKeySelection is a stand-in with the contract's shape.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliKeys, CliContext, CliRequestOf, CommonOptions, CliCommandArgs } from '../src/main/cli/types';
import { DEFAULT_COMMON_OPTIONS } from '../src/main/cli/types';
import type { CliProgressEvent } from '../src/shared/cli';
import { exitCodeOf } from '../src/shared/cli';
import { DEFAULT_SETTINGS, type IssueLogEntry, type MifareKeyEntry, type ReaderStatus } from '../src/shared/types';
import { ISSUE_TEMPLATE_FORMAT } from '../src/shared/issue';
import { readImageNdef } from '../src/shared/ndef';
import type { NfcService } from '../src/main/nfc/contract';
import type { ReaderOwnerHandle } from '../src/main/services/reader-owner';
import type { IssueOnceRunner } from '../src/main/issue/once-types';

const env = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => env.dir } }));
// Stand-in for cli-commands' resolveKeySelection (same contract): built-in keys first, then each label exactly once.
vi.mock('../src/main/cli/keys', () => ({
  resolveKeySelection(keys: CliKeys, sel: { keyIds: string[]; keyLabels: string[] }) {
    const all = keys.list();
    const ids = all.filter((k) => k.builtin).map((k) => k.id);
    for (const label of sel.keyLabels) {
      const hits = all.filter((k) => k.label === label);
      if (hits.length === 0) return { ok: false, reason: 'key-label-missing', name: label };
      if (hits.length > 1) return { ok: false, reason: 'key-label-ambiguous', name: label };
      if (!ids.includes(hits[0].id)) ids.push(hits[0].id);
    }
    return { ok: true, ids };
  },
}));

const { createIssueLog } = await import('../src/main/services/issuelog');
const { createNfcService } = await import('../src/main/nfc/service');
const { createSimulatorBackend } = await import('../src/main/nfc/simulator');
const { issueCommand } = await import('../src/main/cli/commands/issue');
const { checkTemplateCommand } = await import('../src/main/cli/commands/checkTemplate');
const { createIssueEngine } = await import('../src/main/issue/engine');
const { OpError } = await import('../src/main/errors');

type IssueArgs = CliCommandArgs['issue'];

let svc: NfcService | null = null;

beforeEach(() => {
  env.dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-issue-'));
});
afterEach(async () => {
  await svc?.dispose();
  svc = null;
  rmSync(env.dir, { recursive: true, force: true });
});

const KEYS: MifareKeyEntry[] = [
  { id: 'k-factory', label: '工場出荷時の鍵', masked: 'FFFF••••••FF', builtin: true },
  { id: 'k-shop', label: '店の鍵', masked: 'A1B2••••••F6', builtin: false },
];
const cliKeys: CliKeys = { list: () => KEYS, resolve: () => [] };

function statusWhere(s: NfcService, pred: (st: ReaderStatus) => boolean, ms = 4000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    const now = s.getStatus();
    if (pred(now)) return resolve(now);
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

function service(): NfcService {
  svc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => false }, { pcsc: false, simulator: createSimulatorBackend() });
  return svc;
}

/** A fresh factory-blank virtual tag on the reader, identified. Returns its UID. */
async function newTag(s: NfcService, kind: 'NTAG215' | 'NTAG213' = 'NTAG215'): Promise<string> {
  await s.simulatorNewTag(kind);
  const uid = s.getStatus().simulator.uid;
  await statusWhere(s, (st) => st.cardState === 'ready' && st.card?.uid === uid);
  return uid;
}

async function tagUri(s: NfcService): Promise<string | null> {
  const img = await s.readTag({});
  const n = readImageNdef(img);
  if (n.state !== 'records') return null;
  const d = n.drafts[0];
  return d.kind === 'uri' ? d.uri : null;
}

function writeTemplate(over: Record<string, unknown> = {}, name = 'member.nfcissue'): string {
  const path = join(env.dir, name);
  writeFileSync(
    path,
    JSON.stringify({
      format: ISSUE_TEMPLATE_FORMAT,
      version: 1,
      id: 'tpl-member',
      name: '会員証',
      kind: 'NTAG215',
      template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/m/{{seq:4}}' }] },
      sequence: { start: 1, step: 1 },
      csv: null,
      options: { verify: true, requireBlank: false, skipDuplicateUid: true },
      mifare: null,
      savedAt: '2026-11-22T00:00:00Z',
      appVersion: '0.1.3',
      ...over,
    }),
  );
  return path;
}

const CSV_TEMPLATE = {
  template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/m/{{csv:member_no}}' }] },
  csv: { columns: ['member_no'] },
};

function writeCsv(lines: string[], name = 'rows.csv'): string {
  const path = join(env.dir, name);
  writeFileSync(path, `${lines.join('\r\n')}\r\n`);
  return path;
}

interface CtxOpts {
  args?: Partial<IssueArgs>;
  common?: Partial<CommonOptions>;
  nfc: NfcService;
  issueLog: Awaited<ReturnType<typeof createIssueLog>>;
  issue?: IssueOnceRunner | null;
  via?: 'local' | 'gui';
  userDataIsDefault?: boolean;
  signal?: AbortSignal;
}

function issueCtx(o: CtxOpts) {
  const progress: CliProgressEvent[] = [];
  const states: string[] = [];
  const owner = { role: 'cli', pipeName: 'x', setState: (s: string) => states.push(s), onGuiHello: () => () => {}, serveRuns() {}, release: async () => {} } as unknown as ReaderOwnerHandle;
  const ctx: CliContext<CliRequestOf<'issue'>> = {
    request: {
      command: 'issue',
      common: { ...DEFAULT_COMMON_OPTIONS, simulator: { kind: 'NTAG215' }, ...o.common },
      args: { template: '', csv: null, csvRow: null, row: null, inputs: null, requireBlank: false, resolvePending: null, preview: false, ...o.args },
    },
    io: { writeStdout: async () => {}, writeStderr: () => {}, readStdin: () => '' },
    lang: 'ja',
    settings: { ...DEFAULT_SETTINGS },
    nfc: o.nfc,
    keys: cliKeys,
    issueLog: o.issueLog,
    issue: o.issue ?? null,
    refusedPasswords: { available: false, has: () => false, add: async () => {}, forget: async () => {} },
    history: { append: async () => {} },
    via: o.via ?? 'local',
    owner: o.via === 'gui' ? null : owner,
    signal: o.signal ?? new AbortController().signal,
    userDataDir: env.dir,
    userDataIsDefault: o.userDataIsDefault ?? false,
    simulator: null,
    app: { version: '0.0.0-test', isPackaged: false },
    progress: (e) => progress.push(e),
    log: () => {},
    now: () => Date.now(),
  };
  return { ctx, progress, states };
}

function checkCtx(o: { template: string; csv?: string | null }) {
  const { ctx } = issueCtx({ nfc: null as unknown as NfcService, issueLog: null as never });
  return { ...ctx, request: { command: 'check-template' as const, common: { ...DEFAULT_COMMON_OPTIONS }, args: { template: o.template, csv: o.csv ?? null } } };
}

function progressFile(): { jobs: Record<string, { next: number | null; rowIndex: number; csvSha256: string | null; pending: unknown }> } {
  return JSON.parse(readFileSync(join(env.dir, 'cli-issue-progress.json'), 'utf8'));
}

type Result = { outcome: string | null; seq: number | null; row: number | null; next: { seq: number | null; row: number | null }; previous: { seq: number | null } | null; voided: number[]; preview: boolean };

describe('nfcts issue: one tag per call', () => {
  it('issues the tag on the reader; the same tag again = 30 (duplicate) and stays as it was; a new tag gets the next number', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    const uid1 = await newTag(s);
    const a = issueCtx({ nfc: s, issueLog: log, args: { template } });
    const r1 = await issueCommand.run(a.ctx);
    expect(r1.code).toBeNull();
    expect(r1.wrote).toBe('all');
    expect(r1.write?.verified).toBe(true);
    expect(r1.write?.planned.length).toBeGreaterThan(0);
    expect(r1.tag?.uid).toBe(uid1);
    expect((r1.result as Result).seq).toBe(1);
    expect((r1.result as Result).next.seq).toBe(2);
    expect(await tagUri(s)).toBe('https://example.com/m/0001');
    expect(a.progress.map((e) => e.type)).toEqual(['waiting', 'tag', 'writing']);
    expect(a.states).toEqual(['waiting', 'writing', 'idle']);
    expect(progressFile().jobs['tpl-member']).toMatchObject({ next: 2, pending: null });

    // left on the reader, called again: never a second number
    const r2 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(r2.code).toBe('DUPLICATE_UID');
    expect(exitCodeOf(r2.code)).toBe(30);
    expect(r2.wrote).toBe('none');
    expect((r2.result as Result).previous?.seq).toBe(1);
    expect(await tagUri(s)).toBe('https://example.com/m/0001');

    await newTag(s);
    const r3 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(r3.code).toBeNull();
    expect((r3.result as Result).seq).toBe(2);
    expect(await tagUri(s)).toBe('https://example.com/m/0002');
  }, 20_000);

  it('always refuses duplicates, even when the template says skipDuplicateUid: false', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate({ options: { verify: false, requireBlank: false, skipDuplicateUid: false } });
    await newTag(s);
    expect((await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx)).code).toBeNull();
    const again = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(again.code).toBe('DUPLICATE_UID');
  }, 20_000);

  it('continues across "processes" (the service and the issue log made again): no number twice', async () => {
    const template = writeTemplate();
    let s = service();
    let log = await createIssueLog();
    await newTag(s);
    await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    await s.dispose();
    s = service();
    log = await createIssueLog();
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect((r.result as Result).seq).toBe(2);
  }, 20_000);

  it("the caller's own row (request.row) fills {{csv:...}} and needs no memory; a row without the column = 2", async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate(CSV_TEMPLATE);
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, row: { member_no: 'M-77' } } }).ctx);
    expect(r.code).toBeNull();
    expect(await tagUri(s)).toBe('https://example.com/m/M-77');
    const bad = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, row: { other: 'x' } } }).ctx);
    expect(bad.code).toBe('USAGE');
    const none = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(none.code).toBe('USAGE');
  }, 20_000);

  it('--csv: the rows go on per call; a changed CSV needs --row (5); --row cannot go back (2); past the end = 33', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate(CSV_TEMPLATE);
    const csv = writeCsv(['member_no,name', 'A1,x', 'A2,y']);
    await newTag(s);
    const r1 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv } }).ctx);
    expect((r1.result as Result).row).toBe(1);
    expect(await tagUri(s)).toBe('https://example.com/m/A1');
    await newTag(s);
    const r2 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv } }).ctx);
    expect((r2.result as Result).row).toBe(2);
    expect(await tagUri(s)).toBe('https://example.com/m/A2');
    expect(progressFile().jobs['tpl-member'].rowIndex).toBe(2);
    await newTag(s);
    const r3 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv } }).ctx);
    expect(r3.code).toBe('ROWS_EXHAUSTED');
    expect(exitCodeOf(r3.code)).toBe(33);
    const back = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv, csvRow: 1 } }).ctx);
    expect(back.code).toBe('USAGE');
    const csv2 = writeCsv(['member_no,name', 'B1,x', 'B2,y', 'B3,z'], 'rows2.csv');
    const changed = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv: csv2 } }).ctx);
    expect(changed).toMatchObject({ code: 'TEMPLATE_INVALID', reason: 'csv-changed' });
    const fromRow = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv: csv2, csvRow: 2 } }).ctx);
    expect(fromRow.code).toBeNull();
    expect(await tagUri(s)).toBe('https://example.com/m/B2');
    expect(progressFile().jobs['tpl-member'].rowIndex).toBe(2);
  }, 30_000);

  it('a CSV that is not UTF-8 (Shift_JIS) = 5 csv-encoding, nothing written', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate(CSV_TEMPLATE);
    const path = join(env.dir, 'sjis.csv');
    writeFileSync(path, Buffer.from([...Buffer.from('member_no\r\n'), 0x89, 0xef, 0x88, 0xf5, 0x0d, 0x0a]));
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, csv: path } }).ctx);
    expect(r).toMatchObject({ code: 'TEMPLATE_INVALID', reason: 'csv-encoding', wrote: 'none' });
    expect(await tagUri(s)).toBeNull();
  }, 20_000);

  it('the pending reservation is written before the first unit is sent', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    const uid = await newTag(s);
    const writeTag = s.writeTag.bind(s);
    let seenAtWrite: unknown = undefined;
    s.writeTag = async (req) => {
      seenAtWrite = existsSync(join(env.dir, 'cli-issue-progress.json')) ? progressFile().jobs['tpl-member']?.pending : null;
      return writeTag(req);
    };
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(r.code).toBeNull();
    expect(seenAtWrite).toMatchObject({ uid, seq: 1 });
    expect(progressFile().jobs['tpl-member'].pending).toBeNull();
  }, 20_000);

  it('a pending left by a killed run: issued in the log -> continue; not in the log -> 34; --resolve-pending void -> 欠番 and continue', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    const at = Date.now();
    const pendingFile = (seq: number, uid: string) =>
      writeFileSync(
        join(env.dir, 'cli-issue-progress.json'),
        JSON.stringify({ version: 1, jobs: { 'tpl-member': { next: seq, rowIndex: 0, csvSha256: null, issued: 0, pending: { uid, seq, rowIndex: null, startedAt: at }, updatedAt: at } } }),
      );
    // (1) the log says it was issued: settle and go on with the next number
    pendingFile(5, '04AAAAAAAAAAAA');
    await log.append({ id: 'p1', jobId: 'tpl-member', jobName: '会員証', at: at + 1, uid: '04AAAAAAAAAAAA', kind: 'NTAG215', seq: 5, values: {}, result: 'ok', message: null });
    await newTag(s);
    const ok = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(ok.code).toBeNull();
    expect((ok.result as Result).seq).toBe(6);
    // (2) not in the log: stop, write nothing
    pendingFile(9, '04BBBBBBBBBBBB');
    await newTag(s);
    const stuck = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(stuck.code).toBe('PENDING_UNRESOLVED');
    expect(exitCodeOf(stuck.code)).toBe(34);
    expect(stuck.wrote).toBe('none');
    expect(await tagUri(s)).toBeNull();
    // (3) the operator retires it: 欠番 in the log, then this tag gets No.10
    const voided = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, resolvePending: 'void' } }).ctx);
    expect(voided.code).toBeNull();
    expect((voided.result as Result).seq).toBe(10);
    const retired = log.list({ jobId: 'tpl-member', limit: 100 }).find((e: IssueLogEntry) => e.seq === 9);
    expect(retired).toMatchObject({ result: 'skipped', uid: '04BBBBBBBBBBBB' });
    expect(retired?.message).toContain('No.9');
  }, 30_000);

  it('--preview writes nothing and changes no file; it reports the next number', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate({ sequence: { start: 41, step: 1 } });
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, preview: true } }).ctx);
    expect(r.code).toBeNull();
    expect(r.wrote).toBe('none');
    expect((r.result as Result).preview).toBe(true);
    expect((r.result as Result).seq).toBe(41);
    expect(existsSync(join(env.dir, 'cli-issue-progress.json'))).toBe(false);
    expect(log.list({ limit: 10 })).toEqual([]);
    expect(await tagUri(s)).toBeNull();
    expect(issueCommand.needsReader({ ...issueCtx({ nfc: s, issueLog: log, args: { template, preview: true } }).ctx.request })).toBe(false);
    // --dry-run is the same as --preview for issue: no tag, no reader, nothing written
    const dry = issueCtx({ nfc: s, issueLog: log, args: { template }, common: { dryRun: true } }).ctx;
    expect(issueCommand.needsReader(dry.request)).toBe(false);
    expect(issueCommand.writes(dry.request)).toBe(false);
    expect((await issueCommand.run(dry)).wrote).toBe('none');
    expect(await tagUri(s)).toBeNull();
  }, 20_000);

  it('--expect-uid of another tag = 15, nothing written or logged; --require-blank on a written tag = 31', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template }, common: { expectUid: '04FFFFFFFFFFFF' } }).ctx);
    expect(r.code).toBe('UID_MISMATCH');
    expect(log.list({ limit: 10 })).toEqual([]);
    expect(await tagUri(s)).toBeNull();
    // write something with another template, then require a blank tag
    const other = writeTemplate({ id: 'tpl-other' }, 'other.nfcissue');
    expect((await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: other } }).ctx)).code).toBeNull();
    await log.clear(); // not a duplicate any more: only "not blank" stops it
    const nb = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, requireBlank: true } }).ctx);
    expect(nb.code).toBe('NOT_BLANK');
    expect(exitCodeOf(nb.code)).toBe(31);
  }, 20_000);

  it('the virtual reader with the default userData is refused (virtual UIDs stay out of the real log)', async () => {
    const s = service();
    const log = await createIssueLog();
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, userDataIsDefault: true, args: { template: writeTemplate() } }).ctx);
    expect(r).toMatchObject({ code: 'USAGE', reason: 'simulator-default-user-data' });
  });

  it('a template the CLI cannot use = 5 (password, missing key label) / a missing file = 5 FILE_ERROR', async () => {
    const s = service();
    const log = await createIssueLog();
    const pwd = writeTemplate({ options: { verify: true, requireBlank: false, skipDuplicateUid: true, ntagProtect: { password: '12345678', pack: '0000', protectRead: false } } });
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: pwd } }).ctx);
    expect(r.code).toBe('TEMPLATE_INVALID');
    expect(JSON.stringify(r)).not.toContain('12345678');
    const keyTpl = writeTemplate({ kind: 'MIFARE_CLASSIC_1K', mifare: { keyLabels: ['無い鍵'] } }, 'mifare.nfcissue');
    expect(await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: keyTpl } }).ctx)).toMatchObject({ code: 'TEMPLATE_INVALID', reason: 'key-label-missing' });
    const missing = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: join(env.dir, 'nope.nfcissue') } }).ctx);
    expect(missing.code).toBe('FILE_ERROR');
    expect(missing.detail).not.toContain('nope.nfcissue'); // argv values never go into detail
  });

  it("in the window: the window's engine is used; while the screen issues = 13 gui-issuing", async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    await newTag(s);
    const screen = createIssueEngine({ nfc: s, log, emit: () => {}, newId: () => `x${Math.random()}`, now: () => new Date(), lang: () => 'ja' });
    const ok = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, issue: screen, via: 'gui', args: { template } }).ctx);
    expect(ok.code).toBeNull();
    const busy: IssueOnceRunner = {
      issueOnce: async () => {
        throw new OpError('BUSY');
      },
      preview: screen.preview,
    };
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, issue: busy, via: 'gui', args: { template } }).ctx);
    expect(r).toMatchObject({ code: 'BUSY', reason: 'gui-issuing', wrote: 'none' });
    expect(exitCodeOf(r.code)).toBe(13);
  }, 20_000);
});

describe('nfcts check-template', () => {
  it('0 for a usable template (with its columns / inputs listed); 5 for missing columns, bad rows, a non-UTF-8 CSV', async () => {
    const template = writeTemplate(CSV_TEMPLATE);
    const okCsv = writeCsv(['member_no', 'A1', 'A2']);
    const ok = await checkTemplateCommand.run(checkCtx({ template, csv: okCsv }));
    expect(ok.code).toBeNull();
    expect(ok.result).toMatchObject({ template: { id: 'tpl-member', csvColumns: ['member_no'] }, csv: { rows: 2, missingColumns: [] }, badRows: { count: 0 } });
    const noCol = await checkTemplateCommand.run(checkCtx({ template, csv: writeCsv(['other', 'x'], 'b.csv') }));
    expect(noCol.code).toBe('TEMPLATE_INVALID');
    const tooBig = await checkTemplateCommand.run(checkCtx({ template, csv: writeCsv(['member_no', 'ok', 'x'.repeat(600)], 'c.csv') }));
    expect(tooBig.code).toBe('TEMPLATE_INVALID');
    expect(tooBig.result).toMatchObject({ badRows: { count: 1, first: [{ row: 2, type: 'too-big' }] } });
    const sjis = join(env.dir, 'sjis.csv');
    writeFileSync(sjis, Buffer.from([...Buffer.from('member_no\r\n'), 0x89, 0xef, 0x0d, 0x0a]));
    expect(await checkTemplateCommand.run(checkCtx({ template, csv: sjis }))).toMatchObject({ code: 'TEMPLATE_INVALID', reason: 'csv-encoding' });
    // without the CSV: the template itself is fine, the rows cannot be tried
    const noCsv = await checkTemplateCommand.run(checkCtx({ template }));
    expect(noCsv.code).toBeNull();
    expect(noCsv.warnings?.map((w) => w.code)).toContain('CSV_NEEDED');
    expect(checkTemplateCommand.needsReader(checkCtx({ template }).request)).toBe(false);
  });

  it('5 for a file that is not a template', async () => {
    const path = join(env.dir, 'x.nfcissue');
    writeFileSync(path, JSON.stringify({ format: 'nfc-tag-studio/schema', version: 1 }));
    expect((await checkTemplateCommand.run(checkCtx({ template: path }))).code).toBe('TEMPLATE_INVALID');
  });
});

// ---------------------------------------------------------------------------
// 2026-11-22 review of the command (issue-tests-docs)
// ---------------------------------------------------------------------------

describe('nfcts issue in the window: the rows are the command\'s own (2026-11-22 review)', () => {
  function windowEngine(s: NfcService, log: Awaited<ReturnType<typeof createIssueLog>>) {
    return createIssueEngine({ nfc: s, log, emit: () => {}, newId: () => `x${Math.random()}`, now: () => new Date(), lang: () => 'ja' });
  }

  it('request.row twice in a row through the same window engine: both issued (no ROWS_EXHAUSTED)', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate(CSV_TEMPLATE);
    const engine = windowEngine(s, log);
    await newTag(s);
    const r1 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, issue: engine, via: 'gui', args: { template, row: { member_no: 'M-1' } } }).ctx);
    expect(r1.code).toBeNull();
    await newTag(s);
    const r2 = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, issue: engine, via: 'gui', args: { template, row: { member_no: 'M-2' } } }).ctx);
    expect(r2.code).toBeNull();
    expect(await tagUri(s)).toBe('https://example.com/m/M-2');
  }, 30_000);

  it('--csv: a changed CSV from --row 1 writes row 1 of it, and result.row says so (the window engine)', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate(CSV_TEMPLATE);
    const engine = windowEngine(s, log);
    const a = writeCsv(['member_no', 'A1', 'A2', 'A3'], 'a.csv');
    for (let i = 0; i < 2; i++) {
      await newTag(s);
      expect((await issueCommand.run(issueCtx({ nfc: s, issueLog: log, issue: engine, via: 'gui', args: { template, csv: a } }).ctx)).code).toBeNull();
    }
    const b = writeCsv(['member_no', 'B1', 'B2', 'B3', 'B4'], 'b.csv');
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, issue: engine, via: 'gui', args: { template, csv: b, csvRow: 1 } }).ctx);
    expect(r.code).toBeNull();
    expect(await tagUri(s)).toBe('https://example.com/m/B1');
    expect((r.result as Result).row).toBe(1);
    expect((r.result as Result).next.row).toBe(2);
  }, 30_000);
});

describe('nfcts issue: template inputs are checked before anything is used (2026-11-22 review)', () => {
  const INPUT_TEMPLATE = { id: 'tpl-in', template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/{{input:branch}}/{{seq}}' }] } };

  it('NDEF {{input:branch}}: no inputs / a misspelt key = 2 (missing-input), nothing written, logged or reserved; the right key = 0', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate(INPUT_TEMPLATE);
    await newTag(s);
    const none = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(none).toMatchObject({ code: 'USAGE', reason: 'missing-input', wrote: 'none' });
    expect(exitCodeOf(none.code)).toBe(2);
    expect(none.message).toContain('branch');
    const misspelt = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, inputs: { Branch: 'site-a' } } }).ctx);
    expect(misspelt).toMatchObject({ code: 'USAGE', reason: 'missing-input' });
    expect(misspelt.message).toContain('Branch');
    expect(JSON.stringify(misspelt)).not.toContain('site-a'); // names only, never values
    expect(await tagUri(s)).toBeNull();
    expect(log.list({ limit: 10 })).toEqual([]);
    expect(existsSync(join(env.dir, 'cli-issue-progress.json'))).toBe(false);
    // --preview is refused the same way (it would show an empty value)
    expect((await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, preview: true } }).ctx)).code).toBe('USAGE');
    const ok = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, inputs: { branch: 'site-a' } } }).ctx);
    expect(ok.code).toBeNull();
    expect(await tagUri(s)).toBe('https://example.com/site-a/1');
  }, 20_000);

  it('a name the template does not use = 2 (bad-value), also for a schema template (its own inputs have defaults)', async () => {
    const s = service();
    const log = await createIssueLog();
    const schemaTpl = writeTemplate(
      {
        id: 'tpl-schema-in',
        template: {
          type: 'schema',
          schema: {
            format: 'nfc-tag-studio/schema',
            version: 1,
            id: 'emp',
            name: '社員ID',
            description: '',
            tagKinds: ['NTAG215'],
            area: { mode: 'raw', startUnit: 4 },
            size: 6,
            fields: [
              { id: 'emp', label: '社員ID', type: 'uint', offset: 0, length: 4, source: { kind: 'sequence', offset: 0 }, endian: 'be' },
              { id: 'dept', label: '部署', type: 'ascii', offset: 4, length: 2, source: { kind: 'input', defaultValue: 'AA' } },
            ],
            createdAt: '2026-11-22T00:00:00.000Z',
            updatedAt: '2026-11-22T00:00:00.000Z',
          },
          inputs: {},
        },
      },
      'schema.nfcissue',
    );
    await newTag(s);
    const unknown = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: schemaTpl, inputs: { Dept: 'HQ' } } }).ctx);
    expect(unknown).toMatchObject({ code: 'USAGE', reason: 'bad-value', wrote: 'none' });
    expect(unknown.message).toContain('Dept');
    expect(unknown.message).toContain('dept');
    // without inputs the schema's default is used
    expect((await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: schemaTpl } }).ctx)).code).toBeNull();
    // an NDEF template without {{input:...}} takes no inputs either
    const plain = writeTemplate({}, 'plain.nfcissue');
    await newTag(s);
    expect(await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template: plain, inputs: { x: '1' } } }).ctx)).toMatchObject({ code: 'USAGE', reason: 'bad-value' });
  }, 20_000);

  it('check-template points the NDEF inputs out (INPUT_NEEDED)', async () => {
    const r = await checkTemplateCommand.run(checkCtx({ template: writeTemplate(INPUT_TEMPLATE) }));
    expect(r.code).toBeNull();
    expect(r.result).toMatchObject({ template: { inputs: ['branch'] } });
    const w = r.warnings?.find((x) => x.code === 'INPUT_NEEDED');
    expect(w?.message).toContain('branch');
  });
});

describe('nfcts issue: the words when a file could not be saved / appended (2026-11-22 review)', () => {
  it('issued, then the progress could not be saved: the warning says the tag WAS issued (never "nothing was written")', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    await newTag(s);
    const progressPath = join(env.dir, 'cli-issue-progress.json');
    const writeTag = s.writeTag.bind(s);
    s.writeTag = async (req) => {
      const res = await writeTag(req);
      // the pending is on disk now; make the save afterwards fail (a directory in the file's place)
      rmSync(progressPath, { force: true });
      mkdirSync(join(progressPath, 'blocker'), { recursive: true });
      return res;
    };
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(r.code).toBeNull();
    expect(r.wrote).toBe('all');
    const w = r.warnings?.find((x) => x.code === 'PROGRESS_NOT_SAVED');
    expect(w).toBeTruthy();
    expect(w!.message).toContain('No.1 を発行しました');
    expect(w!.message).not.toContain('何も書いていません');
    expect(w!.message).not.toContain('発行しませんでした');
  }, 20_000);

  it('the words per outcome (ja / en)', async () => {
    const { progressNotSavedText } = await import('../src/main/cli/commands/issue');
    const entry = { seq: 7 } as IssueLogEntry;
    expect(progressNotSavedText({ outcome: 'issued', entry }, 'en')).toContain('No.7 was issued');
    expect(progressNotSavedText({ outcome: 'issued', entry: { ...entry, seq: null } }, 'ja')).toContain('発行しました');
    for (const lang of ['ja', 'en'] as const) {
      const t = progressNotSavedText({ outcome: 'error', entry: null }, lang);
      expect(t).not.toMatch(/何も書いていません|Nothing was written|発行しませんでした|nothing was issued/);
    }
  });

  it('retiring a pending number but the issue log cannot be appended: FILE_ERROR with its own words', async () => {
    const s = service();
    const real = await createIssueLog();
    const log = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      append: async () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    }) as typeof real;
    const template = writeTemplate();
    const at = Date.now();
    writeFileSync(
      join(env.dir, 'cli-issue-progress.json'),
      JSON.stringify({ version: 1, jobs: { 'tpl-member': { next: 9, rowIndex: 0, csvSha256: null, issued: 0, pending: { uid: '04BBBBBBBBBBBB', seq: 9, rowIndex: null, startedAt: at }, updatedAt: at } } }),
    );
    await newTag(s);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template, resolvePending: 'void' } }).ctx);
    expect(r).toMatchObject({ code: 'FILE_ERROR', wrote: 'none' });
    expect(r.message).toContain('欠番の記録を発行台帳に追記できませんでした');
    expect(r.message).not.toContain('読めませんでした');
    expect(await tagUri(s)).toBeNull();
  }, 20_000);
});

describe('nfcts issue: an IC card on the reader (2026-11-22 review)', () => {
  it("--new-tag with a My Number card on the reader: the remove-tag progress never shows its UID (a new random one per placement)", async () => {
    const IC_UID = '1A2B3C4D';
    const status = {
      service: 'ok',
      readers: [{ name: 'SONY FeliCa Port/PaSoRi 4.0 0', virtual: false }],
      activeReader: 'SONY FeliCa Port/PaSoRi 4.0 0',
      activeDriver: 'storage',
      activeReason: 'auto-card',
      cardState: 'unsupported',
      card: { readerName: 'SONY FeliCa Port/PaSoRi 4.0 0', uid: IC_UID, atr: '3B888001000005E0B381A1007F', kind: null, kindSource: null },
    } as unknown as ReaderStatus;
    const nfc = { getStatus: () => status } as unknown as NfcService;
    const runner: IssueOnceRunner = {
      issueOnce: async (job, opts) => {
        opts.onEvent?.({ type: 'clear-reader', uid: IC_UID });
        return { outcome: 'error', reason: null, code: 'NO_CARD', write: null, rejectedBeforeWrite: false, unknownWriteError: false, entry: null, voided: [], tag: null, job, message: null };
      },
      preview: () => ({ seq: 1, rowIndex: null, values: {} }),
    };
    const log = await createIssueLog();
    const { ctx, progress } = issueCtx({ nfc, issueLog: log, issue: runner, via: 'gui', args: { template: writeTemplate() }, common: { newTag: true } });
    const r = await issueCommand.run(ctx);
    expect(r.code).toBe('NO_CARD');
    expect(progress).toContainEqual({ type: 'remove-tag', uid: null });
    expect(JSON.stringify(progress)).not.toContain(IC_UID);
    // a tag (not an IC card) still shows its UID
    const tagStatus = { ...status, cardState: 'ready', card: { ...status.card!, uid: '04A1B2C3D4E5F6', atr: '3B8F8001804F0CA0000003060300030000000068', kind: 'NTAG215' } } as unknown as ReaderStatus;
    const t = issueCtx({ nfc: { getStatus: () => tagStatus } as unknown as NfcService, issueLog: log, issue: { ...runner, issueOnce: async (job, opts) => { opts.onEvent?.({ type: 'clear-reader', uid: '04A1B2C3D4E5F6' }); return runner.issueOnce(job, { ...opts, onEvent: undefined }); } }, via: 'gui', args: { template: writeTemplate() }, common: { newTag: true } });
    await issueCommand.run(t.ctx);
    expect(t.progress).toContainEqual({ type: 'remove-tag', uid: '04A1B2C3D4E5F6' });
  });
});

describe('nfcts issue: a tag whose kind is only a manual guess (2026-11-22 integration)', () => {
  it('= 14 KIND_MISMATCH manual-kind: nothing written, logged or reserved (same rule as write-units / write-ndef)', async () => {
    const s = service();
    const log = await createIssueLog();
    const template = writeTemplate();
    const uid = await newTag(s);
    await s.setManualKind('NTAG215');
    await statusWhere(s, (st) => st.cardState === 'ready' && st.card?.uid === uid && st.card?.kindSource === 'manual');
    const before = Array.from((await s.readTag({})).data);
    const r = await issueCommand.run(issueCtx({ nfc: s, issueLog: log, args: { template } }).ctx);
    expect(r.code).toBe('KIND_MISMATCH');
    expect(r.reason).toBe('manual-kind');
    expect(exitCodeOf(r.code)).toBe(14);
    expect(r.wrote).toBe('none');
    expect(Array.from((await s.readTag({})).data)).toEqual(before);
    expect(log.list({ limit: 10 })).toEqual([]);
    const pf = existsSync(join(env.dir, 'cli-issue-progress.json')) ? progressFile().jobs['tpl-member'] : undefined;
    expect(pf?.pending ?? null).toBeNull();
  }, 20_000);
});
