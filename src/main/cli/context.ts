// The CliContext a command runs in: built in this process (buildLocalContext), or
// from the app's window services when the window runs the request (buildGuiContext,
// design-cli-delta 変更 C.3). Owner: cli-commands (担当 2).
//
// Locally (after app ready - safeStorage needs it, M4):
//  - settings.json / keys.json are only READ (a command never writes them; no key is
//    ever added or removed from a command, keystore.ts:76-80).
//  - the NFC service starts with preferredReader = CLI_PENDING_READER: no reader is a
//    candidate, so the first polls send NO APDU until pickReader chooses (I6).
//  - --simulator: no PC/SC at all (koffi never loaded); the virtual tag comes from
//    --sim-state when that file exists and is written back by dispose().
//  - deps.allKeyIds() is the built-in public keys only: a read / write without named
//    keys never tries the operator's keys (I3, D9). Commands pass explicit ids anyway.
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppSettings, MifareKeyEntry } from '@shared/types';
import { OpError } from '../errors';
import { createNfcService } from '../nfc/service';
import { createSimulatorBackend, parseSimState, serializeSimState } from '../nfc/simulator';
import type { SimulatorBackend } from '../nfc/simulator';
import type { NfcService, NfcServiceDeps } from '../nfc/contract';
import { createSettingsService } from '../services/settings';
import { createKeyStore } from '../services/keystore';
import { createIssueLog } from '../services/issuelog';
import type { IssueLog } from '../services/issuelog';
import { createRefusedPasswordStore, REFUSED_PASSWORDS_FILE } from '../services/refused-passwords';
import type { RefusedPasswordStore } from '../services/refused-passwords';
import { createCliHistory } from './history';
import { secretUnitsOf } from './secrets';
import { CLI_HISTORY_FILE, CLI_PENDING_READER } from './types';
import { commandFor } from './commands';
import type { BuildGuiContext, BuildLocalContext, CliKeys, CliRequest, CommandModule, LocalCliContext } from './types';

/** nfc.dispose() is awaited at most this long (design-cli §1.4 10). */
export const DISPOSE_TIMEOUT_MS = 5000;

/** Commands that read the key store (the others never decrypt keys.json). */
const KEY_COMMANDS = new Set(['list-keys', 'read', 'write-ndef', 'write-units', 'issue', 'check-template']);

/**
 * PC/SC starts only for a command that uses the reader (needsReader: the ones that
 * own the reader-owner pipe). issue --preview / list-keys / check-template never
 * start it: a process that does not own the pipe must not touch the reader at all
 * (the backend's start-up recovery would reach a PaSoRi 4.0 the window is using).
 */
function usesReader(req: CliRequest): boolean {
  return (commandFor(req.command) as CommandModule).needsReader(req as never);
}

/** The default kind of a fresh virtual tag (as the screen's simulator). */
export const DEFAULT_SIM_KIND = 'NTAG215' as const;

/** The key store as a command sees it: list and resolve only. */
export function cliKeysOf(store: { list(): MifareKeyEntry[]; resolve: CliKeys['resolve'] }): CliKeys {
  return { list: () => store.list(), resolve: (ids) => store.resolve(ids) };
}

const NO_KEYS: CliKeys = { list: () => [], resolve: () => [] };

/** Only the commands that never use a password get this (no file is created). */
const NO_PASSWORD_STORE: RefusedPasswordStore = {
  available: false,
  has: () => false,
  add: async () => undefined,
  forget: async () => undefined,
};

/** The issue log of a command that does not issue: using it is a bug, never a silent drop. */
const NO_ISSUE_LOG: IssueLog = {
  append: () => Promise.reject(new Error('the issue log is not open for this command')),
  list: () => [],
  issuedUids: () => new Set<string>(),
  clear: () => Promise.reject(new Error('the issue log is not open for this command')),
};

async function readSimState(path: string): Promise<ReturnType<typeof parseSimState> | null> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new OpError('FILE_ERROR', `--sim-state: ${(e as NodeJS.ErrnoException).code ?? 'read failed'}`);
  }
  return parseSimState(text);
}

async function writeSimState(path: string, sim: SimulatorBackend): Promise<void> {
  const state = sim.exportTag();
  if (!state) return;
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await fs.writeFile(tmp, serializeSimState(state), 'utf8');
  await fs.rename(tmp, path);
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

/** The refused-password record is opened for a password, and for a write-units that sets a new PWD (its records are then forgotten). */
function needsPassword(req: CliRequest): boolean {
  if (req.secrets?.ntagPassword) return true;
  return req.command === 'write-units' && secretUnitsOf(req.args.kind, req.args.edits).length > 0;
}

/**
 * Creates the NFC service with preferredReader = CLI_PENDING_READER (no APDU until the
 * reader is chosen, I6). Rejects OpError FILE_ERROR (a --sim-state that cannot be read
 * or is not valid) / INVALID_INPUT (a --sim-state of another kind than --simulator <kind>).
 */
export const buildLocalContext: BuildLocalContext = async (opts) => {
  const req = opts.request;
  const t = opts.testing ?? {};
  const settings: AppSettings = t.settings ?? (await createSettingsService()).get();
  const lang = req.common.language ?? settings.language;
  const keys = t.keys ?? (KEY_COMMANDS.has(req.command) ? cliKeysOf(await createKeyStore()) : NO_KEYS);
  const issueLog = t.issueLog ?? (req.command === 'issue' ? await createIssueLog() : NO_ISSUE_LOG);
  const refusedPasswords =
    t.refusedPasswords ??
    (needsPassword(req) ? await createRefusedPasswordStore({ filePath: join(opts.userDataDir, REFUSED_PASSWORDS_FILE), secure: opts.secure }) : NO_PASSWORD_STORE);
  const history = t.history ?? createCliHistory({ filePath: join(opts.userDataDir, CLI_HISTORY_FILE), log: (line) => opts.log(line) });

  // --- the virtual reader (--simulator)
  let sim: SimulatorBackend | null = null;
  const simOpt = req.common.simulator;
  if (simOpt) {
    sim = t.simulator ?? createSimulatorBackend();
    if (req.common.simState) {
      const loaded = await readSimState(req.common.simState);
      if (loaded && !loaded.ok) throw new OpError('FILE_ERROR', `--sim-state: ${loaded.error}`);
      if (loaded && loaded.ok) {
        if (simOpt.kind && simOpt.kind !== loaded.state.kind) throw new OpError('INVALID_INPUT', `--sim-state holds ${loaded.state.kind}, --simulator ${simOpt.kind}`);
        sim.loadTag(loaded.state);
      }
    }
  }

  const deps: NfcServiceDeps = {
    resolveKeys: (ids) => keys.resolve(ids),
    // I3: never "every key" by default - the public standard keys only.
    allKeyIds: () => keys.list().filter((k) => k.builtin).map((k) => k.id),
    log: (line) => opts.log(line),
    isAdvancedMode: () => settings.advancedMode,
    // The same record as the command's own checks and the app's window (contract.ts): the
    // service does not send a password this tag refused before, records the tag's answer
    // to every PWD_AUTH it sends (also when writeTag fails before the first page), and
    // forgets the tag after a PWD change.
    refusedPasswords,
  };
  const ownService = !t.nfc;
  const nfc: NfcService =
    t.nfc ??
    createNfcService(deps, {
      pcsc: !sim && opts.pcsc && usesReader(req),
      preferredReader: CLI_PENDING_READER,
      driverMode: sim ? 'auto' : settings.driverMode,
      ...(sim ? { simulator: sim } : {}),
    });
  if (sim && ownService) {
    await nfc.setSimulator({ enabled: true, kind: sim.tag?.kind ?? simOpt?.kind ?? DEFAULT_SIM_KIND });
    await nfc.simulatorTap(true);
  }

  const ctx: LocalCliContext = {
    request: req,
    io: opts.io,
    lang,
    settings,
    nfc,
    keys,
    issueLog,
    issue: null,
    refusedPasswords,
    history,
    via: 'local',
    owner: opts.owner,
    signal: opts.signal,
    userDataDir: opts.userDataDir,
    userDataIsDefault: opts.userDataIsDefault,
    simulator: sim,
    app: opts.app,
    progress: (e) => opts.progress(e),
    log: (line) => opts.log(line),
    now: () => Date.now(),
    async dispose() {
      if (sim && req.common.simState) {
        try {
          await writeSimState(req.common.simState, sim);
        } catch (e) {
          opts.log(`--sim-state: not written (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
        }
      }
      if (ownService) await withTimeout(nfc.dispose(), DISPOSE_TIMEOUT_MS);
    },
  };
  return ctx;
};

/** via 'gui', owner null; never disposes the window's services (the window owns them). */
export const buildGuiContext: BuildGuiContext = (services, run) => ({
  request: run.request,
  io: {
    writeStdout: async () => undefined,
    writeStderr: (s) => services.log(s.replace(/\s+$/, '')),
    readStdin: () => '',
  },
  lang: run.lang,
  // A snapshot: the operator may change the settings while the request runs.
  settings: services.settings.get(),
  nfc: services.nfc,
  keys: services.keys,
  issueLog: services.issueLog,
  issue: services.issue,
  refusedPasswords: services.refusedPasswords,
  history: services.history,
  via: 'gui',
  owner: null,
  signal: run.signal,
  userDataDir: services.userDataDir,
  // The window always works on its real userData (issue --simulator never comes here).
  userDataIsDefault: true,
  simulator: null,
  app: services.app,
  progress: (e) => run.progress(e),
  log: (line) => services.log(line),
  now: () => Date.now(),
});
