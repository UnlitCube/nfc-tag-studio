// Types shared by the parts of the `nfcts` command (`"NFC Tag Studio.exe" --cli -- ...`).
// CONTRACT FILE (integrator-owned; design-cli §9.1 + design-cli-delta 変更 C / D).
// The parts call each other only through the names here and the stubs' signatures:
//   run.ts io.ts gui-server.ts delegate.ts                         cli-shell    (担当 1)
//   argv.ts request.ts output.ts context.ts execute.ts keys.ts
//   history.ts messages.ts readerPick.ts tagWait.ts, commands/* except the two below
//                                                                  cli-commands (担当 2)
//   commands/issue.ts commands/checkTemplate.ts                    cli-issue    (担当 3)
//   protect.ts secrets.ts                                          cli-safety   (担当 4)
//
// Rules every part keeps (DESIGN I1-I6, design-cli §4):
//  - stdout carries the result only (run.ts writes it); commands report through
//    progress() and their CommandOutcome, never io.writeStdout.
//  - Commands always pass explicit mifareKeyIds (built-in public keys + the keys the
//    request names): an empty / missing list would mean "every key" (I3).
//  - Nothing here or in an outcome / history / log carries a key or a password (I4).
import type { TagKind } from '@shared/tags';
import type { AppSettings, ErrorCode, LanguageSetting, MifareKeyEntry } from '@shared/types';
import type { NdefRecordDraft } from '@shared/ndef/types';
import type {
  CliCode,
  CliCommandName,
  CliProgressEvent,
  CliReaderInfo,
  CliReason,
  CliResult,
  CliTagInfo,
  CliVia,
  CliWarning,
  CliWriteReport,
  Wrote,
} from '@shared/cli';
import type { NfcService, ResolvedKey } from '../nfc/contract';
import type { SimulatorBackend } from '../nfc/simulator';
import type { IssueLog } from '../services/issuelog';
import type { ReaderOwnerHandle } from '../services/reader-owner';
import type { RefusedPasswordStore, SecureStringCodec } from '../services/refused-passwords';
import type { IssueOnceRunner } from '../issue/once-types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * NfcServiceInit.preferredReader until the command has chosen its reader: a name no
 * reader has, so isCandidate() is false for every reader and the first polls send
 * no APDU at all (I6, design-cli §2.5).
 */
export const CLI_PENDING_READER = '\u0000nfcts-cli:pending';

/** userData/cli-history.jsonl: one line per command that touched a tag (design-cli-delta 変更 B). */
export const CLI_HISTORY_FILE = 'cli-history.jsonl';
/** Oldest lines are dropped beyond this. */
export const CLI_HISTORY_MAX_LINES = 2000;

/** --wait upper bound (seconds). */
export const CLI_MAX_WAIT_SEC = 300;
/** --request upper bound (UTF-8 bytes, BOM allowed). */
export const CLI_MAX_REQUEST_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// Process I/O
// ---------------------------------------------------------------------------

export interface CliIo {
  /** Write to stdout; resolves once written (exit only after that: design-cli M1). */
  writeStdout(s: string): Promise<void>;
  writeStderr(s: string): void;
  /** All of stdin as UTF-8: fs.readFileSync(0), never process.stdin (it sees 0 bytes: M3). Only for `--request -`. */
  readStdin(): string;
}

// ---------------------------------------------------------------------------
// The request (argv after `--` merged with --request JSON)
// ---------------------------------------------------------------------------

/** Options every command takes (design-cli §2.1). Paths are absolute (resolved against the command's cwd). */
export interface CommonOptions {
  /** --json (default) / --text: the stdout format; the last one given wins. */
  output: 'json' | 'text';
  /** --utf8: do not escape non-ASCII as \uXXXX in the JSON. */
  utf8: boolean;
  /** --language; null = the app's language setting. */
  language: LanguageSetting | null;
  /** --result-file: also write the result JSON there (temp file, then rename). */
  resultFile: string | null;
  /** --reader: a name (exact, else exactly one case-insensitive partial match) or 'auto'; null = settings.preferredReader, then auto. */
  reader: string | null;
  /** --wait seconds, 0..CLI_MAX_WAIT_SEC. 0 = only a tag on the reader now (identification may take up to 3.5 s). */
  waitSec: number;
  /** --new-tag: never use a tag already on the reader at the start. */
  newTag: boolean;
  /** --expect-uid normalised (':' / spaces / '-' removed, uppercase hex). */
  expectUid: string | null;
  /** --dry-run: read and plan, never write. */
  dryRun: boolean;
  /** false = --no-verify (no effect on a storage reader such as a PaSoRi: always verified). */
  verify: boolean;
  /** --timeout seconds; null = waitSec + 30. Never cuts a write in progress. */
  timeoutSec: number | null;
  /** --lock-wait seconds: wait while another command owns the reader. */
  lockWaitSec: number;
  /** --simulator [kind]: the virtual reader only (no PC/SC, koffi not loaded, no pipe). kind null = the default kind. */
  simulator: { kind: TagKind | null } | null;
  /** --sim-state: the virtual tag is loaded from it at start and written back at the end. */
  simState: string | null;
  quiet: boolean;
  /** --progress ndjson: CliProgressEvent lines on stderr. */
  progress: 'ndjson' | null;
  diagnostics: boolean;
}

export const DEFAULT_COMMON_OPTIONS: CommonOptions = {
  output: 'json',
  utf8: false,
  language: null,
  resultFile: null,
  reader: null,
  waitSec: 0,
  newTag: false,
  expectUid: null,
  dryRun: false,
  verify: true,
  timeoutSec: null,
  lockWaitSec: 0,
  simulator: null,
  simState: null,
  quiet: false,
  progress: null,
  diagnostics: false,
};

/** MIFARE keys named by the request (operator keys are used only when named, I3). */
export interface CliKeySelection {
  /** --key-id: key-store ids. */
  keyIds: string[];
  /** --key-label: key-store labels (each must match exactly one key). */
  keyLabels: string[];
}

/** One edit of `write-units`. */
export interface CliUnitEdit {
  /** First page / block, numbered as on the binary editor's grid (FeliCa 0-15, MC = 15). */
  start: number;
  /** Uppercase hex without separators, a multiple of the unit size; flows into the next units. */
  hex: string;
}

/** Arguments per command (design-cli §2.3 / §2.4 / §5, design-cli-delta 変更 A). */
export interface CliCommandArgs {
  help: { topic: CliCommandName | null };
  version: Record<string, never>;
  'list-readers': Record<string, never>;
  'list-keys': Record<string, never>;
  read: CliKeySelection & {
    /** --no-data: leave image.data out of the result. */
    noData: boolean;
    /** --kind: setManualKind for a tag that cannot be identified. */
    kind: TagKind | null;
    /** --details: NTAG model / counter / signature (ReadOptions.details; a PaSoRi 4.0 opens a raw session, D16). */
    details: boolean;
    /** --forget-refused-password: forget this tag's refused passwords before trying. */
    forgetRefusedPassword: boolean;
  };
  'write-ndef': CliKeySelection & {
    /** --url / --text records in order, or --records / request.records. */
    records: NdefRecordDraft[];
    /** --clear: write an empty NDEF message (encodeDrafts([])); records is then []. */
    clear: boolean;
    forgetRefusedPassword: boolean;
  };
  'write-units': CliKeySelection & {
    kind: TagKind;
    edits: CliUnitEdit[];
    /** --any-tag instead of --expect-uid (never with protected units). */
    anyTag: boolean;
    allowProtected: boolean;
    allowIrreversible: boolean;
    forgetRefusedPassword: boolean;
  };
  issue: {
    /** --template: the *.nfcissue file. */
    template: string;
    /** --csv; null = rows come from `row` (or the template needs no CSV). */
    csv: string | null;
    /** --row N (1-based): only rows from N on. */
    csvRow: number | null;
    /** request.row: the one row for {{csv:column}} (keeps personal data out of argv). */
    row: Record<string, string> | null;
    /** request.inputs: values for {{input:name}}. */
    inputs: Record<string, string> | null;
    requireBlank: boolean;
    resolvePending: 'void' | null;
    /** --preview: the next number / row / values only; writes nothing, takes no pipe. */
    preview: boolean;
  };
  'check-template': { template: string; csv: string | null };
}

/** Secrets: only through --request (never argv, never environment variables: design-cli §4.3). */
export interface CliSecrets {
  /** NTAG password, 8 hex digits (uppercase). */
  ntagPassword?: string;
}

/** A complete, validated request. Also what crosses the reader-owner pipe (OwnerRunRequest.request). */
export type CliRequest = {
  [K in CliCommandName]: { command: K; common: CommonOptions; args: CliCommandArgs[K]; secrets?: CliSecrets };
}[CliCommandName];

export type CliRequestOf<K extends CliCommandName> = Extract<CliRequest, { command: K }>;

// ---------------------------------------------------------------------------
// Parsing (argv.ts / request.ts)
// ---------------------------------------------------------------------------

/** One option after `--`: canonical name without the dashes ('expect-uid'); value null = a flag. */
export interface ParsedOption {
  name: string;
  value: string | null;
}

/** argv as written, before --request is merged. */
export interface ParsedArgs {
  /** --user-data-dir before --cli (the only Chromium switch accepted), null = default. */
  userDataDir: string | null;
  /** The first word after `--`, null when only --request names the command. */
  command: CliCommandName | null;
  /** In order; repeated options keep every value. */
  options: ParsedOption[];
  positionals: string[];
}

export type ParseArgvResult = { ok: true; args: ParsedArgs } | { ok: false; outcome: CommandOutcome };
export type CliRequestResult = { ok: true; request: CliRequest } | { ok: false; outcome: CommandOutcome };

export interface BuildRequestDeps {
  /** For `--request -`. */
  readStdin(): string;
  /** For `--request <file>` / `--records <file>` (throws on error). */
  readFile(path: string): Uint8Array;
  /** Relative paths are resolved against it. */
  cwd: string;
}

export type ParseArgv = (argv: readonly string[], opts: { isPackaged: boolean; defaultApp: boolean }) => ParseArgvResult;
export type BuildCliRequest = (args: ParsedArgs, deps: BuildRequestDeps) => CliRequestResult;
/** The window checks a request from the pipe again (shape and ranges; it never sees argv). */
export type ValidateCliRequest = (value: unknown) => CliRequestResult;

// ---------------------------------------------------------------------------
// What a command returns, and how it becomes the result (output.ts)
// ---------------------------------------------------------------------------

export interface CommandOutcome<R = unknown> {
  /** null = success. */
  code: CliCode | null;
  /** The ErrorCode underneath (WriteResult.aborted, failed[0].error ...). */
  cause?: ErrorCode | null;
  reason?: CliReason | null;
  /** Diagnostics only (SW, rv, unit numbers). Never a key, a password or an argv value. */
  detail?: string | null;
  /** Replaces cliMessage(code) when the command has a better sentence (e.g. the issue engine's). */
  message?: string | null;
  reader?: CliReaderInfo | null;
  tag?: CliTagInfo | null;
  /** Write commands set it (also 'none' with --dry-run); others leave it undefined (no `wrote` key). */
  wrote?: Wrote | null;
  write?: CliWriteReport | null;
  result?: R | null;
  warnings?: CliWarning[];
  /** The units written (for cli-history.jsonl; the history never holds their bytes). */
  units?: number[];
}

export interface RenderMeta {
  command: CliCommandName | null;
  /** App version. */
  app: string;
  lang: LanguageSetting;
  via: CliVia;
  elapsedMs: number;
}

export interface FormatOptions {
  output: 'json' | 'text';
  utf8: boolean;
  lang: LanguageSetting;
}

/** outcome -> the result object (the window sends it over the pipe as is). */
export type RenderResult = (outcome: CommandOutcome, meta: RenderMeta) => CliResult;
/** result -> the stdout text (JSON: one value, non-ASCII escaped unless utf8; text: for people). */
export type FormatResult = (result: CliResult, opts: FormatOptions) => string;

// ---------------------------------------------------------------------------
// Services a command uses
// ---------------------------------------------------------------------------

/** The key store as a command sees it: read only (no add / remove: before ready they could store keys in plain text). */
export interface CliKeys {
  /** id / label / masked / builtin, never key bytes. */
  list(): MifareKeyEntry[];
  /** As KeyStore.resolve (unknown ids skipped, order kept). */
  resolve(ids: string[]): ResolvedKey[];
}

export interface CliHistoryEntry {
  /** Epoch ms. */
  at: number;
  command: CliCommandName;
  via: CliVia;
  readerName: string | null;
  uid: string | null;
  kind: TagKind | null;
  ok: boolean;
  code: CliCode | null;
  wrote: Wrote | null;
  /** Unit numbers only: never their bytes, an NDEF string or a secret. */
  units: number[];
}

export interface CliHistory {
  append(entry: CliHistoryEntry): Promise<void>;
}

export interface CliAppInfo {
  version: string;
  isPackaged: boolean;
}

// ---------------------------------------------------------------------------
// The context a command runs in (context.ts builds it, locally or in the window)
// ---------------------------------------------------------------------------

export interface CliContext<R extends CliRequest = CliRequest> {
  request: R;
  /** For run.ts. In the window, writeStdout is unused and writeStderr goes to the diagnostic log. */
  io: CliIo;
  lang: LanguageSetting;
  /** A snapshot taken when the request started (read only: a command never writes settings.json). */
  settings: AppSettings;
  nfc: NfcService;
  keys: CliKeys;
  issueLog: IssueLog;
  /** The window's issue engine; null = locally the issue command builds one (createIssueEngine without a runStore). */
  issue: IssueOnceRunner | null;
  refusedPasswords: RefusedPasswordStore;
  history: CliHistory;
  via: CliVia;
  /** The pipe this command owns (state waiting / writing / idle); null in the window and with --simulator. */
  owner: ReaderOwnerHandle | null;
  /** --timeout, Ctrl+C, the window starting (locally) or the caller leaving (in the window). Checked before writing only. */
  signal: AbortSignal;
  userDataDir: string;
  /** No --user-data-dir: the real issue log and keys (issue --simulator refuses it). */
  userDataIsDefault: boolean;
  /** The virtual reader with --simulator (for --sim-state), else null. */
  simulator: SimulatorBackend | null;
  app: CliAppInfo;
  progress(e: CliProgressEvent): void;
  /** Diagnostic line (stderr with --diagnostics). No secrets. */
  log(line: string): void;
  /** Epoch ms. */
  now(): number;
}

/** A context built in this process: run.ts disposes it (the NFC service it created). */
export interface LocalCliContext extends CliContext {
  dispose(): Promise<void>;
}

export interface LocalContextOptions {
  request: CliRequest;
  io: CliIo;
  /** app.getPath('userData') (after --user-data-dir). */
  userDataDir: string;
  userDataIsDefault: boolean;
  owner: ReaderOwnerHandle | null;
  signal: AbortSignal;
  app: CliAppInfo;
  /** Start the PC/SC backend (false with --simulator, and with NFCTS_NO_PCSC=1 in a development build). */
  pcsc: boolean;
  /** Electron's safeStorage after app ready (null = unavailable). */
  secure: SecureStringCodec | null;
  progress(e: CliProgressEvent): void;
  log(line: string): void;
  /** Tests only: services to use instead of reading userData / starting a backend. */
  testing?: {
    nfc?: NfcService;
    simulator?: SimulatorBackend;
    settings?: AppSettings;
    keys?: CliKeys;
    issueLog?: IssueLog;
    refusedPasswords?: RefusedPasswordStore;
    history?: CliHistory;
  };
}

/** The window's services, handed to buildGuiContext by gui-server.ts (design-cli-delta 変更 C.3). */
export interface GuiContextServices {
  nfc: NfcService;
  keys: CliKeys;
  issueLog: IssueLog;
  settings: { get(): AppSettings };
  issue: IssueOnceRunner | null;
  refusedPasswords: RefusedPasswordStore;
  history: CliHistory;
  userDataDir: string;
  app: CliAppInfo;
  log(line: string): void;
}

/** One request the window runs. */
export interface GuiRunScope {
  request: CliRequest;
  lang: LanguageSetting;
  /** Aborted when the caller disconnects. */
  signal: AbortSignal;
  /** Sent to the caller as {"type":"progress"}. */
  progress(e: CliProgressEvent): void;
}

export type BuildLocalContext = (opts: LocalContextOptions) => Promise<LocalCliContext>;
/** via = 'gui', owner = null, never disposes the window's services. */
export type BuildGuiContext = (services: GuiContextServices, run: GuiRunScope) => CliContext;
/** Runs the request's command with the same planning and safety checks locally and in the window. */
export type ExecuteCliRequest = (req: CliRequest, ctx: CliContext) => Promise<CommandOutcome>;

// ---------------------------------------------------------------------------
// Commands (commands/*.ts, table in commands/index.ts)
// ---------------------------------------------------------------------------

export interface CommandModule<K extends CliCommandName = CliCommandName> {
  name: K;
  /** Needs the reader (takes / uses the reader-owner pipe). issue --preview: false. */
  needsReader(req: CliRequestOf<K>): boolean;
  /** May write a tag (false with --dry-run / --preview). */
  writes(req: CliRequestOf<K>): boolean;
  run(ctx: CliContext<CliRequestOf<K>>): Promise<CommandOutcome>;
}

export type CommandTable = { [K in CliCommandName]: CommandModule<K> };

// ---------------------------------------------------------------------------
// Entry (run.ts)
// ---------------------------------------------------------------------------

/** argv has --cli (before any `--`): index.ts takes the command path instead of the window. */
export type IsCliInvocation = (argv: readonly string[]) => boolean;
/** The whole command: parse, own or hand over, run, print, app.exit(code) after stdout is written. */
export type RunCli = () => Promise<void>;
