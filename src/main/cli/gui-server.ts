// The app's window runs a command's request (design-cli-delta 変更 C.3). Owner: cli-shell (担当 1).
//
// The window owns the reader-owner pipe while it runs; a command that finds it hands its
// request over (`run`). The window runs it with the SAME code as a command running alone
// (executeCliRequest + buildGuiContext over the window's own services: NFC service, keys,
// issue log, settings, issue engine), so planning and the safety checks are the same.
//
//  - One request at a time: a second one while one runs -> BUSY (gui-busy). While the
//    window's own batch issue runs -> BUSY (gui-issuing); while one of the window's own
//    writes (IPC writeTag / transmitApdu) runs -> BUSY (gui-ui-busy). The other way round,
//    ipc.ts refuses the window's writes and the start of a batch issue while a request runs
//    (`busy`; 2026-11-22 review: both wrote the same tag). Reads go through the service's
//    mutex one after the other.
//  - The request is validated again (the window never sees argv). A request with
//    --simulator never comes over the pipe (the command runs it alone): refused (USAGE).
//  - The caller cancels / disconnects -> the run's signal aborts: the command stops if it
//    has not started writing; a write in progress is finished (its result is dropped when
//    the caller is gone).
//  - The operator is told (ExternalOpEvent): a write request gets 'start' and 'end'; a
//    read-only request gets 'end' only. Never a secret, never the data (I4).
//  - The screens' documents (D15) are not touched; nothing is read again for them.
// No BrowserWindow / ipc.ts / files.ts here (tests/cli-import-graph.test.ts).
import type { ExternalOpEvent } from '@shared/api';
import type { CliCode, CliProgressEvent, CliReason, CliResult } from '@shared/cli';
import type { TagKind } from '@shared/tags';
import type { OwnerRunHandler, OwnerRunSession, ReaderOwnerHandle } from '../services/reader-owner';
import type {
  BuildGuiContext,
  CliRequest,
  CommandModule,
  CommandOutcome,
  ExecuteCliRequest,
  GuiContextServices,
  RenderResult,
  ValidateCliRequest,
} from './types';

export interface GuiServerDeps {
  validate: ValidateCliRequest;
  execute: ExecuteCliRequest;
  buildContext: BuildGuiContext;
  render: RenderResult;
  /** The command table entry (writes(req)). */
  commandFor(name: CliRequest['command']): Pick<CommandModule, 'writes'>;
}

export interface GuiServerOptions {
  owner: Pick<ReaderOwnerHandle, 'serveRuns' | 'setState'>;
  /** The window's services; built on the first request (a failure refuses that request). */
  services: () => GuiContextServices | Promise<GuiContextServices>;
  /** Push to the renderer (PUSH_CHANNELS.externalOp). */
  notify(e: ExternalOpEvent): void;
  /** The window's own batch issue is running. */
  isIssuing(): boolean;
  /** One of the window's own writes (IPC) is running (refused: BUSY gui-ui-busy). */
  isUiBusy?(): boolean;
  /** Diagnostic line (no secrets, no request contents). */
  log?(line: string): void;
  now?: () => number;
  /** Default: the real ones (contract names). Tests pass stand-ins. */
  deps?: GuiServerDeps;
}

export interface GuiServer {
  /** A request is running. */
  readonly busy: boolean;
  /**
   * Stop serving (the window is closing): new requests are refused; the one running is told
   * to stop (it does when it has not started writing; a write is finished) and awaited up to waitMs.
   */
  stop(waitMs?: number): Promise<void>;
}

async function realDeps(): Promise<GuiServerDeps> {
  const [{ validateCliRequest }, { executeCliRequest }, { buildGuiContext }, { renderResult }, { commandFor }] = await Promise.all([
    import('./request'),
    import('./execute'),
    import('./context'),
    import('./output'),
    import('./commands'),
  ]);
  return {
    validate: validateCliRequest,
    execute: executeCliRequest,
    buildContext: buildGuiContext,
    render: renderResult,
    commandFor: (name) => commandFor(name) as Pick<CommandModule, 'writes'>,
  };
}

/** Starts serving `run` on the window's pipe. */
export function startGuiServer(opts: GuiServerOptions): GuiServer {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  let running: Promise<void> | null = null;
  let stopped = false;
  /** The window is closing: a request that has not started writing stops (CANCELLED). */
  const closing = new AbortController();
  let services: Promise<GuiContextServices> | null = null;
  let deps: Promise<GuiServerDeps> | null = opts.deps ? Promise.resolve(opts.deps) : null;

  const servicesOnce = () => {
    services ??= Promise.resolve().then(opts.services);
    // A failed build is tried again on the next request.
    services.catch(() => {
      services = null;
    });
    return services;
  };
  const depsOnce = () => (deps ??= realDeps());

  const notify = (e: ExternalOpEvent) => {
    try {
      opts.notify(e);
    } catch {
      /* the window may be closing */
    }
  };

  const handle = async (session: OwnerRunSession): Promise<void> => {
    const lang = session.request.lang === 'en' ? 'en' : 'ja';
    const refuse = (code: CliCode, reason: CliReason | null) => session.refuse(code, reason);
    if (stopped) return refuse('BUSY', 'gui-busy');
    if (running) return refuse('BUSY', 'gui-busy');
    if (opts.isIssuing()) return refuse('BUSY', 'gui-issuing');
    if (opts.isUiBusy?.()) return refuse('BUSY', 'gui-ui-busy');

    let resolveRun!: () => void;
    running = new Promise<void>((r) => (resolveRun = r));
    const started = now();
    try {
      const d = await depsOnce();
      const svc = await servicesOnce();
      const appVersion = svc.app.version;
      const render = (outcome: CommandOutcome, command: CliRequest['command'] | null): CliResult =>
        d.render(outcome, { command, app: appVersion, lang, via: 'gui', elapsedMs: now() - started });

      const checked = d.validate(session.request.request);
      if (!checked.ok) {
        session.finish(render(checked.outcome, null));
        return;
      }
      const request = checked.request;
      if (request.common.simulator) {
        // The command runs --simulator alone; the window never touches its reader for it.
        session.finish(render({ code: 'USAGE', reason: 'conflict', detail: '--simulator is not run by the app window' }, request.command));
        return;
      }
      let writes = false;
      try {
        writes = d.commandFor(request.command).writes(request as never);
      } catch {
        writes = true; // unsure: tell the operator
      }

      let uid: string | null = null;
      let kind: TagKind | null = null;
      const progress = (e: CliProgressEvent) => {
        if (e.type === 'tag') {
          uid = e.uid;
          kind = e.kind;
        } else if (e.type === 'writing') {
          opts.owner.setState('writing');
        } else if (e.type === 'waiting') {
          opts.owner.setState('waiting');
        }
        session.progress(e);
      };

      if (writes) notify({ phase: 'start', command: request.command, writes: true });
      log(`[cli] run ${request.command} for another application`);
      let outcome: CommandOutcome;
      try {
        const signal = AbortSignal.any([session.signal, closing.signal]);
        const ctx = d.buildContext(svc, { request, lang, signal, progress });
        outcome = await d.execute(request, ctx);
      } catch (err) {
        // Not an OpError from the command: never echo the request (it may hold a password).
        outcome = { code: 'INTERNAL', detail: err instanceof Error ? err.name : 'error' };
      } finally {
        opts.owner.setState('idle');
      }
      const result = render(outcome, request.command);
      session.finish(result); // dropped when the caller is gone
      notify({
        phase: 'end',
        command: request.command,
        writes,
        uid: result.tag?.uid ?? uid,
        kind: result.tag?.kind ?? kind,
        ok: result.ok,
        code: result.error?.code ?? null,
        wrote: result.wrote ?? null,
      });
      log(`[cli] ${request.command} for another application: ${result.ok ? 'ok' : (result.error?.code ?? 'error')}`);
    } catch (err) {
      log(`[cli] a request could not run: ${err instanceof Error ? err.name : 'error'}`);
      refuse('INTERNAL', null);
    } finally {
      running = null;
      resolveRun();
    }
  };

  const handler: OwnerRunHandler = (session) => handle(session);
  opts.owner.serveRuns(handler);

  return {
    get busy() {
      return running !== null;
    },
    async stop(waitMs = 5000) {
      stopped = true;
      opts.owner.serveRuns(null);
      closing.abort();
      const r = running;
      if (r) await Promise.race([r, new Promise((res) => setTimeout(res, waitMs))]);
    },
  };
}

// ---------------------------------------------------------------------------
// Pushes to a renderer that may not be listening yet
// ---------------------------------------------------------------------------

/** The part of a window's webContents the relay uses. */
export interface PushTarget {
  /** false while the page loads (or before it started to load). */
  loaded(): boolean;
  /** Calls cb once the page finished loading (did-finish-load). */
  onceLoaded(cb: () => void): void;
  send(e: ExternalOpEvent): void;
}

export interface ExternalOpRelayOptions {
  /** The window, null while there is none. */
  target(): PushTarget | null;
  /** After the page loaded, the renderer subscribes on start (App's effect): wait this long. Default 1000 ms. */
  settleMs?: number;
  /** How often to look for a window while events wait. Default 250 ms. */
  pollMs?: number;
  /** Events older than this are dropped. Default 60 s. */
  maxAgeMs?: number;
  now?: () => number;
}

/**
 * externalOp pushes that reach the renderer even when the request started before the window
 * (2026-11-22 review: a request handed over at start-up began before the window existed, its
 * 'start' was dropped and the operator never saw "another application is writing").
 * Events wait until the page has loaded (+ settleMs); a 'start' whose 'end' came meanwhile is dropped.
 */
export function createExternalOpRelay(opts: ExternalOpRelayOptions): { push(e: ExternalOpEvent): void; dispose(): void } {
  const settleMs = opts.settleMs ?? 1000;
  const pollMs = opts.pollMs ?? 250;
  const maxAgeMs = opts.maxAgeMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const queue: { e: ExternalOpEvent; at: number }[] = [];
  let watching: PushTarget | null = null;
  let readyAt: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let disposed = false;

  const deliverable = (t: PushTarget | null): t is PushTarget => {
    if (!t) return false;
    if (t !== watching) {
      watching = t;
      readyAt = null;
      if (t.loaded()) readyAt = now() - settleMs; // loaded before we looked: the renderer listens
      else t.onceLoaded(() => {
        if (watching === t) readyAt = now();
      });
    }
    return readyAt !== null && now() - readyAt >= settleMs && t.loaded();
  };
  const flush = () => {
    timer = null;
    if (disposed) return;
    while (queue.length > 0 && now() - queue[0].at > maxAgeMs) queue.shift();
    if (queue.length === 0) return;
    const t = opts.target();
    if (deliverable(t)) {
      for (const q of queue.splice(0)) {
        try {
          t.send(q.e);
        } catch {
          /* the window is closing */
        }
      }
      return;
    }
    timer = setTimeout(flush, pollMs);
  };
  return {
    push(e) {
      if (disposed) return;
      if (e.phase === 'end') {
        // The operation is over: its 'start' ("keep the tag placed") is no longer true.
        const i = queue.findIndex((q) => q.e.phase === 'start' && q.e.command === e.command);
        if (i >= 0) queue.splice(i, 1);
      }
      queue.push({ e, at: now() });
      if (!timer) flush();
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      queue.length = 0;
    },
  };
}
