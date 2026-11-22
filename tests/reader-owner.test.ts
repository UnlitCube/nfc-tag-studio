// The reader-owner pipe (src/main/services/reader-owner.ts) and the command's side of it
// (src/main/cli/delegate.ts: who owns the reader, stepping back for the window).
// Real `net` named pipes (a Unix socket on Linux CI), a new pipe name per test, so a
// running app window on this PC is never touched.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNER_MAX_LINE_BYTES,
  OWNER_SECRET_FILE,
  READER_OWNER_PROTOCOL_VERSION,
  acquireReaderOwner,
  connectReaderOwner,
  helloProven,
  keepAcquiringReaderOwner,
  loadOwnerSecret,
  newOwnerNonce,
  type OwnerRunRequest,
  type OwnerRunSession,
  type ReaderOwnerHandle,
} from '../src/main/services/reader-owner';
import { decideOwner, runOnGui, shouldHandOver, waitForGuiOwner, watchForGui } from '../src/main/cli/delegate';
import { DEFAULT_COMMON_OPTIONS, type CliRequest } from '../src/main/cli/types';
import { CLI_RESULT_FORMAT, CLI_RESULT_VERSION, type CliResult } from '../src/shared/cli';
import net from 'node:net';

let seq = 0;
function pipeName(): string {
  const id = `nfcts-test-${process.pid}-${Date.now()}-${seq++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`);
}

const handles: ReaderOwnerHandle[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) await h.release();
});

/** A userData's secret (userData/owner-secret) and another userData's. */
const SECRET = Buffer.alloc(32, 3);
const OTHER_SECRET = Buffer.alloc(32, 5);
const PASSWORD = '9F8E7D6C';

async function own(role: 'gui' | 'cli', name: string, extra: { runHandlerWaitMs?: number; secret?: Uint8Array | null } = {}): Promise<ReaderOwnerHandle> {
  const r = await acquireReaderOwner({ role, waitMs: 0, version: READER_OWNER_PROTOCOL_VERSION, app: '9.9.9', pipeName: name, ...extra });
  if (!r.acquired) throw new Error('expected to own the pipe');
  handles.push(r.handle);
  return r.handle;
}

const readRequest: CliRequest = {
  command: 'read',
  common: { ...DEFAULT_COMMON_OPTIONS, waitSec: 5 },
  args: { keyIds: [], keyLabels: [], noData: false, kind: null, details: false, forgetRefusedPassword: false },
};

function runReq(request: CliRequest = readRequest, version = READER_OWNER_PROTOCOL_VERSION): OwnerRunRequest {
  return { op: 'run', version, request, lang: 'ja' };
}

function result(partial: Partial<CliResult> = {}): CliResult {
  return {
    format: CLI_RESULT_FORMAT,
    version: CLI_RESULT_VERSION,
    app: '9.9.9',
    ok: true,
    command: 'read',
    exitCode: 0,
    error: null,
    via: 'gui',
    reader: null,
    tag: null,
    result: null,
    warnings: [],
    elapsedMs: 1,
    ...partial,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('reader-owner: one owner per pipe', () => {
  it('a second owner cannot take the pipe and learns who holds it', async () => {
    const name = pipeName();
    const first = await own('cli', name);
    first.setState('waiting');
    const second = await acquireReaderOwner({ role: 'cli', waitMs: 0, version: 1, pipeName: name });
    expect(second.acquired).toBe(false);
    if (second.acquired) return;
    expect(second.holder).toMatchObject({ role: 'cli', pid: process.pid, state: 'waiting', app: '9.9.9', version: 1 });
  });

  it('released, the pipe can be taken again (and keeps answering until then)', async () => {
    const name = pipeName();
    const first = await own('gui', name);
    expect(await connectReaderOwner(name).hello('cli')).toMatchObject({ role: 'gui', state: 'idle' });
    handles.splice(handles.indexOf(first), 1);
    await first.release();
    expect(await connectReaderOwner(name).hello('cli')).toBeNull();
    await own('cli', name);
  });

  it('hello when nobody listens is null', async () => {
    expect(await connectReaderOwner(pipeName()).hello('cli', 500)).toBeNull();
  });

  it('waitMs keeps trying until the owner releases', async () => {
    const name = pipeName();
    const first = await own('cli', name);
    setTimeout(() => void first.release(), 150);
    const r = await acquireReaderOwner({ role: 'cli', waitMs: 3000, version: 1, pipeName: name, retryMs: 30 });
    expect(r.acquired).toBe(true);
    if (r.acquired) handles.push(r.handle);
  });

  it.runIf(process.platform === 'win32')('a killed owner leaves no pipe behind (M14)', async () => {
    const name = pipeName();
    const script = `const s=require('node:net').createServer(()=>{});s.listen(${JSON.stringify(name)},()=>console.log('ready'));setInterval(()=>{},1000);`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (d) => (String(d).includes('ready') ? resolve() : undefined));
        child.on('error', reject);
        setTimeout(() => reject(new Error('child did not listen')), 5000);
      });
      const busy = await acquireReaderOwner({ role: 'cli', waitMs: 0, version: 1, pipeName: name });
      expect(busy.acquired).toBe(false);
      child.kill();
      await new Promise((r) => child.once('exit', r));
      const r = await acquireReaderOwner({ role: 'cli', waitMs: 2000, version: 1, pipeName: name, retryMs: 50 });
      expect(r.acquired).toBe(true);
      if (r.acquired) handles.push(r.handle);
    } finally {
      child.kill();
    }
  });
});

describe('reader-owner: hello from the window', () => {
  it('reaches a command that owns the pipe; a hello from another command does not', async () => {
    const name = pipeName();
    const cli = await own('cli', name);
    let calls = 0;
    cli.onGuiHello(() => calls++);
    await connectReaderOwner(name).hello('cli');
    expect(calls).toBe(0);
    await connectReaderOwner(name).hello('gui');
    expect(calls).toBe(1);
  });

  it('a window that owns the pipe does not react to another window', async () => {
    const name = pipeName();
    const gui = await own('gui', name);
    let calls = 0;
    gui.onGuiHello(() => calls++);
    await connectReaderOwner(name).hello('gui');
    expect(calls).toBe(0);
  });

  // 番人「画面の hello で引く」(design-cli §7.1): the window waiting for the pipe gets it from a
  // command waiting for a tag, never from a command that is writing.
  it('the window takes the pipe from a command waiting for a tag (it steps back at once)', async () => {
    const name = pipeName();
    const cli = await own('cli', name);
    const watch = watchForGui(cli, () => void cli.release());
    watch.noteProgress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
    const t0 = Date.now();
    const gui = await acquireReaderOwner({ role: 'gui', waitMs: 3000, version: 1, pipeName: name, retryMs: 50 });
    expect(gui.acquired).toBe(true);
    if (gui.acquired) handles.push(gui.handle);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(watch.requested).toBe(true);
    expect(watch.writeStarted).toBe(false);
    watch.dispose();
  });

  it('a command that is writing keeps the pipe until it has finished', async () => {
    const name = pipeName();
    const cli = await own('cli', name);
    let steppedBack = 0;
    const watch = watchForGui(cli, () => steppedBack++);
    watch.noteProgress({ type: 'writing', uid: '04A1B2C3D4E5F6', units: 3 });
    const early = await acquireReaderOwner({ role: 'gui', waitMs: 400, version: 1, pipeName: name, retryMs: 50 });
    expect(early.acquired).toBe(false);
    if (!early.acquired) expect(early.holder).toMatchObject({ role: 'cli', state: 'writing' });
    expect(steppedBack).toBe(0);
    expect(watch.requested).toBe(true);
    // The write ends; the command releases; the window gets it.
    setTimeout(() => {
      watch.dispose();
      handles.splice(handles.indexOf(cli), 1);
      void cli.release();
    }, 100);
    const late = await acquireReaderOwner({ role: 'gui', waitMs: 3000, version: 1, pipeName: name, retryMs: 50 });
    expect(late.acquired).toBe(true);
    if (late.acquired) handles.push(late.handle);
  });
});

describe('reader-owner: run', () => {
  it('a command that owns the pipe refuses runs (APP_RUNNING cli-running)', async () => {
    const name = pipeName();
    await own('cli', name);
    const reply = await connectReaderOwner(name).run(runReq());
    expect(reply).toEqual({ type: 'error', code: 'APP_RUNNING', reason: 'cli-running' });
  });

  it('the window: progress lines, then the result; the request arrives as sent', async () => {
    const name = pipeName();
    const gui = await own('gui', name);
    let seen: OwnerRunRequest | null = null;
    gui.serveRuns(async (s) => {
      seen = s.request;
      s.progress({ type: 'waiting', reader: 'R', waitMs: 5000, newTag: false });
      s.progress({ type: 'tag', uid: '04A1B2C3D4E5F6', kind: 'NTAG213' });
      s.finish(result({ tag: { uid: '04A1B2C3D4E5F6', kind: 'NTAG213', kindSource: 'cc', uidStable: true, atr: null } }));
    });
    const events: string[] = [];
    const reply = await connectReaderOwner(name).run(runReq(), { onProgress: (e) => events.push(e.type) });
    expect(events).toEqual(['waiting', 'tag']);
    expect(reply.type).toBe('result');
    if (reply.type === 'result') expect(reply.result.tag?.uid).toBe('04A1B2C3D4E5F6');
    expect(seen).toEqual(runReq());
  });

  it('a run that comes before serveRuns waits for the handler', async () => {
    const name = pipeName();
    const gui = await own('gui', name, { runHandlerWaitMs: 3000 });
    setTimeout(() => gui.serveRuns(async (s) => s.finish(result())), 150);
    const reply = await connectReaderOwner(name).run(runReq());
    expect(reply.type).toBe('result');
  });

  it('no handler in time -> BUSY gui-busy', async () => {
    const name = pipeName();
    await own('gui', name, { runHandlerWaitMs: 100 });
    const reply = await connectReaderOwner(name).run(runReq());
    expect(reply).toEqual({ type: 'error', code: 'BUSY', reason: 'gui-busy' });
  });

  it('another protocol version -> APP_RUNNING gui-running; not JSON -> USAGE', async () => {
    const name = pipeName();
    const gui = await own('gui', name);
    gui.serveRuns(async (s) => s.finish(result()));
    expect(await connectReaderOwner(name).run(runReq(readRequest, 99))).toEqual({ type: 'error', code: 'APP_RUNNING', reason: 'gui-running' });
    const raw = await new Promise<string>((resolve) => {
      const sock = net.connect(name);
      let out = '';
      sock.on('connect', () => sock.write('not json\n'));
      sock.on('data', (d) => (out += String(d)));
      sock.on('close', () => resolve(out));
    });
    expect(JSON.parse(raw.trim())).toEqual({ type: 'error', code: 'USAGE', reason: 'bad-value' });
  });

  it('a request line over the limit is refused (USAGE request-too-large)', async () => {
    const name = pipeName();
    const gui = await own('gui', name);
    gui.serveRuns(async (s) => s.finish(result()));
    const raw = await new Promise<string>((resolve) => {
      const sock = net.connect(name);
      let out = '';
      sock.on('connect', () => sock.write(Buffer.alloc(OWNER_MAX_LINE_BYTES + 10, 0x20)));
      sock.on('data', (d) => (out += String(d)));
      sock.on('close', () => resolve(out));
      sock.on('error', () => resolve(out));
    });
    expect(JSON.parse(raw.trim())).toEqual({ type: 'error', code: 'USAGE', reason: 'request-too-large' });
  });

  // The caller's Ctrl+C / --timeout: {"op":"cancel"} stops the run before writing and the
  // final answer still comes (a half-close cannot carry this on a Windows pipe).
  it('cancel aborts the run and the final answer still arrives', async () => {
    const name = pipeName();
    const gui = await own('gui', name);
    let aborted = false;
    gui.serveRuns(async (s: OwnerRunSession) => {
      s.progress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
      await new Promise<void>((r) => s.signal.addEventListener('abort', () => r(), { once: true }));
      aborted = true;
      s.finish(result({ ok: false, exitCode: 130, error: { code: 'CANCELLED', cause: null, reason: null, message: 'x', detail: null } }));
    });
    const ctl = new AbortController();
    const reply = await connectReaderOwner(name).run(runReq(), {
      signal: ctl.signal,
      onProgress: (e) => (e.type === 'waiting' ? ctl.abort() : undefined),
    });
    expect(aborted).toBe(true);
    expect(reply.type).toBe('result');
    if (reply.type === 'result') expect(reply.result.error?.code).toBe('CANCELLED');
  });

  it('the caller going away aborts the run (its result is dropped)', async () => {
    const name = pipeName();
    const gui = await own('gui', name);
    let resolveAborted!: () => void;
    const aborted = new Promise<void>((r) => (resolveAborted = r));
    gui.serveRuns(async (s) => {
      s.signal.addEventListener('abort', () => resolveAborted(), { once: true });
      s.progress({ type: 'waiting', reader: 'R', waitMs: 60_000, newTag: false });
      await aborted;
      s.finish(result()); // nobody to receive it: must not throw
    });
    const sock = net.connect(name);
    sock.on('error', () => undefined);
    sock.on('connect', () => sock.write(`${JSON.stringify(runReq())}\n`));
    sock.on('data', () => sock.destroy());
    await Promise.race([aborted, sleep(3000).then(() => Promise.reject(new Error('not aborted')))]);
  });
});

describe('delegate: who owns the reader', () => {
  const acquireOn = (name: string) => (waitMs: number, signal?: AbortSignal) =>
    acquireReaderOwner({ role: 'cli', waitMs, signal, version: 1, pipeName: name, retryMs: 30 }).then((r) => {
      if (r.acquired) handles.push(r.handle);
      return r;
    });

  it('nobody -> this command owns it', async () => {
    const name = pipeName();
    const d = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 0, secret: SECRET });
    expect(d.kind).toBe('local');
  });

  it('the window -> hand it over (it proves this userData)', async () => {
    const name = pipeName();
    await own('gui', name, { secret: SECRET });
    const d = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 0, secret: SECRET });
    expect(d.kind).toBe('gui');
  });

  // 番人（2026-11-22 review「--user-data-dir が画面に任せると黙って無視される」「パイプの相手が同じユーザーか確かめない」）:
  // a window on another userData (or a listener without the secret) is never handed the request,
  // and the command does not take the reader either.
  it('a window that does not prove this userData -> refused (gui-other-data), never run here', async () => {
    const name = pipeName();
    await own('gui', name, { secret: OTHER_SECRET });
    const other = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 0, secret: SECRET });
    expect(other).toMatchObject({ kind: 'refused', reason: 'gui-other-data' });
    const name2 = pipeName();
    await own('gui', name2); // a listener with no secret at all (it answers role gui)
    const none = await decideOwner({ client: connectReaderOwner(name2), acquire: acquireOn(name2) }, { lockWaitMs: 0, secret: SECRET });
    expect(none).toMatchObject({ kind: 'refused', reason: 'gui-other-data' });
    // Without a secret of its own the command trusts no window.
    const mine = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 0, secret: null });
    expect(mine).toMatchObject({ kind: 'refused', reason: 'gui-other-data' });
  });

  it('another command -> APP_RUNNING cli-running, or wait with --lock-wait', async () => {
    const name = pipeName();
    const other = await own('cli', name);
    const refused = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 0, secret: SECRET });
    expect(refused).toMatchObject({ kind: 'refused', reason: 'cli-running' });
    setTimeout(() => {
      handles.splice(handles.indexOf(other), 1);
      void other.release();
    }, 100);
    const waited = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 3000, secret: SECRET });
    expect(waited.kind).toBe('local');
  });

  // 番人（2026-11-22 review「--lock-wait の間は Ctrl+C と --timeout が効かない」）.
  it('--lock-wait stops at once on Ctrl+C / --timeout (cancelled)', async () => {
    const name = pipeName();
    await own('cli', name);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 150);
    const t0 = Date.now();
    const d = await decideOwner({ client: connectReaderOwner(name), acquire: acquireOn(name) }, { lockWaitMs: 5000, secret: SECRET, signal: ctl.signal });
    expect(d.kind).toBe('cancelled');
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('delegate: hand over after the local run?', () => {
  it('only when the window asked, nothing was written and the run did not succeed', () => {
    const asked = { requested: true, writeStarted: false };
    expect(shouldHandOver(asked, { code: 'CANCELLED' })).toBe(true);
    expect(shouldHandOver(asked, { code: 'NO_CARD' })).toBe(true);
    expect(shouldHandOver(asked, { code: null })).toBe(false); // finished here before it noticed
    expect(shouldHandOver(asked, { code: 'WRITE_PARTIAL' })).toBe(false); // 20: check the tag, never again
    expect(shouldHandOver({ requested: true, writeStarted: true }, { code: 'WRITE_FAILED' })).toBe(false);
    expect(shouldHandOver({ requested: false, writeStarted: false }, { code: 'CANCELLED' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The same userData on both ends (2026-11-22 review: --user-data-dir ignored by the window;
// another user listening on the pipe name receives the NTAG password)
// ---------------------------------------------------------------------------

describe('reader-owner: proof of the userData', () => {
  it('loadOwnerSecret makes 32 bytes once; every later (or simultaneous) call gets the same', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nfcts-secret-'));
    try {
      const ud = path.join(dir, 'ud'); // does not exist yet
      const all = await Promise.all([loadOwnerSecret(ud), loadOwnerSecret(ud), loadOwnerSecret(ud)]);
      expect(all[0]).toHaveLength(32);
      for (const b of all) expect(b.equals(all[0])).toBe(true);
      expect((await loadOwnerSecret(ud)).equals(all[0])).toBe(true);
      expect(readFileSync(path.join(ud, OWNER_SECRET_FILE)).equals(all[0])).toBe(true);
      expect(statSync(path.join(ud, OWNER_SECRET_FILE)).size).toBe(32);
      const other = await loadOwnerSecret(path.join(dir, 'other'));
      expect(other.equals(all[0])).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hello with a nonce: the owner proves its secret; another secret / no nonce proves nothing', async () => {
    const name = pipeName();
    await own('gui', name, { secret: SECRET });
    const nonce = newOwnerNonce();
    const info = await connectReaderOwner(name).hello('cli', undefined, { nonce });
    expect(helloProven(SECRET, nonce, info)).toBe(true);
    expect(helloProven(OTHER_SECRET, nonce, info)).toBe(false);
    expect(helloProven(SECRET, newOwnerNonce(), info)).toBe(false); // a replayed proof
    expect((await connectReaderOwner(name).hello('cli'))?.proof ?? null).toBeNull();
  });

  it('a run with the secret: the password arrives sealed and is opened by the window only', async () => {
    const name = pipeName();
    const gui = await own('gui', name, { secret: SECRET });
    let seen: OwnerRunRequest | null = null;
    gui.serveRuns(async (s) => {
      seen = s.request;
      s.finish(result());
    });
    const req: CliRequest = { ...readRequest, secrets: { ntagPassword: PASSWORD } };
    const reply = await connectReaderOwner(name).run(runReq(req), { secret: SECRET });
    expect(reply.type).toBe('result');
    expect(seen).toEqual(runReq(req)); // nonce / auth / sealed removed, the secrets back in place
  });

  it('a listener without the secret never sees the password; its answer is not believed', async () => {
    const name = pipeName();
    const lines: string[] = [];
    const fake = net.createServer((sock) => {
      sock.on('error', () => undefined);
      sock.on('data', (d) => {
        lines.push(String(d));
        // A forged "done" without the proof line.
        sock.end(`${JSON.stringify({ type: 'result', result: result() })}\n`);
      });
    });
    await new Promise<void>((r) => fake.listen(name, () => r()));
    try {
      const req: CliRequest = { ...readRequest, secrets: { ntagPassword: PASSWORD } };
      await expect(connectReaderOwner(name).run(runReq(req), { secret: SECRET })).rejects.toMatchObject({ name: 'OwnerProofError' });
      const sent = lines.join('');
      expect(sent).not.toContain(PASSWORD);
      expect(sent).not.toContain('ntagPassword');
      expect(sent).toContain('"sealed"');
      // runOnGui turns it into APP_RUNNING gui-other-data (nothing ran for the command).
      const answer = await runOnGui(connectReaderOwner(name), req, { lang: 'ja', signal: new AbortController().signal, onProgress: () => undefined, secret: SECRET });
      expect(answer).toEqual({ outcome: { code: 'APP_RUNNING', reason: 'gui-other-data' } });
    } finally {
      await new Promise<void>((r) => fake.close(() => r()));
    }
  });

  it('a window on another userData refuses the run (APP_RUNNING gui-other-data) and runs nothing', async () => {
    const name = pipeName();
    const gui = await own('gui', name, { secret: OTHER_SECRET });
    let ran = false;
    gui.serveRuns(async (s) => {
      ran = true;
      s.finish(result());
    });
    const reply = await connectReaderOwner(name).run(runReq({ ...readRequest, secrets: { ntagPassword: PASSWORD } }), { secret: SECRET });
    expect(reply).toEqual({ type: 'error', code: 'APP_RUNNING', reason: 'gui-other-data' });
    // Without a password to open, only the caller's proof tells: still refused.
    expect(await connectReaderOwner(name).run(runReq(), { secret: SECRET })).toEqual({ type: 'error', code: 'APP_RUNNING', reason: 'gui-other-data' });
    // A request without any proof (a hand-written client) is refused the same way.
    expect(await connectReaderOwner(name).run(runReq())).toEqual({ type: 'error', code: 'APP_RUNNING', reason: 'gui-other-data' });
    expect(ran).toBe(false);
  });

  // 番人（2026-11-22 review「run-cli.cjs の開発用の分離が、画面のアプリが開いていると効かない」）: the window on
  // %APPDATA%\NFC Tag Studio and `npm run cli` on its own dev userData have different owner-secrets,
  // so the command is refused instead of running in the window on the real issue log and keys.
  it('two userData folders = two secrets: a command on the dev userData is refused by the real window', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nfcts-two-ud-'));
    try {
      const windowSecret = await loadOwnerSecret(path.join(dir, 'NFC Tag Studio'));
      const devCliSecret = await loadOwnerSecret(path.join(dir, 'nfc-tag-studio-dev-cli'));
      const name = pipeName();
      await own('gui', name, { secret: windowSecret });
      const acquire = (waitMs: number) => acquireReaderOwner({ role: 'cli', waitMs, version: 1, pipeName: name });
      expect(await decideOwner({ client: connectReaderOwner(name), acquire }, { lockWaitMs: 0, secret: devCliSecret })).toMatchObject({ kind: 'refused', reason: 'gui-other-data' });
      // The same folder (the window started with the same --user-data-dir=) is trusted.
      const same = await loadOwnerSecret(path.join(dir, 'NFC Tag Studio'));
      expect((await decideOwner({ client: connectReaderOwner(name), acquire }, { lockWaitMs: 0, secret: same })).kind).toBe('gui');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('after stepping back, a window on another userData is not waited for (gui-other-data)', async () => {
    const name = pipeName();
    await own('gui', name, { secret: OTHER_SECRET });
    expect(await waitForGuiOwner(connectReaderOwner(name), { secret: SECRET, timeoutMs: 500 })).toBe('gui-other-data');
    const name2 = pipeName();
    await own('gui', name2, { secret: SECRET });
    expect(await waitForGuiOwner(connectReaderOwner(name2), { secret: SECRET, timeoutMs: 500 })).toBe('gui');
    const ctl = new AbortController();
    ctl.abort();
    expect(await waitForGuiOwner(connectReaderOwner(pipeName()), { secret: SECRET, signal: ctl.signal })).toBe('cancelled');
  });
});

// 番人（2026-11-22 review「画面が 15 秒待ってもパイプを取れなかった後は二度と取り直さない。持ち主が画面でも 15 秒待つ」）
describe('reader-owner: a window that could not take the pipe', () => {
  it('another window holds it: the answer comes at once (no 15 s wait)', async () => {
    const name = pipeName();
    await own('gui', name);
    const t0 = Date.now();
    const r = await acquireReaderOwner({ role: 'gui', waitMs: 15_000, version: 1, pipeName: name, retryMs: 50 });
    expect(r.acquired).toBe(false);
    if (!r.acquired) expect(r.holder?.role).toBe('gui');
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('keeps trying in the background and gets it once the other owner is gone', async () => {
    const name = pipeName();
    const first = await own('gui', name);
    let got: ReaderOwnerHandle | null = null;
    const loop = keepAcquiringReaderOwner({
      role: 'gui',
      waitMs: 1000,
      version: 1,
      pipeName: name,
      retryMs: 30,
      intervalMs: 50,
      onAcquired: (h) => {
        got = h;
        handles.push(h);
      },
    });
    try {
      await sleep(200);
      expect(got).toBeNull();
      handles.splice(handles.indexOf(first), 1);
      await first.release();
      for (let i = 0; i < 60 && !got; i++) await sleep(50);
      expect(got).not.toBeNull();
      expect((await connectReaderOwner(name).hello('cli'))?.role).toBe('gui');
    } finally {
      await loop.stop();
    }
  });

  it('stop() ends the loop without taking the pipe', async () => {
    const name = pipeName();
    await own('gui', name);
    let got = false;
    const loop = keepAcquiringReaderOwner({ role: 'gui', waitMs: 1000, version: 1, pipeName: name, intervalMs: 30, onAcquired: () => (got = true) });
    await sleep(100);
    await loop.stop();
    expect(got).toBe(false);
  });
});
