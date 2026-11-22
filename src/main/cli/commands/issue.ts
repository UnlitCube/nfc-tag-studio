// `issue --template <x.nfcissue> [--csv <file> [--row N]] [--require-blank]
//        [--resolve-pending void] [--preview]` - one tag per call (design-cli §5,
// design-cli-delta 変更 C.3). Owner: cli-issue (担当 3).
//
//  - The template is read and checked here (src/shared/issue); the job runs through
//    IssueOnceRunner.issueOnce: the window's own engine when the window runs the
//    request (ctx.issue: shared issue log and duplicate index; BUSY 'gui-issuing'
//    while the screen is issuing), else an engine made here (no runStore: the
//    screen's issue-last-run.json is never touched).
//  - The CLI always refuses duplicates and always verifies, whatever the template
//    says (design-cli §5.1). No NTAG password, ever (the template cannot hold one).
//  - userData/cli-issue-progress.json (src/main/issue/cli-progress.ts): the next
//    number / CSV row per template id, and the reservation written right before the
//    first unit is sent (pending). A pending left by a run that ended while writing
//    is resolved from the issue log, or PENDING_UNRESOLVED (34) until the operator
//    retires it with --resolve-pending void.
//  - The reader is the one the context's service uses (chosen before the command
//    runs, I6); this command waits for the tag through the engine (waitForCard /
//    waitForTagGone), not through the read / write commands' helpers.
//  - Nothing here prints: the outcome goes back to the executor (stdout is run.ts's).
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { CliCode, CliProgressEvent, CliReaderInfo, CliReason, CliTagInfo, CliWarning, CliWriteReport } from '@shared/cli';
import { writeCodeOf, wroteOf } from '@shared/cli';
import type { IssueEvent, IssueJob, IssueLogEntry, IssuePreview, LanguageSetting } from '@shared/types';
import {
  applyTemplateInputs,
  jobFromTemplate,
  parseIssueTemplateFile,
  templateCsvColumns,
  templateInputNames,
  type IssueTemplateError,
  type IssueTemplateFile,
} from '@shared/issue';
import { parseCsv } from '@shared/schema';
import { cardTypeFromAtr } from '@shared/cardType';
import { hexToBytes } from '@shared/hex';
import type { CommandModule, CommandOutcome, CliContext, CliRequestOf } from '../types';
import { resolveKeySelection } from '../keys';
import { OpError } from '../../errors';
import { beforeWriteUnits, createIssueEngine } from '../../issue/engine';
import type { IssueOnceResult, IssueOnceRunner } from '../../issue/once-types';
import { formatUidText, issueText, type IssueTextKey } from '../../issue/messages';
import {
  CLI_ISSUE_PROGRESS_FILE,
  emptyJobProgress,
  loggedMaxSeq,
  nextSequence,
  planCsvRow,
  progressAfter,
  resolvePending,
  settlePending,
  type CliIssueJobProgress,
  type CliIssuePending,
  type RowMode,
} from '../../issue/cli-progress';
import { createCliProgressStore, type CliProgressStore } from '../../services/cliprogress';

type IssueCtx = CliContext<CliRequestOf<'issue'>>;

/** What `result` holds for `issue` (design-cli §5.3). */
export interface IssueCommandResult {
  /** true with --preview / --dry-run: nothing was read or written. */
  preview: boolean;
  /** null with --preview. */
  outcome: 'issued' | 'skipped' | 'error' | null;
  reason: IssueOnceResult['reason'];
  jobId: string;
  jobName: string;
  /** The number this tag got / was meant to get (the preview's number). */
  seq: number | null;
  /** 1-based CSV row (--csv only). */
  row: number | null;
  /** The values written (describeDraft for NDEF: never a Wi-Fi password). */
  values: Record<string, string>;
  /** The issue-log record of this call (null when none was written). */
  entryId: string | null;
  /** Numbers retired (欠番) by this call. */
  voided: number[];
  /** What the next call starts from. */
  next: { seq: number | null; row: number | null };
  /** A duplicate: the earlier issue of this UID (null when not in the log any more). */
  previous: { jobId: string; jobName: string; seq: number | null; at: number } | null;
  /** A reservation still unresolved (preview only reports it). */
  pending: { uid: string; seq: number | null; row: number | null; startedAt: number } | null;
}

const LOG_ALL = Number.MAX_SAFE_INTEGER;

function text(key: IssueTextKey, lang: LanguageSetting, params?: Record<string, string | number>): string {
  return issueText(key, lang, params);
}

function fail(code: CliCode, opts: Omit<CommandOutcome, 'code'> = {}): CommandOutcome {
  return { wrote: 'none', write: null, ...opts, code };
}

function errnoOf(err: unknown): string {
  const c = (err as NodeJS.ErrnoException | null)?.code;
  return typeof c === 'string' ? c : 'error';
}

// ---------------------------------------------------------------------------
// Shared with check-template
// ---------------------------------------------------------------------------

/** The message / reason of a template that does not parse (TEMPLATE_INVALID, 5). */
export function templateErrorOutcome(error: IssueTemplateError, lang: LanguageSetting, base: Omit<CommandOutcome, 'code'> = {}): CommandOutcome {
  const byReason: Record<IssueTemplateError['reason'], string> = {
    'not-json': text('cliTemplateNotJson', lang),
    format: text('cliTemplateFormat', lang),
    version: text('cliTemplateVersion', lang),
    invalid: text('cliTemplateInvalid', lang, { path: error.path ?? '-' }),
    'ntag-protect': text('cliTemplateNtagProtect', lang),
    image: text('cliTemplateImage', lang),
    rows: text('cliTemplateRows', lang),
    schema: text('cliTemplateSchema', lang, { detail: error.path ?? 'schema' }),
  };
  // detail: the reason, the JSON path and the English diagnostic (no argv value, no secret).
  return {
    ...base,
    code: 'TEMPLATE_INVALID',
    message: byReason[error.reason],
    detail: `${error.reason}${error.path ? ` at ${error.path}` : ''}: ${error.message}`,
  };
}

/** Read and check a `*.nfcissue` file. */
export async function loadTemplateFile(path: string, lang: LanguageSetting): Promise<{ ok: true; file: IssueTemplateFile } | { ok: false; outcome: CommandOutcome }> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await fs.readFile(path));
  } catch (err) {
    // detail: the errno only (the path is an argv value, design-cli §3.2).
    return { ok: false, outcome: { code: 'FILE_ERROR', message: text('cliTemplateUnreadable', lang), detail: `template: ${errnoOf(err)}` } };
  }
  const parsed = parseIssueTemplateFile(bytes);
  if (!parsed.ok) return { ok: false, outcome: templateErrorOutcome(parsed.error, lang) };
  return { ok: true, file: parsed.file };
}

export interface LoadedCsv {
  header: string[];
  rows: Record<string, string>[];
  sha256: string;
}

/** Read a CSV: UTF-8 only (fatal decoding; Shift_JIS = TEMPLATE_INVALID csv-encoding). */
export async function loadCsvFile(path: string, lang: LanguageSetting): Promise<{ ok: true; csv: LoadedCsv } | { ok: false; outcome: CommandOutcome }> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await fs.readFile(path));
  } catch (err) {
    return { ok: false, outcome: { code: 'FILE_ERROR', message: text('cliCsvUnreadable', lang), detail: `csv: ${errnoOf(err)}` } };
  }
  let body = bytes;
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) body = body.subarray(3);
  let csvText: string;
  try {
    csvText = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { ok: false, outcome: { code: 'TEMPLATE_INVALID', reason: 'csv-encoding', message: text('cliCsvEncoding', lang), detail: 'csv: not UTF-8' } };
  }
  const parsed = parseCsv(csvText);
  return { ok: true, csv: { header: parsed.header, rows: parsed.rows, sha256: createHash('sha256').update(bytes).digest('hex') } };
}

/** MIFARE key ids for a template: the built-in public keys + the keys its labels name (I3; never "every key"). */
export function templateKeyIds(ctx: CliContext, file: IssueTemplateFile): { ok: true; ids: string[] } | { ok: false; outcome: CommandOutcome } {
  const labels = file.mifare?.keyLabels ?? [];
  let r: ReturnType<typeof resolveKeySelection>;
  try {
    r = resolveKeySelection(ctx.keys, { keyIds: [], keyLabels: labels });
  } catch {
    return { ok: false, outcome: { code: 'INTERNAL', message: text('cliKeyUnresolved', ctx.lang), detail: 'keys: resolve failed' } };
  }
  if (r.ok) return { ok: true, ids: r.ids };
  const ambiguous = r.reason === 'key-label-ambiguous';
  // name null = the label looks like a raw key: never echoed (I4).
  const label = r.name ?? '-';
  return {
    ok: false,
    outcome: {
      code: 'TEMPLATE_INVALID',
      reason: ambiguous ? 'key-label-ambiguous' : 'key-label-missing',
      message: text(ambiguous ? 'cliKeyLabelAmbiguous' : 'cliKeyLabelMissing', ctx.lang, { label }),
      detail: `mifare.keyLabels: ${r.reason}`,
    },
  };
}

/** The reader the context's service uses now (design-cli §3.2 `reader`). */
export function readerInfoOf(ctx: CliContext): CliReaderInfo | null {
  let s;
  try {
    s = ctx.nfc.getStatus();
  } catch {
    return null;
  }
  if (!s.activeReader) return null;
  const info = s.readers.find((r) => r.name === s.activeReader);
  const out: CliReaderInfo = { name: s.activeReader, virtual: info?.virtual ?? false, driver: s.activeDriver ?? null, reason: s.activeReason };
  if (info?.rawSession) out.rawSession = true;
  return out;
}

/** The tag of a result (an IC card's UID changes per placement: never reported). */
function tagInfoOf(ctx: CliContext, tag: IssueOnceResult['tag']): CliTagInfo | null {
  if (!tag) return null;
  let card = null;
  try {
    const s = ctx.nfc.getStatus();
    card = s.card && s.card.uid === tag.uid ? s.card : null;
  } catch {
    card = null;
  }
  const atr = card?.atr || null;
  let cardType = null;
  try {
    cardType = atr ? cardTypeFromAtr(hexToBytes(atr), tag.uid.length / 2) : null;
  } catch {
    cardType = null;
  }
  const icCard = cardType?.form === 'smartcard';
  return {
    uid: icCard ? null : tag.uid,
    kind: tag.kind,
    kindSource: card?.kindSource ?? null,
    uidStable: !icCard,
    atr,
    cardType,
  };
}

// ---------------------------------------------------------------------------
// issue
// ---------------------------------------------------------------------------

function localRunner(ctx: IssueCtx): IssueOnceRunner {
  return createIssueEngine({
    nfc: ctx.nfc,
    log: ctx.issueLog,
    emit: () => {}, // issueOnce reports through opts.onEvent
    newId: () => `log-${randomBytes(8).toString('hex')}`,
    now: () => new Date(ctx.now()),
    lang: () => ctx.lang,
    // no runStore: the screen's "resume" (issue-last-run.json) is never touched
  });
}

function listLog(ctx: CliContext, jobId?: string): IssueLogEntry[] {
  try {
    return ctx.issueLog.list(jobId ? { jobId, limit: LOG_ALL } : { limit: LOG_ALL });
  } catch {
    return [];
  }
}

function pendingView(p: CliIssuePending | null): IssueCommandResult['pending'] {
  return p ? { uid: p.uid, seq: p.seq, row: p.rowIndex === null ? null : p.rowIndex + 1, startedAt: p.startedAt } : null;
}

/** The progress line for an engine event (no values: the caller sees them in the result). */
function progressOf(ctx: IssueCtx, e: IssueEvent): CliProgressEvent | null {
  const c = ctx.request.common;
  if (e.type === 'waiting') {
    let reader: string | null = null;
    try {
      reader = ctx.nfc.getStatus().activeReader;
    } catch {
      reader = null;
    }
    return { type: 'waiting', reader, waitMs: Math.round(c.waitSec * 1000), newTag: c.newTag };
  }
  // An IC card's UID (FF CA: a new random PUPI per placement) is never printed, here either
  // (the same rule as the result's tag and read --new-tag, 2026-11-22 review).
  if (e.type === 'clear-reader') return { type: 'remove-tag', uid: e.uid ? (tagInfoOf(ctx, { uid: e.uid, kind: null })?.uid ?? null) : null };
  if (e.type === 'reading') {
    let kind = null;
    try {
      const s = ctx.nfc.getStatus();
      kind = s.card && s.card.uid === e.uid ? s.card.kind : null;
    } catch {
      kind = null;
    }
    return { type: 'tag', uid: tagInfoOf(ctx, { uid: e.uid, kind })?.uid ?? null, kind };
  }
  return null;
}

/** The code of a finished issueOnce (design-cli §3.3 / §5). */
function codeOf(res: IssueOnceResult): { code: CliCode | null; reason: CliReason | null } {
  if (res.outcome === 'issued') return { code: null, reason: null };
  switch (res.reason) {
    case 'duplicate':
      return { code: 'DUPLICATE_UID', reason: null };
    case 'not-blank':
      return { code: 'NOT_BLANK', reason: null };
    case 'wrong-kind':
      return { code: res.code ?? 'KIND_MISMATCH', reason: null };
    case 'expect-uid':
      return { code: 'UID_MISMATCH', reason: null };
    case 'row-invalid':
      return { code: 'ROW_INVALID', reason: null };
    case 'rows-exhausted':
      return { code: 'ROWS_EXHAUSTED', reason: null };
    default:
      break;
  }
  if (res.write || res.rejectedBeforeWrite || res.unknownWriteError) {
    const c = writeCodeOf(res.write, { rejected: res.rejectedBeforeWrite, unknown: res.unknownWriteError, rejectedCode: res.code });
    return { code: c ?? res.code ?? 'INTERNAL', reason: null };
  }
  // A template-level build error (every tag would fail): the template is the cause.
  if (res.code === 'INVALID_INPUT') return { code: 'TEMPLATE_INVALID', reason: null };
  return { code: res.code ?? 'INTERNAL', reason: null };
}

async function runIssue(ctx: IssueCtx): Promise<CommandOutcome> {
  const { lang } = ctx;
  const a = ctx.request.args;
  const c = ctx.request.common;
  const preview = a.preview || c.dryRun;

  // The virtual reader never writes virtual UIDs into the real issue log (design-cli §5.3).
  if (c.simulator && ctx.userDataIsDefault) {
    return fail('USAGE', { reason: 'simulator-default-user-data', message: text('cliSimulatorUserData', lang) });
  }
  if (a.csv && a.row) return fail('USAGE', { reason: 'conflict', detail: 'issue: --csv and request.row' });

  const loaded = await loadTemplateFile(a.template, lang);
  if (!loaded.ok) return { wrote: 'none', write: null, ...loaded.outcome };
  const file = loaded.file;
  const keys = templateKeyIds(ctx, file);
  if (!keys.ok) return { wrote: 'none', write: null, ...keys.outcome };
  const step = file.sequence.step;

  // --- rows: the caller's own row (main), or a CSV file (continued) ---
  const needed = templateCsvColumns(file.template);
  let rowMode: RowMode = 'none';
  let rows: Record<string, string>[] | null = null;
  let csvSha: string | null = null;
  let csvRowCount = 0;
  if (a.row) {
    const missing = needed.filter((col) => !Object.prototype.hasOwnProperty.call(a.row, col));
    if (missing.length > 0) {
      return fail('USAGE', { reason: 'bad-value', message: text('cliRowMissingColumns', lang, { cols: missing.join(', ') }), detail: 'issue: row lacks columns' });
    }
    rows = [{ ...a.row }];
    rowMode = 'request';
  } else if (a.csv) {
    const csv = await loadCsvFile(a.csv, lang);
    if (!csv.ok) return { wrote: 'none', write: null, ...csv.outcome };
    const missing = needed.filter((col) => !csv.csv.header.includes(col));
    if (missing.length > 0) {
      return fail('TEMPLATE_INVALID', { message: text('cliCsvMissingColumns', lang, { cols: missing.join(', ') }), detail: 'csv: missing columns' });
    }
    rows = csv.csv.rows;
    csvSha = csv.csv.sha256;
    csvRowCount = rows.length;
    rowMode = 'csv';
  } else if (needed.length > 0) {
    return fail('USAGE', { reason: 'missing-option', message: text('cliRowNeeded', lang, { cols: needed.join(', ') }) });
  }

  // --- inputs ({{input:name}} / the schema's input fields): checked before anything is used ---
  const inputProblem = checkTemplateInputs(file, a.inputs, lang);
  if (inputProblem) return inputProblem;

  // --- progress (cli-issue-progress.json) and a pending reservation ---
  let store: CliProgressStore;
  try {
    store = await createCliProgressStore({ filePath: join(ctx.userDataDir, CLI_ISSUE_PROGRESS_FILE) });
  } catch (err) {
    return fail('FILE_ERROR', { message: text('cliProgressUnreadable', lang), detail: `progress: ${errnoOf(err)}` });
  }
  let prog: CliIssueJobProgress | null = store.get(file.id);
  const warnings: CliWarning[] = [];
  let unresolved: CliIssuePending | null = null;
  if (prog?.pending) {
    const pend = prog.pending;
    const state = resolvePending(pend, listLog(ctx, file.id), file.id);
    if (state !== 'unresolved' || (a.resolvePending === 'void' && !preview)) {
      if (state === 'unresolved') {
        // The operator checked the tag and retires its number (logged as 欠番, design-cli §5.5).
        const uid = formatUidText(pend.uid);
        const message = pend.seq !== null ? text('voidedSeq', lang, { seq: pend.seq, uid }) : text('voidedNoSeq', lang, { uid });
        try {
          await ctx.issueLog.append({
            id: `log-${randomBytes(8).toString('hex')}`,
            jobId: file.id,
            jobName: file.name,
            at: ctx.now(),
            uid: pend.uid,
            kind: file.kind,
            seq: pend.seq,
            values: {},
            result: 'skipped',
            message,
          });
        } catch (err) {
          return fail('FILE_ERROR', { message: text('cliVoidLogFailed', lang), detail: `issue log: ${errnoOf(err)}` });
        }
        warnings.push({ code: 'PENDING_VOIDED', unit: null, severity: 'warn', message });
      }
      const settled = settlePending(prog, state === 'issued' ? 'issued' : 'voided', step, ctx.now());
      if (!preview) {
        try {
          await store.set(file.id, settled);
        } catch (err) {
          return fail('FILE_ERROR', { message: text('cliProgressSaveFailed', lang), detail: `progress: ${errnoOf(err)}` });
        }
      }
      prog = settled;
    } else if (preview) {
      unresolved = pend;
      warnings.push({ code: 'PENDING_UNRESOLVED', unit: null, severity: 'danger', message: pendingText(pend, lang) });
    } else {
      return fail('PENDING_UNRESOLVED', {
        message: pendingText(pend, lang),
        detail: `pending: seq ${pend.seq ?? '-'}, uid ${pend.uid}`,
        result: null,
      });
    }
  }

  // --- the row and the number this call starts from ---
  let rowIndex = 0;
  if (rowMode === 'csv') {
    const plan = planCsvRow({ progress: prog, csvSha256: csvSha!, rowCount: csvRowCount, csvRow: a.csvRow });
    if (!plan.ok) {
      if (plan.why === 'csv-changed') return fail('TEMPLATE_INVALID', { reason: 'csv-changed', message: text('cliCsvChanged', lang) });
      if (plan.why === 'row-behind') return fail('USAGE', { reason: 'bad-value', message: text('cliCsvRowBehind', lang, { row: plan.row, next: plan.next }) });
      return fail('ROWS_EXHAUSTED', { message: text('rowsExhausted', lang) });
    }
    rowIndex = plan.rowIndex;
  }
  const next = nextSequence({ start: file.sequence.start, step, progressNext: prog?.next ?? null, loggedMax: loggedMaxSeq(listLog(ctx, file.id), file.id, step) });

  const base = jobFromTemplate(file, { rows, rowIndex, next, keyIds: keys.ids });
  // The CLI always verifies and always refuses duplicates (design-cli §5.1).
  base.options = { ...base.options, verify: true, skipDuplicateUid: true, requireBlank: base.options.requireBlank || a.requireBlank, ntagProtect: null, sound: false };
  const job: IssueJob | null = applyTemplateInputs(base, a.inputs);
  if (!job) return fail('USAGE', { reason: 'bad-value', message: text('cliInputBad', lang) });

  const runner = ctx.issue ?? localRunner(ctx);
  const rowOf = (ri: number | null) => (rowMode === 'csv' && ri !== null ? ri + 1 : null);

  if (preview) {
    let pv: IssuePreview;
    try {
      pv = runner.preview(job);
    } catch {
      return fail('INTERNAL', { detail: 'preview failed' });
    }
    const result: IssueCommandResult = {
      preview: true,
      outcome: null,
      reason: null,
      jobId: job.id,
      jobName: job.name,
      seq: pv.seq,
      row: rowOf(rowIndex),
      values: pv.values,
      entryId: null,
      voided: [],
      next: { seq: next, row: rowOf(rowIndex) },
      previous: null,
      pending: pendingView(unresolved),
    };
    return { code: null, wrote: 'none', write: null, reader: null, result, warnings };
  }

  // --- one tag ---
  let planned: number[] = [];
  let pendingWritten = false;
  /** 2026-11-22 integration: the tag's kind is only a manual guess (the window's 種類を手で指定). */
  let manualKind = false;
  const onBeforeWrite = async (p: { uid: string; seq: number | null; rowIndex: number | null }) => {
    // Same rule as write-units / write-ndef (read.ts manualKindRefusal): a command never writes to a
    // tag whose layout is a guess. Refused before the pending reservation and the first unit.
    const now = ctx.nfc.getStatus().card;
    if (now && now.uid.toUpperCase() === p.uid.toUpperCase() && now.kindSource === 'manual') {
      manualKind = true;
      throw new OpError('KIND_MISMATCH', 'manual-kind');
    }
    planned = beforeWriteUnits(p);
    const cur = prog ?? emptyJobProgress();
    const pending: CliIssuePending = { uid: p.uid, seq: p.seq, rowIndex: rowMode === 'csv' ? p.rowIndex : null, startedAt: ctx.now() };
    // Before the first unit: a failure here writes nothing (the engine reports FILE_ERROR).
    // With --csv the planned row and the CSV's hash go with it (a changed CSV starts at its own row).
    await store.set(file.id, {
      ...cur,
      rowIndex: rowMode === 'csv' ? rowIndex : cur.rowIndex,
      csvSha256: rowMode === 'csv' ? csvSha : cur.csvSha256,
      pending,
      updatedAt: ctx.now(),
    });
    pendingWritten = true;
    ctx.owner?.setState('writing');
    ctx.progress({ type: 'writing', uid: p.uid, units: planned.length });
  };

  ctx.owner?.setState('waiting');
  let res: IssueOnceResult;
  try {
    res = await runner.issueOnce(job, {
      signal: ctx.signal,
      placement: c.newTag ? 'new' : 'present-or-next',
      waitMs: Math.max(0, Math.round(c.waitSec * 1000)),
      expectUid: c.expectUid,
      onEvent: (e) => {
        const pe = progressOf(ctx, e);
        if (pe) ctx.progress(pe);
      },
      onBeforeWrite,
    });
  } catch (err) {
    if (err instanceof OpError && err.code === 'BUSY') {
      const gui = ctx.via !== 'local';
      return fail('BUSY', { reason: gui ? 'gui-issuing' : null, message: gui ? text('cliGuiIssuing', lang) : null, reader: readerInfoOf(ctx) });
    }
    return fail(err instanceof OpError ? err.code : 'INTERNAL', { detail: 'issue: engine error', reader: readerInfoOf(ctx) });
  } finally {
    ctx.owner?.setState('idle');
  }
  if (manualKind) {
    // Nothing was written (onBeforeWrite refused before the first unit and before the reservation).
    return fail('KIND_MISMATCH', {
      reason: 'manual-kind',
      detail: 'the kind was set by hand (not identified); a command does not write to it',
      reader: readerInfoOf(ctx),
      wrote: 'none',
      write: null,
    });
  }

  // --- progress afterwards (the engine's job already moved the number / row on) ---
  const changed = res.outcome === 'issued' || res.voided.length > 0 || res.reason === 'row-invalid' || pendingWritten;
  let after: CliIssueJobProgress = prog ?? emptyJobProgress();
  if (changed) {
    after = progressAfter(prog, { job: res.job, issued: res.outcome === 'issued', rowMode, csvSha256: csvSha, now: ctx.now() });
    try {
      await store.set(file.id, after);
    } catch {
      // The tag result stands; the pending left on disk is resolved from the log next time.
      warnings.push({ code: 'PROGRESS_NOT_SAVED', unit: null, severity: 'warn', message: progressNotSavedText(res, lang) });
    }
  }

  const { code, reason } = codeOf(res);
  const rejected = res.rejectedBeforeWrite;
  const write: CliWriteReport | null = res.write ? { ...res.write, planned } : null;
  const previous = res.reason === 'duplicate' && res.tag ? previousIssue(ctx, res.tag.uid) : null;
  const entry = res.entry;
  const result: IssueCommandResult = {
    preview: false,
    outcome: res.outcome,
    reason: res.reason,
    jobId: job.id,
    jobName: job.name,
    seq: entry?.seq ?? null,
    row: res.tag || res.reason === 'row-invalid' ? rowOf(rowIndex) : null,
    values: entry ? { ...entry.values } : {},
    entryId: entry?.id ?? null,
    voided: [...res.voided],
    // The engine's job afterwards: already past an issued / retired number, never behind `next`.
    next: { seq: res.job.sequence.next, row: rowMode === 'csv' ? (changed ? after.rowIndex : rowIndex) + 1 : null },
    previous,
    pending: null,
  };
  return {
    code,
    reason,
    cause: code !== null && res.code && res.code !== code ? res.code : null,
    message: code === 'DUPLICATE_UID' ? text('cliDuplicate', lang) : res.message,
    reader: readerInfoOf(ctx),
    tag: tagInfoOf(ctx, res.tag),
    wrote: wroteOf(res.write, { rejected, unknown: res.unknownWriteError }),
    write,
    result,
    warnings,
    units: res.write ? [...res.write.written] : [],
  };
}

/**
 * The warning when the progress could not be saved AFTER the call: the tag result
 * stands (issued, or as the code says) - never "nothing was written".
 */
export function progressNotSavedText(res: Pick<IssueOnceResult, 'outcome' | 'entry'>, lang: LanguageSetting): string {
  if (res.outcome === 'issued') {
    const seq = res.entry?.seq ?? null;
    return seq !== null ? text('cliProgressNotSavedIssued', lang, { seq }) : text('cliProgressNotSavedIssuedNoSeq', lang);
  }
  return text('cliProgressNotSaved', lang);
}

/**
 * The inputs a call passes, against the template (2026-11-22 review): an NDEF
 * {{input:name}} without a value would be written as an empty string (and the tag
 * could never be issued again: duplicates are refused), and a name the template does
 * not use is most likely a misspelling. Both = USAGE before anything is used. Schema
 * input fields have their default value (the template's `inputs`, else the field's
 * default): only an unknown name is refused. Names only in the message, never values.
 */
export function checkTemplateInputs(file: IssueTemplateFile, inputs: Record<string, string> | null, lang: LanguageSetting): CommandOutcome | null {
  const known = templateInputNames(file.template);
  const given = inputs ?? {};
  const has = (name: string) => Object.prototype.hasOwnProperty.call(given, name);
  const missing = file.template.type === 'ndef' ? known.filter((name) => !has(name)) : [];
  const unknown = Object.keys(given).filter((name) => !known.includes(name));
  if (missing.length > 0) {
    const message =
      unknown.length > 0
        ? text('cliInputMissingUnknown', lang, { names: missing.join(', '), unknown: unknown.join(', ') })
        : text('cliInputMissing', lang, { names: missing.join(', ') });
    return fail('USAGE', { reason: 'missing-input', message, detail: `issue: ${missing.length} input(s) without a value` });
  }
  if (unknown.length > 0) {
    return fail('USAGE', {
      reason: 'bad-value',
      message: text('cliInputUnknown', lang, { names: unknown.join(', '), known: known.length > 0 ? known.join(', ') : '-' }),
      detail: `issue: ${unknown.length} unknown input name(s)`,
    });
  }
  return null;
}

function pendingText(p: CliIssuePending, lang: LanguageSetting): string {
  const uid = formatUidText(p.uid);
  return p.seq !== null ? text('cliPending', lang, { seq: p.seq, uid }) : text('cliPendingNoSeq', lang, { uid });
}

/** The latest 'ok' record of a UID (any job), for a duplicate's `previous`. */
function previousIssue(ctx: CliContext, uid: string): IssueCommandResult['previous'] {
  const e = listLog(ctx).find((x) => x.uid === uid && x.result === 'ok');
  return e ? { jobId: e.jobId, jobName: e.jobName, seq: e.seq, at: e.at } : null;
}

export const issueCommand: CommandModule<'issue'> = {
  name: 'issue',
  /** --preview (and --dry-run, the same here) reads the issue log only: no reader, no pipe (design-cli §5.3). */
  needsReader: (req) => !req.args.preview && !req.common.dryRun,
  writes: (req) => !req.args.preview && !req.common.dryRun,
  run: (ctx) => runIssue(ctx),
};
