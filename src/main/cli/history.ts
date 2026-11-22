// userData/cli-history.jsonl (design-cli-delta 変更 B): one line per command that
// touched a tag. Never bytes, NDEF strings or secrets. The app's window writes it too
// for the requests it runs. Owner: cli-commands (担当 2).
//
// Several processes may append at the same time (2026-11-22 review): a --simulator
// command never takes the reader-owner pipe, so it runs beside the window or another
// --simulator command on the same userData. So:
//  - one line = ONE append (fs.appendFile, O_APPEND): lines of two processes never
//    overwrite each other (the old "read, add, write a temp file, rename" lost lines and
//    failed with EPERM on Windows when two renames met);
//  - the limit is kept by trimming only now and then: when the file holds more than
//    maxLines + slack lines (slack = a quarter of maxLines), the oldest are dropped down to
//    maxLines (temp file + rename). The file may so hold up to maxLines + slack lines.
//    A line another process appends while a trim runs may be lost (a few milliseconds,
//    once every `slack` appends); a trim that fails is only logged - the line itself is
//    already in the file, and the command's result never depends on it.
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { CLI_HISTORY_MAX_LINES } from './types';
import type { CliHistory, CliHistoryEntry } from './types';

export interface CliHistoryOptions {
  /** Absolute path (normally join(userData, CLI_HISTORY_FILE)). */
  filePath: string;
  /** Default CLI_HISTORY_MAX_LINES. */
  maxLines?: number;
  /** A trim that failed (the append itself succeeded). Default: nothing. */
  log?: (line: string) => void;
}

/** The shortest line historyLine can make (no reader, UID, kind, code or units) is longer than this. */
const MIN_LINE_BYTES = 100;
/** Windows answers EPERM / EBUSY / EACCES while another process renames or holds the file: try again shortly. */
const APPEND_RETRIES = [20, 60, 150];
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Only the known fields, in a fixed order (an outcome's extra data never leaks into the file). */
export function historyLine(e: CliHistoryEntry): string {
  const clean: CliHistoryEntry = {
    at: Math.round(e.at),
    command: e.command,
    via: e.via,
    readerName: e.readerName ?? null,
    uid: e.uid ?? null,
    kind: e.kind ?? null,
    ok: e.ok === true,
    code: e.code ?? null,
    wrote: e.wrote ?? null,
    units: Array.isArray(e.units) ? e.units.filter((u) => Number.isInteger(u)) : [],
  };
  return JSON.stringify(clean);
}

/** The lines over this count make the next append trim the file (down to maxLines). */
export function historyTrimAt(maxLines: number): number {
  return maxLines + Math.max(1, Math.floor(maxLines / 4));
}

let tmpSeq = 0;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function appendLine(filePath: string, line: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.appendFile(filePath, `${line}\n`, { encoding: 'utf8', flag: 'a' });
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOENT') {
        await fs.mkdir(dirname(filePath), { recursive: true });
        continue;
      }
      if (!RETRYABLE.has(code) || i >= APPEND_RETRIES.length) throw e;
      await sleep(APPEND_RETRIES[i]);
    }
  }
}

export function createCliHistory(opts: CliHistoryOptions): CliHistory {
  const max = Math.max(1, Math.floor(opts.maxLines ?? CLI_HISTORY_MAX_LINES));
  const trimAt = historyTrimAt(max);
  let queue: Promise<void> = Promise.resolve();

  /** Drop the oldest lines down to `max`, only when the file holds more than `trimAt`. */
  async function maybeTrim(): Promise<void> {
    const st = await fs.stat(opts.filePath);
    if (st.size <= trimAt * MIN_LINE_BYTES) return; // cannot hold more than trimAt lines yet: no read at all
    const text = await fs.readFile(opts.filePath, 'utf8');
    const lines = text.split('\n').filter((l) => l.trim().length > 0);
    if (lines.length <= trimAt) return;
    const tmp = `${opts.filePath}.tmp-${process.pid}-${++tmpSeq}`;
    try {
      await fs.writeFile(tmp, `${lines.slice(-max).join('\n')}\n`, 'utf8');
      await fs.rename(tmp, opts.filePath);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  async function appendNow(entry: CliHistoryEntry): Promise<void> {
    await appendLine(opts.filePath, historyLine(entry));
    try {
      await maybeTrim();
    } catch (e) {
      opts.log?.(`cli-history: not trimmed (${(e as NodeJS.ErrnoException).code ?? (e instanceof Error ? e.name : 'error')})`);
    }
  }

  return {
    append(entry) {
      const next = queue.then(() => appendNow(entry));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
