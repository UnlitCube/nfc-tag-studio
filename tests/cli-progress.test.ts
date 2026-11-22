// The `nfcts issue` progress rules (design-cli §5.5, src/main/issue/cli-progress.ts)
// and the file that keeps them (src/main/services/cliprogress.ts): the next number
// never goes back, a pending reservation is resolved only from the issue log, and a
// CSV continues only while it is the same.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IssueJob, IssueLogEntry } from '../src/shared/types';
import {
  CLI_ISSUE_PROGRESS_FILE,
  emptyJobProgress,
  loggedMaxSeq,
  nextSequence,
  parseCliIssueProgress,
  planCsvRow,
  progressAfter,
  resolvePending,
  settlePending,
  type CliIssueJobProgress,
} from '../src/main/issue/cli-progress';
import { createCliProgressStore, reservationOf } from '../src/main/services/cliprogress';

function entry(over: Partial<IssueLogEntry>): IssueLogEntry {
  return { id: 'e', jobId: 'tpl-a', jobName: 'a', at: 1000, uid: '04A1B2C3D4E5F6', kind: 'NTAG215', seq: 1, values: {}, result: 'ok', message: null, ...over };
}

function job(next: number, rowIndex = 0, step = 1): IssueJob {
  return {
    id: 'tpl-a',
    name: 'a',
    kind: 'NTAG215',
    template: { type: 'ndef', records: [] },
    sequence: { start: 1, step, next },
    rows: null,
    rowIndex,
    options: { verify: true, skipDuplicateUid: true, requireBlank: false, ntagProtect: null, mifareKeyIds: [], sound: false },
    limit: null,
  };
}

describe('the next number (design-cli §5.5)', () => {
  it('max of the template start, the progress and the log (+ step), in the direction of the step', () => {
    expect(nextSequence({ start: 1, step: 1, progressNext: null, loggedMax: null })).toBe(1);
    expect(nextSequence({ start: 1, step: 1, progressNext: 43, loggedMax: 10 })).toBe(43);
    expect(nextSequence({ start: 1, step: 1, progressNext: 43, loggedMax: 50 })).toBe(51);
    expect(nextSequence({ start: 100, step: 1, progressNext: 43, loggedMax: 50 })).toBe(100);
    expect(nextSequence({ start: 100, step: -1, progressNext: 90, loggedMax: 95 })).toBe(90);
    expect(nextSequence({ start: 100, step: -1, progressNext: 98, loggedMax: 95 })).toBe(94);
    expect(nextSequence({ start: 7, step: 0, progressNext: null, loggedMax: null })).toBe(7);
  });

  it("the log's highest number of the job only (issued, half-written or retired)", () => {
    const log = [entry({ seq: 3 }), entry({ seq: 9, result: 'skipped' }), entry({ seq: 5, result: 'error' }), entry({ jobId: 'other', seq: 99 }), entry({ seq: null })];
    expect(loggedMaxSeq(log, 'tpl-a', 1)).toBe(9);
    expect(loggedMaxSeq(log, 'tpl-a', -1)).toBe(3);
    expect(loggedMaxSeq(log, 'tpl-a', 0)).toBeNull();
  });
});

describe('a pending reservation (the run ended while writing)', () => {
  const pend = { uid: '04A1B2C3D4E5F6', seq: 42, rowIndex: 11, startedAt: 1000 };

  it("issued when the log has (job, uid, seq) ok; voided when its number was retired; else unresolved", () => {
    expect(resolvePending(pend, [entry({ seq: 42, at: 1001 })], 'tpl-a')).toBe('issued');
    expect(resolvePending(pend, [entry({ seq: 42, result: 'skipped', message: 'No.42 は欠番' })], 'tpl-a')).toBe('voided');
    // an earlier ok of the same UID / number of another job is not this reservation
    expect(resolvePending(pend, [entry({ seq: 42, at: 10 })], 'tpl-a')).toBe('unresolved');
    expect(resolvePending(pend, [entry({ seq: 42, jobId: 'other', at: 1001 })], 'tpl-a')).toBe('unresolved');
    expect(resolvePending(pend, [entry({ seq: 42, result: 'error', at: 1001 })], 'tpl-a')).toBe('unresolved');
    expect(resolvePending(pend, [], 'tpl-a')).toBe('unresolved');
  });

  it('settling moves the number on (and the row only when it was issued)', () => {
    const p: CliIssueJobProgress = { ...emptyJobProgress(), next: 42, rowIndex: 11, issued: 41, pending: pend };
    expect(settlePending(p, 'issued', 1, 5)).toMatchObject({ next: 43, rowIndex: 12, issued: 42, pending: null });
    expect(settlePending(p, 'voided', 1, 5)).toMatchObject({ next: 43, rowIndex: 11, issued: 41, pending: null });
  });
});

describe('CSV rows', () => {
  const p = (sha: string | null, rowIndex: number): CliIssueJobProgress => ({ ...emptyJobProgress(), csvSha256: sha, rowIndex });

  it('continue while the CSV is the same; a changed CSV needs --row; --row goes forward only', () => {
    expect(planCsvRow({ progress: null, csvSha256: 'h1', rowCount: 3, csvRow: null })).toEqual({ ok: true, rowIndex: 0 });
    expect(planCsvRow({ progress: p('h1', 2), csvSha256: 'h1', rowCount: 3, csvRow: null })).toEqual({ ok: true, rowIndex: 2 });
    expect(planCsvRow({ progress: p('h1', 3), csvSha256: 'h1', rowCount: 3, csvRow: null })).toEqual({ ok: false, why: 'rows-exhausted' });
    expect(planCsvRow({ progress: p('h1', 2), csvSha256: 'h2', rowCount: 3, csvRow: null })).toEqual({ ok: false, why: 'csv-changed' });
    expect(planCsvRow({ progress: p('h1', 2), csvSha256: 'h2', rowCount: 3, csvRow: 1 })).toEqual({ ok: true, rowIndex: 0 });
    expect(planCsvRow({ progress: p('h1', 2), csvSha256: 'h1', rowCount: 9, csvRow: 1 })).toEqual({ ok: false, why: 'row-behind', row: 1, next: 3 });
    expect(planCsvRow({ progress: p('h1', 2), csvSha256: 'h1', rowCount: 9, csvRow: 5 })).toEqual({ ok: true, rowIndex: 4 });
    // progress from request rows only (no hash yet): a CSV starts at its first row
    expect(planCsvRow({ progress: p(null, 0), csvSha256: 'h1', rowCount: 2, csvRow: null })).toEqual({ ok: true, rowIndex: 0 });
  });
});

describe('progress after one call', () => {
  it("takes the engine's job: never back, row only with --csv, pending cleared", () => {
    const prev: CliIssueJobProgress = { ...emptyJobProgress(), next: 10, rowIndex: 4, csvSha256: 'h1', issued: 9, pending: { uid: 'X', seq: 10, rowIndex: 4, startedAt: 1 } };
    expect(progressAfter(prev, { job: job(11, 5), issued: true, rowMode: 'csv', csvSha256: 'h1', now: 7 })).toEqual({
      next: 11,
      rowIndex: 5,
      csvSha256: 'h1',
      issued: 10,
      pending: null,
      updatedAt: 7,
    });
    // a stale job never moves the number back
    expect(progressAfter(prev, { job: job(3, 0), issued: false, rowMode: 'request', csvSha256: null, now: 7 })).toMatchObject({ next: 10, rowIndex: 4, csvSha256: 'h1' });
    // a new CSV takes the job's row as is
    expect(progressAfter(prev, { job: job(11, 1), issued: true, rowMode: 'csv', csvSha256: 'h2', now: 7 })).toMatchObject({ rowIndex: 1, csvSha256: 'h2' });
    expect(progressAfter(null, { job: job(2), issued: true, rowMode: 'none', csvSha256: null, now: 7 })).toMatchObject({ next: 2, issued: 1 });
  });
});

describe('cli-issue-progress.json', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nfcts-cliprogress-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a missing file is empty; set() writes the file (atomically) and a new store reads it back', async () => {
    const filePath = join(dir, 'sub', CLI_ISSUE_PROGRESS_FILE);
    const s1 = await createCliProgressStore({ filePath });
    expect(s1.get('tpl-a')).toBeNull();
    const p: CliIssueJobProgress = { ...emptyJobProgress(), next: 5, pending: { uid: '04AA', seq: 5, rowIndex: null, startedAt: 9 } };
    await s1.set('tpl-a', p);
    const onDisk = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(onDisk.version).toBe(1);
    expect(onDisk.jobs['tpl-a'].pending.seq).toBe(5);
    const s2 = await createCliProgressStore({ filePath });
    expect(s2.get('tpl-a')).toEqual(p);
  });

  it('a file that is not this format is refused (never "start from scratch")', async () => {
    const filePath = join(dir, CLI_ISSUE_PROGRESS_FILE);
    writeFileSync(filePath, '{"version":1,"jobs":{"tpl-a":{"next":"x"}}}');
    await expect(createCliProgressStore({ filePath })).rejects.toThrow();
    writeFileSync(filePath, 'not json');
    await expect(createCliProgressStore({ filePath })).rejects.toThrow();
    expect(() => parseCliIssueProgress({ version: 2, jobs: {} })).toThrow();
  });

  // What the app's own batch issue reads (IssueEngineDeps.cliReservation, 2026-11-22 review).
  it('reservationOf: the next number and an unsettled pending of a job id; nothing without a file; a broken file rejects', async () => {
    expect(await reservationOf(dir, 'tpl-a')).toEqual({ next: null, pendingSeq: null });
    const filePath = join(dir, CLI_ISSUE_PROGRESS_FILE);
    const store = await createCliProgressStore({ filePath });
    await store.set('tpl-a', { ...emptyJobProgress(), next: 5, pending: { uid: '04AA', seq: 5, rowIndex: null, startedAt: 9 } });
    await store.set('tpl-b', { ...emptyJobProgress(), next: 12, pending: null });
    await store.set('tpl-c', { ...emptyJobProgress(), next: 3, pending: { uid: '04BB', seq: null, rowIndex: 0, startedAt: 9 } });
    expect(await reservationOf(dir, 'tpl-a')).toEqual({ next: 5, pendingSeq: 5 });
    expect(await reservationOf(dir, 'tpl-b')).toEqual({ next: 12, pendingSeq: null });
    expect(await reservationOf(dir, 'tpl-c')).toEqual({ next: 3, pendingSeq: null });
    expect(await reservationOf(dir, 'job-other')).toEqual({ next: null, pendingSeq: null });
    const before = readFileSync(filePath, 'utf8');
    await reservationOf(dir, 'tpl-a');
    expect(readFileSync(filePath, 'utf8')).toBe(before); // reads only
    writeFileSync(filePath, 'not json');
    await expect(reservationOf(dir, 'tpl-a')).rejects.toThrow();
  });
});
