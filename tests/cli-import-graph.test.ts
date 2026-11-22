// The command's code never reaches the window: following every import from
// src/main/cli/** (ts.preProcessFile), no file imports BrowserWindow, and neither
// ipc.ts (the renderer's IPC) nor services/files.ts (file dialogs) nor app.ts / index.ts
// (the window's start) is reached (design-cli §7.1). gui-server.ts is the window's side
// of the pipe (it runs in the window's process) and is not a starting point.
// Run: node scripts/run-vitest.cjs run tests/cli-import-graph.test.ts
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(__dirname, '..');
const CLI_DIR = join(ROOT, 'src', 'main', 'cli');
const FORBIDDEN_FILES = ['src/main/ipc.ts', 'src/main/services/files.ts', 'src/main/app.ts', 'src/main/index.ts'];
/** Window-side files of the pipe (run in the app's window process). */
const WINDOW_SIDE = new Set(['src/main/cli/gui-server.ts']);

function walk(d: string): string[] {
  return readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

function rel(p: string): string {
  return relative(ROOT, p).replace(/\\/g, '/');
}

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('@shared/')) base = join(ROOT, 'src', 'shared', spec.slice('@shared/'.length));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null; // a package (electron, node:*, ...)
  for (const c of [`${base}.ts`, join(base, 'index.ts'), base]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}

interface Graph {
  files: Set<string>;
  /** file -> the names it imports from 'electron'. */
  electron: Map<string, string[]>;
}

function follow(starts: string[]): Graph {
  const files = new Set<string>();
  const electron = new Map<string, string[]>();
  const todo = [...starts];
  while (todo.length > 0) {
    const f = todo.pop()!;
    if (files.has(f)) continue;
    files.add(f);
    const src = readFileSync(f, 'utf8');
    const info = ts.preProcessFile(src, true, true);
    for (const imp of info.importedFiles) {
      if (imp.fileName === 'electron') {
        const names = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]electron['"]/.exec(src)?.[1] ?? '';
        electron.set(f, names.split(',').map((s) => s.trim()).filter(Boolean));
        continue;
      }
      const r = resolveImport(f, imp.fileName);
      if (r) todo.push(r);
    }
  }
  return { files, electron };
}

describe('the command never reaches the window', () => {
  const starts = walk(CLI_DIR).filter((f) => !WINDOW_SIDE.has(rel(f)));
  const g = follow(starts);

  it('walks a real graph (the checker can see the files it must avoid)', () => {
    expect(starts.length).toBeGreaterThan(10);
    expect(g.files.size).toBeGreaterThan(starts.length);
    expect(rel([...g.files].find((f) => rel(f) === 'src/main/nfc/service.ts') ?? '')).toBe('src/main/nfc/service.ts');
    // Negative control: from app.ts, ipc.ts and BrowserWindow are reached.
    const app = follow([join(ROOT, 'src', 'main', 'app.ts')]);
    const appFiles = [...app.files].map(rel);
    expect(appFiles.includes('src/main/ipc.ts') || [...app.electron.values()].some((n) => n.includes('BrowserWindow'))).toBe(true);
  });

  it('no ipc.ts / services/files.ts / app.ts / index.ts', () => {
    const reached = [...g.files].map(rel);
    for (const f of FORBIDDEN_FILES) expect(reached, f).not.toContain(f);
  });

  it('no BrowserWindow (nor dialog / ipcMain) from electron', () => {
    const offenders: string[] = [];
    for (const [f, names] of g.electron) {
      for (const n of names) if (/^(type\s+)?(BrowserWindow|ipcMain|dialog|webContents)\b/.test(n)) offenders.push(`${rel(f)}: ${n}`);
    }
    expect(offenders).toEqual([]);
  });
});
