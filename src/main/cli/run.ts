// The command's entry (design-cli §1.4, design-cli-delta 変更 C.2). Owner: cli-shell (担当 1).
// index.ts calls isCliInvocation first, then runCli instead of starting the window:
// no requestSingleInstanceLock, no window, no IPC, no startServices on this path.
//
// Order (each step's reason in design-cli §1.4):
//  1. console.log / info / debug -> stderr (only with --diagnostics): stdout is the result only.
//  2. Before ready (synchronously, before the first await): no GPU, no shader disk cache,
//     Chromium's session data in %TEMP%\nfcts-cli-<pid> (kept apart from the window's).
//     `Local State` stays in userData (safeStorage's key is there).
//  3. Parse argv and --request (USAGE = 2; --result-file is written when the line names it).
//     The portable exe is refused (USAGE, portable) - only when this process IS the one the
//     portable launcher unpacked (its PORTABLE_EXECUTABLE_* variables reach every child).
//  4. A command that uses the reader (not --simulator, PC/SC enabled) asks the reader-owner
//     pipe who owns the reader: the window -> the window runs it (via 'gui') when it proves
//     this userData (userData/owner-secret), else APP_RUNNING gui-other-data; another command
//     -> --lock-wait (Ctrl+C / --timeout stop it: 130), then APP_RUNNING (3); nobody -> this
//     process takes the pipe.
//  5. await app.whenReady() (always: safeStorage is unavailable before it, M4), build the
//     context, run. --timeout / Ctrl+C stop before writing only.
//     The window starts meanwhile (its hello): stop if nothing was written yet, release the
//     reader and the pipe, hand the request to the window (via 'gui-handover').
//  6. Dispose the NFC service (at most 5 s), release the pipe, then print the result and
//     app.exit(code) in stdout's write callback (M1).
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import {
  CLI_RESULT_FORMAT,
  CLI_RESULT_VERSION,
  cliMessage,
  exitCodeOf,
  type CliCommandName,
  type CliProgressEvent,
  type CliResult,
  type CliVia,
} from '@shared/cli';
import type { LanguageSetting } from '@shared/types';
import { pcscEnabled } from '../services/policy';
import {
  READER_OWNER_PROTOCOL_VERSION,
  acquireReaderOwner,
  connectReaderOwner,
  loadOwnerSecret,
  type AcquireReaderOwnerResult,
  type ReaderOwnerClient,
  type ReaderOwnerHandle,
} from '../services/reader-owner';
import { OpError } from '../errors';
import type { SecureStringCodec } from '../services/refused-passwords';
import { parseArgv } from './argv';
import { buildCliRequest } from './request';
import { buildLocalContext } from './context';
import { executeCliRequest } from './execute';
import { formatResult, outcomeOfError, renderResult } from './output';
import { commandFor } from './commands';
import { decideOwner, runOnGui, shouldHandOver, waitForGuiOwner, watchForGui, type GuiRunAnswer } from './delegate';
import {
  StdinNotUtf8Error,
  asciiJson,
  createProcessIo,
  createProgressSink,
  finishAndExit,
  routeConsoleToStderr,
  waitForWriteText,
  writeResultFile,
} from './io';
import type {
  BuildCliRequest,
  BuildLocalContext,
  CliIo,
  CliRequest,
  CommandModule,
  CommandOutcome,
  ExecuteCliRequest,
  FormatResult,
  IsCliInvocation,
  LocalCliContext,
  ParseArgv,
  RenderMeta,
  RenderResult,
  RunCli,
} from './types';

/** --cli before any `--` (a `--cli` after `--` is a command's argument, not ours). */
export const isCliInvocation: IsCliInvocation = (argv) => {
  const cli = argv.indexOf('--cli');
  if (cli < 0) return false;
  const sep = argv.indexOf('--');
  return sep < 0 || cli < sep;
};

/** nfc.dispose() is awaited at most this long (design-cli §1.4 10). */
export const DISPOSE_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// What the command needs from the process (Electron in runCli, stand-ins in tests)
// ---------------------------------------------------------------------------

export interface CliRuntimeFns {
  parseArgv: ParseArgv;
  buildCliRequest: BuildCliRequest;
  buildLocalContext: BuildLocalContext;
  executeCliRequest: ExecuteCliRequest;
  renderResult: RenderResult;
  formatResult: FormatResult;
  commandFor(name: CliCommandName): Pick<CommandModule, 'needsReader' | 'writes'>;
}

export interface CliRuntime {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  isPackaged: boolean;
  /** process.defaultApp: started as `electron.exe <dir>` (development). */
  defaultApp: boolean;
  appVersion: string;
  cwd: string;
  io: CliIo;
  exit(code: number): void;
  /** Synchronously, before ready. Returns the clean-up to run before exiting. */
  prepareChromium(): () => void;
  whenReady(): Promise<void>;
  userDataDir(): string;
  /** settings.json's language (read only), 'ja' when there is none. */
  settingsLanguage(): LanguageSetting;
  /** safeStorage after ready (null = unavailable). */
  secure(): SecureStringCodec | null;
  readFile(path: string): Uint8Array;
  /** Ctrl+C / Ctrl+Break. Returns unsubscribe. */
  onInterrupt(cb: () => void): () => void;
  /** An exception nobody caught (Electron would show a dialog in main). Returns unsubscribe. */
  onFatal(cb: (err: unknown) => void): () => void;
  pipe: {
    client: ReaderOwnerClient;
    /** acquireReaderOwner({ role: 'cli', waitMs, signal }) */
    acquire(waitMs: number, signal?: AbortSignal): Promise<AcquireReaderOwnerResult>;
  };
  /**
   * The secret of this userData (loadOwnerSecret), asked only before using the pipe: a window
   * is trusted only when it proves it. Absent / throwing = no secret (a window is then refused).
   */
  ownerSecret?(): Promise<Uint8Array>;
  /** process.execPath / os.tmpdir(): tell the portable exe from a zip exe it started (absent = not portable). */
  execPath?: string;
  tempDir?: string;
  fns: CliRuntimeFns;
  now(): number;
}

// ---------------------------------------------------------------------------
// Sentences of this file (ja / en, the screens' wording rules)
// ---------------------------------------------------------------------------

function portableText(lang: LanguageSetting): string {
  return lang === 'ja'
    ? 'ポータブル版（…-portable.exe）からはコマンドを使えません。zip 版を展開したフォルダーの「NFC Tag Studio.exe」か nfcts.cmd を使ってください。'
    : 'The command cannot run from the portable exe (…-portable.exe). Use "NFC Tag Studio.exe" or nfcts.cmd in the folder of the zip version.';
}

function resultFileFailedText(lang: LanguageSetting): string {
  return lang === 'ja'
    ? '--result-file のファイルに結果を書けませんでした（標準出力には出しています）。'
    : 'The result could not be written to the --result-file file (it is on stdout).';
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * Started by electron-builder's portable launcher? It unpacks the app to %TEMP%\nsXXXX.tmp\app,
 * sets PORTABLE_EXECUTABLE_* and starts it there - and every process started from there inherits
 * the variables (2026-11-22 review: a portable business app calling the zip exe was refused).
 * So the variable alone says nothing: this exe must also run from the unpacked folder
 * (…\ns….tmp\app\) or from the temp folder.
 */
export function isPortableLaunch(env: Record<string, string | undefined>, execPath: string | undefined, tempDir: string | undefined): boolean {
  if (!env.PORTABLE_EXECUTABLE_FILE || !execPath) return false;
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const exe = norm(execPath);
  if (/\\ns[^\\]*\.tmp\\app\\[^\\]+$/.test(exe)) return true;
  if (tempDir) {
    const t = norm(tempDir);
    if (t !== '' && exe.startsWith(`${t}\\`)) return true;
  }
  return false;
}

/**
 * --result-file of a command line that did not parse (USAGE): its value after `--`, absolute.
 * A file named there gets the USAGE result too (2026-11-22 review: the previous run's
 * { ok: true } stayed for a caller that only reads the file).
 */
export function resultFileOfArgv(argv: readonly string[], cwd: string): string | null {
  const cli = argv.indexOf('--cli');
  const sep = cli >= 0 ? argv.indexOf('--', cli + 1) : -1;
  if (sep < 0) return null;
  let found: string | null = null;
  for (let i = sep + 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    const lower = a.toLowerCase();
    if (lower.startsWith('--result-file=')) found = a.slice('--result-file='.length);
    else if (lower === '--result-file' && i + 1 < argv.length && !argv[i + 1].startsWith('--')) found = argv[++i];
  }
  return found !== null && found.trim() !== '' ? resolvePath(cwd, found) : null;
}

// ---------------------------------------------------------------------------
// Result helpers (used when output.ts cannot: a result is always printed)
// ---------------------------------------------------------------------------

/** The CliResult of an outcome without output.ts (its stand-in when it throws). */
export function fallbackResult(outcome: CommandOutcome, meta: RenderMeta): CliResult {
  const code = outcome.code;
  const result: CliResult = {
    format: CLI_RESULT_FORMAT,
    version: CLI_RESULT_VERSION,
    app: meta.app,
    ok: code === null,
    command: meta.command,
    exitCode: exitCodeOf(code),
    error:
      code === null
        ? null
        : {
            code,
            cause: outcome.cause ?? null,
            reason: outcome.reason ?? null,
            message: outcome.message ?? cliMessage(code, meta.lang),
            detail: outcome.detail ?? null,
          },
    via: meta.via,
    reader: outcome.reader ?? null,
    tag: outcome.tag ?? null,
    result: outcome.result ?? null,
    warnings: outcome.warnings ?? [],
    elapsedMs: meta.elapsedMs,
  };
  if (outcome.wrote !== undefined) {
    result.wrote = outcome.wrote;
    result.write = outcome.write ?? null;
  }
  return result;
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** runCli with its process dependencies passed in (tests). Never throws; always ends with rt.exit(code). */
export async function runCliWith(rt: CliRuntime): Promise<void> {
  const t0 = rt.now();
  const io = rt.io;
  const fns = rt.fns;
  let diagnostics = false;
  const restoreConsole = routeConsoleToStderr(io, () => diagnostics);
  // Synchronously, before anything awaits: these must happen before ready.
  let cleanupChromium: () => void = () => undefined;
  try {
    cleanupChromium = rt.prepareChromium();
  } catch {
    /* already ready (tests) */
  }

  let lang: LanguageSetting = 'ja';
  let command: CliCommandName | null = null;
  let output: 'json' | 'text' = 'json';
  let utf8 = false;
  let quiet = false;
  let ndjson = false;
  let resultFile: string | null = null;
  let progressSink: ((e: CliProgressEvent) => void) | null = null;
  const disposers: (() => void)[] = [];
  let emitted = false;

  const render = (outcome: CommandOutcome, via: CliVia): CliResult => {
    const meta: RenderMeta = { command, app: rt.appVersion, lang, via, elapsedMs: rt.now() - t0 };
    try {
      return fns.renderResult(outcome, meta);
    } catch {
      return fallbackResult(outcome, meta);
    }
  };
  const format = (result: CliResult, as: 'json' | 'text'): string => {
    try {
      return fns.formatResult(result, { output: as, utf8, lang });
    } catch {
      return `${utf8 ? JSON.stringify(result) : asciiJson(result)}\n`;
    }
  };

  const emit = async (result: CliResult): Promise<void> => {
    if (emitted) return;
    emitted = true;
    for (const d of disposers.splice(0)) {
      try {
        d();
      } catch {
        /* clean-up never stops the result */
      }
    }
    progressSink?.({ type: 'done', ok: result.ok, exitCode: result.exitCode });
    if (!result.ok && result.error && output === 'json' && !quiet && !ndjson) io.writeStderr(`${result.error.message}\n`);
    if (resultFile) {
      try {
        await writeResultFile(resultFile, format(result, 'json'));
      } catch {
        io.writeStderr(`${resultFileFailedText(lang)}\n`);
      }
    }
    try {
      cleanupChromium();
    } catch {
      /* best effort */
    }
    restoreConsole();
    await finishAndExit(io, format(result, output), result.exitCode, (code) => rt.exit(code));
  };

  disposers.push(
    rt.onFatal((err) => {
      void emit(render({ code: 'INTERNAL', detail: `uncaught ${errName(err)}` }, 'local'));
    }),
  );

  try {
    // --- 3. the command line ------------------------------------------------
    try {
      lang = rt.settingsLanguage();
    } catch {
      lang = 'ja';
    }
    const parsed = fns.parseArgv(rt.argv, { isPackaged: rt.isPackaged, defaultApp: rt.defaultApp });
    if (!parsed.ok) {
      resultFile = resultFileOfArgv(rt.argv, rt.cwd);
      return await emit(render(parsed.outcome, 'local'));
    }
    command = parsed.args.command;
    // stdin that is not UTF-8 is refused whichever option read it (--request - / --records -).
    let stdinNotUtf8 = false;
    const readStdin = (): string => {
      try {
        return io.readStdin();
      } catch (e) {
        if (e instanceof StdinNotUtf8Error) stdinNotUtf8 = true;
        throw e;
      }
    };
    let built: ReturnType<CliRuntimeFns['buildCliRequest']> | null = null;
    try {
      built = fns.buildCliRequest(parsed.args, { readStdin, readFile: (p) => rt.readFile(p), cwd: rt.cwd });
    } catch (e) {
      if (!stdinNotUtf8) throw e;
    }
    if (stdinNotUtf8 || !built) {
      resultFile = resultFileOfArgv(rt.argv, rt.cwd);
      return await emit(render({ code: 'USAGE', reason: 'not-utf8', detail: 'stdin: not UTF-8' }, 'local'));
    }
    if (!built.ok) {
      resultFile = resultFileOfArgv(rt.argv, rt.cwd);
      return await emit(render(built.outcome, 'local'));
    }
    const request: CliRequest = built.request;
    const common = request.common;
    command = request.command;
    output = common.output;
    utf8 = common.utf8;
    quiet = common.quiet;
    ndjson = common.progress === 'ndjson';
    resultFile = common.resultFile;
    diagnostics = common.diagnostics;
    if (common.language) lang = common.language;

    if (isPortableLaunch(rt.env, rt.execPath, rt.tempDir) && command !== 'help' && command !== 'version') {
      return await emit(render({ code: 'USAGE', reason: 'portable', message: portableText(lang) }, 'local'));
    }

    // --- stop: --timeout and Ctrl+C (before writing only) ------------------------
    const user = new AbortController();
    let abortReason: 'timeout' | 'interrupted' | null = null;
    let writing = false;
    const abortWith = (why: 'timeout' | 'interrupted') => {
      if (user.signal.aborted) {
        if (writing) io.writeStderr(`${waitForWriteText(lang)}\n`);
        return;
      }
      abortReason = why;
      if (writing) io.writeStderr(`${waitForWriteText(lang)}\n`);
      user.abort();
    };
    // --timeout is the deadline of the whole command, --lock-wait included (a default that left
    // it out cut a long --lock-wait short, 2026-11-22 review).
    const timeoutSec = common.timeoutSec ?? common.waitSec + 30 + common.lockWaitSec;
    const timer = setTimeout(() => abortWith('timeout'), Math.max(0, timeoutSec) * 1000);
    disposers.push(() => clearTimeout(timer));
    disposers.push(rt.onInterrupt(() => abortWith('interrupted')));

    const sink = createProgressSink({ io, ndjson, quiet, utf8, lang: () => lang });
    progressSink = sink;
    /** Progress from the command or the window ('done' is ours, sent once at the end). */
    const progress = (e: CliProgressEvent) => {
      if (e.type === 'writing') writing = true;
      if (e.type !== 'done') sink(e);
    };
    const withAbortReason = (outcome: CommandOutcome): CommandOutcome =>
      outcome.code === 'CANCELLED' && !outcome.reason && abortReason ? { ...outcome, reason: abortReason } : outcome;
    const fromAnswer = (answer: GuiRunAnswer, via: CliVia): CliResult => {
      if ('outcome' in answer) return render(withAbortReason(answer.outcome), via);
      const r = answer.result;
      const error = r.error && r.error.code === 'CANCELLED' && !r.error.reason && abortReason ? { ...r.error, reason: abortReason } : r.error;
      return { ...r, error, via, elapsedMs: rt.now() - t0 };
    };

    // --- 4. who owns the reader -----------------------------------------------
    const mod = fns.commandFor(request.command);
    const needsReader = mod.needsReader(request as never);
    const pcsc = needsReader && !common.simulator && pcscEnabled(rt.env, rt.isPackaged);
    let handle: ReaderOwnerHandle | null = null;
    let secret: Uint8Array | null = null;
    if (pcsc) {
      try {
        secret = rt.ownerSecret ? await rt.ownerSecret() : null;
      } catch (err) {
        // Without it no window can be trusted (refused below if one owns the reader).
        if (diagnostics) io.writeStderr(`owner-secret unavailable: ${errName(err)}\n`);
        secret = null;
      }
      const decision = await decideOwner(rt.pipe, { lockWaitMs: common.lockWaitSec * 1000, secret, signal: user.signal });
      if (decision.kind === 'cancelled') return await emit(render(withAbortReason({ code: 'CANCELLED' }), 'local'));
      if (decision.kind === 'refused') return await emit(render({ code: 'APP_RUNNING', reason: decision.reason }, 'local'));
      if (decision.kind === 'gui') {
        const answer = await runOnGui(rt.pipe.client, request, { lang, signal: user.signal, onProgress: progress, secret });
        return await emit(fromAnswer(answer, 'gui'));
      }
      handle = decision.handle;
    }

    // --- 5. run here ------------------------------------------------------------
    const stepBack = new AbortController();
    const watch = handle ? watchForGui(handle, () => stepBack.abort()) : null;
    const localSignal = AbortSignal.any([user.signal, stepBack.signal]);
    let outcome: CommandOutcome;
    let ctx: LocalCliContext | null = null;
    try {
      await rt.whenReady();
      ctx = await fns.buildLocalContext({
        request,
        io,
        userDataDir: rt.userDataDir(),
        userDataIsDefault: parsed.args.userDataDir === null,
        owner: watch?.owner ?? null,
        signal: localSignal,
        app: { version: rt.appVersion, isPackaged: rt.isPackaged },
        pcsc,
        secure: rt.secure(),
        progress: (e) => {
          watch?.noteProgress(e);
          progress(e);
        },
        log: (l) => {
          if (diagnostics) io.writeStderr(`${l}\n`);
        },
      });
      outcome = localSignal.aborted ? { code: 'CANCELLED' } : await fns.executeCliRequest(request, ctx);
    } catch (err) {
      // An OpError keeps its code and detail (e.g. a --sim-state that cannot be read: FILE_ERROR,
      // 5; another kind's: INVALID_INPUT, 2); anything else is INTERNAL with its name only.
      outcome = err instanceof OpError ? outcomeOfError(err, localSignal) : { code: 'INTERNAL', detail: errName(err) };
    } finally {
      if (ctx) {
        const c = ctx;
        await Promise.race([c.dispose().catch(() => undefined), new Promise((res) => setTimeout(res, DISPOSE_TIMEOUT_MS))]);
      }
    }

    // --- the window started meanwhile: hand the request over -------------------------
    if (watch && handle && shouldHandOver(watch, outcome) && !user.signal.aborted) {
      watch.dispose();
      await handle.release().catch(() => undefined);
      const waited = await waitForGuiOwner(rt.pipe.client, { signal: user.signal, secret });
      if (waited === 'cancelled') return await emit(render(withAbortReason({ code: 'CANCELLED' }), 'local'));
      if (waited === 'gui-other-data') return await emit(render({ code: 'APP_RUNNING', reason: 'gui-other-data' }, 'local'));
      if (waited === 'timeout') return await emit(render({ code: 'APP_RUNNING', reason: 'gui-started' }, 'local'));
      const answer = await runOnGui(rt.pipe.client, request, { lang, signal: user.signal, onProgress: progress, secret });
      return await emit(fromAnswer(answer, 'gui-handover'));
    }
    watch?.dispose();
    if (handle) await handle.release().catch(() => undefined);
    return await emit(render(withAbortReason(outcome), 'local'));
  } catch (err) {
    return await emit(render({ code: 'INTERNAL', detail: errName(err) }, 'local'));
  }
}

// ---------------------------------------------------------------------------
// Electron
// ---------------------------------------------------------------------------

const SESSION_DIR_RE = /^nfcts-cli-(\d+)$/;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** %TEMP%\nfcts-cli-<pid> of commands that are gone (best effort; a killed command leaves its folder). */
function sweepStaleSessionDirs(tmp: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(tmp);
  } catch {
    return;
  }
  for (const name of names) {
    const m = SESSION_DIR_RE.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isAlive(pid)) continue;
    try {
      fs.rmSync(join(tmp, name), { recursive: true, force: true });
    } catch {
      /* in use or gone */
    }
  }
}

/** The long form of a path (an 8.3 %TEMP% would never match the exe's path), as given when that fails. */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

function readSettingsLanguage(userData: string): LanguageSetting {
  try {
    const raw = JSON.parse(fs.readFileSync(join(userData, 'settings.json'), 'utf8')) as { language?: unknown };
    return raw.language === 'en' ? 'en' : 'ja';
  } catch {
    return 'ja';
  }
}

function electronRuntime(): CliRuntime {
  const client = connectReaderOwner();
  return {
    argv: process.argv,
    env: process.env,
    isPackaged: app.isPackaged,
    defaultApp: Boolean(process.defaultApp),
    appVersion: app.getVersion(),
    cwd: process.cwd(),
    io: createProcessIo(),
    exit: (code) => app.exit(code),
    prepareChromium() {
      const tmp = os.tmpdir();
      const dir = join(tmp, `nfcts-cli-${process.pid}`);
      app.disableHardwareAcceleration();
      app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
      try {
        // setPath throws for a folder that does not exist (Electron docs).
        fs.mkdirSync(dir, { recursive: true });
        app.setPath('sessionData', dir);
      } catch {
        /* Chromium keeps its default session folder: only the separation is lost */
      }
      sweepStaleSessionDirs(tmp);
      return () => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* Chromium may still hold a file: the next command sweeps it */
        }
      };
    },
    whenReady: () => app.whenReady().then(() => undefined),
    userDataDir: () => app.getPath('userData'),
    settingsLanguage: () => readSettingsLanguage(app.getPath('userData')),
    secure: () => safeStorage ?? null,
    readFile: (p) => new Uint8Array(fs.readFileSync(p)),
    onInterrupt(cb) {
      const h = () => cb();
      process.on('SIGINT', h);
      process.on('SIGBREAK', h);
      return () => {
        process.off('SIGINT', h);
        process.off('SIGBREAK', h);
      };
    },
    onFatal(cb) {
      const h = (err: unknown) => cb(err);
      process.on('uncaughtException', h);
      process.on('unhandledRejection', h);
      return () => {
        process.off('uncaughtException', h);
        process.off('unhandledRejection', h);
      };
    },
    pipe: {
      client,
      acquire: (waitMs, signal) => acquireReaderOwner({ role: 'cli', waitMs, signal, version: READER_OWNER_PROTOCOL_VERSION, app: app.getVersion() }),
    },
    // Before ready: app.getPath('userData') already follows --user-data-dir=.
    ownerSecret: () => loadOwnerSecret(app.getPath('userData')),
    execPath: realPath(process.execPath),
    tempDir: realPath(os.tmpdir()),
    fns: {
      parseArgv,
      buildCliRequest,
      buildLocalContext,
      executeCliRequest,
      renderResult,
      formatResult,
      commandFor: (name) => commandFor(name) as Pick<CommandModule, 'needsReader' | 'writes'>,
    },
    now: Date.now,
  };
}

export const runCli: RunCli = async () => {
  await runCliWith(electronRuntime());
};
