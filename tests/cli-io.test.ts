// The command's process I/O (src/main/cli/io.ts, design-cli M1-M3 / §3.1).
// 番人: stdin is read with fs.readFileSync(0) (process.stdin sees 0 bytes in Electron's
// main, M3), and the process exits only after stdout was written (M1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  StdinNotUtf8Error,
  asciiJson,
  createProcessIo,
  createProgressSink,
  finishAndExit,
  progressLine,
  progressText,
  routeConsoleToStderr,
  writeResultFile,
} from '../src/main/cli/io';
import type { CliIo } from '../src/main/cli/types';

const ioSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'cli', 'io.ts'), 'utf8');
const runSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'cli', 'run.ts'), 'utf8');

function memIo(): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    writeStdout: async (s) => {
      out.push(s);
    },
    writeStderr: (s) => {
      err.push(s);
    },
    readStdin: () => '',
  };
}

describe('stdin (M3)', () => {
  it('reads fd 0 with readFileSync, never process.stdin', () => {
    const calls: number[] = [];
    const io = createProcessIo({ readFd: (fd) => (calls.push(fd), Buffer.from('{"command":"read"}', 'utf8')), stdout: { write: () => true }, stderr: { write: () => true } });
    expect(io.readStdin()).toBe('{"command":"read"}');
    expect(calls).toEqual([0]);
    // The default reader is fs.readFileSync(0); nothing in the command touches process.stdin.
    expect(ioSrc).toMatch(/fs\.readFileSync\(fd\)/);
    expect(ioSrc).toMatch(/readFd\(0\)/);
    for (const src of [ioSrc, runSrc]) expect(src.replace(/\/\/.*$/gm, '')).not.toMatch(/process\.stdin/);
  });

  it('UTF-8 with or without a BOM; no stdin at all (EOF) is an empty request', () => {
    const bom = createProcessIo({ readFd: () => Buffer.from('﻿{"a":"日本語"}', 'utf8'), stdout: { write: () => true }, stderr: { write: () => true } });
    expect(bom.readStdin()).toBe('{"a":"日本語"}');
    const eof = createProcessIo({
      readFd: () => {
        throw Object.assign(new Error('EOF'), { code: 'EOF' });
      },
      stdout: { write: () => true },
      stderr: { write: () => true },
    });
    expect(eof.readStdin()).toBe('');
  });

  // 番人（2026-11-22 review「標準入力で渡した要求だけ、UTF-8 でないバイトを U+FFFD に置き換える」）:
  // a CP932 request (日本 = 93 FA 96 7B) is refused like a --request file, never turned into U+FFFD.
  it('bytes that are not UTF-8 throw StdinNotUtf8Error (no byte of them in the error)', () => {
    const cp932 = Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('"}')]);
    const io = createProcessIo({ readFd: () => cp932, stdout: { write: () => true }, stderr: { write: () => true } });
    let err: unknown = null;
    try {
      io.readStdin();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StdinNotUtf8Error);
    expect(String((err as Error).message)).not.toContain('text');
  });
});

describe('stdout then exit (M1)', () => {
  it('exits only after the write callback ran', async () => {
    let callback: (() => void) | null = null;
    const order: string[] = [];
    const io = createProcessIo({
      stdout: {
        write: (_s: string, cb?: () => void) => {
          order.push('write');
          callback = () => {
            order.push('flushed');
            cb?.();
          };
          return false;
        },
      },
      stderr: { write: () => true },
      readFd: () => Buffer.alloc(0),
    });
    const done = finishAndExit(io, '{"ok":true}\n', 21, (code) => order.push(`exit ${code}`));
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['write']); // not exited while the output is still being written
    callback!();
    await done;
    expect(order).toEqual(['write', 'flushed', 'exit 21']);
  });

  it('a closed stdout (EPIPE) still lets the command exit', async () => {
    const io = createProcessIo({
      stdout: {
        write: (_s: string, cb?: (err?: Error | null) => void) => {
          cb?.(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
          return false;
        },
      },
      stderr: { write: () => true },
      readFd: () => Buffer.alloc(0),
    });
    let code = -1;
    await finishAndExit(io, 'x', 3, (c) => (code = c));
    expect(code).toBe(3);
  });
});

describe('stderr', () => {
  it('console.log / info / debug go to stderr only with --diagnostics, and are restored', () => {
    const io = memIo();
    let on = false;
    const restore = routeConsoleToStderr(io, () => on);
    try {
      console.log('[nfc] hidden');
      on = true;
      console.info('[nfc] shown %d', 1);
    } finally {
      restore();
    }
    expect(io.err).toEqual(['[nfc] shown 1\n']);
    expect(io.out).toEqual([]);
  });

  it('--progress ndjson: one JSON per line starting with {"type":, ASCII unless --utf8', () => {
    const line = progressLine({ type: 'waiting', reader: 'リーダー', waitMs: 10_000, newTag: false }, false);
    expect(line.startsWith('{"type":"waiting"')).toBe(true);
    expect(line.endsWith('\n')).toBe(true);
    expect(/[^\x00-\x7f]/.test(line)).toBe(false);
    expect(JSON.parse(line)).toEqual({ type: 'waiting', reader: 'リーダー', waitMs: 10_000, newTag: false });
    expect(progressLine({ type: 'tag', uid: null, kind: null }, true)).toBe('{"type":"tag","uid":null,"kind":null}\n');
    expect(asciiJson({ s: 'é' })).toBe('{"s":"\\u00e9"}');
  });

  it('sentences for people, none with --quiet, machine lines only with ndjson', () => {
    const plain = memIo();
    createProgressSink({ io: plain, ndjson: false, quiet: false, utf8: false, lang: () => 'ja' })({ type: 'waiting', reader: 'R', waitMs: 10_000, newTag: false });
    expect(plain.err).toEqual(['タグをリーダーに置いてください（最大 10 秒）。\n']);
    const quiet = memIo();
    createProgressSink({ io: quiet, ndjson: false, quiet: true, utf8: false, lang: () => 'ja' })({ type: 'writing', uid: null, units: 2 });
    expect(quiet.err).toEqual([]);
    const nd = memIo();
    createProgressSink({ io: nd, ndjson: true, quiet: true, utf8: false, lang: () => 'en' })({ type: 'remove-tag', uid: null });
    expect(nd.err).toEqual(['{"type":"remove-tag","uid":null}\n']);
  });

  it('the sentences keep the screens’ words (U7 / D7)', () => {
    const banned = [/単位/u, /かざ/u, /読み込/u, /(?<!IC )カード/u, /\.\.\./u];
    const events = [
      { type: 'waiting', reader: null, waitMs: 0, newTag: false },
      { type: 'waiting', reader: null, waitMs: 5000, newTag: false },
      { type: 'waiting', reader: null, waitMs: 5000, newTag: true },
      { type: 'tag', uid: '04A1B2C3D4E5F6', kind: 'NTAG213' },
      { type: 'writing', uid: null, units: 4 },
      { type: 'remove-tag', uid: null },
    ] as const;
    for (const e of events) {
      const ja = progressText(e, 'ja');
      const en = progressText(e, 'en');
      expect(ja && en).toBeTruthy();
      for (const b of banned) expect(ja).not.toMatch(b);
    }
    expect(progressText({ type: 'tag', uid: '04A1B2C3D4E5F6', kind: 'MIFARE_CLASSIC_1K' }, 'en')).toBe('Tag: MIFARE Classic 1K · UID 04A1B2C3D4E5F6');
  });
});

describe('--result-file', () => {
  it('written through a temporary file, no temporary file left', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfcts-io-'));
    try {
      const target = path.join(dir, 'sub', 'result.json');
      await writeResultFile(target, '{"ok":true}\n');
      expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}\n');
      await writeResultFile(target, '{"ok":false}\n');
      expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":false}\n');
      expect(fs.readdirSync(path.join(dir, 'sub'))).toEqual(['result.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
