// The `nfcts issue` command's progress per template id: the next number, the next
// CSV row and the reservation written right before a tag is written ("pending"),
// kept in userData/cli-issue-progress.json (design-cli §5.5). Pure: the file I/O
// is src/main/services/cliprogress.ts. Owner: cli-issue (担当 3).
//
// Rules:
//  - The next number = max(template start, progress.next, the log's highest + step)
//    (the log keeps 5000 entries: the progress guards the numbers twice). Never back.
//  - A pending reservation left by a run that ended while writing is resolved from
//    the log: an 'ok' record of (job, uid, seq) = issued; a retired record of that
//    number (欠番) = voided; neither = unresolved (PENDING_UNRESOLVED, or the caller
//    retires it with --resolve-pending void). "Issued" is never assumed.
//  - Rows: the caller's own row (request.row) needs no memory; with --csv the next
//    row continues while the CSV is the same (SHA-256), --row N only goes forward.
import type { IssueJob, IssueLogEntry } from '@shared/types';

export const CLI_ISSUE_PROGRESS_FILE = 'cli-issue-progress.json';
export const CLI_ISSUE_PROGRESS_VERSION = 1 as const;

export interface CliIssuePending {
  uid: string;
  /** The number being written (null when the job writes none). */
  seq: number | null;
  /** The CSV row being written (0-based; null without --csv). */
  rowIndex: number | null;
  /** Epoch ms. */
  startedAt: number;
}

export interface CliIssueJobProgress {
  /** The number the next tag gets (null = nothing issued / reserved yet). */
  next: number | null;
  /** The next CSV row (0-based) of the CSV whose hash is csvSha256. */
  rowIndex: number;
  /** SHA-256 (hex) of the last CSV used with --csv; null = none. */
  csvSha256: string | null;
  /** Tags this command issued for the template (all calls). */
  issued: number;
  pending: CliIssuePending | null;
  /** Epoch ms. */
  updatedAt: number;
}

export interface CliIssueProgressFile {
  version: typeof CLI_ISSUE_PROGRESS_VERSION;
  jobs: Record<string, CliIssueJobProgress>;
}

export function emptyProgressFile(): CliIssueProgressFile {
  return { version: CLI_ISSUE_PROGRESS_VERSION, jobs: {} };
}

export function emptyJobProgress(): CliIssueJobProgress {
  return { next: null, rowIndex: 0, csvSha256: null, issued: 0, pending: null, updatedAt: 0 };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isCount = (v: unknown): v is number => isInt(v) && v >= 0;

function pendingOf(v: unknown): CliIssuePending | null | undefined {
  if (v === null || v === undefined) return null;
  if (!isObj(v) || typeof v.uid !== 'string' || !v.uid) return undefined;
  if (!(v.seq === null || isInt(v.seq))) return undefined;
  if (!(v.rowIndex === null || isCount(v.rowIndex))) return undefined;
  if (!isCount(v.startedAt)) return undefined;
  return { uid: v.uid, seq: v.seq as number | null, rowIndex: v.rowIndex as number | null, startedAt: v.startedAt };
}

/**
 * The file as read from disk. A file that is not this format throws (the caller
 * reports FILE_ERROR): silently starting from scratch could hand a number out twice
 * or forget a pending reservation.
 */
export function parseCliIssueProgress(v: unknown): CliIssueProgressFile {
  if (!isObj(v) || v.version !== CLI_ISSUE_PROGRESS_VERSION || !isObj(v.jobs)) throw new Error('cli-issue-progress: not version 1');
  const jobs: Record<string, CliIssueJobProgress> = {};
  for (const [id, raw] of Object.entries(v.jobs)) {
    if (!isObj(raw)) throw new Error(`cli-issue-progress: job ${id} is not an object`);
    const pending = pendingOf(raw.pending);
    if (pending === undefined) throw new Error(`cli-issue-progress: job ${id} has a broken pending`);
    if (!(raw.next === null || isInt(raw.next))) throw new Error(`cli-issue-progress: job ${id} has a broken next`);
    jobs[id] = {
      next: raw.next as number | null,
      rowIndex: isCount(raw.rowIndex) ? raw.rowIndex : 0,
      csvSha256: typeof raw.csvSha256 === 'string' ? raw.csvSha256 : null,
      issued: isCount(raw.issued) ? raw.issued : 0,
      pending,
      updatedAt: isCount(raw.updatedAt) ? raw.updatedAt : 0,
    };
  }
  return { version: CLI_ISSUE_PROGRESS_VERSION, jobs };
}

/** Is `a` further along than `b` for this step (step 0: never)? */
function ahead(a: number, b: number, step: number): boolean {
  return step > 0 ? a > b : step < 0 ? a < b : false;
}

/** The highest (step > 0) / lowest (step < 0) number this job id used in the log (issued, half-written or retired). */
export function loggedMaxSeq(entries: readonly IssueLogEntry[], jobId: string, step: number): number | null {
  if (step === 0) return null;
  let best: number | null = null;
  for (const e of entries) {
    if (e.jobId !== jobId || typeof e.seq !== 'number' || !Number.isFinite(e.seq)) continue;
    if (best === null || ahead(e.seq, best, step)) best = e.seq;
  }
  return best;
}

/**
 * The number the next tag gets: max(start, progress.next, log max + step) in the
 * direction of the step. step 0 = the number never changes: progress.next ?? start.
 */
export function nextSequence(a: { start: number; step: number; progressNext: number | null; loggedMax: number | null }): number {
  if (a.step === 0) return a.progressNext ?? a.start;
  let next = a.start;
  if (a.progressNext !== null && ahead(a.progressNext, next, a.step)) next = a.progressNext;
  if (a.loggedMax !== null) {
    const after = a.loggedMax + a.step;
    if (ahead(after, next, a.step)) next = after;
  }
  return next;
}

export type PendingState = 'issued' | 'voided' | 'unresolved';

/** What happened to a pending reservation, from the issue log (design-cli §5.5). */
export function resolvePending(pending: CliIssuePending, entries: readonly IssueLogEntry[], jobId: string): PendingState {
  const same = (e: IssueLogEntry) => e.jobId === jobId && e.uid === pending.uid && e.at >= pending.startedAt - 1;
  if (pending.seq !== null) {
    if (entries.some((e) => same(e) && e.result === 'ok' && e.seq === pending.seq)) return 'issued';
    // The engine retires a number with a 'skipped' record carrying it (the 欠番 record).
    if (entries.some((e) => e.jobId === jobId && e.result === 'skipped' && e.seq === pending.seq && e.uid === pending.uid)) return 'voided';
    return 'unresolved';
  }
  if (entries.some((e) => same(e) && e.result === 'ok')) return 'issued';
  return 'unresolved';
}

/** The progress after a pending reservation was found issued / voided (or the caller retired it). */
export function settlePending(p: CliIssueJobProgress, state: Exclude<PendingState, 'unresolved'>, step: number, now: number): CliIssueJobProgress {
  const pend = p.pending;
  if (!pend) return p;
  let next = p.next;
  if (pend.seq !== null) {
    const after = pend.seq + step;
    if (next === null || ahead(after, next, step) || step === 0) next = step === 0 ? pend.seq : after;
  }
  let rowIndex = p.rowIndex;
  // Issued: its row is used. Voided: the row goes to the next tag (the half-written one is unusable).
  if (state === 'issued' && pend.rowIndex !== null && pend.rowIndex + 1 > rowIndex) rowIndex = pend.rowIndex + 1;
  return { ...p, next, rowIndex, issued: p.issued + (state === 'issued' ? 1 : 0), pending: null, updatedAt: now };
}

export type RowPlan =
  | { ok: true; rowIndex: number }
  | { ok: false; why: 'csv-changed' }
  | { ok: false; why: 'row-behind'; row: number; next: number }
  | { ok: false; why: 'rows-exhausted' };

/**
 * The CSV row the next tag takes (0-based), for --csv: the progress row while the
 * CSV is the same; `csvRow` (1-based --row N) only forward of it. A changed CSV
 * needs --row (then any row of the new CSV). Past the last row: rows-exhausted.
 */
export function planCsvRow(a: { progress: CliIssueJobProgress | null; csvSha256: string; rowCount: number; csvRow: number | null }): RowPlan {
  const p = a.progress;
  const sameCsv = !!p && p.csvSha256 === a.csvSha256;
  const known = !!p && p.csvSha256 !== null;
  let rowIndex: number;
  if (a.csvRow !== null) {
    rowIndex = Math.max(0, a.csvRow - 1);
    if (sameCsv && rowIndex < p!.rowIndex) return { ok: false, why: 'row-behind', row: a.csvRow, next: p!.rowIndex + 1 };
  } else if (sameCsv) {
    rowIndex = p!.rowIndex;
  } else if (known) {
    return { ok: false, why: 'csv-changed' };
  } else {
    rowIndex = 0;
  }
  if (rowIndex >= a.rowCount) return { ok: false, why: 'rows-exhausted' };
  return { ok: true, rowIndex };
}

export type RowMode = 'csv' | 'request' | 'none';

/**
 * The progress after one issueOnce call, from the engine's job afterwards (it already
 * moved the number on for an issued / half-written tag, and the row for an issued
 * tag / a row that could not be encoded). Never goes back; pending cleared.
 */
export function progressAfter(
  prev: CliIssueJobProgress | null,
  a: { job: IssueJob; issued: boolean; rowMode: RowMode; csvSha256: string | null; now: number },
): CliIssueJobProgress {
  const p = prev ?? emptyJobProgress();
  const step = a.job.sequence.step;
  const jobNext = a.job.sequence.next;
  const next = p.next === null || ahead(jobNext, p.next, step) || step === 0 ? jobNext : p.next;
  let rowIndex = p.rowIndex;
  let csvSha256 = p.csvSha256;
  if (a.rowMode === 'csv') {
    const sameCsv = p.csvSha256 === a.csvSha256;
    rowIndex = sameCsv ? Math.max(p.rowIndex, a.job.rowIndex) : a.job.rowIndex;
    csvSha256 = a.csvSha256;
  }
  return { next, rowIndex, csvSha256, issued: p.issued + (a.issued ? 1 : 0), pending: null, updatedAt: a.now };
}
