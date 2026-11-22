// The command (`nfcts`, i.e. `"NFC Tag Studio.exe" --cli -- <command> ...`) as other
// applications see it: the result JSON, the exit codes, the progress lines and
// the messages of the CLI-only codes. CONTRACT FILE (integrator-owned, design-cli
// §3 + design-cli-delta 変更 B / C).
//
// Once released, the exit codes and the JSON shape are a public API: add keys,
// never change a meaning (bump CLI_RESULT_VERSION for that).
//
// Rule of the exit codes: 0 = done. 20-23 = check the tag (it may be half-written).
// Anything else = nothing was written (fix the cause and run it again).
//
// Pure TypeScript (shared): no Node, no DOM, no Electron.

import type { TagKind } from './tags';
import type { ActiveReaderReason, ErrorCode, KindSource, LanguageSetting, ResolvedDriver, WriteResult } from './types';
import type { CardTypeInfo } from './cardType';
import { ERROR_MESSAGES } from './errorMessages';

// ---------------------------------------------------------------------------
// Format
// ---------------------------------------------------------------------------

export const CLI_RESULT_FORMAT = 'nfc-tag-studio/cli-result' as const;
export const CLI_RESULT_VERSION = 1 as const;

/** Every command of v1 (design-cli §2.3). No command sends raw APDUs (I2, I6). */
export const CLI_COMMANDS = [
  'help',
  'version',
  'list-readers',
  'list-keys',
  'read',
  'write-ndef',
  'write-units',
  'issue',
  'check-template',
] as const;
export type CliCommandName = (typeof CLI_COMMANDS)[number];

export function isCliCommandName(v: unknown): v is CliCommandName {
  return typeof v === 'string' && (CLI_COMMANDS as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------

/**
 * Codes that exist only in the CLI (ErrorCode covers the rest). WRITE_NOT_ALLOWED
 * is not one: writes need no setting (design-cli-delta 変更 B), exit code 4 stays unused.
 */
export const CLI_ONLY_CODES = [
  /** Arguments / --request JSON / hex / records are wrong, `--` is missing, portable exe, a secret in argv. */
  'USAGE',
  /** Another `nfcts` owns the reader (reason cli-running), or the owner is unknown. */
  'APP_RUNNING',
  /** Issue template / CSV is not valid (incl. a CSV that is not UTF-8). */
  'TEMPLATE_INVALID',
  /** The edit holds a change that cannot be undone and --allow-irreversible was not given. */
  'IRREVERSIBLE',
  'NDEF_TOO_LARGE',
  'NDEF_NOT_FORMATTED',
  /** The units to write are locked on the tag (lock bits / MC / access bits). */
  'LOCKED',
  /** Stopped part way (tag left / refused a unit): `written` / `notAttempted` say what. */
  'WRITE_PARTIAL',
  /** Everything was written but the tag left before the read-back (DESIGN §3.1). */
  'NOT_VERIFIED',
  /** A non-OpError exception while writing: it is unknown whether the tag was written. */
  'WRITE_UNKNOWN',
  /** issue: the UID was issued before (issue log). */
  'DUPLICATE_UID',
  /** issue: requireBlank and the tag is not blank. */
  'NOT_BLANK',
  /** issue: this row cannot be encoded (logged, the row was advanced). */
  'ROW_INVALID',
  /** issue: no CSV row left. */
  'ROWS_EXHAUSTED',
  /** issue: the previous run ended while writing (cli-issue-progress pending). */
  'PENDING_UNRESOLVED',
] as const;
export type CliOnlyCode = (typeof CLI_ONLY_CODES)[number];
export type CliCode = ErrorCode | CliOnlyCode;

// Compile-time guard: a CLI-only code never shadows an ErrorCode.
type SharedNames = Extract<CliOnlyCode, ErrorCode>;
export const CLI_ONLY_CODES_DISTINCT: [SharedNames] extends [never] ? true : SharedNames = true;

/** Exit code of success. */
export const EXIT_OK = 0;

/**
 * Exit code per code (design-cli §3.3, minus 4 = WRITE_NOT_ALLOWED: design-cli-delta 変更 B).
 * `satisfies Record<CliCode, number>`: a new ErrorCode without an exit code fails the type check.
 */
export const EXIT_CODES = {
  // --- 1: unexpected, before writing
  INTERNAL: 1,
  // --- 2: usage
  USAGE: 2,
  INVALID_INPUT: 2,
  // --- 3: the reader is owned by another nfcts
  APP_RUNNING: 3,
  // --- 5: files
  FILE_ERROR: 5,
  TEMPLATE_INVALID: 5,
  // --- 10-19: nothing was written
  NO_SERVICE: 10,
  NO_READER: 10,
  NO_CARD: 11,
  CARD_REMOVED: 12,
  CARD_UNRESPONSIVE: 12,
  READER_IN_USE: 13,
  BUSY: 13,
  UNSUPPORTED_TAG: 14,
  KIND_MISMATCH: 14,
  UID_MISMATCH: 15,
  ACCESS_DENIED: 16,
  AUTH_FAILED: 16,
  READER_NO_AUTH: 16,
  PROTECTED_UNIT: 17,
  FORBIDDEN_UNIT: 17,
  INVALID_ACCESS_BITS: 17,
  ADVANCED_REQUIRED: 17,
  IRREVERSIBLE: 17,
  READ_FAILED: 18,
  WRITE_FAILED: 19,
  NDEF_TOO_LARGE: 19,
  NDEF_NOT_FORMATTED: 19,
  LOCKED: 19,
  // --- 20-23: check the tag
  WRITE_PARTIAL: 20,
  VERIFY_FAILED: 21,
  NOT_VERIFIED: 22,
  WRITE_UNKNOWN: 23,
  // --- 30-34: issue
  DUPLICATE_UID: 30,
  NOT_BLANK: 31,
  ROW_INVALID: 32,
  ROWS_EXHAUSTED: 33,
  PENDING_UNRESOLVED: 34,
  // --- 130: Ctrl+C / --timeout before writing
  CANCELLED: 130,
} as const satisfies Record<CliCode, number>;

export function isCliCode(v: unknown): v is CliCode {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(EXIT_CODES, v);
}

export function isCliOnlyCode(v: unknown): v is CliOnlyCode {
  return typeof v === 'string' && (CLI_ONLY_CODES as readonly string[]).includes(v);
}

/** The process exit code for a result code (null = success = 0). */
export function exitCodeOf(code: CliCode | null): number {
  return code === null ? EXIT_OK : EXIT_CODES[code];
}

/**
 * What an exit code tells the caller about the tag (design-cli §3.3):
 * 'done' (0), 'check-tag' (20-23: possibly half-written), 'not-written' (any other).
 */
export function exitMeaning(exitCode: number): 'done' | 'check-tag' | 'not-written' {
  if (exitCode === EXIT_OK) return 'done';
  if (exitCode >= 20 && exitCode <= 23) return 'check-tag';
  return 'not-written';
}

// ---------------------------------------------------------------------------
// Reasons (error.reason): the finer cause of a code. Public strings.
// ---------------------------------------------------------------------------

export const CLI_REASONS = [
  // --- who owns the reader / handing the request to the app's window (変更 C)
  'gui-running',
  'cli-running',
  'gui-started',
  'gui-busy',
  'gui-issuing',
  'unknown',
  // 2026-11-22 review: the window works on another userData (another user, --user-data-dir,
  // npm run cli) or could not prove it shares this one; the window's active reader is the virtual one;
  // the window is busy with a write of its own (UI)
  'gui-other-data',
  'gui-virtual-reader',
  'gui-ui-busy',
  // --- choosing the reader (§2.5)
  'not-contactless',
  'selected-missing',
  'reader-not-found',
  'reader-ambiguous',
  // --- time / stop
  'timeout',
  'interrupted',
  // --- the command line and --request (§1.1, §2.1, §2.2)
  'missing-separator',
  'unknown-command',
  'unknown-option',
  'missing-option',
  'bad-value',
  'conflict',
  'reserved-option',
  'secret-in-argv',
  'request-too-large',
  'portable',
  'simulator-default-user-data',
  'unknown-key',
  // --- tags
  'ic-card',
  'unreadable',
  'password',
  // 2026-11-22 review: --kind on a tag that was identified (only an unidentified tag takes it);
  // a write to a tag whose kind is only a manual guess; a request on stdin that is not UTF-8;
  // a template input ({{input:name}}) with no value
  'kind-identified',
  'manual-kind',
  'not-utf8',
  'missing-input',
  // --- protected / irreversible / passwords (変更 A)
  'needs-allow-protected',
  'needs-advanced-mode',
  'needs-expect-uid',
  'needs-allow-irreversible',
  'no-secure-storage',
  'refused-before',
  // --- issue templates
  'not-in-cli-v1',
  'csv-changed',
  'csv-encoding',
  'key-label-missing',
  'key-label-ambiguous',
] as const;
export type CliReason = (typeof CLI_REASONS)[number];

export function isCliReason(v: unknown): v is CliReason {
  return typeof v === 'string' && (CLI_REASONS as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// What was written (design-cli §3.4)
// ---------------------------------------------------------------------------

/** none = nothing reached the tag; partial = some of it; all = everything (maybe not verified); unknown = cannot tell. */
export type Wrote = 'none' | 'partial' | 'all' | 'unknown';

export interface WriteOutcomeFlags {
  /** writeTag rejected with an OpError. By contract that is only before the first unit is sent (contract.ts). */
  rejected: boolean;
  /** writeTag threw something that is NOT an OpError (a bug): it may have written (engine.ts does the same). */
  unknown: boolean;
  /**
   * The units the call meant to write (CliWriteReport.planned). Optional: with it, a unit that
   * is neither written, failed nor notAttempted when the write stopped counts as sent part way.
   */
  planned?: readonly number[];
}

/** The tag left / stopped answering / the reader went away (src/main/nfc/unit-ops.ts LINK_LOST). */
const LINK_LOST_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['CARD_REMOVED', 'CARD_UNRESPONSIVE', 'NO_CARD', 'NO_READER', 'NO_SERVICE']);

/**
 * Nothing is confirmed written, but a unit may have reached the tag (2026-11-22 review: a tag
 * lifted while the first page was being sent gave wrote "none" / 19 = "run it again"):
 * the write stopped because the link was lost, and a unit was in flight or its failure may
 * have been the tag leaving (runUnitWrites: "its outcome is unknown").
 */
function maybeSentBeforeLoss(res: WriteResult, planned: readonly number[] | undefined): boolean {
  if (res.aborted === null || !LINK_LOST_CODES.has(res.aborted)) return false;
  if (res.failed.length > 0) return true;
  if (!planned) return false;
  const settled = new Set<number>([...res.written, ...res.notAttempted]);
  return planned.some((u) => !settled.has(u));
}

/**
 * What reached the tag, from one writeTag call (design-cli §3.4).
 *  - not an OpError -> unknown;  rejected (OpError) / no result -> none
 *  - nothing written: the link was lost with a unit in flight / failed -> partial (it may hold part); else none
 *  - no failed unit, not aborted, verified not false -> all
 *  - aborted with nothing failed / left / mismatched and verified false -> all (removed during the read-back: NOT_VERIFIED)
 *  - otherwise -> partial
 */
export function wroteOf(res: WriteResult | null, flags: WriteOutcomeFlags): Wrote {
  if (flags.unknown) return 'unknown';
  if (flags.rejected || !res) return 'none';
  if (res.written.length === 0) return maybeSentBeforeLoss(res, flags.planned) ? 'partial' : 'none';
  if (res.failed.length === 0 && res.aborted === null && res.verified !== false) return 'all';
  if (
    res.aborted !== null &&
    res.failed.length === 0 &&
    res.notAttempted.length === 0 &&
    res.mismatched.length === 0 &&
    res.verified === false
  ) {
    return 'all';
  }
  return 'partial';
}

/**
 * The result code of one writeTag call, null = success. Priority when several
 * apply: WRITE_UNKNOWN (23) > WRITE_PARTIAL (20) > VERIFY_FAILED (21) > NOT_VERIFIED (22).
 *  - rejected: `rejectedCode` (the OpError's code; INTERNAL when not given)
 *  - nothing written: a refused unit -> WRITE_FAILED; else `aborted` (e.g. CARD_REMOVED
 *    before the first unit); else success (there was nothing to write). A unit cut by the
 *    tag leaving is not "nothing written" (wroteOf: partial -> WRITE_PARTIAL).
 */
export function writeCodeOf(res: WriteResult | null, flags: WriteOutcomeFlags & { rejectedCode?: ErrorCode | null }): CliCode | null {
  const wrote = wroteOf(res, flags);
  if (wrote === 'unknown') return 'WRITE_UNKNOWN';
  if (flags.rejected) return flags.rejectedCode ?? 'INTERNAL';
  if (!res) return 'INTERNAL';
  if (wrote === 'none') {
    if (res.failed.length > 0) return 'WRITE_FAILED';
    if (res.aborted !== null) return res.aborted;
    return null;
  }
  if (wrote === 'partial') {
    if (res.failed.length > 0 || res.notAttempted.length > 0) return 'WRITE_PARTIAL';
    if (res.verified === false && res.mismatched.length > 0) return 'VERIFY_FAILED';
    if (res.aborted !== null) return 'WRITE_PARTIAL';
    if (res.verified === false) return 'VERIFY_FAILED';
    return 'WRITE_PARTIAL';
  }
  // all
  if (res.aborted !== null && res.verified === false) return 'NOT_VERIFIED';
  return null;
}

// ---------------------------------------------------------------------------
// Result JSON (design-cli §3.2)
// ---------------------------------------------------------------------------

/** Where the command ran: this process, the app's window (変更 C), or handed to the window part way (C.2 4). */
export type CliVia = 'local' | 'gui' | 'gui-handover';

export interface CliError {
  code: CliCode;
  /** The ErrorCode underneath (e.g. WriteResult.aborted / failed[0].error), null when none. */
  cause: ErrorCode | null;
  reason: CliReason | null;
  /** ja / en per --language (or the app's language setting). */
  message: string;
  /** Diagnostics (SW, rv, unit numbers). Never keys, passwords or argv values (I4). */
  detail: string | null;
}

export interface CliReaderInfo {
  name: string;
  virtual: boolean;
  /** The transport used with it (null when not known yet). */
  driver: ResolvedDriver | null;
  /** Why this reader was used (ReaderStatus.activeReason). */
  reason: ActiveReaderReason | null;
  /** The reader can open a raw session (PaSoRi 4.0, D16). Absent = false. */
  rawSession?: boolean;
}

export interface CliTagInfo {
  /** Uppercase hex. null for an IC card (its UID changes on every placement: never an identifier). */
  uid: string | null;
  kind: TagKind | null;
  kindSource: KindSource | null;
  /** false when the UID is random per placement (ISO 14443 Type B PUPI, IC cards). */
  uidStable: boolean;
  atr: string | null;
  /** What the ATR says the card is (src/shared/cardType.ts). */
  cardType?: CardTypeInfo | null;
}

/** WriteResult plus the units the plan meant to write, in write order. */
export interface CliWriteReport extends WriteResult {
  planned: number[];
}

export interface CliWarning {
  /** The plan's warning code (PlanWarningCode) or a CLI one. */
  code: string;
  unit: number | null;
  severity: 'info' | 'warn' | 'danger';
  message: string;
}

/**
 * What stdout carries: exactly one JSON value (a blank line may come before it:
 * Electron prints \r\n first). Non-ASCII is escaped as \uXXXX unless --utf8.
 */
export interface CliResult<R = unknown> {
  format: typeof CLI_RESULT_FORMAT;
  version: typeof CLI_RESULT_VERSION;
  /** App version (package.json). */
  app: string;
  ok: boolean;
  /** null only when the command line could not even name a command. */
  command: CliCommandName | null;
  exitCode: number;
  error: CliError | null;
  via: CliVia;
  reader: CliReaderInfo | null;
  tag: CliTagInfo | null;
  /** Write commands only. */
  wrote?: Wrote | null;
  /** Write commands only (null with --dry-run or when the write never started). */
  write?: CliWriteReport | null;
  /** Per command (design-cli §2.4 / §3.2 / §5.3). */
  result: R | null;
  warnings: CliWarning[];
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Progress (stderr with --progress ndjson: one JSON object per line, each starts
// with `{"type":`; over the reader-owner pipe as {"type":"progress","event":...})
// ---------------------------------------------------------------------------

export type CliProgressEvent =
  /** Waiting for a tag (waitMs 0 = only a tag already there). newTag: the tag on the reader must be lifted first. */
  | { type: 'waiting'; reader: string | null; waitMs: number; newTag: boolean }
  /** A tag was found / identified. */
  | { type: 'tag'; uid: string | null; kind: TagKind | null }
  /** About to send the first unit. From here a stop / timeout no longer cuts the operation. */
  | { type: 'writing'; uid: string | null; units: number }
  /** Waiting for the tag that was on the reader to be lifted (--new-tag; issue does not emit it after issuing). */
  | { type: 'remove-tag'; uid: string | null }
  | { type: 'done'; ok: boolean; exitCode: number };

// ---------------------------------------------------------------------------
// Messages of the CLI-only codes (ErrorCode messages: errorMessages.ts).
// Same wording rules as the screens (U7: say ページ / ブロック, never 「単位」).
// ---------------------------------------------------------------------------

export const CLI_MESSAGES: Record<CliOnlyCode, { ja: string; en: string }> = {
  USAGE: {
    ja: 'コマンドの書き方が正しくありません。「help」で使い方を確かめてから、もう一度実行してください。',
    en: 'The command line is not valid. Check the usage with "help" and try again.',
  },
  APP_RUNNING: {
    ja: '別の NFC Tag Studio のコマンドがリーダーを使っています。そのコマンドが終わってから、もう一度実行してください。',
    en: 'Another NFC Tag Studio command is using the reader. Wait until it finishes and try again.',
  },
  TEMPLATE_INVALID: {
    ja: '一括発行のテンプレートまたは CSV が正しくありません。ファイルの中身を確かめてください。何も書いていません。',
    en: 'The issue template or the CSV is not valid. Check the file. Nothing was written.',
  },
  IRREVERSIBLE: {
    ja: '元に戻せない変更（ロック・読み取り専用化など）が含まれるため、何も書いていません。本当に書くときは --allow-irreversible を付けてください。',
    en: 'The write includes changes that cannot be undone (locks, read-only settings), so nothing was written. To write them anyway, add --allow-irreversible.',
  },
  NDEF_TOO_LARGE: {
    ja: 'NDEF がこのタグに入りきりません。レコードを短くするか、容量の大きいタグを使ってください。何も書いていません。',
    en: 'The NDEF message does not fit this tag. Shorten the records or use a tag with more memory. Nothing was written.',
  },
  NDEF_NOT_FORMATTED: {
    ja: 'このタグには NDEF の領域がありません（NTAG は CC、MIFARE は MAD で決まります）。何も書いていません。',
    en: 'This tag has no NDEF area (set by the CC on an NTAG, by the MAD on a MIFARE Classic). Nothing was written.',
  },
  LOCKED: {
    ja: '書き込む先のページまたはブロックが、タグの側でロックされています。何も書いていません。',
    en: 'The pages or blocks to write are locked on the tag. Nothing was written.',
  },
  WRITE_PARTIAL: {
    ja: '書き込みが途中で止まり、タグには一部だけが書かれています。タグをリーダーの中央に置き直して、もう一度書き込んでください。',
    en: 'Writing stopped part way: only part of the data is on the tag. Re-place the tag in the centre of the reader and write again.',
  },
  NOT_VERIFIED: {
    ja: 'すべて書き込みましたが、照合の前にタグが離れたため、正しく書けたか確かめられていません。タグを置いて読み取り、中身を確かめてください。',
    en: 'Everything was written, but the tag left before the read-back, so the data was not checked. Place the tag, read it and check its contents.',
  },
  WRITE_UNKNOWN: {
    ja: '書き込みの途中で予期しない誤りが起きたため、タグに書かれたかどうか分かりません。タグを置いて読み取り、中身を確かめてください。',
    en: 'An unexpected error occurred while writing, so it is not known whether the tag was written. Place the tag, read it and check its contents.',
  },
  DUPLICATE_UID: {
    ja: 'このタグは発行済みです（発行履歴に同じ UID があります）。何も書いていません。別のタグを置いてください。',
    en: 'This tag was issued before (the same UID is in the issue history). Nothing was written. Place another tag.',
  },
  NOT_BLANK: {
    ja: 'このタグは空ではないため、発行しませんでした（空のタグだけに書く設定です）。何も書いていません。',
    en: 'This tag is not blank, so it was not issued (the template writes blank tags only). Nothing was written.',
  },
  ROW_INVALID: {
    ja: 'この CSV の行からは書き込むデータを作れないため、発行を見送りました。この行は発行履歴に残し、次の行へ進めました。',
    en: 'The data to write could not be made from this CSV row, so it was skipped. The row was recorded in the issue history and the next row comes next.',
  },
  ROWS_EXHAUSTED: {
    ja: 'CSV の行をすべて使い切りました。続けるときは新しい CSV を指定してください。',
    en: 'Every row of the CSV has been used. To continue, give a new CSV.',
  },
  PENDING_UNRESOLVED: {
    ja: '前回の発行が、書き込みの途中で終わったままです。そのタグを確かめてから、--resolve-pending void を付けて実行すると、その番号を欠番にして続けます。',
    en: 'The previous issue ended while writing. Check that tag, then run with --resolve-pending void to retire that number and continue.',
  },
};

/** The message of any code: ErrorCode from errorMessages.ts, the CLI-only codes from CLI_MESSAGES. */
export function cliMessage(code: CliCode, lang: LanguageSetting): string {
  if (isCliOnlyCode(code)) return CLI_MESSAGES[code][lang];
  return ERROR_MESSAGES[code][lang];
}
