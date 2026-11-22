// userData/cli-history.jsonl (src/main/cli/history.ts, design-cli-delta 変更 B): one JSON
// line per tag command, the oldest dropped beyond the limit, only the known fields
// (never bytes, NDEF strings or secrets), appends of one process kept in order, and
// appends of several processes at once all kept (2026-11-22 review).
// Run: node scripts/run-vitest.cjs run tests/cli-history.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliHistory, historyLine, historyTrimAt } from '../src/main/cli/history';
import { CLI_HISTORY_FILE, CLI_HISTORY_MAX_LINES } from '../src/main/cli/types';
import type { CliHistoryEntry } from '../src/main/cli/types';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-history-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(n: number, over: Partial<CliHistoryEntry> = {}): CliHistoryEntry {
  return { at: n, command: 'write-ndef', via: 'local', readerName: 'PaSoRi', uid: '04A1B2C3D4E5F6', kind: 'NTAG213', ok: true, code: null, wrote: 'all', units: [4, 5], ...over };
}

const lines = (p: string) =>
  readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as CliHistoryEntry);

describe('cli-history.jsonl', () => {
  it('appends one JSON line per entry (the file and its folder are created)', async () => {
    const file = join(dir, 'sub', CLI_HISTORY_FILE);
    const h = createCliHistory({ filePath: file });
    await h.append(entry(1));
    await h.append(entry(2, { ok: false, code: 'UID_MISMATCH', wrote: 'none', units: [] }));
    expect(lines(file)).toEqual([entry(1), entry(2, { ok: false, code: 'UID_MISMATCH', wrote: 'none', units: [] })]);
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
    // No temporary file is left behind.
    expect(readdirSync(join(dir, 'sub'))).toEqual([CLI_HISTORY_FILE]);
  });

  it('keeps at most maxLines + a quarter (then the oldest are dropped down to maxLines)', async () => {
    const file = join(dir, CLI_HISTORY_FILE);
    const h = createCliHistory({ filePath: file, maxLines: 3 });
    for (let i = 1; i <= 5; i++) await h.append(entry(i));
    expect(lines(file).map((e) => e.at)).toEqual([3, 4, 5]);
    expect(CLI_HISTORY_MAX_LINES).toBe(2000);
    expect(historyTrimAt(CLI_HISTORY_MAX_LINES)).toBe(2500);

    const big = join(dir, 'big.jsonl');
    const b = createCliHistory({ filePath: big, maxLines: 8 });
    for (let i = 1; i <= 10; i++) await b.append(entry(i));
    expect(lines(big)).toHaveLength(10); // up to 8 + 2: not trimmed yet
    await b.append(entry(11));
    expect(lines(big).map((e) => e.at)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  // 2026-11-22 review: a --simulator command never takes the reader-owner pipe, so it can
  // append beside the window (or another --simulator command). "Read, add, temp file,
  // rename" kept 20 lines of 40 and failed with EPERM; each append is now one O_APPEND write.
  it('two processes appending at once: every line is kept', async () => {
    const file = join(dir, CLI_HISTORY_FILE);
    const a = createCliHistory({ filePath: file });
    const b = createCliHistory({ filePath: file });
    const errors: unknown[] = [];
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(a.append(entry(i)).catch((e) => errors.push(e)));
      jobs.push(b.append(entry(100 + i)).catch((e) => errors.push(e)));
    }
    await Promise.all(jobs);
    expect(errors).toEqual([]);
    const got = lines(file).map((e) => e.at);
    expect(got).toHaveLength(40);
    expect(got.filter((n) => n < 100)).toEqual([...Array(20).keys()]);
  });

  it('a trim that fails does not fail the append (the line is in the file; logged, no temp file left)', async () => {
    const file = join(dir, CLI_HISTORY_FILE);
    const logs: string[] = [];
    const h = createCliHistory({ filePath: file, maxLines: 1, log: (l) => logs.push(l) });
    const fsMod = await import('node:fs');
    const spy = vi.spyOn(fsMod.promises, 'rename').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EPERM' }));
    let renames = 0;
    try {
      for (let i = 1; i <= 3; i++) await h.append(entry(i));
      renames = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(renames).toBeGreaterThan(0);
    expect(lines(file).map((e) => e.at)).toEqual([1, 2, 3]);
    expect(logs.some((l) => l.includes('not trimmed (EPERM)'))).toBe(true);
    expect(readdirSync(dir)).toEqual([CLI_HISTORY_FILE]);
  });

  it('appends sent together are all kept, in order', async () => {
    const file = join(dir, CLI_HISTORY_FILE);
    const h = createCliHistory({ filePath: file });
    await Promise.all([1, 2, 3, 4, 5, 6].map((i) => h.append(entry(i))));
    expect(lines(file).map((e) => e.at)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('only the known fields go into a line (an outcome\'s data never leaks into the file)', () => {
    const dirty = { ...entry(7), data: 'CAFEBABE', password: '11223344', records: [{ kind: 'uri', uri: 'https://example.com' }] } as unknown as CliHistoryEntry;
    const line = historyLine(dirty);
    expect(Object.keys(JSON.parse(line))).toEqual(['at', 'command', 'via', 'readerName', 'uid', 'kind', 'ok', 'code', 'wrote', 'units']);
    expect(line).not.toContain('CAFEBABE');
    expect(line).not.toContain('11223344');
    expect(line).not.toContain('example.com');
  });

  it('a broken line in the file does not stop the next append', async () => {
    const file = join(dir, CLI_HISTORY_FILE);
    const h = createCliHistory({ filePath: file });
    await h.append(entry(1));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, `${readFileSync(file, 'utf8')}{not json\n`);
    await h.append(entry(2));
    const raw = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(raw).toHaveLength(3);
    expect(JSON.parse(raw[2]).at).toBe(2);
    expect(existsSync(file)).toBe(true);
  });
});
