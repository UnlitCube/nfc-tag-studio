// Who owns the reader on this PC: one named pipe for the whole PC (the reader is one
// physical thing; userData is not part of the name). The process that listens on
// it owns the reader - the app's window, or an `nfcts` command when no window runs.
// A second listen fails with EADDRINUSE; the OS removes the pipe when its owner dies
// (measured 2026-11-22, design-cli M14).
//
// Protocol (design-cli-delta 変更 C.1): one request per connection, the request is
// one line of JSON (at most OWNER_MAX_LINE_BYTES), the answers are NDJSON.
//   {"op":"hello","role":"cli"|"gui","version":1}
//     -> {"type":"hello","role":..,"pid":..,"state":"idle"|"waiting"|"writing","app":"0.1.3","version":1}
//   {"op":"run","version":1,"request":<CliRequest>,"lang":"ja"|"en"}   (only the window accepts it)
//     -> {"type":"progress","event":<CliProgressEvent>}* then one {"type":"result","result":<CliResult>}
//     -> or {"type":"error","code":"APP_RUNNING","reason":"cli-running"} (a command owns the pipe), BUSY gui-busy ...
//   {"op":"cancel"}   (a second line on a `run` connection, 2026-11-22 担当 1): stop if not writing
//     yet; the window still answers with the final result (CANCELLED, or the real result when it
//     was already writing). Closing the connection cannot say this: on a Windows named pipe a
//     half-close (socket.end()) closes both ways, the window's answer then fails with EPIPE
//     (measured 2026-11-22, Node 24). Closing the connection = the caller is gone (killed):
//     the window stops if not writing yet and drops the result.
//
// The pipe keeps Node's default DACL. Measured 2026-11-22 on Windows 11 (NamedPipeClientStream
// .GetAccessControl): the creating user, SYSTEM and Administrators have full control;
// Everyone and ANONYMOUS LOGON only Read: another user can connect but cannot write a
// request. Nothing in this file writes a request to a log (I4).
//
// The same userData on both ends (2026-11-22 review: --user-data-dir / npm run cli were
// silently ignored when the window ran the request; another user could listen on the
// pipe name first and receive the NTAG password). The pipe name is one per PC, so the
// owner proves it works on the caller's userData with a secret kept there
// (userData/owner-secret, 32 random bytes; loadOwnerSecret): only a process that can read
// that folder (the same user, the same userData) can answer.
//   hello: {"op":"hello",...,"nonce":<64 hex>} -> the answer carries "proof" =
//     HMAC-SHA256(secret, "hello" + nonce). The command trusts a window only with a valid proof.
//   run:   the request line carries "nonce", "auth" (HMAC of the caller) and, instead of
//     request.secrets, "sealed" (AES-256-GCM with a key derived from the secret and the
//     nonce): a listener without the secret never sees the password. The window answers
//     {"type":"proof","proof":..} first; the caller accepts progress / a result only after
//     it. A window whose secret differs refuses the run (APP_RUNNING gui-other-data).
// An owner started without a secret (tests) neither proves nor checks.
//
// No Electron import here (unit-tested with real `net` and a pipe name per test).
import net from 'node:net';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LanguageSetting } from '@shared/types';
import type { CliCode, CliProgressEvent, CliReason, CliResult } from '@shared/cli';
import type { CliRequest } from '../cli/types';

/** The one pipe of the PC. Tests pass their own name. */
export const READER_OWNER_PIPE = '\\\\.\\pipe\\nfc-tag-studio.reader-owner';
export const READER_OWNER_PROTOCOL_VERSION = 1;
/** Longest request line (a CliRequest with its records). */
export const OWNER_MAX_LINE_BYTES = 1024 * 1024;
/** A `hello` is answered within this time, else the connection is cut. */
export const OWNER_HELLO_TIMEOUT_MS = 2000;
/**
 * A `run` that reaches the window before it serves runs (the pipe is taken at the start of
 * startServices, the handler comes once the services exist) waits this long, then BUSY gui-busy.
 */
export const OWNER_RUN_HANDLER_WAIT_MS = 10_000;
/** After {"op":"cancel"} the caller waits this long for the final answer, then gives up. */
export const OWNER_CANCEL_GRACE_MS = 30_000;

// ---------------------------------------------------------------------------
// The secret of the userData (proof that both ends share it)
// ---------------------------------------------------------------------------

/** userData/owner-secret: 32 random bytes, made by whichever process needs it first. */
export const OWNER_SECRET_FILE = 'owner-secret';
export const OWNER_SECRET_BYTES = 32;
const PROOF_DOMAIN = 'nfc-tag-studio/reader-owner/v1';
const NONCE_RE = /^[0-9a-f]{64}$/;
const PROOF_RE = /^[0-9a-f]{64}$/;

function errnoOf(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/**
 * The secret of this userData (created when there is none). Two processes creating it at
 * the same time agree on one: it is written to a temporary file and hard-linked into place
 * (a link never replaces a file). Throws when the folder cannot be read / written or the
 * file is not 32 bytes (never replaced: a window that runs may hold it).
 */
export async function loadOwnerSecret(userDataDir: string): Promise<Buffer> {
  const file = join(userDataDir, OWNER_SECRET_FILE);
  const readIt = async (): Promise<Buffer | null> => {
    for (let i = 0; ; i++) {
      let b: Buffer;
      try {
        b = await readFile(file);
      } catch (e) {
        if (errnoOf(e) === 'ENOENT') return null;
        throw e;
      }
      if (b.length === OWNER_SECRET_BYTES) return b;
      // Only the fallback below (no hard links) can show a file being written: look again.
      if (i >= 5) throw new Error('owner-secret: unexpected length');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const existing = await readIt();
  if (existing) return existing;
  await mkdir(userDataDir, { recursive: true });
  const fresh = randomBytes(OWNER_SECRET_BYTES);
  const tmp = join(userDataDir, `.${OWNER_SECRET_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, fresh, { flag: 'wx', mode: 0o600 });
    try {
      await link(tmp, file);
    } catch (e) {
      if (errnoOf(e) !== 'EEXIST') {
        // No hard links on this file system: an exclusive create (readers retry a short file).
        await writeFile(file, fresh, { flag: 'wx', mode: 0o600 }).catch((e2: unknown) => {
          if (errnoOf(e2) !== 'EEXIST') throw e2;
        });
      }
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  const made = await readIt();
  if (!made) throw new Error('owner-secret: not created');
  return made;
}

/** A fresh nonce (64 hex digits). */
export function newOwnerNonce(): string {
  return randomBytes(32).toString('hex');
}

function macOf(secret: Uint8Array, ...parts: string[]): Buffer {
  return createHmac('sha256', secret).update([PROOF_DOMAIN, ...parts].join('\n')).digest();
}

/** What the owner answers to a nonce: 'hello' in the hello answer, 'run' as the first line of a run. */
export function ownerProof(secret: Uint8Array, purpose: 'hello' | 'run', nonce: string): string {
  return macOf(secret, `owner-${purpose}`, nonce).toString('hex');
}

/** What the caller sends with a run (the window checks it: the same userData). */
export function callerProof(secret: Uint8Array, nonce: string): string {
  return macOf(secret, 'caller-run', nonce).toString('hex');
}

/** Constant-time comparison of two proofs (hex). */
export function proofMatches(expected: string, got: unknown): boolean {
  if (typeof got !== 'string' || !PROOF_RE.test(got)) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(got, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The owner's hello answer proves the caller's userData (a hello sent with `nonce`). */
export function helloProven(secret: Uint8Array | null | undefined, nonce: string, info: Pick<OwnerInfo, 'proof'> | null): boolean {
  return !!secret && secret.length > 0 && info !== null && proofMatches(ownerProof(secret, 'hello', nonce), info.proof);
}

/** request.secrets sealed for the owner (AES-256-GCM, key from the secret and the nonce, the nonce as AAD). */
export function sealSecrets(secret: Uint8Array, nonce: string, value: unknown): string {
  const key = macOf(secret, 'seal', nonce);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(nonce, 'utf8'));
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64');
}

/** sealSecrets undone; null when it was sealed with another secret / nonce (or broken). */
export function openSealed(secret: Uint8Array, nonce: string, sealed: unknown): unknown {
  if (typeof sealed !== 'string' || sealed.length > 64 * 1024) return null;
  try {
    const raw = Buffer.from(sealed, 'base64');
    if (raw.length < 12 + 16) return null;
    const d = createDecipheriv('aes-256-gcm', macOf(secret, 'seal', nonce), raw.subarray(0, 12));
    d.setAAD(Buffer.from(nonce, 'utf8'));
    d.setAuthTag(raw.subarray(raw.length - 16));
    const text = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8');
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The caller saw an answer that does not prove its userData (another userData / another user). */
export class OwnerProofError extends Error {
  constructor() {
    super('the reader owner did not prove the same userData');
    this.name = 'OwnerProofError';
  }
}

export type OwnerRole = 'gui' | 'cli';
/** waiting = waiting for a tag; writing = sending units (never interrupted); idle = anything else. */
export type OwnerState = 'idle' | 'waiting' | 'writing';

/** What `hello` tells about the owner. */
export interface OwnerInfo {
  role: OwnerRole;
  pid: number;
  state: OwnerState;
  /** App version of the owner. */
  app: string;
  version: number;
  /** ownerProof(secret, 'hello', nonce) when the hello carried a nonce and the owner has a secret. */
  proof?: string | null;
}

// --- requests (client -> owner) ---------------------------------------------

export interface OwnerHello {
  op: 'hello';
  role: OwnerRole;
  version: number;
  /** Ask the owner to prove its userData (64 hex digits). */
  nonce?: string;
}

export interface OwnerRunRequest {
  op: 'run';
  version: number;
  /** Parsed and merged by the command (argv + --request; paths made absolute). The window validates it again. */
  request: CliRequest;
  lang: LanguageSetting;
  /** With a secret (run(req, { secret })): the nonce of this run, the caller's proof, and request.secrets sealed. */
  nonce?: string;
  auth?: string;
  sealed?: string;
}

export type OwnerRequest = OwnerHello | OwnerRunRequest;

/** A later line on a `run` connection: stop before writing (the final answer still comes). */
export interface OwnerCancel {
  op: 'cancel';
}

// --- answers (owner -> client), one JSON per line ---------------------------

export type OwnerMessage =
  | ({ type: 'hello' } & OwnerInfo)
  /** First line of a run to an owner with a secret: ownerProof(secret, 'run', nonce). */
  | { type: 'proof'; proof: string }
  | { type: 'progress'; event: CliProgressEvent }
  | { type: 'result'; result: CliResult }
  | { type: 'error'; code: CliCode; reason: CliReason | null };

/** The final answer of a `run`. */
export type OwnerRunReply = Extract<OwnerMessage, { type: 'result' | 'error' }>;

// --- the owner's side ---------------------------------------------------------

/** One `run` request received by the window. */
export interface OwnerRunSession {
  readonly request: OwnerRunRequest;
  /** Aborted when the caller cancels ({"op":"cancel"}) or disconnects (command ended / killed): stop if not writing yet. */
  readonly signal: AbortSignal;
  progress(e: CliProgressEvent): void;
  /** Send the final result and close the connection (ignored once the caller is gone). */
  finish(result: CliResult): void;
  /** Refuse (BUSY gui-busy / gui-issuing, USAGE for an invalid request ...) and close. */
  refuse(code: CliCode, reason: CliReason | null): void;
}

export type OwnerRunHandler = (session: OwnerRunSession) => Promise<void>;

export interface ReaderOwnerHandle {
  readonly role: OwnerRole;
  readonly pipeName: string;
  /** What `hello` answers (a command: waiting -> writing -> idle). */
  setState(s: OwnerState): void;
  /** A command that owns the pipe: a window said hello (the app started). Returns unsubscribe. */
  onGuiHello(cb: () => void): () => void;
  /** The window: serve `run` requests with this handler (null = refuse them). A command never serves runs. */
  serveRuns(handler: OwnerRunHandler | null): void;
  /** Stop listening (the pipe disappears). */
  release(): Promise<void>;
}

export interface AcquireReaderOwnerOptions {
  role: OwnerRole;
  /**
   * Keep trying to take the pipe this long (the window: 15 s; a command: --lock-wait). 0 = once.
   * A window holding it never lets go soon: then the answer comes at once (2026-11-22 review).
   */
  waitMs: number;
  version: number;
  /** App version answered in `hello`. */
  app?: string;
  /** Tests: a pipe of their own. Default READER_OWNER_PIPE. */
  pipeName?: string;
  /** Between attempts (default 200 ms). */
  retryMs?: number;
  /** Tests: how long a `run` waits for serveRuns (default OWNER_RUN_HANDLER_WAIT_MS). */
  runHandlerWaitMs?: number;
  /**
   * The userData's secret (loadOwnerSecret): hellos with a nonce get a proof, runs must prove the
   * same secret and their sealed secrets are opened with it. Absent / null = no proofs (tests).
   */
  secret?: Uint8Array | null;
  /** Stops the waiting (Ctrl+C / --timeout of a command): { acquired: false, cancelled: true }. */
  signal?: AbortSignal;
}

export type AcquireReaderOwnerResult =
  | { acquired: true; handle: ReaderOwnerHandle }
  | { acquired: false; holder: OwnerInfo | null; cancelled?: boolean };

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

function line(msg: unknown): string {
  return `${JSON.stringify(msg)}\n`;
}

/**
 * Splits a byte stream into lines. `limit` caps the bytes of a line that has not
 * ended yet (the first line may be a whole request; later ones are small).
 */
function lineReader(onLine: (text: string) => void, onTooLong: () => void, limitOf: () => number): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  let stopped = false;
  return (chunk) => {
    if (stopped) return;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    for (let i = buf.indexOf(0x0a); i >= 0 && !stopped; i = buf.indexOf(0x0a)) {
      const text = buf.subarray(0, i).toString('utf8');
      buf = buf.subarray(i + 1);
      if (text.trim() !== '') onLine(text);
    }
    if (!stopped && buf.length > limitOf()) {
      stopped = true;
      onTooLong();
    }
  };
}

function isRole(v: unknown): v is OwnerRole {
  return v === 'gui' || v === 'cli';
}

function isOwnerState(v: unknown): v is OwnerState {
  return v === 'idle' || v === 'waiting' || v === 'writing';
}

// ---------------------------------------------------------------------------
// The owner (listening side)
// ---------------------------------------------------------------------------

type ListenResult = { ok: true; handle: ReaderOwnerHandle } | { ok: false; code: string };

/**
 * The owner's check of a run (owner with a secret): the caller's proof, then request.secrets
 * opened from `sealed`. null = not proven (APP_RUNNING gui-other-data). The returned request
 * is the one the window runs (nonce / auth / sealed removed).
 */
function provenRun(secret: Uint8Array, msg: OwnerRunRequest): OwnerRunRequest | null {
  const nonce = msg.nonce;
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return null;
  if (!proofMatches(callerProof(secret, nonce), msg.auth)) return null;
  const { nonce: _n, auth: _a, sealed, ...rest } = msg;
  if (sealed === undefined) return rest;
  const secrets = openSealed(secret, nonce, sealed);
  if (!secrets || typeof secrets !== 'object') return null;
  const request = rest.request && typeof rest.request === 'object' ? rest.request : ({} as CliRequest);
  return { ...rest, request: { ...request, secrets: secrets as CliRequest['secrets'] } };
}

function listenOnce(pipeName: string, opts: AcquireReaderOwnerOptions): Promise<ListenResult> {
  const role = opts.role;
  const secret = opts.secret ?? null;
  const appVersion = opts.app ?? '0.0.0';
  const handlerWaitMs = opts.runHandlerWaitMs ?? OWNER_RUN_HANDLER_WAIT_MS;
  let state: OwnerState = 'idle';
  let handler: OwnerRunHandler | null = null;
  /** serveRuns was called (with null = refuse from now on: the window is stopping). */
  let serveRunsCalled = false;
  let released = false;
  const guiHello = new Set<() => void>();
  const sockets = new Set<net.Socket>();
  /** `run`s that arrived before serveRuns (the window is still starting its services). */
  const waitingRuns = new Set<{ start: () => void; refuse: () => void }>();

  const info = (): OwnerInfo => ({ role, pid: process.pid, state, app: appVersion, version: READER_OWNER_PROTOCOL_VERSION });

  const onConnection = (sock: net.Socket) => {
    sockets.add(sock);
    sock.on('error', () => {
      /* the caller went away (EPIPE / ECONNRESET): 'close' follows */
    });
    let first = true;
    /** Set once a `run` session exists: later lines may cancel it; closing aborts it. */
    let cancel: (() => void) | null = null;
    let closed = false;
    const helloTimer = setTimeout(() => sock.destroy(), OWNER_HELLO_TIMEOUT_MS);
    const endWith = (msg: OwnerMessage) => {
      if (closed || sock.destroyed) return;
      sock.end(line(msg));
    };
    sock.on('close', () => {
      closed = true;
      clearTimeout(helloTimer);
      sockets.delete(sock);
      cancel?.();
    });

    const startRun = (req: OwnerRunRequest) => {
      const controller = new AbortController();
      cancel = () => controller.abort();
      let done = false;
      const session: OwnerRunSession = {
        request: req,
        signal: controller.signal,
        progress(e) {
          if (done || closed || sock.destroyed) return;
          sock.write(line({ type: 'progress', event: e } satisfies OwnerMessage));
        },
        finish(result) {
          if (done) return;
          done = true;
          endWith({ type: 'result', result });
        },
        refuse(code, reason) {
          if (done) return;
          done = true;
          endWith({ type: 'error', code, reason });
        },
      };
      const h = handler;
      if (!h) {
        session.refuse('BUSY', 'gui-busy');
        return;
      }
      void Promise.resolve()
        .then(() => h(session))
        .catch(() => undefined)
        .finally(() => session.refuse('INTERNAL', null)); // no-op when the handler answered
    };

    const onFirst = (text: string) => {
      clearTimeout(helloTimer);
      let msg: Partial<OwnerRequest> & Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Partial<OwnerRequest> & Record<string, unknown>;
      } catch {
        endWith({ type: 'error', code: 'USAGE', reason: 'bad-value' });
        return;
      }
      if (!msg || typeof msg !== 'object') {
        endWith({ type: 'error', code: 'USAGE', reason: 'bad-value' });
        return;
      }
      if (msg.op === 'hello') {
        const nonce = typeof msg.nonce === 'string' && NONCE_RE.test(msg.nonce) ? msg.nonce : null;
        endWith({ type: 'hello', ...info(), ...(secret && nonce ? { proof: ownerProof(secret, 'hello', nonce) } : {}) });
        // The window started while a command owns the reader: the command steps back
        // (or hands the request to the window) unless it is writing (変更 C.2 4).
        if (role === 'cli' && msg.role === 'gui') for (const cb of [...guiHello]) cb();
        return;
      }
      if (msg.op === 'run') {
        if (role === 'cli') {
          endWith({ type: 'error', code: 'APP_RUNNING', reason: 'cli-running' });
          return;
        }
        if (msg.version !== READER_OWNER_PROTOCOL_VERSION) {
          // Another version of the app owns the reader: close it, then run the command.
          endWith({ type: 'error', code: 'APP_RUNNING', reason: 'gui-running' });
          return;
        }
        let req = msg as OwnerRunRequest;
        if (secret) {
          // The caller must work on this userData; its password is opened only here.
          const proven = provenRun(secret, req);
          if (!proven) {
            endWith({ type: 'error', code: 'APP_RUNNING', reason: 'gui-other-data' });
            return;
          }
          sock.write(line({ type: 'proof', proof: ownerProof(secret, 'run', req.nonce as string) } satisfies OwnerMessage));
          req = proven;
        }
        if (handler || released || serveRunsCalled) {
          startRun(req); // no handler: refused (BUSY gui-busy)
          return;
        }
        let settled = false;
        const settle = (): boolean => {
          if (settled) return false;
          settled = true;
          clearTimeout(timer);
          waitingRuns.delete(entry);
          return true;
        };
        const entry = {
          start: () => {
            if (settle() && !closed) startRun(req);
          },
          refuse: () => {
            if (settle()) endWith({ type: 'error', code: 'BUSY', reason: 'gui-busy' });
          },
        };
        const timer = setTimeout(entry.refuse, handlerWaitMs);
        waitingRuns.add(entry);
        // Cancelled (or closed) while waiting: nothing ran.
        cancel = () => {
          if (settle()) endWith({ type: 'error', code: 'CANCELLED', reason: 'interrupted' });
        };
        return;
      }
      endWith({ type: 'error', code: 'USAGE', reason: 'bad-value' });
    };

    const onLater = (text: string) => {
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg && typeof msg === 'object' && (msg as { op?: unknown }).op === 'cancel') cancel?.();
    };

    sock.on(
      'data',
      lineReader(
        (text) => {
          if (first) {
            first = false;
            onFirst(text);
          } else {
            onLater(text);
          }
        },
        () => {
          if (first) {
            first = false;
            endWith({ type: 'error', code: 'USAGE', reason: 'request-too-large' });
          } else {
            sock.destroy();
          }
        },
        () => (first ? OWNER_MAX_LINE_BYTES : 4096),
      ),
    );
  };

  const server = net.createServer(onConnection);
  return new Promise<ListenResult>((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => resolve({ ok: false, code: err.code ?? 'ERROR' });
    server.once('error', onError);
    server.listen(pipeName, () => {
      server.off('error', onError);
      server.on('error', () => {
        /* a failing accept must not crash the owner */
      });
      const handle: ReaderOwnerHandle = {
        role,
        pipeName,
        setState(s) {
          if (isOwnerState(s)) state = s;
        },
        onGuiHello(cb) {
          guiHello.add(cb);
          return () => {
            guiHello.delete(cb);
          };
        },
        serveRuns(h) {
          if (role !== 'gui') return;
          serveRunsCalled = true;
          handler = h;
          for (const w of [...waitingRuns]) (h ? w.start : w.refuse)();
        },
        async release() {
          if (released) return;
          released = true;
          handler = null;
          for (const w of [...waitingRuns]) w.refuse();
          guiHello.clear();
          await new Promise<void>((done) => {
            server.close(() => done());
            for (const s of sockets) s.destroy();
          });
        },
      };
      resolve({ ok: true, handle });
    });
  });
}

/** Take the pipe (listen). Not taken: who holds it (null = no answer to hello). */
export async function acquireReaderOwner(opts: AcquireReaderOwnerOptions): Promise<AcquireReaderOwnerResult> {
  const pipeName = opts.pipeName ?? READER_OWNER_PIPE;
  const retryMs = Math.max(10, opts.retryMs ?? 200);
  const deadline = Date.now() + Math.max(0, opts.waitMs);
  const client = connectReaderOwner(pipeName);
  const signal = opts.signal;
  let staleCleaned = false;
  let holder: OwnerInfo | null = null;
  for (;;) {
    if (signal?.aborted) return { acquired: false, holder, cancelled: true };
    const r = await listenOnce(pipeName, opts);
    if (r.ok) {
      if (signal?.aborted) {
        // Stopped while listening: do not keep a pipe nobody will use.
        await r.handle.release().catch(() => undefined);
        return { acquired: false, holder, cancelled: true };
      }
      return { acquired: true, handle: r.handle };
    }
    // Taken (EADDRINUSE), or another user's pipe (EACCES): ask who holds it. A window's
    // hello also tells a command that owns the reader to step back.
    holder = await client.hello(opts.role);
    // Another user's pipe (pipe names are machine-wide on Windows, e.g. fast user switching):
    // creating an instance is denied and waiting does not help (the window would wait 15 s on
    // every start). 【推測】 not measured with two users; a same-user pipe gives EADDRINUSE (M14).
    if (r.code === 'EACCES' && !holder) return { acquired: false, holder: null };
    // A window does not give the reader back until it closes: waiting cannot help
    // (another window on another userData kept a second window waiting 15 s, 2026-11-22 review).
    if (holder?.role === 'gui') return { acquired: false, holder };
    if (!holder && process.platform !== 'win32' && r.code === 'EADDRINUSE' && !staleCleaned) {
      // Unix sockets (tests on Linux CI) outlive a killed owner; a Windows pipe never does (M14).
      staleCleaned = true;
      await unlink(pipeName).catch(() => undefined);
      continue;
    }
    const left = deadline - Date.now();
    if (left <= 0) return { acquired: false, holder };
    if (!(await sleepUnlessAborted(Math.min(retryMs, left), signal))) return { acquired: false, holder, cancelled: true };
  }
}

/** setTimeout that ends early when `signal` aborts. false = aborted. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface KeepAcquiringOptions extends Omit<AcquireReaderOwnerOptions, 'signal'> {
  /** Between rounds (each round is one acquireReaderOwner with opts.waitMs). */
  intervalMs: number;
  /** Called once with the pipe; the loop then ends. */
  onAcquired(handle: ReaderOwnerHandle): void;
  /** Diagnostics (a round that threw). */
  log?(line: string): void;
}

/**
 * The window that could not take the pipe at start keeps trying in the background
 * (2026-11-22 review: it never tried again, so commands later ran beside its PC/SC).
 * A command that took the pipe meanwhile is asked to step back by the hello of each round.
 */
export function keepAcquiringReaderOwner(opts: KeepAcquiringOptions): { stop(): Promise<void> } {
  const ctl = new AbortController();
  const { intervalMs, onAcquired, log, ...acquireOpts } = opts;
  const loop = (async () => {
    while (!ctl.signal.aborted) {
      if (!(await sleepUnlessAborted(Math.max(10, intervalMs), ctl.signal))) return;
      try {
        const r = await acquireReaderOwner({ ...acquireOpts, signal: ctl.signal });
        if (r.acquired) {
          onAcquired(r.handle);
          return;
        }
      } catch (e) {
        log?.(`reader-owner pipe: ${e instanceof Error ? e.name : 'error'}`);
      }
    }
  })();
  return {
    async stop() {
      ctl.abort();
      await loop;
    },
  };
}

// ---------------------------------------------------------------------------
// The caller's side
// ---------------------------------------------------------------------------

export interface ReaderOwnerRunOptions {
  onProgress?: (e: CliProgressEvent) => void;
  /**
   * Aborting sends {"op":"cancel"}: the window stops if it is not writing yet and still
   * answers (CANCELLED, or the real result). The connection stays open for that answer
   * (at most cancelGraceMs, then the promise rejects).
   */
  signal?: AbortSignal;
  /** Default OWNER_CANCEL_GRACE_MS. */
  cancelGraceMs?: number;
  /**
   * The userData's secret: the request goes with a nonce and the caller's proof, request.secrets
   * sealed (never in clear on the pipe), and the answer is accepted only after the owner's
   * proof. An answer without it rejects with OwnerProofError (an APP_RUNNING refusal sent
   * before any proof is passed on as is: nothing ran). Absent = no proofs (tests).
   */
  secret?: Uint8Array | null;
}

export interface ReaderOwnerClient {
  /**
   * `hello` on a connection of its own. null = nobody listens (or no answer within OWNER_HELLO_TIMEOUT_MS).
   * With opts.nonce the owner proves its userData (OwnerInfo.proof; check it with helloProven).
   */
  hello(role: OwnerRole, timeoutMs?: number, opts?: { nonce?: string }): Promise<OwnerInfo | null>;
  /**
   * `run` on a connection of its own: progress through onProgress, resolves with
   * the final answer. Aborting `signal` sends {"op":"cancel"} (see ReaderOwnerRunOptions).
   * Rejects when the connection ends without a final answer (the window went away),
   * and with OwnerProofError when opts.secret is given and the owner does not prove it.
   */
  run(req: OwnerRunRequest, opts?: ReaderOwnerRunOptions): Promise<OwnerRunReply>;
}

function parseOwnerInfo(v: unknown): OwnerInfo | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.type !== 'hello' || !isRole(o.role)) return null;
  return {
    role: o.role,
    pid: typeof o.pid === 'number' ? o.pid : 0,
    state: isOwnerState(o.state) ? o.state : 'idle',
    app: typeof o.app === 'string' ? o.app : '',
    version: typeof o.version === 'number' ? o.version : 0,
    proof: typeof o.proof === 'string' && PROOF_RE.test(o.proof) ? o.proof : null,
  };
}

/** The run request as it goes on the pipe with a secret: nonce, caller's proof, request.secrets sealed. */
function protectRun(req: OwnerRunRequest, secret: Uint8Array): { line: OwnerRunRequest; nonce: string } {
  const nonce = newOwnerNonce();
  const { secrets, ...request } = req.request;
  const out: OwnerRunRequest = { ...req, request: request as CliRequest, nonce, auth: callerProof(secret, nonce) };
  if (secrets !== undefined) out.sealed = sealSecrets(secret, nonce, secrets);
  return { line: out, nonce };
}

/** A client of the owner's pipe (each call opens its own connection). */
export function connectReaderOwner(pipeName: string = READER_OWNER_PIPE): ReaderOwnerClient {
  return {
    hello(role, timeoutMs = OWNER_HELLO_TIMEOUT_MS, helloOpts = {}) {
      return new Promise<OwnerInfo | null>((resolve) => {
        let settled = false;
        const sock = net.connect(pipeName);
        const done = (v: OwnerInfo | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          resolve(v);
        };
        const timer = setTimeout(() => done(null), timeoutMs);
        sock.on('error', () => done(null)); // ENOENT = nobody listens
        sock.on('close', () => done(null));
        sock.on('connect', () => {
          const nonce = helloOpts.nonce && NONCE_RE.test(helloOpts.nonce) ? helloOpts.nonce : undefined;
          sock.write(line({ op: 'hello', role, version: READER_OWNER_PROTOCOL_VERSION, ...(nonce ? { nonce } : {}) } satisfies OwnerHello));
        });
        sock.on(
          'data',
          lineReader(
            (text) => {
              try {
                done(parseOwnerInfo(JSON.parse(text)));
              } catch {
                done(null);
              }
            },
            () => done(null),
            () => 64 * 1024,
          ),
        );
      });
    },

    run(req, opts = {}) {
      const secret = opts.secret ?? null;
      const sent = secret ? protectRun(req, secret) : { line: req, nonce: null };
      /** With a secret: nothing is believed before the owner's proof. */
      let proven = secret === null;
      return new Promise<OwnerRunReply>((resolve, reject) => {
        let settled = false;
        let graceTimer: NodeJS.Timeout | null = null;
        const sock = net.connect(pipeName);
        const onAbort = () => {
          if (settled || sock.destroyed) return;
          sock.write(line({ op: 'cancel' } satisfies OwnerCancel));
          graceTimer = setTimeout(() => fail(new Error('the window did not answer after cancel')), opts.cancelGraceMs ?? OWNER_CANCEL_GRACE_MS);
        };
        const cleanup = () => {
          if (graceTimer) clearTimeout(graceTimer);
          opts.signal?.removeEventListener('abort', onAbort);
        };
        const ok = (reply: OwnerRunReply) => {
          if (settled) return;
          settled = true;
          cleanup();
          sock.destroy();
          resolve(reply);
        };
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          sock.destroy();
          reject(err);
        };
        sock.on('error', (err) => fail(err));
        sock.on('close', () => fail(new Error('the reader-owner connection ended without a result')));
        sock.on('connect', () => {
          sock.write(line(sent.line));
          if (opts.signal?.aborted) onAbort();
          else opts.signal?.addEventListener('abort', onAbort, { once: true });
        });
        sock.on(
          'data',
          lineReader(
            (text) => {
              let msg: OwnerMessage;
              try {
                msg = JSON.parse(text) as OwnerMessage;
              } catch {
                return;
              }
              if (!msg || typeof msg !== 'object') return;
              if (!proven) {
                if (msg.type === 'proof' && secret && sent.nonce && proofMatches(ownerProof(secret, 'run', sent.nonce), msg.proof)) {
                  proven = true;
                  return;
                }
                // Refusals an owner sends before it can prove anything (a command owns the
                // pipe, another app version, another userData): nothing ran, pass them on.
                if (msg.type === 'error' && msg.code === 'APP_RUNNING') {
                  ok(msg);
                  return;
                }
                fail(new OwnerProofError());
                return;
              }
              if (msg.type === 'progress') {
                try {
                  opts.onProgress?.(msg.event);
                } catch {
                  /* a progress sink never breaks the run */
                }
              } else if (msg.type === 'result' || msg.type === 'error') {
                ok(msg);
              }
            },
            () => fail(new Error('reader-owner answer too long')),
            () => 64 * 1024 * 1024,
          ),
        );
      });
    },
  };
}
