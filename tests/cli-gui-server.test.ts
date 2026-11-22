// The app's window runs commands' requests (src/main/cli/gui-server.ts, design-cli-delta 変更 C.3)
// and the command's whole flow around the reader-owner pipe (src/main/cli/run.ts runCliWith,
// 変更 C.2): run here / hand to the window / step back when the window starts.
// Real `net` pipes with a name per test; the window's NFC service is a real one over the
// simulator (pcsc: false). The other parts of the command (argv / request / context /
// execute / output: 担当 2) are stand-ins with the contract's types.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** ipcMain.handle of src/main/ipc.ts (registerIpc), by channel. */
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());

vi.mock('electron', () => ({
  app: { isPackaged: false, getVersion: () => '0.0.0-test', getPath: () => os.tmpdir(), exit: () => undefined, getName: () => 'test' },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: {
    handle: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => ipcHandlers.set(ch, fn),
    removeHandler: (ch: string) => ipcHandlers.delete(ch),
  },
  shell: { openExternal: async () => undefined },
  BrowserWindow: class {},
}));

import type { ExternalOpEvent } from '../src/shared/api';
import { exitCodeOf, type CliCode, type CliProgressEvent, type CliResult } from '../src/shared/cli';
import type { ReaderStatus } from '../src/shared/types';
import { createNfcService } from '../src/main/nfc/service';
import type { NfcService } from '../src/main/nfc/contract';
import {
  READER_OWNER_PROTOCOL_VERSION,
  acquireReaderOwner,
  connectReaderOwner,
  type ReaderOwnerHandle,
} from '../src/main/services/reader-owner';
import { startGuiServer, type GuiServer, type GuiServerDeps } from '../src/main/cli/gui-server';
import { fallbackResult, isPortableLaunch, resultFileOfArgv, runCliWith, type CliRuntime } from '../src/main/cli/run';
import {
  DEFAULT_COMMON_OPTIONS,
  type CliContext,
  type CliRequest,
  type CommandOutcome,
  type ExecuteCliRequest,
  type GuiContextServices,
  type LocalContextOptions,
} from '../src/main/cli/types';

let seq = 0;
function pipeName(): string {
  const id = `nfcts-gui-test-${process.pid}-${Date.now()}-${seq++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`);
}

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** The userData's secret of the window and the command in these tests (userData/owner-secret). */
const SECRET = Buffer.alloc(32, 7);
/** Another userData's (another --user-data-dir, npm run cli, another user). */
const OTHER_SECRET = Buffer.alloc(32, 9);

async function ownAs(role: 'gui' | 'cli', name: string, secret: Uint8Array | null = null): Promise<ReaderOwnerHandle> {
  const r = await acquireReaderOwner({ role, waitMs: 0, version: READER_OWNER_PROTOCOL_VERSION, app: '9.9.9', pipeName: name, secret });
  if (!r.acquired) throw new Error('expected to own the pipe');
  cleanups.push(() => r.handle.release());
  return r.handle;
}

const PASSWORD = '9F8E7D6C';

function request(command: 'read' | 'write-ndef' = 'read', over: Partial<CliRequest['common']> = {}): CliRequest {
  const common = { ...DEFAULT_COMMON_OPTIONS, ...over };
  if (command === 'read') {
    return { command, common, args: { keyIds: [], keyLabels: [], noData: false, kind: null, details: false, forgetRefusedPassword: false } };
  }
  return {
    command,
    common,
    args: { keyIds: [], keyLabels: [], records: [{ kind: 'uri', uri: 'https://example.com/m/1' } as never], clear: false, forgetRefusedPassword: false },
    secrets: { ntagPassword: PASSWORD },
  };
}

/** Stand-ins for 担当 2's parts with the contract's shapes. */
function deps(execute: ExecuteCliRequest, over: Partial<GuiServerDeps> = {}): GuiServerDeps {
  return {
    validate: (v) => ({ ok: true, request: v as CliRequest }),
    execute,
    buildContext: (svc, run) =>
      ({
        request: run.request,
        lang: run.lang,
        signal: run.signal,
        progress: run.progress,
        nfc: svc.nfc,
        via: 'gui',
        owner: null,
      }) as unknown as CliContext,
    render: fallbackResult,
    commandFor: (name) => ({ writes: () => name === 'write-ndef' || name === 'write-units' || name === 'issue' }),
    ...over,
  };
}

function services(nfc: NfcService | null = null): GuiContextServices {
  return {
    nfc: nfc as NfcService,
    keys: { list: () => [], resolve: () => [] },
    issueLog: {} as GuiContextServices['issueLog'],
    settings: { get: () => ({}) as never },
    issue: null,
    refusedPasswords: { available: false, has: () => false, add: async () => undefined, forget: async () => undefined },
    history: { append: async () => undefined },
    userDataDir: os.tmpdir(),
    app: { version: '9.9.9', isPackaged: false },
    log: () => undefined,
  };
}

interface Window {
  owner: ReaderOwnerHandle;
  server: GuiServer;
  events: ExternalOpEvent[];
  logs: string[];
}

async function windowOn(
  name: string,
  execute: ExecuteCliRequest,
  opts: { nfc?: NfcService; issuing?: () => boolean; uiBusy?: () => boolean; deps?: Partial<GuiServerDeps>; services?: () => GuiContextServices; secret?: Uint8Array | null } = {},
): Promise<Window> {
  const owner = await ownAs('gui', name, opts.secret === undefined ? SECRET : opts.secret);
  const events: ExternalOpEvent[] = [];
  const logs: string[] = [];
  const server = startGuiServer({
    owner,
    services: opts.services ?? (() => services(opts.nfc ?? null)),
    notify: (e) => events.push(e),
    isIssuing: opts.issuing ?? (() => false),
    isUiBusy: opts.uiBusy,
    log: (l) => logs.push(l),
    deps: deps(execute, opts.deps),
  });
  cleanups.push(() => server.stop(1000));
  return { owner, server, events, logs };
}

function statusWhere(svc: NfcService, pred: (s: ReaderStatus) => boolean, ms = 3000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    if (pred(svc.getStatus())) return resolve(svc.getStatus());
    const timer = setTimeout(() => {
      off();
      reject(new Error('status not reached'));
    }, ms);
    const off = svc.onStatus((s) => {
      if (pred(s)) {
        clearTimeout(timer);
        off();
        resolve(s);
      }
    });
  });
}

function run(name: string, req: CliRequest, opts: { signal?: AbortSignal; onProgress?: (e: CliProgressEvent) => void; secret?: Uint8Array | null } = {}) {
  return connectReaderOwner(name).run({ op: 'run', version: READER_OWNER_PROTOCOL_VERSION, request: req, lang: 'ja' }, { secret: SECRET, ...opts });
}

function errorOf(code: CliCode): Pick<CommandOutcome, 'code'> {
  return { code };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const untilAborted = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));

// ---------------------------------------------------------------------------
// The window's side
// ---------------------------------------------------------------------------

describe('gui-server: the window runs a request', () => {
  it("with the window's own NFC service (simulator), answering via 'gui'; a read pushes 'end' only", async () => {
    const nfc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false }, { pcsc: false });
    cleanups.push(() => nfc.dispose());
    await nfc.setSimulator({ enabled: true, kind: 'NTAG213' });
    await nfc.simulatorTap(true);
    await statusWhere(nfc, (s) => s.cardState === 'ready');
    const name = pipeName();
    const w = await windowOn(name, async (_req, ctx) => {
      const img = await ctx.nfc.readTag({ mifareKeyIds: [] });
      ctx.progress({ type: 'tag', uid: img.uid, kind: img.kind });
      return { code: null, tag: { uid: img.uid, kind: img.kind, kindSource: null, uidStable: true, atr: null } };
    }, { nfc });
    const reply = await run(name, request('read'));
    expect(reply.type).toBe('result');
    if (reply.type !== 'result') return;
    expect(reply.result).toMatchObject({ ok: true, via: 'gui', command: 'read' });
    expect(reply.result.tag?.uid).toBe(nfc.getStatus().card?.uid);
    expect(w.events).toEqual([
      { phase: 'end', command: 'read', writes: false, uid: nfc.getStatus().card?.uid, kind: 'NTAG213', ok: true, code: null, wrote: null },
    ]);
  });

  it('a write: start and end are pushed (uid, kind, code, wrote) and no secret reaches a push or a log line', async () => {
    const name = pipeName();
    const w = await windowOn(name, async (_req, ctx) => {
      ctx.progress({ type: 'tag', uid: '04A1B2C3D4E5F6', kind: 'NTAG215' });
      ctx.progress({ type: 'writing', uid: '04A1B2C3D4E5F6', units: 3 });
      return { code: 'WRITE_PARTIAL', wrote: 'partial', write: null };
    });
    const reply = await run(name, request('write-ndef'));
    expect(reply.type === 'result' && reply.result.exitCode).toBe(exitCodeOf('WRITE_PARTIAL'));
    expect(w.events.map((e) => e.phase)).toEqual(['start', 'end']);
    expect(w.events[1]).toMatchObject({ command: 'write-ndef', writes: true, uid: '04A1B2C3D4E5F6', kind: 'NTAG215', ok: false, code: 'WRITE_PARTIAL', wrote: 'partial' });
    expect(JSON.stringify(w.events) + w.logs.join('\n')).not.toContain(PASSWORD);
  });

  it('the hello answer follows the run (waiting -> writing -> idle)', async () => {
    const name = pipeName();
    const states: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await windowOn(name, async (_req, ctx) => {
      ctx.progress({ type: 'waiting', reader: 'R', waitMs: 1000, newTag: false });
      states.push((await connectReaderOwner(name).hello('cli'))!.state);
      ctx.progress({ type: 'writing', uid: null, units: 1 });
      states.push((await connectReaderOwner(name).hello('cli'))!.state);
      await gate;
      return { code: null };
    });
    const pending = run(name, request('write-ndef'));
    await sleep(200);
    release();
    await pending;
    states.push((await connectReaderOwner(name).hello('cli'))!.state);
    expect(states).toEqual(['waiting', 'writing', 'idle']);
  });

  it('one at a time: BUSY gui-busy while one runs, BUSY gui-issuing while the window issues', async () => {
    const name = pipeName();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let issuing = false;
    await windowOn(
      name,
      async () => {
        await gate;
        return { code: null };
      },
      { issuing: () => issuing },
    );
    const first = run(name, request('read'));
    await sleep(100);
    expect(await run(name, request('read'))).toEqual({ type: 'error', code: 'BUSY', reason: 'gui-busy' });
    release();
    expect((await first).type).toBe('result');
    issuing = true;
    expect(await run(name, request('read'))).toEqual({ type: 'error', code: 'BUSY', reason: 'gui-issuing' });
  });

  // 番人（2026-11-22 review「画面がコマンドの要求を実行している間に、画面の［一括発行を開始］と単発の書き込みが通る」）:
  // the window's side of the two-way BUSY (ipc.ts is the other side, below).
  it("BUSY gui-ui-busy while one of the window's own writes runs; `busy` while a request runs", async () => {
    const name = pipeName();
    let uiBusy = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ran = 0;
    const w = await windowOn(
      name,
      async () => {
        ran++;
        await gate;
        return { code: null };
      },
      { uiBusy: () => uiBusy },
    );
    expect(await run(name, request('write-ndef'))).toEqual({ type: 'error', code: 'BUSY', reason: 'gui-ui-busy' });
    expect(ran).toBe(0);
    expect(w.events).toEqual([]); // refused before anything: no toast
    uiBusy = false;
    expect(w.server.busy).toBe(false);
    const pending = run(name, request('write-ndef'));
    await sleep(100);
    expect(w.server.busy).toBe(true);
    release();
    await pending;
    expect(w.server.busy).toBe(false);
  });

  it('the request is checked again; a --simulator request is never run by the window', async () => {
    const name = pipeName();
    let ran = 0;
    await windowOn(
      name,
      async () => {
        ran++;
        return { code: null };
      },
      {
        deps: {
          validate: (v) =>
            (v as CliRequest).command === 'write-ndef'
              ? { ok: false, outcome: { code: 'USAGE', reason: 'bad-value' } }
              : { ok: true, request: v as CliRequest },
        },
      },
    );
    const bad = await run(name, request('write-ndef'));
    expect(bad.type === 'result' && bad.result.error).toMatchObject({ code: 'USAGE', reason: 'bad-value' });
    const sim = await run(name, request('read', { simulator: { kind: null } }));
    expect(sim.type === 'result' && sim.result.error).toMatchObject({ code: 'USAGE', reason: 'conflict' });
    expect(ran).toBe(0);
  });

  it('the caller cancels before writing: the command sees the signal (CANCELLED); its answer arrives', async () => {
    const name = pipeName();
    await windowOn(name, async (_req, ctx) => {
      ctx.progress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
      await untilAborted(ctx.signal);
      return errorOf('CANCELLED');
    });
    const ctl = new AbortController();
    const reply = await run(name, request('read'), { signal: ctl.signal, onProgress: (e) => (e.type === 'waiting' ? ctl.abort() : undefined) });
    expect(reply.type === 'result' && reply.result.error?.code).toBe('CANCELLED');
  });

  it('an exception from the command: INTERNAL with its name only', async () => {
    const name = pipeName();
    await windowOn(name, async () => {
      throw new TypeError(`boom ${PASSWORD}`);
    });
    const reply = await run(name, request('write-ndef'));
    expect(reply.type === 'result' && reply.result.error).toMatchObject({ code: 'INTERNAL', detail: 'TypeError' });
    expect(JSON.stringify(reply)).not.toContain(PASSWORD);
  });

  it('services that cannot be built: refused (INTERNAL), built again for the next request', async () => {
    const name = pipeName();
    let builds = 0;
    await windowOn(name, async () => ({ code: null }), {
      services: () => {
        builds++;
        if (builds === 1) throw new Error('not yet');
        return services();
      },
    });
    expect(await run(name, request('read'))).toEqual({ type: 'error', code: 'INTERNAL', reason: null });
    expect((await run(name, request('read'))).type).toBe('result');
  });

  it('stop(): new requests are refused, the running one is told to stop and awaited', async () => {
    const name = pipeName();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let signal: AbortSignal | null = null;
    const w = await windowOn(name, async (_req, ctx) => {
      signal = ctx.signal;
      await gate;
      return { code: null };
    });
    const first = run(name, request('read'));
    await sleep(100);
    const stopping = w.server.stop(3000);
    expect(signal!.aborted).toBe(true); // told to stop (a command stops only when it has not started writing)
    setTimeout(release, 100);
    await stopping;
    expect((await first).type).toBe('result');
    expect(await run(name, request('read'))).toEqual({ type: 'error', code: 'BUSY', reason: 'gui-busy' });
  });
});

// ---------------------------------------------------------------------------
// The command's flow (runCliWith)
// ---------------------------------------------------------------------------

interface Harness {
  rt: CliRuntime;
  stdout: string[];
  stderr: string[];
  exited: Promise<number>;
  localOpts: LocalContextOptions[];
  interrupt(): void;
}

function harness(
  name: string,
  req: CliRequest,
  execute: ExecuteCliRequest,
  over: {
    needsReader?: boolean;
    env?: Record<string, string>;
    render?: CliRuntime['fns']['renderResult'];
    secret?: Uint8Array | null;
    argv?: string[];
    fns?: Partial<CliRuntime['fns']>;
    io?: Partial<CliRuntime['io']>;
    execPath?: string;
    tempDir?: string;
  } = {},
): Harness {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let resolveExit!: (c: number) => void;
  const exited = new Promise<number>((r) => (resolveExit = r));
  const localOpts: LocalContextOptions[] = [];
  let interruptCb: (() => void) | null = null;
  const secret = over.secret === undefined ? SECRET : over.secret;
  const rt: CliRuntime = {
    argv: over.argv ?? ['electron', '.', '--cli', '--', req.command],
    env: over.env ?? {},
    isPackaged: false,
    defaultApp: true,
    appVersion: '0.0.0-test',
    cwd: os.tmpdir(),
    io: {
      writeStdout: async (s) => {
        stdout.push(s);
      },
      writeStderr: (s) => {
        stderr.push(s);
      },
      readStdin: () => '',
      ...over.io,
    },
    exit: (c) => resolveExit(c),
    prepareChromium: () => () => undefined,
    whenReady: async () => undefined,
    userDataDir: () => os.tmpdir(),
    settingsLanguage: () => 'ja',
    secure: () => null,
    readFile: () => new Uint8Array(),
    onInterrupt: (cb) => {
      interruptCb = cb;
      return () => (interruptCb = null);
    },
    onFatal: () => () => undefined,
    pipe: {
      client: connectReaderOwner(name),
      acquire: (waitMs, signal) => acquireReaderOwner({ role: 'cli', waitMs, signal, version: READER_OWNER_PROTOCOL_VERSION, pipeName: name, retryMs: 30 }),
    },
    ...(secret ? { ownerSecret: async () => secret } : {}),
    execPath: over.execPath ?? path.join(os.homedir(), 'apps', 'NFC Tag Studio', 'NFC Tag Studio.exe'),
    tempDir: over.tempDir ?? os.tmpdir(),
    fns: {
      parseArgv: () => ({ ok: true, args: { userDataDir: null, command: req.command, options: [], positionals: [] } }),
      buildCliRequest: () => ({ ok: true, request: req }),
      buildLocalContext: async (opts) => {
        localOpts.push(opts);
        return { request: opts.request, signal: opts.signal, progress: opts.progress, owner: opts.owner, via: 'local', dispose: async () => undefined } as never;
      },
      executeCliRequest: execute,
      renderResult: over.render ?? fallbackResult,
      formatResult: (r) => `${JSON.stringify(r)}\n`,
      commandFor: () => ({ needsReader: () => over.needsReader ?? true, writes: () => req.command !== 'read' }),
      ...over.fns,
    },
    now: Date.now,
  };
  return { rt, stdout, stderr, exited, localOpts, interrupt: () => interruptCb?.() };
}

function printed(h: Harness): CliResult {
  expect(h.stdout).toHaveLength(1); // one JSON value on stdout
  return JSON.parse(h.stdout[0]) as CliResult;
}

describe('runCliWith: where the request runs', () => {
  it('nobody owns the reader: runs here, prints one JSON value, exits with its code, releases the pipe', async () => {
    const name = pipeName();
    const h = harness(name, request('read'), async (_req, ctx) => {
      expect(ctx.owner?.role).toBe('cli'); // it owns the pipe while running
      expect((await connectReaderOwner(name).hello('cli'))?.role).toBe('cli');
      return { code: 'NO_CARD' };
    });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(exitCodeOf('NO_CARD'));
    expect(printed(h)).toMatchObject({ ok: false, via: 'local', exitCode: 11, error: { code: 'NO_CARD' } });
    expect(await connectReaderOwner(name).hello('cli', 300)).toBeNull(); // released
  });

  it("the window owns it: the window runs it (via 'gui'), progress sentences on stderr", async () => {
    const name = pipeName();
    await windowOn(name, async (_req, ctx) => {
      ctx.progress({ type: 'waiting', reader: 'R', waitMs: 10_000, newTag: false });
      return { code: null };
    });
    let ranHere = false;
    const h = harness(name, request('read', { waitSec: 10 }), async () => {
      ranHere = true;
      return { code: null };
    });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(0);
    expect(ranHere).toBe(false);
    expect(printed(h)).toMatchObject({ ok: true, via: 'gui' });
    expect(h.stderr.join('')).toContain('タグをリーダーに置いてください（最大 10 秒）');
  });

  it('another command owns it: APP_RUNNING (3, cli-running); nothing runs here', async () => {
    const name = pipeName();
    await ownAs('cli', name);
    const h = harness(name, request('read'), async () => ({ code: null }));
    await runCliWith(h.rt);
    expect(await h.exited).toBe(3);
    expect(printed(h)).toMatchObject({ error: { code: 'APP_RUNNING', reason: 'cli-running' } });
    expect(h.localOpts).toHaveLength(0);
  });

  it('--simulator and NFCTS_NO_PCSC=1 (development) never touch the pipe', async () => {
    const name = pipeName();
    await ownAs('cli', name); // would refuse with APP_RUNNING if asked
    const sim = harness(name, request('read', { simulator: { kind: 'NTAG213' } }), async () => ({ code: null }));
    await runCliWith(sim.rt);
    expect(await sim.exited).toBe(0);
    expect(sim.localOpts[0]).toMatchObject({ pcsc: false, owner: null });
    const noPcsc = harness(name, request('read'), async () => ({ code: null }), { env: { NFCTS_NO_PCSC: '1' } });
    await runCliWith(noPcsc.rt);
    expect(await noPcsc.exited).toBe(0);
    expect(noPcsc.localOpts[0]).toMatchObject({ pcsc: false, owner: null });
  });

  it('the portable exe is refused (USAGE portable) before anything runs', async () => {
    const unpacked = 'T:\\Temp\\nsA1B2.tmp\\app\\NFC Tag Studio.exe';
    const h = harness(pipeName(), request('read'), async () => ({ code: null }), {
      env: { PORTABLE_EXECUTABLE_FILE: 'C:\\x\\app-portable.exe' },
      execPath: unpacked,
      tempDir: 'T:\\TEMP~1', // an 8.3 TEMP: the unpacked folder still tells
    });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(2);
    expect(printed(h)).toMatchObject({ error: { code: 'USAGE', reason: 'portable' } });
    expect(h.localOpts).toHaveLength(0);
  });

  // 番人（2026-11-22 review「PORTABLE_EXECUTABLE_FILE は子プロセスに受け継がれる」）: a zip exe started by
  // a portable application inherits the variable but is not the portable exe.
  it('a zip exe that only inherited PORTABLE_EXECUTABLE_FILE runs', async () => {
    const h = harness(pipeName(), request('read'), async () => ({ code: null }), {
      env: { PORTABLE_EXECUTABLE_FILE: 'C:\\x\\other-app-portable.exe' },
      execPath: 'C:\\Tools\\NFC Tag Studio\\NFC Tag Studio.exe',
      tempDir: 'T:\\Temp',
    });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(0);
    expect(h.localOpts).toHaveLength(1);
  });

  it('isPortableLaunch: the variable and an exe in the unpacked / temp folder', () => {
    const env = { PORTABLE_EXECUTABLE_FILE: 'C:\\x\\p.exe' };
    const tmp = 'T:\\Temp';
    expect(isPortableLaunch(env, 'T:\\TEMP~1\\nsX9.tmp\\app\\NFC Tag Studio.exe', 'D:\\elsewhere')).toBe(true);
    expect(isPortableLaunch(env, `${tmp}\\Temp1_zip\\NFC Tag Studio.exe`, tmp)).toBe(true);
    expect(isPortableLaunch(env, 'C:\\Tools\\NFC Tag Studio\\NFC Tag Studio.exe', tmp)).toBe(false);
    expect(isPortableLaunch({}, 'T:\\Temp\\nsX9.tmp\\app\\NFC Tag Studio.exe', tmp)).toBe(false);
    expect(isPortableLaunch(env, undefined, tmp)).toBe(false);
  });

  it('a result is printed even when output.ts throws', async () => {
    const h = harness(pipeName(), request('read'), async () => ({ code: 'NO_READER' }), {
      needsReader: false,
      render: () => {
        throw new Error('not implemented');
      },
    });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(10);
    expect(printed(h)).toMatchObject({ format: 'nfc-tag-studio/cli-result', exitCode: 10, error: { code: 'NO_READER' } });
  });
});

describe('runCliWith: the window starts while the command runs (変更 C.2 4)', () => {
  // 番人「画面の hello で引く」: a command waiting for a tag steps back and hands its request to the window.
  it("waiting for a tag: the local run stops, the window runs the request (via 'gui-handover')", async () => {
    const name = pipeName();
    let localAborted = false;
    const h = harness(name, request('read', { waitSec: 60 }), async (_req, ctx) => {
      ctx.progress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
      await untilAborted(ctx.signal);
      localAborted = true;
      return { code: 'CANCELLED' };
    });
    const done = runCliWith(h.rt);
    await sleep(150); // the command owns the pipe and waits
    // The window starts: takes the pipe (its hello makes the command step back), then serves.
    const r = await acquireReaderOwner({ role: 'gui', waitMs: 5000, version: READER_OWNER_PROTOCOL_VERSION, pipeName: name, retryMs: 50, secret: SECRET });
    expect(r.acquired).toBe(true);
    if (!r.acquired) return;
    cleanups.push(() => r.handle.release());
    const events: ExternalOpEvent[] = [];
    const server = startGuiServer({
      owner: r.handle,
      services: () => services(),
      notify: (e) => events.push(e),
      isIssuing: () => false,
      deps: deps(async () => ({ code: null, tag: { uid: '04A1B2C3D4E5F6', kind: 'NTAG213', kindSource: 'cc', uidStable: true, atr: null } })),
    });
    cleanups.push(() => server.stop(1000));
    await done;
    expect(await h.exited).toBe(0);
    expect(localAborted).toBe(true);
    expect(printed(h)).toMatchObject({ ok: true, via: 'gui-handover', tag: { uid: '04A1B2C3D4E5F6' } });
  });

  it('writing: the command finishes here and only then gives the pipe to the window', async () => {
    const name = pipeName();
    let finishWrite!: () => void;
    const writeDone = new Promise<void>((r) => (finishWrite = r));
    const h = harness(name, request('write-ndef'), async (_req, ctx) => {
      ctx.progress({ type: 'writing', uid: '04A1B2C3D4E5F6', units: 2 });
      await writeDone;
      return { code: null, wrote: 'all', write: null };
    });
    const done = runCliWith(h.rt);
    await sleep(150);
    const early = await acquireReaderOwner({ role: 'gui', waitMs: 300, version: READER_OWNER_PROTOCOL_VERSION, pipeName: name, retryMs: 50 });
    expect(early.acquired).toBe(false);
    finishWrite();
    await done;
    expect(await h.exited).toBe(0);
    expect(printed(h)).toMatchObject({ ok: true, via: 'local', wrote: 'all' });
    const late = await acquireReaderOwner({ role: 'gui', waitMs: 2000, version: READER_OWNER_PROTOCOL_VERSION, pipeName: name, retryMs: 50 });
    expect(late.acquired).toBe(true);
    if (late.acquired) cleanups.push(() => late.handle.release());
  });
});

describe('runCliWith: Ctrl+C while the window runs the request', () => {
  it('before the window writes: CANCELLED (130), reason interrupted', async () => {
    const name = pipeName();
    await windowOn(name, async (_req, ctx) => {
      ctx.progress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
      await untilAborted(ctx.signal);
      return { code: 'CANCELLED' };
    });
    const h = harness(name, request('read', { waitSec: 60 }), async () => ({ code: null }));
    const done = runCliWith(h.rt);
    await sleep(200);
    h.interrupt();
    await done;
    expect(await h.exited).toBe(130);
    expect(printed(h)).toMatchObject({ via: 'gui', error: { code: 'CANCELLED', reason: 'interrupted' } });
  });

  it('after the window started writing: nothing is cancelled, the real result is printed', async () => {
    const name = pipeName();
    let sawAbort = false;
    await windowOn(name, async (_req, ctx) => {
      ctx.progress({ type: 'writing', uid: '04A1B2C3D4E5F6', units: 2 });
      await sleep(300);
      sawAbort = ctx.signal.aborted;
      return { code: null, wrote: 'all', write: null };
    });
    const h = harness(name, request('write-ndef'), async () => ({ code: null }));
    const done = runCliWith(h.rt);
    await sleep(150);
    h.interrupt();
    await done;
    expect(await h.exited).toBe(0);
    expect(sawAbort).toBe(false);
    expect(printed(h)).toMatchObject({ ok: true, via: 'gui', wrote: 'all' });
    expect(h.stderr.join('')).toContain('書き終えるまで待ってから終わります');
  });
});

// ---------------------------------------------------------------------------
// The renderer: the push becomes a toast (src/renderer/src/lib/externalOp.ts)
// ---------------------------------------------------------------------------

describe('externalOp toasts (renderer)', () => {
  it('a write: start = keep the tag placed; end = written / check the tag (20-23) / not written / cancelled', async () => {
    const { externalOpToast } = await import('../src/renderer/src/lib/externalOp');
    const base = { command: 'write-ndef', writes: true } as const;
    expect(externalOpToast({ ...base, phase: 'start' }, 'ja')).toMatchObject({ tone: 'info', title: '他のアプリがタグに書き込んでいます' });
    const done = externalOpToast({ ...base, phase: 'end', uid: '04A1B2C3D4E5F6', kind: 'NTAG213', ok: true, code: null, wrote: 'all' }, 'ja');
    expect(done).toMatchObject({ tone: 'ok', title: '他のアプリからタグに書き込みました', detail: '書き込み先: NTAG213 · UID 04:A1:B2:C3:D4:E5:F6' });
    const half = externalOpToast({ ...base, phase: 'end', uid: '04A1B2C3D4E5F6', kind: 'NTAG213', ok: false, code: 'WRITE_PARTIAL', wrote: 'partial' }, 'en');
    expect(half).toMatchObject({ tone: 'danger', timeoutMs: 0, technical: 'nfcts write-ndef · WRITE_PARTIAL' });
    const none = externalOpToast({ ...base, phase: 'end', uid: null, kind: null, ok: false, code: 'UID_MISMATCH', wrote: 'none' }, 'ja');
    expect(none).toMatchObject({ tone: 'warn', title: '他のアプリからの書き込みは行われませんでした' });
    expect(externalOpToast({ ...base, phase: 'end', ok: false, code: 'CANCELLED', wrote: 'none' }, 'ja')).toMatchObject({ tone: 'info' });
  });

  it('a read-only request shows nothing', async () => {
    const { externalOpToast } = await import('../src/renderer/src/lib/externalOp');
    expect(externalOpToast({ phase: 'end', command: 'read', writes: false, uid: '04A1B2C3D4E5F6', ok: true, code: null }, 'ja')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The window with the real parts of the command (担当 2's request / context / execute / output)
// over the window's real NFC service (simulator): design-cli-delta 変更 C.4.
// ---------------------------------------------------------------------------

describe('gui-server with the real command parts (simulator)', () => {
  // The window's simulator is its active reader: a request without --simulator is refused there
  // (担当 2, review "--simulator でない要求を画面の仮想リーダーで実行する"). The answer still
  // comes from the real parts in the window, through the proven pipe.
  it("a read request runs in the window with the real parts; its answer comes back via 'gui'", async () => {
    const { DEFAULT_SETTINGS } = await import('../src/shared/types');
    const nfc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false }, { pcsc: false });
    cleanups.push(() => nfc.dispose());
    await nfc.setSimulator({ enabled: true, kind: 'NTAG213' });
    await nfc.simulatorTap(true);
    await statusWhere(nfc, (s) => s.cardState === 'ready');
    const name = pipeName();
    const owner = await ownAs('gui', name, SECRET);
    const events: ExternalOpEvent[] = [];
    const server = startGuiServer({
      owner,
      services: () => ({ ...services(nfc), settings: { get: () => DEFAULT_SETTINGS } }),
      notify: (e) => events.push(e),
      isIssuing: () => false,
    });
    cleanups.push(() => server.stop(1000));
    const reply = await run(name, request('read'), { secret: SECRET });
    expect(reply.type).toBe('result');
    if (reply.type !== 'result') return;
    expect(reply.result).toMatchObject({ format: 'nfc-tag-studio/cli-result', via: 'gui', command: 'read' });
    expect(reply.result.error).toMatchObject({ code: 'NO_READER', reason: 'gui-virtual-reader' });
    expect(events.map((e) => e.phase)).toEqual(['end']);
  });
});

// ---------------------------------------------------------------------------
// 2026-11-22 review (pipe-gui / entry-io): the command's side
// ---------------------------------------------------------------------------

describe('runCliWith: a window on another userData (owner-secret)', () => {
  // 番人「--user-data-dir（と npm run cli の開発用の分離）が、画面に任せると黙って無視される」:
  // the window does not prove the command's userData -> APP_RUNNING gui-other-data; the request
  // is neither handed to it nor run here (the reader stays the window's).
  it('APP_RUNNING (3, gui-other-data): not run by the window, not run here', async () => {
    const name = pipeName();
    let ranInWindow = false;
    await windowOn(
      name,
      async () => {
        ranInWindow = true;
        return { code: null };
      },
      { secret: OTHER_SECRET },
    );
    const { renderResult } = await import('../src/main/cli/output');
    const h = harness(name, request('write-ndef'), async () => ({ code: null }), { render: renderResult });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(3);
    const r = printed(h);
    expect(r).toMatchObject({ via: 'local', error: { code: 'APP_RUNNING', reason: 'gui-other-data' } });
    expect(r.error?.message).toContain('別のユーザーデータ');
    expect(ranInWindow).toBe(false);
    expect(h.localOpts).toHaveLength(0);
  });

  it('a command without a secret of its own trusts no window', async () => {
    const name = pipeName();
    await windowOn(name, async () => ({ code: null }));
    const h = harness(name, request('read'), async () => ({ code: null }), { secret: null });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(3);
    expect(printed(h)).toMatchObject({ error: { code: 'APP_RUNNING', reason: 'gui-other-data' } });
  });

  it('the window that started meanwhile is on another userData: the command stopped, nothing handed over', async () => {
    const name = pipeName();
    const h = harness(name, request('read', { waitSec: 60 }), async (_req, ctx) => {
      ctx.progress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
      await untilAborted(ctx.signal);
      return { code: 'CANCELLED' };
    });
    const done = runCliWith(h.rt);
    await sleep(150);
    const r = await acquireReaderOwner({ role: 'gui', waitMs: 5000, version: READER_OWNER_PROTOCOL_VERSION, pipeName: name, retryMs: 50, secret: OTHER_SECRET });
    expect(r.acquired).toBe(true);
    if (!r.acquired) return;
    cleanups.push(() => r.handle.release());
    let ran = false;
    const server = startGuiServer({
      owner: r.handle,
      services: () => services(),
      notify: () => undefined,
      isIssuing: () => false,
      deps: deps(async () => {
        ran = true;
        return { code: null };
      }),
    });
    cleanups.push(() => server.stop(1000));
    await done;
    expect(await h.exited).toBe(3);
    expect(printed(h)).toMatchObject({ error: { code: 'APP_RUNNING', reason: 'gui-other-data' } });
    expect(ran).toBe(false);
  });
});

describe('runCliWith: --lock-wait and the deadline', () => {
  // 番人「--lock-wait の間は Ctrl+C と --timeout が効かない」.
  it('Ctrl+C while waiting for another command: CANCELLED (130, interrupted) at once', async () => {
    const name = pipeName();
    await ownAs('cli', name);
    const h = harness(name, request('read', { lockWaitSec: 30 }), async () => ({ code: null }));
    const t0 = Date.now();
    const done = runCliWith(h.rt);
    await sleep(200);
    h.interrupt();
    await done;
    expect(await h.exited).toBe(130);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(printed(h)).toMatchObject({ error: { code: 'CANCELLED', reason: 'interrupted' } });
    expect(h.localOpts).toHaveLength(0);
  });

  it('--timeout cuts --lock-wait (CANCELLED, timeout)', async () => {
    const name = pipeName();
    await ownAs('cli', name);
    const h = harness(name, request('read', { lockWaitSec: 30, timeoutSec: 0.3 }), async () => ({ code: null }));
    const t0 = Date.now();
    await runCliWith(h.rt);
    expect(await h.exited).toBe(130);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(printed(h)).toMatchObject({ error: { code: 'CANCELLED', reason: 'timeout' } });
  });
});

describe('runCliWith: errors before the command runs', () => {
  // 番人「buildLocalContext の OpError が INTERNAL に潰される」.
  it("buildLocalContext's OpError keeps its code (FILE_ERROR 5, INVALID_INPUT 2)", async () => {
    const { OpError } = await import('../src/main/errors');
    for (const [code, exit] of [
      ['FILE_ERROR', 5],
      ['INVALID_INPUT', 2],
    ] as const) {
      const h = harness(pipeName(), request('read', { simulator: { kind: 'NTAG213' } }), async () => ({ code: null }), {
        fns: {
          buildLocalContext: async () => {
            throw new OpError(code, '--sim-state: not a state of this kind');
          },
        },
      });
      await runCliWith(h.rt);
      expect(await h.exited).toBe(exit);
      expect(printed(h)).toMatchObject({ error: { code, detail: '--sim-state: not a state of this kind' } });
    }
    // Anything else: INTERNAL with its name only (its message may quote a path or a value).
    const h = harness(pipeName(), request('read', { simulator: { kind: 'NTAG213' } }), async () => ({ code: null }), {
      fns: {
        buildLocalContext: async () => {
          throw new TypeError('C:\\secret\\path');
        },
      },
    });
    await runCliWith(h.rt);
    expect(await h.exited).toBe(1);
    expect(printed(h).error).toMatchObject({ code: 'INTERNAL', detail: 'TypeError' });
  });

  // 番人「USAGE では --result-file を書かない」.
  it('USAGE still writes --result-file (a caller that only reads the file sees exit 2)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfcts-rf-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { parseArgv } = await import('../src/main/cli/argv');
    const { buildCliRequest } = await import('../src/main/cli/request');
    const file = path.join(dir, 'result.json');
    fs.writeFileSync(file, JSON.stringify({ ok: true, exitCode: 0 })); // the previous run's
    // The line does not parse (an unknown option)...
    const bad = harness(pipeName(), request('read'), async () => ({ code: null }), {
      argv: ['electron', '.', '--cli', '--', 'read', '--result-file', 'result.json', '--no-such-option'],
      fns: { parseArgv },
    });
    bad.rt.cwd = dir;
    await runCliWith(bad.rt);
    expect(await bad.exited).toBe(2);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ ok: false, exitCode: 2, error: { code: 'USAGE', reason: 'unknown-option' } });
    // ...or parses but the request is wrong (--wait abc).
    fs.writeFileSync(file, JSON.stringify({ ok: true, exitCode: 0 }));
    const file2 = path.join(dir, 'r2.json');
    const wrong = harness(pipeName(), request('read'), async () => ({ code: null }), {
      argv: ['electron', '.', '--cli', '--', 'read', `--result-file=${file2}`, '--wait', 'abc'],
      fns: { parseArgv, buildCliRequest },
    });
    await runCliWith(wrong.rt);
    expect(await wrong.exited).toBe(2);
    expect(JSON.parse(fs.readFileSync(file2, 'utf8'))).toMatchObject({ ok: false, exitCode: 2, error: { code: 'USAGE' } });
  });

  it('resultFileOfArgv: after `--` only, = or a space, relative to the cwd', () => {
    const cwd = path.join(os.tmpdir(), 'w');
    expect(resultFileOfArgv(['exe', '--cli', '--', 'read', '--result-file=r.json'], cwd)).toBe(path.resolve(cwd, 'r.json'));
    expect(resultFileOfArgv(['exe', '--cli', '--', '--result-file', 'r.json', 'read'], cwd)).toBe(path.resolve(cwd, 'r.json'));
    expect(resultFileOfArgv(['exe', '--result-file=x', '--cli', '--', 'read'], cwd)).toBeNull();
    expect(resultFileOfArgv(['exe', '--cli', '--', 'read', '--result-file'], cwd)).toBeNull();
    expect(resultFileOfArgv(['exe', '--cli', 'read', '--result-file=r.json'], cwd)).toBeNull(); // no `--`
  });

  // 番人「標準入力で渡した要求だけ、UTF-8 でないバイトを U+FFFD に置き換えて受けてしまう」:
  // the real parseArgv / buildCliRequest over the real stdin reader (createProcessIo).
  it('stdin that is not UTF-8 (CP932): USAGE not-utf8 for --request - and --records -', async () => {
    const { parseArgv } = await import('../src/main/cli/argv');
    const { buildCliRequest } = await import('../src/main/cli/request');
    const { createProcessIo } = await import('../src/main/cli/io');
    // {"command":"write-ndef","textRecords":... with 日本 in CP932 (93 FA 96 7B)
    const cp932 = Buffer.concat([Buffer.from('{"command":"write-ndef","records":[{"kind":"text","text":"'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('"}]}')]);
    const records = Buffer.concat([Buffer.from('[{"kind":"text","text":"'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('"}]')]);
    for (const [argv, bytes] of [
      [['electron', '.', '--cli', '--', '--request', '-', '--simulator', 'NTAG213'], cp932],
      [['electron', '.', '--cli', '--', 'write-ndef', '--records', '-', '--simulator', 'NTAG213'], records],
    ] as const) {
      const stdin = createProcessIo({ stdout: { write: (_s, cb) => (cb?.(), true) }, stderr: { write: () => true }, readFd: () => bytes });
      let ran = false;
      const h = harness(pipeName(), request('write-ndef'), async () => {
        ran = true;
        return { code: null };
      }, { argv: [...argv], fns: { parseArgv, buildCliRequest }, io: { readStdin: () => stdin.readStdin() } });
      await runCliWith(h.rt);
      expect(await h.exited, argv.join(' ')).toBe(2);
      expect(printed(h)).toMatchObject({ error: { code: 'USAGE', reason: 'not-utf8' } });
      expect(ran).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// src/main/ipc.ts: the window's own writes while a command's request runs (two-way BUSY)
// ---------------------------------------------------------------------------

describe("ipc: the window's writes and a command's request never run together", () => {
  // 番人「画面がコマンドの要求を実行している間に、画面の［一括発行を開始］と単発の書き込みが通る」.
  it('BUSY for writeTag / transmitApdu / startIssue / clearIssueLog while a request runs; reads still go', async () => {
    const { registerIpc, createUiWriteTracker } = await import('../src/main/ipc');
    let external = true;
    const calls: string[] = [];
    let finishWrite!: () => void;
    const uiWrites = createUiWriteTracker();
    const off = registerIpc({
      getWindow: () => null,
      nfc: {
        readTag: async () => (calls.push('read'), {}) as never,
        writeTag: () =>
          new Promise((r) => {
            calls.push('write');
            finishWrite = () => r({} as never);
          }),
        transmitApdu: async () => (calls.push('apdu'), new Uint8Array([0x90, 0])),
      } as unknown as NfcService,
      settings: { get: () => ({ language: 'en', advancedMode: true }) } as never,
      keys: {} as never,
      issueLog: { clear: async () => void calls.push('clear') } as never,
      files: {} as never,
      issue: { getState: () => ({ running: false }), start: () => void calls.push('issue') } as never,
      isAdvancedMode: () => true,
      externalBusy: () => external,
      uiWrites,
    });
    cleanups.push(off);
    const call = (ch: string, ...args: unknown[]) => ipcHandlers.get(ch)!({}, ...args) as Promise<{ ok: boolean; error?: { code: string } }>;
    for (const [ch, arg] of [
      ['tag:write', { writes: [] }],
      ['tag:transmitApdu', 'FFCA000000'],
      ['issue:start', { options: {} }],
      ['issue:clearLog', undefined],
    ] as const) {
      expect(await call(ch, arg), ch).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    }
    expect(calls).toEqual([]);
    expect(await call('tag:read', {})).toMatchObject({ ok: true });
    // No request: the window writes, and gui-server sees it as busy until the write ends.
    external = false;
    const writing = call('tag:write', { writes: [] });
    await sleep(20);
    expect(uiWrites.busy).toBe(true);
    finishWrite();
    expect(await writing).toMatchObject({ ok: true });
    expect(uiWrites.busy).toBe(false);
    expect(calls).toEqual(['read', 'write']);
  });
});

// ---------------------------------------------------------------------------
// externalOp pushes held until the window's page has loaded (gui-server createExternalOpRelay)
// ---------------------------------------------------------------------------

describe('externalOp relay', () => {
  // 番人「起動時の任せ直しで externalOp の start が窓より前に送られて捨てられる」.
  it('no window yet: the start waits, then reaches the page once it has loaded (+ settle)', async () => {
    const { createExternalOpRelay } = await import('../src/main/cli/gui-server');
    const sent: ExternalOpEvent[] = [];
    let win: { loaded: boolean; cbs: (() => void)[] } | null = null;
    const target = { loaded: () => win!.loaded, onceLoaded: (cb: () => void) => win!.cbs.push(cb), send: (e: ExternalOpEvent) => sent.push(e) };
    const relay = createExternalOpRelay({ target: () => (win ? target : null), settleMs: 50, pollMs: 10 });
    cleanups.push(() => relay.dispose());
    relay.push({ phase: 'start', command: 'write-ndef', writes: true });
    await sleep(60);
    expect(sent).toEqual([]); // no window
    win = { loaded: false, cbs: [] };
    await sleep(60);
    expect(sent).toEqual([]); // the page is loading
    win.loaded = true;
    for (const cb of win.cbs) cb();
    await sleep(20);
    expect(sent).toEqual([]); // the renderer subscribes after the load
    await sleep(80);
    expect(sent.map((e) => e.phase)).toEqual(['start']);
    // From now on at once.
    relay.push({ phase: 'end', command: 'write-ndef', writes: true, ok: true, code: null, wrote: 'all' });
    expect(sent.map((e) => e.phase)).toEqual(['start', 'end']);
  });

  it("a start whose end came before the page loaded is dropped (no stale 'keep the tag placed')", async () => {
    const { createExternalOpRelay } = await import('../src/main/cli/gui-server');
    const sent: ExternalOpEvent[] = [];
    let ready = false;
    const relay = createExternalOpRelay({
      target: () => (ready ? { loaded: () => true, onceLoaded: () => undefined, send: (e) => sent.push(e) } : null),
      settleMs: 0,
      pollMs: 10,
    });
    cleanups.push(() => relay.dispose());
    relay.push({ phase: 'start', command: 'write-ndef', writes: true });
    relay.push({ phase: 'end', command: 'write-ndef', writes: true, ok: true, code: null, wrote: 'all' });
    ready = true;
    await sleep(50);
    expect(sent.map((e) => e.phase)).toEqual(['end']);
  });
});
