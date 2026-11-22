// Service wiring. Owner: main-app.
// Builds the services + NFC service + issue engine, registers IPC, and pushes
// settings / reader status / issue events to the renderer.
//
// The reader-owner pipe (design-cli-delta 変更 C, 2026-11-22): when the window uses PC/SC
// it first takes the PC-wide pipe (src/main/services/reader-owner.ts), so an `nfcts`
// command never talks to the reader at the same time. A command waiting for a tag steps
// back at once; one that is writing finishes first (at most GUI_OWNER_WAIT_MS, then the
// window starts PC/SC anyway and logs it). Another window holding the pipe answers at once
// (no 15 s wait). A window without the pipe keeps trying in the background
// (OWNER_RETRY_MS) and serves commands from the moment it has it. While the window owns
// the pipe, commands hand their requests to it (src/main/cli/gui-server.ts) - only commands
// on the same userData (the pipe proves userData/owner-secret both ways) - and the renderer
// is told (PUSH_CHANNELS.externalOp, held until the page has loaded). While a request runs
// the window's own writes are refused (ipc.ts externalBusy) and the other way round
// (gui-server isUiBusy). The pipe is released last on quit, after PC/SC.
import { app, safeStorage, type BrowserWindow } from 'electron';
import { join } from 'node:path';
import { PUSH_CHANNELS, type ExternalOpEvent } from '@shared/api';
import type { IssueEvent, LanguageSetting, ReaderStatus } from '@shared/types';
import { bytesToHex } from '@shared/hex';
import { createSettingsService, type SettingsService } from './services/settings';
import { createKeyStore } from './services/keystore';
import { createIssueLog } from './services/issuelog';
import { createIssueRunStore } from './services/issuerun';
import { createFileService } from './services/files';
import { pcscEnabled } from './services/policy';
import {
  acquireReaderOwner,
  keepAcquiringReaderOwner,
  loadOwnerSecret,
  READER_OWNER_PROTOCOL_VERSION,
  type ReaderOwnerHandle,
} from './services/reader-owner';
import { createRefusedPasswordStore, REFUSED_PASSWORDS_FILE, type RefusedPasswordStore } from './services/refused-passwords';
import { reservationOf } from './services/cliprogress';
import { createNfcService } from './nfc/service';
import { createIssueEngine, type IssueEngine } from './issue/engine';
import { createUiWriteTracker, registerIpc } from './ipc';
import { createExternalOpRelay, startGuiServer, type GuiServer, type PushTarget } from './cli/gui-server';
import { createCliHistory } from './cli/history';
import { CLI_HISTORY_FILE } from './cli/types';

/** How long the window waits for an `nfcts` command to give the reader back (変更 C.2 5). */
export const GUI_OWNER_WAIT_MS = 15_000;
/** A window without the pipe tries to take it again this often (2026-11-22 review). */
export const OWNER_RETRY_MS = 3000;

let dispose: (() => void | Promise<void>)[] = [];
let settingsRef: SettingsService | null = null;
let issueRef: IssueEngine | null = null;

function send(getWindow: () => BrowserWindow | null, channel: string, payload: unknown): void {
  const win = getWindow();
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** The UI language (for main-process dialogs). 'ja' until the settings are loaded. */
export function uiLanguage(): LanguageSetting {
  return settingsRef?.get().language ?? 'ja';
}

/** True while a batch issue run is active (quit asks first). */
export function isIssuing(): boolean {
  return issueRef?.getState().running ?? false;
}

/** Password operations are refused when the file store cannot be opened (no safeStorage, I4). */
const UNAVAILABLE_REFUSED_PASSWORDS: RefusedPasswordStore = {
  available: false,
  has: () => false,
  add: async () => undefined,
  forget: async () => undefined,
};

/** The window as the externalOp relay sees it (one object per BrowserWindow). */
function pushTargetOf(getWindow: () => BrowserWindow | null): () => PushTarget | null {
  let last: { win: BrowserWindow; target: PushTarget } | null = null;
  return () => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return null;
    if (last?.win === win) return last.target;
    const wc = win.webContents;
    const target: PushTarget = {
      loaded: () => !win.isDestroyed() && wc.getURL() !== '' && !wc.isLoading(),
      onceLoaded: (cb) => wc.once('did-finish-load', cb),
      send: (e) => {
        if (!win.isDestroyed()) wc.send(PUSH_CHANNELS.externalOp, e);
      },
    };
    last = { win, target };
    return target;
  };
}

export async function startServices(getWindow: () => BrowserWindow | null): Promise<void> {
  const logLine = (line: string) => console.log(`[nfc] ${line}`);
  // E2E / CI: NFCTS_NO_PCSC=1 = virtual reader only, never a real reader or tag
  // (ignored in a packaged build, D8). Such a window does not take the reader-owner pipe
  // either (parallel E2E workers and an open window must not get in each other's way).
  const pcsc = pcscEnabled(process.env, app.isPackaged);
  const userData = app.getPath('userData');

  // First, before the settings / issue log are read: own the reader (an `nfcts` command
  // may have written the issue log a moment ago).
  let owner: ReaderOwnerHandle | null = null;
  /** userData/owner-secret: commands trust this window only when it proves it. */
  let secret: Buffer | null = null;
  if (pcsc) {
    try {
      secret = await loadOwnerSecret(userData);
    } catch (err) {
      // Without it this window cannot prove its userData: commands refuse it
      // (APP_RUNNING gui-other-data) and it serves no requests. It still owns the reader.
      logLine(`owner-secret unavailable: ${err instanceof Error ? err.name : 'error'}`);
    }
    try {
      const r = await acquireReaderOwner({ role: 'gui', waitMs: GUI_OWNER_WAIT_MS, version: READER_OWNER_PROTOCOL_VERSION, app: app.getVersion(), secret });
      if (r.acquired) owner = r.handle;
      else logLine(`reader-owner pipe held (${r.holder ? `${r.holder.role}, ${r.holder.state}` : 'no answer'}): starting PC/SC anyway, trying again every ${OWNER_RETRY_MS} ms`);
    } catch (err) {
      logLine(`reader-owner pipe unavailable: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
  try {
    await buildServices(getWindow, logLine, { pcsc, owner, secret, userData });
  } catch (err) {
    await owner?.release().catch(() => undefined);
    throw err;
  }
}

async function buildServices(
  getWindow: () => BrowserWindow | null,
  logLine: (line: string) => void,
  pipe: { pcsc: boolean; owner: ReaderOwnerHandle | null; secret: Buffer | null; userData: string },
): Promise<void> {
  const { pcsc, secret, userData } = pipe;
  let owner = pipe.owner;
  const settings = await createSettingsService();
  const keys = await createKeyStore();
  const issueLog = await createIssueLog();
  // The last issue run (summary only), offered as "resume" after a restart (R-ISSUE-4).
  const issueRuns = await createIssueRunStore();
  const files = createFileService();
  settingsRef = settings;

  // The NTAG passwords tags refused, shared with `nfcts` commands (userData/refused-passwords.json):
  // the window's own password reads / writes look at it too (AUTHLIM across processes).
  let refusedPasswords = UNAVAILABLE_REFUSED_PASSWORDS;
  try {
    refusedPasswords = await createRefusedPasswordStore({ filePath: join(userData, REFUSED_PASSWORDS_FILE), secure: safeStorage });
  } catch (err) {
    logLine(`refused-passwords store unavailable: ${err instanceof Error ? err.name : 'error'}`);
  }

  // The saved driver mode / preferred reader are applied BEFORE the backends
  // start, so the very first poll already honours them (no APDU to a token the
  // operator never selected: I6, audit CARD-2).
  const initial = settings.get();
  const nfc = createNfcService(
    {
      resolveKeys: (ids) => keys.resolve(ids),
      // A read/write that names no keys tries every key the operator holds,
      // built-in public keys first (I3) - so a factory MIFARE card reads from the
      // home / binary screens too (audit WRITE-3 / FLOW-2).
      allKeyIds: () => keys.allIds(),
      log: logLine,
      isAdvancedMode: () => settings.get().advancedMode,
      // Unavailable (no safeStorage / unreadable file): the service's memory only, as before.
      ...(refusedPasswords.available ? { refusedPasswords } : {}),
    },
    {
      driverMode: initial.driverMode,
      preferredReader: initial.preferredReader,
      pcsc,
    },
  );

  const issue = createIssueEngine({
    nfc,
    log: issueLog,
    emit: (e: IssueEvent) => send(getWindow, PUSH_CHANNELS.issueEvent, e),
    newId: () => `log-${bytesToHex(crypto.getRandomValues(new Uint8Array(8)))}`,
    now: () => new Date(),
    lang: () => settings.get().language,
    runStore: issueRuns,
    // The numbers an `nfcts issue` reserved for the same job (cli-issue-progress.json).
    cliReservation: (jobId) => reservationOf(userData, jobId),
  });
  issueRef = issue;

  // Push subscriptions.
  const offStatus = nfc.onStatus((s: ReaderStatus) => send(getWindow, PUSH_CHANNELS.readerStatus, s));
  const offSettings = settings.onChange((s) => send(getWindow, PUSH_CHANNELS.settings, s));

  // Requests of `nfcts` commands, run by this window (変更 C.3), from the moment it owns the pipe.
  let guiServer: GuiServer | null = null;
  const uiWrites = createUiWriteTracker();

  const unregister = registerIpc({
    getWindow,
    nfc,
    settings,
    keys,
    issueLog,
    files,
    issue,
    isAdvancedMode: () => settings.get().advancedMode,
    externalBusy: () => guiServer?.busy ?? false,
    uiWrites,
  });

  const relay = createExternalOpRelay({ target: pushTargetOf(getWindow) });
  const serve = (handle: ReaderOwnerHandle) => {
    if (!secret) {
      // Cannot prove the userData: no request is served (commands refuse this window).
      handle.serveRuns(null);
      return;
    }
    guiServer = startGuiServer({
      owner: handle,
      services: () => ({
        nfc,
        keys: { list: () => keys.list(), resolve: (ids: string[]) => keys.resolve(ids) },
        issueLog,
        settings: { get: () => settings.get() },
        issue,
        refusedPasswords,
        history: createCliHistory({ filePath: join(userData, CLI_HISTORY_FILE) }),
        userDataDir: userData,
        app: { version: app.getVersion(), isPackaged: app.isPackaged },
        log: logLine,
      }),
      notify: (e: ExternalOpEvent) => relay.push(e),
      isIssuing: () => issue.getState().running,
      isUiBusy: () => uiWrites.busy,
      log: logLine,
    });
  };
  if (owner) serve(owner);
  let stopped = false;
  const retry =
    pcsc && !owner
      ? keepAcquiringReaderOwner({
          role: 'gui',
          waitMs: GUI_OWNER_WAIT_MS,
          version: READER_OWNER_PROTOCOL_VERSION,
          app: app.getVersion(),
          secret,
          intervalMs: OWNER_RETRY_MS,
          log: logLine,
          onAcquired: (handle) => {
            if (stopped) {
              void handle.release().catch(() => undefined);
              return;
            }
            owner = handle;
            logLine('reader-owner pipe taken');
            serve(handle);
          },
        })
      : null;

  dispose = [
    // No more taking the pipe once quitting.
    async () => {
      stopped = true;
      await retry?.stop();
    },
    // A command's request being run: refuse new ones, let the one running end (a write
    // in progress is finished).
    () => guiServer?.stop(5000),
    // Let the tag being written finish before the reader goes away (never leave
    // a half-written tag because the app was closed mid-write).
    () => issue.stopAndWait(5000),
    () => relay.dispose(),
    offStatus,
    offSettings,
    unregister,
    () => nfc.dispose(),
    // Last: only once PC/SC is released may a command take the reader.
    () => owner?.release(),
    () => {
      issueRef = null;
      settingsRef = null;
    },
  ];
}

export async function stopServices(): Promise<void> {
  for (const d of dispose) {
    try {
      await d();
    } catch (err) {
      console.error('[quit] dispose failed', err);
    }
  }
  dispose = [];
}
