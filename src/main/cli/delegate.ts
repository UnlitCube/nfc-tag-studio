// The command's side of the reader-owner pipe (design-cli-delta 変更 C.2). Owner: cli-shell (担当 1).
//
//  1. Who owns the reader?  decideOwner(): the window answers hello -> hand the request to it
//     (via 'gui'); another command -> --lock-wait, then APP_RUNNING cli-running; nobody -> take
//     the pipe and run here (via 'local'). Taking can lose a race (someone listened first):
//     ask again, at most 3 times.
//  2. Running here and the window starts (its hello reaches our pipe): watchForGui() steps
//     back when nothing has been sent to the tag yet (the local run is aborted, then handed
//     to the window = via 'gui-handover'); while writing it waits for the write to end.
//  3. runOnGui(): one `run` on its own connection. Ctrl+C / --timeout before the window
//     said "writing" sends {"op":"cancel"} (the window answers CANCELLED); after "writing"
//     nothing is sent and the real result is awaited.
// A window is used only when it proves this command's userData (userData/owner-secret,
// reader-owner.ts): otherwise APP_RUNNING gui-other-data, and nothing runs here either.
// No Electron import (unit-tested with real pipes).
import { exitCodeOf, exitMeaning, type CliProgressEvent, type CliResult } from '@shared/cli';
import type { LanguageSetting } from '@shared/types';
import {
  READER_OWNER_PROTOCOL_VERSION,
  OwnerProofError,
  helloProven,
  newOwnerNonce,
  type AcquireReaderOwnerResult,
  type OwnerInfo,
  type OwnerState,
  type ReaderOwnerClient,
  type ReaderOwnerHandle,
} from '../services/reader-owner';
import type { CliRequest, CommandOutcome } from './types';

/** How long the window gets to take the pipe after a command stepped back for it (変更 C.2 4). */
export const HANDOVER_WAIT_MS = 15_000;
export const HANDOVER_RETRY_MS = 200;
/** Taking the pipe can lose a race; ask who owns it again at most this many times. */
export const OWNER_ATTEMPTS = 3;

export type OwnerDecision =
  | { kind: 'gui'; holder: OwnerInfo }
  | { kind: 'local'; handle: ReaderOwnerHandle }
  /**
   * cli-running: another command owns the reader. gui-other-data: a window owns it but did not
   * prove this userData (another --user-data-dir, npm run cli, another user, 2026-11-22 review):
   * the request is not handed to it, and not run here either (both would use the reader).
   */
  | { kind: 'refused'; reason: 'cli-running' | 'gui-other-data' | 'unknown'; holder: OwnerInfo | null }
  /** Ctrl+C / --timeout while waiting (--lock-wait). */
  | { kind: 'cancelled' };

export interface DecideOwnerDeps {
  client: ReaderOwnerClient;
  /** acquireReaderOwner({ role: 'cli', waitMs, signal, secret }) bound to the pipe. */
  acquire(waitMs: number, signal?: AbortSignal): Promise<AcquireReaderOwnerResult>;
}

export interface DecideOwnerOptions {
  lockWaitMs: number;
  attempts?: number;
  /** This userData's secret (loadOwnerSecret); null = cannot check a window (refused: gui-other-data). */
  secret: Uint8Array | null;
  /** Ctrl+C / --timeout: stops --lock-wait (kind 'cancelled'). */
  signal?: AbortSignal;
}

/** 1. above. A window is trusted only when its hello proves this userData. */
export async function decideOwner(deps: DecideOwnerDeps, opts: DecideOwnerOptions): Promise<OwnerDecision> {
  const attempts = Math.max(1, opts.attempts ?? OWNER_ATTEMPTS);
  const lockDeadline = Date.now() + Math.max(0, opts.lockWaitMs);
  let last: OwnerInfo | null = null;
  for (let i = 0; i < attempts; i++) {
    if (opts.signal?.aborted) return { kind: 'cancelled' };
    const nonce = newOwnerNonce();
    const holder = await deps.client.hello('cli', undefined, { nonce });
    if (opts.signal?.aborted) return { kind: 'cancelled' };
    if (holder) last = holder;
    if (holder?.role === 'gui') {
      return helloProven(opts.secret, nonce, holder) ? { kind: 'gui', holder } : { kind: 'refused', reason: 'gui-other-data', holder };
    }
    if (holder?.role === 'cli') {
      const left = lockDeadline - Date.now();
      if (opts.lockWaitMs <= 0 || left <= 0) return { kind: 'refused', reason: 'cli-running', holder };
      const r = await deps.acquire(left, opts.signal);
      if (r.acquired) return { kind: 'local', handle: r.handle };
      if (r.cancelled || opts.signal?.aborted) return { kind: 'cancelled' };
      // A window took it meanwhile: ask again (its hello must prove this userData).
      if (r.holder?.role === 'gui') continue;
      return { kind: 'refused', reason: 'cli-running', holder: r.holder ?? holder };
    }
    const r = await deps.acquire(0, opts.signal);
    if (r.acquired) return { kind: 'local', handle: r.handle };
    if (r.cancelled || opts.signal?.aborted) return { kind: 'cancelled' };
    if (r.holder) last = r.holder;
    // Someone listened between our hello and our listen: ask again.
  }
  return { kind: 'refused', reason: last?.role === 'cli' ? 'cli-running' : last?.role === 'gui' ? 'gui-other-data' : 'unknown', holder: last };
}

// ---------------------------------------------------------------------------
// 2. Stepping back when the window starts
// ---------------------------------------------------------------------------

export interface HandoverWatch {
  /** The handle to give the command (its setState is watched). */
  readonly owner: ReaderOwnerHandle;
  /** A window said hello while this command owned the pipe. */
  readonly requested: boolean;
  /** The first unit was (about to be) sent: never hand over from here on. */
  readonly writeStarted: boolean;
  /** Feed every progress event of the local run. */
  noteProgress(e: CliProgressEvent): void;
  dispose(): void;
}

/**
 * Watches the pipe this command owns. A window's hello calls `stepBack` once, unless a
 * write has started (then the command finishes and the window waits for the pipe).
 */
export function watchForGui(handle: ReaderOwnerHandle, stepBack: () => void): HandoverWatch {
  let requested = false;
  let writeStarted = false;
  let steppedBack = false;
  const setState = (s: OwnerState) => {
    if (s === 'writing') writeStarted = true;
    handle.setState(s);
  };
  const off = handle.onGuiHello(() => {
    requested = true;
    if (!writeStarted && !steppedBack) {
      steppedBack = true;
      stepBack();
    }
  });
  const owner: ReaderOwnerHandle = {
    role: handle.role,
    pipeName: handle.pipeName,
    setState,
    onGuiHello: (cb) => handle.onGuiHello(cb),
    serveRuns: () => undefined, // a command never serves runs
    release: () => handle.release(),
  };
  return {
    owner,
    get requested() {
      return requested;
    },
    get writeStarted() {
      return writeStarted;
    },
    noteProgress(e) {
      if (e.type === 'writing') setState('writing');
      else if (e.type === 'waiting') {
        if (!writeStarted) setState('waiting');
      } else if (e.type === 'done') setState('idle');
    },
    dispose: off,
  };
}

/**
 * Hand the request to the window after the local run? Only when the window asked, nothing
 * was sent to the tag, and the local outcome is not a success (it was stopped for the window,
 * or failed before writing: running it again in the window is safe).
 */
export function shouldHandOver(watch: Pick<HandoverWatch, 'requested' | 'writeStarted'>, outcome: Pick<CommandOutcome, 'code'>): boolean {
  if (!watch.requested || watch.writeStarted || outcome.code === null) return false;
  return exitMeaning(exitCodeOf(outcome.code)) === 'not-written';
}

/** How waitForGuiOwner ended. */
export type GuiOwnerWait = 'gui' | 'gui-other-data' | 'timeout' | 'cancelled';

/**
 * After stepping back: wait until the window owns the pipe (it retries every 200 ms). A window
 * that does not prove this userData ends the wait ('gui-other-data': it is never handed the request).
 */
export async function waitForGuiOwner(
  client: ReaderOwnerClient,
  opts: { timeoutMs?: number; retryMs?: number; signal?: AbortSignal; secret: Uint8Array | null },
): Promise<GuiOwnerWait> {
  const deadline = Date.now() + (opts.timeoutMs ?? HANDOVER_WAIT_MS);
  for (;;) {
    if (opts.signal?.aborted) return 'cancelled';
    const nonce = newOwnerNonce();
    const info = await client.hello('cli', undefined, { nonce });
    if (info?.role === 'gui') return helloProven(opts.secret, nonce, info) ? 'gui' : 'gui-other-data';
    if (opts.signal?.aborted) return 'cancelled';
    if (Date.now() >= deadline) return 'timeout';
    await new Promise<void>((res) => {
      const timer = setTimeout(done, Math.min(opts.retryMs ?? HANDOVER_RETRY_MS, Math.max(0, deadline - Date.now())));
      function done() {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', done);
        res();
      }
      opts.signal?.addEventListener('abort', done, { once: true });
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Running the request in the window
// ---------------------------------------------------------------------------

export type GuiRunAnswer = { result: CliResult } | { outcome: CommandOutcome };

export interface RunOnGuiOptions {
  lang: LanguageSetting;
  /** Ctrl+C / --timeout of the command. */
  signal: AbortSignal;
  onProgress(e: CliProgressEvent): void;
  /** This userData's secret: the window must prove it; request.secrets go sealed. */
  secret: Uint8Array | null;
  /** Tests. */
  cancelGraceMs?: number;
}

export async function runOnGui(client: ReaderOwnerClient, request: CliRequest, opts: RunOnGuiOptions): Promise<GuiRunAnswer> {
  let writing = false;
  const cancel = new AbortController();
  const onAbort = () => {
    // After "writing" the window finishes anyway: wait for the real result, send nothing.
    if (!writing) cancel.abort();
  };
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const reply = await client.run(
      { op: 'run', version: READER_OWNER_PROTOCOL_VERSION, request, lang: opts.lang },
      {
        signal: cancel.signal,
        cancelGraceMs: opts.cancelGraceMs,
        secret: opts.secret,
        onProgress: (e) => {
          if (e.type === 'writing') writing = true;
          opts.onProgress(e);
        },
      },
    );
    if (reply.type === 'result') return { result: reply.result };
    return { outcome: { code: reply.code, reason: reply.reason } };
  } catch (err) {
    // The owner did not prove this userData: nothing it said is believed and no password
    // went out in clear (sealed). Nothing was run for this command.
    if (err instanceof OwnerProofError) return { outcome: { code: 'APP_RUNNING', reason: 'gui-other-data' } };
    // The window went away without answering. Before "writing" nothing reached the tag.
    return writing
      ? { outcome: { code: 'WRITE_UNKNOWN', detail: 'the app window closed the connection while writing' } }
      : { outcome: { code: 'INTERNAL', detail: 'the app window closed the connection before writing' } };
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
  }
}
