// Process I/O of the command (design-cli §1.4 / §3.1). Owner: cli-shell (担当 1).
//
// Measured 2026-11-22 with the development electron.exe (design-cli M1-M3):
//  - stdin: process.stdin receives 0 bytes of a pipe in the main process (sync and async);
//    fs.readFileSync(0) receives all of it (before and after ready). So readStdin() reads
//    fd 0 and nothing here touches process.stdin.
//  - stdout: app.exit() right after process.stdout.write() can cut a large output; exiting
//    in the write callback never did (300 KB). So writeStdout() resolves in the callback and
//    finishAndExit() exits only after that.
//  - stdout starts with "\r\n" printed by Electron (JSON parsers read it as whitespace).
// stdout carries the result only: console.log / info / debug are routed to stderr, and only
// with --diagnostics (routeConsoleToStderr).
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { format } from 'node:util';
import type { LanguageSetting } from '@shared/types';
import { TAG_SPECS } from '@shared/tags';
import type { CliProgressEvent } from '@shared/cli';
import type { CliIo } from './types';

interface WritableLike {
  write(chunk: string, cb?: (err?: Error | null) => void): boolean;
  on?(event: 'error', cb: (err: Error) => void): unknown;
}

export interface ProcessIoDeps {
  stdout?: WritableLike;
  stderr?: WritableLike;
  /** Default fs.readFileSync. Called with fd 0 only. */
  readFd?: (fd: number) => Buffer;
}

/** The CliIo of this process. */
export function createProcessIo(deps: ProcessIoDeps = {}): CliIo {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const readFd = deps.readFd ?? ((fd: number) => fs.readFileSync(fd));
  // A caller that closed its end (EPIPE) must not crash the command before it exits.
  stdout.on?.('error', () => undefined);
  stderr.on?.('error', () => undefined);
  return {
    writeStdout(s) {
      return new Promise<void>((resolve) => {
        try {
          stdout.write(s, () => resolve());
        } catch {
          resolve();
        }
      });
    },
    writeStderr(s) {
      try {
        stderr.write(s);
      } catch {
        /* stderr gone: nothing to report to */
      }
    },
    readStdin() {
      let buf: Buffer;
      try {
        buf = readFd(0);
      } catch (err) {
        // No stdin at all (a console closed, or nothing attached): an empty request.
        if ((err as NodeJS.ErrnoException).code === 'EOF') return '';
        throw err;
      }
      // Strictly UTF-8, as a --request file is (2026-11-22 review: toString('utf8') turned a
      // CP932 request into U+FFFD and the mangled text was written to the tag with exit 0).
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        throw new StdinNotUtf8Error();
      }
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    },
  };
}

/** stdin is not UTF-8 (run.ts answers USAGE, reason not-utf8). Carries no byte of the input. */
export class StdinNotUtf8Error extends Error {
  constructor() {
    super('stdin is not UTF-8');
    this.name = 'StdinNotUtf8Error';
  }
}

/** Write the result, then exit - never before stdout is written (M1). */
export async function finishAndExit(io: CliIo, text: string, exitCode: number, exit: (code: number) => void): Promise<void> {
  await io.writeStdout(text);
  exit(exitCode);
}

/**
 * console.log / info / debug go to stderr, and only while `enabled()` (--diagnostics).
 * console.warn / error already write to stderr. Returns a function that restores console.
 */
export function routeConsoleToStderr(io: CliIo, enabled: () => boolean): () => void {
  const saved = { log: console.log, info: console.info, debug: console.debug };
  const sink = (...args: unknown[]) => {
    if (enabled()) io.writeStderr(`${format(...args)}\n`);
  };
  console.log = sink;
  console.info = sink;
  console.debug = sink;
  return () => {
    console.log = saved.log;
    console.info = saved.info;
    console.debug = saved.debug;
  };
}

/** JSON with every character from U+0080 escaped as \uXXXX (PowerShell 5.1 / CP932 readers, M8). */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** One --progress ndjson line: the event itself, `type` first (callers read lines starting with `{"type":`). */
export function progressLine(e: CliProgressEvent, utf8: boolean): string {
  const ordered: CliProgressEvent = Object.assign({ type: e.type }, e);
  return `${utf8 ? JSON.stringify(ordered) : asciiJson(ordered)}\n`;
}

/** The sentence a person sees on stderr for a progress event (null = nothing to say). Wording as on the screens (U7). */
export function progressText(e: CliProgressEvent, lang: LanguageSetting): string | null {
  const ja = lang === 'ja';
  switch (e.type) {
    case 'waiting': {
      if (e.newTag) {
        return ja
          ? 'リーダーの上のタグを離してから、新しいタグを置いてください。'
          : 'Lift the tag off the reader, then place a new tag.';
      }
      if (e.waitMs > 0) {
        const sec = Math.round(e.waitMs / 1000);
        return ja ? `タグをリーダーに置いてください（最大 ${sec} 秒）。` : `Place a tag on the reader (up to ${sec} s).`;
      }
      return ja ? 'リーダーの上のタグを確かめています…' : 'Checking the tag on the reader…';
    }
    case 'tag': {
      const what = [e.kind ? (TAG_SPECS[e.kind]?.displayName ?? e.kind) : null, e.uid ? `UID ${e.uid}` : null].filter(Boolean).join(' · ');
      if (!what) return null;
      return ja ? `タグ: ${what}` : `Tag: ${what}`;
    }
    case 'writing':
      return ja ? '書き込んでいます。終わるまでタグを離さないでください。' : 'Writing. Keep the tag on the reader until it finishes.';
    case 'remove-tag':
      return ja ? 'タグをリーダーから離してください。' : 'Lift the tag off the reader.';
    case 'done':
      return null;
  }
}

export interface ProgressSinkOptions {
  io: CliIo;
  /** --progress ndjson: machine lines only. */
  ndjson: boolean;
  /** --quiet: no sentences. */
  quiet: boolean;
  utf8: boolean;
  lang: () => LanguageSetting;
}

/** Where progress events go on stderr. */
export function createProgressSink(opts: ProgressSinkOptions): (e: CliProgressEvent) => void {
  return (e) => {
    if (opts.ndjson) {
      opts.io.writeStderr(progressLine(e, opts.utf8));
      return;
    }
    if (opts.quiet) return;
    const text = progressText(e, opts.lang());
    if (text) opts.io.writeStderr(`${text}\n`);
  };
}

/** The sentence on stderr while Ctrl+C / --timeout waits for a write in progress. */
export function waitForWriteText(lang: LanguageSetting): string {
  return lang === 'ja'
    ? '書き込みの途中です。書き終えるまで待ってから終わります。'
    : 'A write is in progress. The command ends once it has finished.';
}

/** --result-file: a temporary file next to it, then renamed (a reader never sees half a file). */
export async function writeResultFile(path: string, text: string): Promise<void> {
  const tmp = join(dirname(path), `.${process.pid}-${Date.now()}.nfcts-result.tmp`);
  await fs.promises.mkdir(dirname(path), { recursive: true });
  await fs.promises.writeFile(tmp, text, 'utf8');
  try {
    await fs.promises.rename(tmp, path);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
