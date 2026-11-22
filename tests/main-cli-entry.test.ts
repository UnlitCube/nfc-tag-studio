// The two ways into the main process (src/main/index.ts, design-cli §1.4 / §7.1):
//  1. the remote-debugging guard runs first (packaged builds refuse --inspect / a debugging port),
//  2. then the command branch: `--cli` (before any `--`) runs runCli and nothing else,
//  3. everything of the window (single-instance lock, whenReady, createWindow,
//     startServices / IPC, quit handlers) only inside startGui().
// index.ts imports Electron, so it is checked as source (the TypeScript AST), like
// tests/main-startup-order.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, safeStorage: {} }));

import { isCliInvocation } from '../src/main/cli/run';

const root = path.resolve(__dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const indexSrc = read('src', 'main', 'index.ts');
const sf = ts.createSourceFile('index.ts', indexSrc, ts.ScriptTarget.Latest, true);
const topLevel = sf.statements.filter((s) => !ts.isImportDeclaration(s));
const text = (n: ts.Node) => n.getText(sf).replace(/\s+/g, ' ');

function blockStatements(s: ts.Statement | undefined): string[] {
  if (!s) return [];
  if (ts.isBlock(s)) return s.statements.map((x) => text(x));
  return [text(s)];
}

describe('main entry: guard, then the command, then the window', () => {
  it('top level = the remote-debugging guard, the command branch, startGui (nothing else runs at load)', () => {
    expect(topLevel.map((s) => ts.SyntaxKind[s.kind])).toEqual(['IfStatement', 'IfStatement', 'FunctionDeclaration']);
    const [guard, branch, gui] = topLevel as [ts.IfStatement, ts.IfStatement, ts.FunctionDeclaration];
    // 1. the guard: unchanged, first.
    expect(text(guard.expression)).toContain('app.isPackaged');
    expect(text(guard.expression)).toContain("a.startsWith('--remote-debugging-port') || a.startsWith('--inspect')");
    expect(blockStatements(guard.thenStatement)).toEqual(['app.exit(1);']);
    // 2. the command: runCli only; the window otherwise.
    expect(text(branch.expression)).toBe('isCliInvocation(process.argv)');
    expect(blockStatements(branch.thenStatement)).toEqual(['void runCli();']);
    expect(blockStatements(branch.elseStatement)).toEqual(['startGui();']);
    expect(gui.name?.text).toBe('startGui');
  });

  it('the window-only calls exist only inside startGui', () => {
    const gui = topLevel[2] as ts.FunctionDeclaration;
    const body = gui.body ? text(gui.body) : '';
    const outside = text(sf).replace(body, '');
    for (const call of ['requestSingleInstanceLock(', 'app.whenReady()', 'createWindow(', 'startServices(', "app.on('", 'new BrowserWindow(']) {
      expect(body, call).toContain(call);
      expect(outside, call).not.toContain(call);
    }
    // The startup-order guard (tests/main-startup-order.test.ts) still finds its strings.
    expect(body).toContain('app.whenReady().then(');
    expect(body.indexOf('await startServices(')).toBeLessThan(body.indexOf('mainWindow = createWindow()'));
  });

  it("the command's modules never reach the window, IPC or the app's services", () => {
    for (const f of ['run.ts', 'io.ts', 'delegate.ts', 'gui-server.ts']) {
      const src = read('src', 'main', 'cli', f)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, ''); // code only, not the comments that name what is not here
      const imports = [...src.matchAll(/from '([^']+)'|import\('([^']+)'\)/g)].map((m) => m[1] ?? m[2]);
      expect(imports, f).not.toContain('../app');
      expect(imports, f).not.toContain('../ipc');
      expect(imports, f).not.toContain('../services/files');
      expect(src, f).not.toMatch(/\bBrowserWindow\b/);
      for (const call of ['createWindow', 'registerIpc', 'startServices', 'requestSingleInstanceLock']) expect(src, `${f}: ${call}`).not.toContain(`${call}(`);
    }
    // Only run.ts touches Electron (app / safeStorage); the pipe and the window's server are plain Node.
    for (const f of ['io.ts', 'delegate.ts', 'gui-server.ts']) expect(read('src', 'main', 'cli', f), f).not.toMatch(/from 'electron'/);
    expect(read('src', 'main', 'services', 'reader-owner.ts')).not.toMatch(/from 'electron'/);
  });
});

describe('isCliInvocation', () => {
  it('--cli before any `--` (Chromium switches such as --user-data-dir may come first)', () => {
    expect(isCliInvocation(['NFC Tag Studio.exe', '--cli', '--', 'read'])).toBe(true);
    expect(isCliInvocation(['electron.exe', '.', '--user-data-dir=C:\\tmp\\u', '--cli', '--', 'read'])).toBe(true);
    // Without `--` it is still the command (which then refuses with USAGE, missing-separator).
    expect(isCliInvocation(['NFC Tag Studio.exe', '--cli', 'read'])).toBe(true);
  });

  it('not the command: no --cli, or --cli only as a value after `--`', () => {
    expect(isCliInvocation(['NFC Tag Studio.exe'])).toBe(false);
    expect(isCliInvocation(['electron.exe', '.', '--', '--cli'])).toBe(false);
    expect(isCliInvocation(['NFC Tag Studio.exe', '--client'])).toBe(false);
  });
});

describe('the window owns the reader-owner pipe (src/main/app.ts)', () => {
  const appSrc = read('src', 'main', 'app.ts');
  it('taken first in startServices (before the settings / issue log are read), released last', () => {
    const start = appSrc.indexOf('export async function startServices(');
    expect(start).toBeGreaterThan(0);
    const body = appSrc.slice(start);
    expect(body.indexOf('acquireReaderOwner(')).toBeGreaterThan(0);
    expect(body.indexOf('acquireReaderOwner(')).toBeLessThan(body.indexOf('createSettingsService()'));
    expect(body.indexOf('createSettingsService()')).toBeLessThan(body.indexOf('registerIpc('));
    const disposeAt = body.indexOf('dispose = [');
    const tail = body.slice(disposeAt);
    expect(tail.indexOf('guiServer?.stop(')).toBeLessThan(tail.indexOf('issue.stopAndWait('));
    expect(tail.indexOf('nfc.dispose()')).toBeLessThan(tail.indexOf('owner?.release()'));
  });

  it('a window without PC/SC (E2E, NFCTS_NO_PCSC=1) does not take the pipe', () => {
    expect(appSrc).toMatch(/if \(pcsc\) \{\s*try \{\s*secret = await loadOwnerSecret\(userData\);[\s\S]*?const r = await acquireReaderOwner\(\{[^}]*secret[^}]*\}\)/);
    // ...nor try again in the background.
    expect(appSrc).toMatch(/pcsc && !owner\s*\?\s*keepAcquiringReaderOwner\(/);
  });

  // 番人（2026-11-22 review）: the window proves its userData (owner-secret) and serves requests
  // only with it; one that could not take the pipe keeps trying; its own writes and a command's
  // request never run at the same time; the stores shared with the command are wired.
  it('the secret, the background retry, the two-way BUSY and the shared stores are wired', () => {
    const body = appSrc.slice(appSrc.indexOf('async function buildServices('));
    expect(body).toMatch(/if \(!secret\) \{\s*\/\/[^\n]*\n\s*handle\.serveRuns\(null\);/);
    expect(body).toMatch(/keepAcquiringReaderOwner\(\{[\s\S]*?intervalMs: OWNER_RETRY_MS[\s\S]*?onAcquired:/);
    expect(body).toMatch(/externalBusy: \(\) => guiServer\?\.busy \?\? false/);
    expect(body).toMatch(/isUiBusy: \(\) => uiWrites\.busy/);
    // The refused-password store reaches the window's own NFC service (made before it).
    const nfcAt = body.indexOf('createNfcService(');
    expect(body.indexOf('createRefusedPasswordStore(')).toBeLessThan(nfcAt);
    expect(body.slice(nfcAt, body.indexOf('createIssueEngine('))).toMatch(/\{ refusedPasswords \}/);
    expect(body.slice(body.indexOf('createIssueEngine('))).toMatch(/cliReservation: \(jobId\) => reservationOf\(userData, jobId\)/);
    // externalOp pushes wait for the page (a request handed over at start-up begins before the window).
    expect(body).toMatch(/notify: \(e: ExternalOpEvent\) => relay\.push\(e\)/);
  });
});
