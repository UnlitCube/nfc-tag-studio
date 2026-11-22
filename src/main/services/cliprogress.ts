// userData/cli-issue-progress.json: the `nfcts issue` command's progress per template
// id (design-cli §5.5; the rules are src/main/issue/cli-progress.ts). Owner: cli-issue
// (担当 3). Plain Node fs (no Electron): the command passes the file path. The app's
// window uses the same file for the requests it runs (design-cli-delta 変更 C.3);
// only the reader owner writes it (the pipe), and each request opens it afresh.
//
// The screen's own batch issue only reads it (reservationOf -> IssueEngineDeps.cliReservation:
// the command's next number and an unsettled pending, 2026-11-22 review).
//
// Writes are atomic (temp file + rename) and serialised. Never holds a key, a
// password, CSV values or NDEF strings (I4): numbers, a UID, a hash, times.
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CLI_ISSUE_PROGRESS_FILE,
  emptyProgressFile,
  parseCliIssueProgress,
  type CliIssueJobProgress,
  type CliIssueProgressFile,
} from '../issue/cli-progress';

export interface CliProgressStore {
  get(jobId: string): CliIssueJobProgress | null;
  /** Replace one job's progress and write the file (resolves once it is on disk). */
  set(jobId: string, progress: CliIssueJobProgress): Promise<void>;
}

let tmpSeq = 0;

async function writeAtomic(filePath: string, text: string): Promise<void> {
  const tmp = `${filePath}.tmp-${process.pid}-${++tmpSeq}`;
  await fs.mkdir(dirname(filePath), { recursive: true });
  await fs.writeFile(tmp, text, 'utf8');
  try {
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Open the progress file (a missing file = no progress yet). Rejects when the file
 * exists but cannot be read or is not this format: the command then refuses
 * (FILE_ERROR) instead of starting from scratch (a number could be used twice).
 */
export async function createCliProgressStore(opts: { filePath: string }): Promise<CliProgressStore> {
  let data: CliIssueProgressFile;
  let text: string | null = null;
  try {
    text = await fs.readFile(opts.filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  data = text === null ? emptyProgressFile() : parseCliIssueProgress(JSON.parse(text.replace(/^﻿/, '')));

  let chain: Promise<void> = Promise.resolve();
  return {
    get(jobId) {
      const p = data.jobs[jobId];
      return p ? structuredClone(p) : null;
    },
    set(jobId, progress) {
      data = { ...data, jobs: { ...data.jobs, [jobId]: structuredClone(progress) } };
      const snapshot = `${JSON.stringify(data, null, 2)}\n`;
      const write = chain.then(() => writeAtomic(opts.filePath, snapshot));
      chain = write.catch(() => {});
      return write;
    },
  };
}

/**
 * The command's progress for one job id (= template id), for the app's own batch
 * issue (IssueEngineDeps.cliReservation; app.ts wires it with the app's userData):
 * the number the command's next tag gets, and the number of a reservation it left
 * unsettled (pending: it ended while writing; null when there is none or it carries
 * no number). A missing file = nothing ({ next: null, pendingSeq: null }). Rejects
 * when the file cannot be read or is not this format (the screen then does not
 * start: a number could be used twice). Reads only; never writes the file.
 */
export async function reservationOf(userData: string, jobId: string): Promise<{ next: number | null; pendingSeq: number | null }> {
  const store = await createCliProgressStore({ filePath: join(userData, CLI_ISSUE_PROGRESS_FILE) });
  const p = store.get(jobId);
  return { next: p?.next ?? null, pendingSeq: p?.pending?.seq ?? null };
}
