// ParsedArgs + --request JSON -> a validated CliRequest (design-cli §2.2), and the
// same validation for a request that came over the reader-owner pipe.
// Owner: cli-commands (担当 2).
//
//  - JSON keys are the option names in camelCase (expectUid, dryRun ...). Exceptions:
//    `row` is the CSV row object of `issue` (its --row N is `csvRow`), `records` /
//    `edits` carry structured values, `secrets` holds the NTAG password (never argv).
//  - A value given both on the command line and in the JSON must be the same (USAGE conflict).
//  - Relative paths become absolute (cwd), so the request means the same in the app's window.
//  - Never put an argv / JSON value into an outcome (I4): details name the option only.
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { isCliCommandName } from '@shared/cli';
import type { CliCommandName, CliReason } from '@shared/cli';
import { TAG_KINDS, specFor } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import type { LanguageSetting } from '@shared/types';
import { encodeDrafts } from '@shared/ndef';
import type { NdefRecordDraft, Tnf, WifiAuth, WifiEncryption } from '@shared/ndef/types';
import { OPTION_SPECS, usage } from './argv';
import { isSecretRequestField, secretUnitsOf, validateSecrets } from './secrets';
import { CLI_MAX_REQUEST_BYTES, CLI_MAX_WAIT_SEC, DEFAULT_COMMON_OPTIONS } from './types';
import type {
  BuildCliRequest,
  BuildRequestDeps,
  CliCommandArgs,
  CliKeySelection,
  CliRequest,
  CliSecrets,
  CliUnitEdit,
  CommandOutcome,
  CommonOptions,
  ParsedArgs,
  ValidateCliRequest,
} from './types';

/** Upper bound of --timeout (seconds). */
export const CLI_MAX_TIMEOUT_SEC = 3600;
/** Default language of a --text-record without --text-lang (as the NDEF editor's new text record). */
export const DEFAULT_TEXT_LANG = 'en';

class UsageError extends Error {
  constructor(
    readonly outcome: CommandOutcome,
  ) {
    super(String(outcome.code));
  }
}

function fail(reason: CliReason, detail: string | null = null): never {
  throw new UsageError(usage(reason, detail));
}

function fileError(detail: string): never {
  throw new UsageError({ code: 'FILE_ERROR', reason: null, detail });
}

function errnoOf(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z_]{2,20}$/.test(code) ? code : 'read failed';
}

const KIND_SET = new Set<string>(TAG_KINDS);

/** `04:a1-b2 c3` -> `04A1B2C3`; null when it is not 4 / 7 / 8 / 10 bytes of hex. */
export function normalizeUid(input: string): string | null {
  const s = input.replace(/[:\s-]/g, '').toUpperCase();
  if (!/^[0-9A-F]+$/.test(s) || s.length % 2 !== 0) return null;
  return [8, 14, 16, 20].includes(s.length) ? s : null;
}

/** Hex of a write (separators allowed), uppercase; null when not whole bytes of hex. */
export function normalizeHex(input: string): string | null {
  const s = input.replace(/[:\s-]/g, '').toUpperCase();
  if (s.length === 0 || s.length % 2 !== 0 || !/^[0-9A-F]+$/.test(s)) return null;
  return s;
}

function parseKind(v: unknown, field: string): TagKind {
  if (typeof v !== 'string' || !KIND_SET.has(v.toUpperCase())) fail('bad-value', `${field}: one of ${TAG_KINDS.join(', ')}`);
  return v.toUpperCase() as TagKind;
}

function parseSeconds(v: unknown, field: string, max: number, allowZero = true): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > max || (!allowZero && n === 0)) fail('bad-value', `${field}: seconds, ${allowZero ? 0 : '> 0'}..${max}`);
  return n;
}

function parseIntIn(v: unknown, field: string, min: number, max: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) fail('bad-value', `${field}: an integer ${min}..${max}`);
  return n;
}

function parseBool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') fail('bad-value', `${field}: true or false`);
  return v;
}

function parseString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) fail('bad-value', `${field}: a non-empty string`);
  return v;
}

function parseStringList(v: unknown, field: string): string[] {
  const arr = Array.isArray(v) ? v : [v];
  return arr.map((x, i) => parseString(x, `${field}[${i}]`));
}

function parseLanguage(v: unknown): LanguageSetting {
  if (v !== 'ja' && v !== 'en') fail('bad-value', 'language: ja or en');
  return v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** One field from the command line and / or the JSON: both given must agree. */
function merged<T>(fromArgv: T | undefined, fromJson: T | undefined, field: string): T | undefined {
  if (fromArgv !== undefined && fromJson !== undefined && !sameValue(fromArgv, fromJson)) fail('conflict', field);
  return fromArgv !== undefined ? fromArgv : fromJson;
}

function absPath(p: string, cwd: string): string {
  return isAbsolute(p) ? p : resolvePath(cwd, p);
}

// ---------------------------------------------------------------------------
// NDEF record drafts (from --records / the JSON): checked and completed
// ---------------------------------------------------------------------------

const WIFI_AUTHS: readonly WifiAuth[] = ['open', 'wpa-personal', 'wpa2-personal', 'wpa-wpa2-personal', 'wpa3-personal'];
const WIFI_ENCS: readonly WifiEncryption[] = ['none', 'tkip', 'aes', 'aes-tkip'];

function str(o: Record<string, unknown>, k: string, field: string, def?: string): string {
  const v = o[k];
  if (v === undefined && def !== undefined) return def;
  if (typeof v !== 'string') fail('bad-value', `${field}.${k}: a string`);
  return v;
}

/** One record draft, with the optional fields filled in (lang 'en', encoding utf8, empty payloads). */
export function parseDraft(v: unknown, field: string): NdefRecordDraft {
  if (!isPlainObject(v) || typeof v.kind !== 'string') fail('bad-value', `${field}: a record with "kind"`);
  switch (v.kind) {
    case 'uri':
      return { kind: 'uri', uri: str(v, 'uri', field) };
    case 'text': {
      const encoding = v.encoding === undefined ? 'utf8' : v.encoding;
      if (encoding !== 'utf8' && encoding !== 'utf16') fail('bad-value', `${field}.encoding: utf8 or utf16`);
      return { kind: 'text', text: str(v, 'text', field), lang: str(v, 'lang', field, DEFAULT_TEXT_LANG), encoding };
    }
    case 'wifi': {
      const auth = v.auth ?? 'wpa2-personal';
      const encryption = v.encryption ?? 'aes';
      if (!WIFI_AUTHS.includes(auth as WifiAuth)) fail('bad-value', `${field}.auth`);
      if (!WIFI_ENCS.includes(encryption as WifiEncryption)) fail('bad-value', `${field}.encryption`);
      const hidden = v.hidden === undefined ? false : parseBool(v.hidden, `${field}.hidden`);
      return {
        kind: 'wifi',
        ssid: str(v, 'ssid', field),
        auth: auth as WifiAuth,
        encryption: encryption as WifiEncryption,
        password: str(v, 'password', field, ''),
        hidden,
      };
    }
    case 'vcard': {
      if (!isPlainObject(v.fields)) fail('bad-value', `${field}.fields: an object`);
      const f = v.fields;
      const out: Record<string, string> = { name: str(f, 'name', `${field}.fields`) };
      for (const k of ['org', 'title', 'tel', 'email', 'url', 'address', 'note']) if (f[k] !== undefined) out[k] = str(f, k, `${field}.fields`);
      return { kind: 'vcard', fields: out as { name: string } };
    }
    case 'mime':
      return { kind: 'mime', mimeType: str(v, 'mimeType', field), payloadText: str(v, 'payloadText', field, ''), payloadHex: str(v, 'payloadHex', field, '') };
    case 'aar':
      return { kind: 'aar', packageName: str(v, 'packageName', field) };
    case 'external':
      return { kind: 'external', domainType: str(v, 'domainType', field), payloadText: str(v, 'payloadText', field, ''), payloadHex: str(v, 'payloadHex', field, '') };
    case 'smartposter':
      return { kind: 'smartposter', uri: str(v, 'uri', field), title: str(v, 'title', field, ''), lang: str(v, 'lang', field, DEFAULT_TEXT_LANG) };
    case 'raw': {
      const tnf = v.tnf;
      if (typeof tnf !== 'number' || !Number.isInteger(tnf) || tnf < 0 || tnf > 7) fail('bad-value', `${field}.tnf: 0..7`);
      return { kind: 'raw', tnf: tnf as Tnf, typeHex: str(v, 'typeHex', field, ''), idHex: str(v, 'idHex', field, ''), payloadHex: str(v, 'payloadHex', field, '') };
    }
    case 'empty':
      return { kind: 'empty' };
    default:
      fail('bad-value', `${field}.kind`);
  }
}

function parseDrafts(v: unknown, field: string): NdefRecordDraft[] {
  const list = isPlainObject(v) && Array.isArray(v.records) ? v.records : v;
  if (!Array.isArray(list)) fail('bad-value', `${field}: an array of records`);
  return list.map((d, i) => parseDraft(d, `${field}[${i}]`));
}

// ---------------------------------------------------------------------------
// write-units edits
// ---------------------------------------------------------------------------

/** `4=AABBCCDD` -> { start: 4, hex }. */
function parseUnitSpec(s: string, field: string): CliUnitEdit {
  const m = /^\s*(\d{1,4})\s*=\s*(.+)$/.exec(s);
  if (!m) fail('bad-value', `${field}: <number>=<hex>`);
  const hex = normalizeHex(m[2]);
  if (!hex) fail('bad-value', `${field}: hex digits`);
  return { start: Number(m[1]), hex };
}

function parseEdit(v: unknown, field: string): CliUnitEdit {
  if (typeof v === 'string') return parseUnitSpec(v, field);
  if (!isPlainObject(v)) fail('bad-value', `${field}: {"start","hex"}`);
  const start = parseIntIn(v.start, `${field}.start`, 0, 9999);
  const hex = typeof v.hex === 'string' ? normalizeHex(v.hex) : null;
  if (!hex) fail('bad-value', `${field}.hex: hex digits`);
  return { start, hex };
}

// ---------------------------------------------------------------------------
// Checks shared by both paths (argv and the pipe)
// ---------------------------------------------------------------------------

function checkCommon(c: CommonOptions): void {
  if (c.newTag && c.waitSec === 0) fail('conflict', '--new-tag needs --wait');
  if (c.simState !== null && c.simulator === null) fail('conflict', '--sim-state needs --simulator');
}

function checkKeys(k: CliKeySelection): void {
  if (k.keyIds.some((x) => typeof x !== 'string' || x.length === 0)) fail('bad-value', 'keyIds');
  if (k.keyLabels.some((x) => typeof x !== 'string' || x.length === 0)) fail('bad-value', 'keyLabels');
}

function checkEdits(kind: TagKind, edits: CliUnitEdit[]): void {
  if (edits.length === 0) fail('missing-option', '--unit or --start/--hex');
  const spec = specFor(kind);
  const used = new Set<number>();
  for (const [i, e] of edits.entries()) {
    const bytes = e.hex.length / 2;
    if (bytes % spec.unitSize !== 0) fail('bad-value', `edit ${i}: the hex must be a multiple of ${spec.unitSize} bytes for ${kind}`);
    const n = bytes / spec.unitSize;
    if (!Number.isInteger(e.start) || e.start < 0 || e.start + n > spec.unitCount) fail('bad-value', `edit ${i}: ${kind} has ${spec.unitCount} pages / blocks (0..${spec.unitCount - 1})`);
    for (let u = e.start; u < e.start + n; u++) {
      if (used.has(u)) fail('conflict', `edit ${i}: ${u} is given twice`);
      used.add(u);
    }
  }
}

function checkArgs(req: CliRequest): void {
  switch (req.command) {
    case 'read':
      checkKeys(req.args);
      return;
    case 'write-ndef':
      checkKeys(req.args);
      if (req.args.clear && req.args.records.length > 0) fail('conflict', '--clear with records');
      if (!req.args.clear && req.args.records.length === 0) fail('missing-option', '--url, --text-record, --records or --clear');
      try {
        encodeDrafts(req.args.records);
      } catch {
        throw new UsageError({ code: 'INVALID_INPUT', reason: 'bad-value', detail: 'a record cannot be encoded' });
      }
      return;
    case 'write-units':
      checkKeys(req.args);
      checkEdits(req.args.kind, req.args.edits);
      if (req.args.anyTag && req.common.expectUid !== null) fail('conflict', '--any-tag with --expect-uid');
      if (!req.args.anyTag && req.common.expectUid === null) fail('missing-option', '--expect-uid or --any-tag');
      return;
    case 'issue':
      if (req.args.csvRow !== null && req.args.csv === null) fail('conflict', '--row needs --csv');
      return;
    default:
      return;
  }
}

function finish(req: CliRequest): CliRequest {
  checkCommon(req.common);
  checkArgs(req);
  return req;
}

// ---------------------------------------------------------------------------
// argv + --request
// ---------------------------------------------------------------------------

/** Values per option name, in order (flags: null). */
function optionMap(args: ParsedArgs): Map<string, (string | null)[]> {
  const m = new Map<string, (string | null)[]>();
  for (const o of args.options) {
    const list = m.get(o.name) ?? [];
    list.push(o.value);
    m.set(o.name, list);
  }
  return m;
}

function readRequestJson(src: string, deps: BuildRequestDeps): Record<string, unknown> {
  let bytes: Uint8Array;
  if (src === '-') {
    bytes = new TextEncoder().encode(deps.readStdin());
  } else {
    try {
      bytes = deps.readFile(absPath(src, deps.cwd));
    } catch (e) {
      fileError(`--request: ${errnoOf(e)}`);
    }
  }
  if (bytes.length > CLI_MAX_REQUEST_BYTES) fail('request-too-large');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('not-utf8', '--request: not UTF-8');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Never the parser's message: it quotes the input (which may hold a secret).
    fail('bad-value', '--request: not valid JSON');
  }
  if (!isPlainObject(value)) fail('bad-value', '--request: a JSON object');
  return value;
}

const COMMON_JSON_KEYS = new Set([
  'command', 'output', 'json', 'text', 'utf8', 'language', 'resultFile', 'reader', 'wait', 'newTag', 'expectUid', 'dryRun',
  'verify', 'noVerify', 'timeout', 'lockWait', 'simulator', 'simState', 'quiet', 'progress', 'diagnostics', 'secrets',
]);
const KEY_JSON_KEYS = ['keyIds', 'keyId', 'keyLabels', 'keyLabel', 'forgetRefusedPassword'];
const COMMAND_JSON_KEYS: Record<CliCommandName, readonly string[]> = {
  help: ['topic'],
  version: [],
  'list-readers': [],
  'list-keys': [],
  read: [...KEY_JSON_KEYS, 'noData', 'kind', 'details'],
  'write-ndef': [...KEY_JSON_KEYS, 'records', 'url', 'textRecord', 'textLang', 'clear'],
  'write-units': [...KEY_JSON_KEYS, 'kind', 'unit', 'edits', 'start', 'hex', 'anyTag', 'allowProtected', 'allowIrreversible'],
  issue: ['template', 'csv', 'csvRow', 'row', 'inputs', 'requireBlank', 'resolvePending', 'preview'],
  'check-template': ['template', 'csv'],
};

function stringMap(v: unknown, field: string): Record<string, string> {
  if (!isPlainObject(v)) fail('bad-value', `${field}: an object of strings`);
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== 'string') fail('bad-value', `${field}.${k}: a string`);
    out[k] = x;
  }
  return out;
}

export const buildCliRequest: BuildCliRequest = (args, deps) => {
  try {
    return { ok: true, request: build(args, deps) };
  } catch (e) {
    if (e instanceof UsageError) return { ok: false, outcome: e.outcome };
    throw e;
  }
};

function build(args: ParsedArgs, deps: BuildRequestDeps): CliRequest {
  const opt = optionMap(args);
  const has = (n: string): boolean => opt.has(n);
  const one = (n: string): string | undefined => {
    const v = opt.get(n);
    if (!v) return undefined;
    if (v.length > 1 && !OPTION_SPECS[n]?.repeat) fail('conflict', `--${n} given twice`);
    return v[v.length - 1] ?? undefined;
  };
  const many = (n: string): string[] => (opt.get(n) ?? []).filter((x): x is string => x !== null);

  const requestSrc = one('request');
  const json = requestSrc !== undefined ? readRequestJson(requestSrc, deps) : null;
  const j = (k: string): unknown => (json && Object.prototype.hasOwnProperty.call(json, k) ? json[k] : undefined);

  // --- the command
  const jsonCommand = j('command');
  if (jsonCommand !== undefined && !isCliCommandName(jsonCommand)) fail('unknown-command');
  const command = merged<CliCommandName>(args.command ?? undefined, jsonCommand as CliCommandName | undefined, 'command');
  if (!command) fail('missing-option', 'command');

  // --- options this command does not take
  for (const name of opt.keys()) {
    const spec = OPTION_SPECS[name];
    if (!spec || (spec.commands !== 'all' && !spec.commands.includes(command))) fail('unknown-option', `--${name}`);
  }
  if (json) {
    const allowed = new Set([...COMMON_JSON_KEYS, ...COMMAND_JSON_KEYS[command]]);
    for (const k of Object.keys(json)) {
      if (allowed.has(k)) continue;
      // A secret next to "command" (e.g. "password"): never named, pointed to secrets.ntagPassword.
      if (isSecretRequestField(k)) fail('secret-in-argv', 'a secret goes in secrets.ntagPassword');
      fail('unknown-option', /^[A-Za-z]{1,40}$/.test(k) ? k : null);
    }
  }

  // --- common options
  const outputs = args.options.filter((o) => o.name === 'json' || o.name === 'text');
  const argvOutput = outputs.length > 0 ? (outputs[outputs.length - 1].name as 'json' | 'text') : undefined;
  let jsonOutput: 'json' | 'text' | undefined;
  if (j('output') !== undefined) {
    if (j('output') !== 'json' && j('output') !== 'text') fail('bad-value', 'output: json or text');
    jsonOutput = j('output') as 'json' | 'text';
  }
  if (j('json') === true) jsonOutput = merged(jsonOutput, 'json', 'output');
  if (j('text') === true) jsonOutput = merged(jsonOutput, 'text', 'output');
  // The command line wins for the output format (nfcts.cmd adds --text in front; --json after it must win).
  const output = argvOutput ?? jsonOutput ?? DEFAULT_COMMON_OPTIONS.output;

  const flag = (name: string, key: string, def: boolean): boolean =>
    merged(has(name) ? true : undefined, j(key) !== undefined ? parseBool(j(key), key) : undefined, key) ?? def;
  const seconds = (name: string, key: string, max: number, allowZero = true): number | undefined =>
    merged(
      one(name) !== undefined ? parseSeconds(one(name), `--${name}`, max, allowZero) : undefined,
      j(key) !== undefined ? parseSeconds(j(key), key, max, allowZero) : undefined,
      key,
    );
  const path = (name: string, key: string): string | undefined =>
    merged(
      one(name) !== undefined ? absPath(parseString(one(name), `--${name}`), deps.cwd) : undefined,
      j(key) !== undefined ? absPath(parseString(j(key), key), deps.cwd) : undefined,
      key,
    );

  const verifyArgv = has('no-verify') ? false : undefined;
  let verifyJson: boolean | undefined;
  if (j('verify') !== undefined) verifyJson = parseBool(j('verify'), 'verify');
  if (j('noVerify') !== undefined) verifyJson = merged(verifyJson, !parseBool(j('noVerify'), 'noVerify'), 'verify');

  const expectArgv = one('expect-uid');
  const expectJson = j('expectUid');
  const normUid = (v: unknown, field: string): string => {
    const n = typeof v === 'string' ? normalizeUid(v) : null;
    if (!n) fail('bad-value', `${field}: 4, 7, 8 or 10 bytes of hex`);
    return n;
  };

  let simArgv: { kind: TagKind | null } | undefined;
  if (has('simulator')) {
    const v = one('simulator');
    simArgv = { kind: v !== undefined && v !== null ? parseKind(v, '--simulator') : null };
  }
  let simJson: { kind: TagKind | null } | undefined;
  const sj = j('simulator');
  if (sj === true) simJson = { kind: null };
  else if (typeof sj === 'string') simJson = { kind: parseKind(sj, 'simulator') };
  else if (isPlainObject(sj)) simJson = { kind: sj.kind === undefined || sj.kind === null ? null : parseKind(sj.kind, 'simulator.kind') };
  else if (sj !== undefined && sj !== false && sj !== null) fail('bad-value', 'simulator');

  const progressArgv = one('progress');
  if (progressArgv !== undefined && progressArgv !== 'ndjson') fail('bad-value', '--progress: ndjson');
  const progressJson = j('progress');
  if (progressJson !== undefined && progressJson !== 'ndjson' && progressJson !== null) fail('bad-value', 'progress: ndjson');

  const langArgv = one('language');
  const common: CommonOptions = {
    output,
    utf8: flag('utf8', 'utf8', false),
    language: merged(langArgv !== undefined ? parseLanguage(langArgv) : undefined, j('language') !== undefined ? parseLanguage(j('language')) : undefined, 'language') ?? null,
    resultFile: path('result-file', 'resultFile') ?? null,
    reader: merged(one('reader') !== undefined ? parseString(one('reader'), '--reader') : undefined, j('reader') !== undefined ? parseString(j('reader'), 'reader') : undefined, 'reader') ?? null,
    waitSec: seconds('wait', 'wait', CLI_MAX_WAIT_SEC) ?? 0,
    newTag: flag('new-tag', 'newTag', false),
    expectUid: merged(expectArgv !== undefined ? normUid(expectArgv, '--expect-uid') : undefined, expectJson !== undefined ? normUid(expectJson, 'expectUid') : undefined, 'expectUid') ?? null,
    dryRun: flag('dry-run', 'dryRun', false),
    verify: merged(verifyArgv, verifyJson, 'verify') ?? true,
    timeoutSec: seconds('timeout', 'timeout', CLI_MAX_TIMEOUT_SEC, false) ?? null,
    lockWaitSec: seconds('lock-wait', 'lockWait', CLI_MAX_WAIT_SEC) ?? 0,
    simulator: merged(simArgv, simJson, 'simulator') ?? null,
    simState: path('sim-state', 'simState') ?? null,
    quiet: flag('quiet', 'quiet', false),
    progress: merged(progressArgv as 'ndjson' | undefined, (progressJson ?? undefined) as 'ndjson' | undefined, 'progress') ?? null,
    diagnostics: flag('diagnostics', 'diagnostics', false),
  };

  // --- secrets (--request only; never argv - argv.ts already stops the trap names)
  let secrets: CliSecrets | undefined;
  if (j('secrets') !== undefined) {
    const v = validateSecrets(j('secrets'), command);
    if (!v.ok) throw new UsageError(v.outcome);
    secrets = v.secrets;
  }

  // --- the command's own arguments
  const keys = (): CliKeySelection => {
    const ids = merged(many('key-id').length > 0 ? many('key-id') : undefined, jsonList('keyIds', 'keyId'), 'keyIds') ?? [];
    const labels = merged(many('key-label').length > 0 ? many('key-label') : undefined, jsonList('keyLabels', 'keyLabel'), 'keyLabels') ?? [];
    return { keyIds: ids, keyLabels: labels };
  };
  const jsonList = (k1: string, k2: string): string[] | undefined => {
    const a = j(k1) !== undefined ? parseStringList(j(k1), k1) : undefined;
    const b = j(k2) !== undefined ? parseStringList(j(k2), k2) : undefined;
    if (a && b) return merged(a, b, k1);
    return a ?? b;
  };
  const forget = (): boolean => flag('forget-refused-password', 'forgetRefusedPassword', false);
  const noPositionals = (): void => {
    if (args.positionals.length > 0) fail('bad-value', command === 'write-ndef' ? 'unexpected argument (a text record is --text-record <text>)' : 'unexpected argument');
  };

  let req: CliRequest;
  switch (command) {
    case 'help': {
      if (args.positionals.length > 1) fail('bad-value', 'unexpected argument');
      const p = args.positionals[0];
      const tj = j('topic');
      const topic = merged(p, tj === undefined || tj === null ? undefined : parseString(tj, 'topic'), 'topic') ?? null;
      if (topic !== null && !isCliCommandName(topic)) fail('unknown-command');
      req = { command, common, args: { topic: topic as CliCommandName | null } };
      break;
    }
    case 'version':
    case 'list-readers':
    case 'list-keys':
      noPositionals();
      req = { command, common, args: {} } as CliRequest;
      break;
    case 'read': {
      noPositionals();
      const k = one('kind');
      const kind = merged(k !== undefined ? parseKind(k, '--kind') : undefined, j('kind') !== undefined && j('kind') !== null ? parseKind(j('kind'), 'kind') : undefined, 'kind') ?? null;
      req = {
        command,
        common,
        args: { ...keys(), noData: flag('no-data', 'noData', false), kind, details: flag('details', 'details', false), forgetRefusedPassword: forget() },
      };
      break;
    }
    case 'write-ndef': {
      noPositionals();
      // --url / --text-record in order; --text-lang sets the language of the text record before it.
      const fromArgv: NdefRecordDraft[] = [];
      for (const o of args.options) {
        if (o.name === 'url') fromArgv.push({ kind: 'uri', uri: o.value ?? '' });
        else if (o.name === 'text-record') fromArgv.push({ kind: 'text', text: o.value ?? '', lang: DEFAULT_TEXT_LANG, encoding: 'utf8' });
        else if (o.name === 'text-lang') {
          const last = fromArgv[fromArgv.length - 1];
          if (!last || last.kind !== 'text') fail('bad-value', '--text-lang goes after a --text-record');
          last.lang = parseString(o.value, '--text-lang');
        }
      }
      const recordsSrc = one('records');
      let fromFile: NdefRecordDraft[] | undefined;
      if (recordsSrc !== undefined) {
        if (fromArgv.length > 0) fail('conflict', '--records with --url / --text-record');
        if (recordsSrc === '-' && requestSrc === '-') fail('conflict', '--records - with --request -');
        let text: string;
        try {
          text = recordsSrc === '-' ? deps.readStdin() : new TextDecoder('utf-8', { fatal: true }).decode(deps.readFile(absPath(recordsSrc, deps.cwd)));
        } catch (e) {
          if (e instanceof UsageError) throw e;
          fileError(`--records: ${errnoOf(e)}`);
        }
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          fail('bad-value', '--records: not valid JSON');
        }
        fromFile = parseDrafts(parsed, 'records');
      }
      let fromJson: NdefRecordDraft[] | undefined;
      if (j('records') !== undefined) fromJson = parseDrafts(j('records'), 'records');
      const jsonUrls = j('url') !== undefined ? parseStringList(j('url'), 'url').map((uri): NdefRecordDraft => ({ kind: 'uri', uri })) : [];
      const jsonLang = j('textLang') !== undefined ? parseString(j('textLang'), 'textLang') : DEFAULT_TEXT_LANG;
      const jsonTexts =
        j('textRecord') !== undefined
          ? parseStringList(j('textRecord'), 'textRecord').map((text): NdefRecordDraft => ({ kind: 'text', text, lang: jsonLang, encoding: 'utf8' }))
          : [];
      if (jsonUrls.length + jsonTexts.length > 0) {
        if (fromJson) fail('conflict', 'records with url / textRecord');
        fromJson = [...jsonUrls, ...jsonTexts];
      }
      const argvRecords = fromArgv.length > 0 ? fromArgv : fromFile;
      const records = merged(argvRecords, fromJson, 'records') ?? [];
      req = { command, common, args: { ...keys(), records, clear: flag('clear', 'clear', false), forgetRefusedPassword: forget() } };
      break;
    }
    case 'write-units': {
      noPositionals();
      const k = one('kind');
      const kind = merged(k !== undefined ? parseKind(k, '--kind') : undefined, j('kind') !== undefined ? parseKind(j('kind'), 'kind') : undefined, 'kind');
      if (!kind) fail('missing-option', '--kind');
      const argvEdits: CliUnitEdit[] = many('unit').map((s, i) => parseUnitSpec(s, `--unit #${i + 1}`));
      if (has('start') || has('hex')) {
        if (!has('start') || !has('hex')) fail('missing-option', '--start and --hex go together');
        const hex = normalizeHex(one('hex') ?? '');
        if (!hex) fail('bad-value', '--hex: hex digits');
        argvEdits.push({ start: parseIntIn(one('start'), '--start', 0, 9999), hex });
      }
      // A new NTAG PWD / PACK or a MIFARE trailer (keys) on the command line would be a
      // secret in argv: only through --request (secrets.ts secretUnitsOf, I4).
      if (argvEdits.length > 0 && secretUnitsOf(kind, argvEdits).length > 0) fail('secret-in-argv', 'PWD / PACK pages and sector trailers go through --request');
      const jsonEdits: CliUnitEdit[] = [];
      if (j('unit') !== undefined) jsonEdits.push(...parseStringList(j('unit'), 'unit').map((s, i) => parseUnitSpec(s, `unit[${i}]`)));
      if (j('edits') !== undefined) {
        const e = j('edits');
        if (!Array.isArray(e)) fail('bad-value', 'edits: an array');
        jsonEdits.push(...e.map((x, i) => parseEdit(x, `edits[${i}]`)));
      }
      if (j('start') !== undefined || j('hex') !== undefined) jsonEdits.push(parseEdit({ start: j('start'), hex: j('hex') }, 'start/hex'));
      const edits = merged(argvEdits.length > 0 ? argvEdits : undefined, jsonEdits.length > 0 ? jsonEdits : undefined, 'edits') ?? [];
      req = {
        command,
        common,
        args: {
          ...keys(),
          kind,
          edits,
          anyTag: flag('any-tag', 'anyTag', false),
          allowProtected: flag('allow-protected', 'allowProtected', false),
          allowIrreversible: flag('allow-irreversible', 'allowIrreversible', false),
          forgetRefusedPassword: forget(),
        },
      };
      break;
    }
    case 'issue': {
      noPositionals();
      const template = path('template', 'template');
      if (!template) fail('missing-option', '--template');
      const row = one('row');
      const rpJson = j('resolvePending');
      const rp = merged<unknown>(one('resolve-pending'), rpJson === null ? undefined : rpJson, 'resolvePending');
      if (rp !== undefined && rp !== 'void') fail('bad-value', '--resolve-pending: void');
      req = {
        command,
        common,
        args: {
          template,
          csv: path('csv', 'csv') ?? null,
          csvRow: merged(row !== undefined ? parseIntIn(row, '--row', 1, 10_000_000) : undefined, j('csvRow') !== undefined && j('csvRow') !== null ? parseIntIn(j('csvRow'), 'csvRow', 1, 10_000_000) : undefined, 'csvRow') ?? null,
          row: j('row') !== undefined && j('row') !== null ? stringMap(j('row'), 'row') : null,
          inputs: j('inputs') !== undefined && j('inputs') !== null ? stringMap(j('inputs'), 'inputs') : null,
          requireBlank: flag('require-blank', 'requireBlank', false),
          resolvePending: rp === 'void' ? 'void' : null,
          preview: flag('preview', 'preview', false),
        },
      };
      break;
    }
    case 'check-template': {
      if (args.positionals.length > 1) fail('bad-value', 'unexpected argument');
      const pos = args.positionals[0] !== undefined ? absPath(args.positionals[0], deps.cwd) : undefined;
      const fromOpt = path('template', 'template');
      if (pos !== undefined && fromOpt !== undefined && pos !== fromOpt) fail('conflict', 'template');
      const template = pos ?? fromOpt;
      if (!template) fail('missing-option', 'template');
      req = { command, common, args: { template, csv: path('csv', 'csv') ?? null } };
      break;
    }
  }
  if (secrets) req = { ...req, secrets };
  return finish(req);
}

// ---------------------------------------------------------------------------
// A request from the reader-owner pipe (the window never sees argv)
// ---------------------------------------------------------------------------

function obj(v: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(v)) fail('bad-value', `${field}: an object`);
  return v;
}

function nullable<T>(v: unknown, f: (x: unknown) => T): T | null {
  return v === null || v === undefined ? null : f(v);
}

function absOrNull(v: unknown, field: string): string | null {
  if (v === null || v === undefined) return null;
  const s = parseString(v, field);
  if (!isAbsolute(s)) fail('bad-value', `${field}: an absolute path`);
  return s;
}

function keySel(a: Record<string, unknown>): CliKeySelection {
  const ids = a.keyIds;
  const labels = a.keyLabels;
  if (!Array.isArray(ids) || !Array.isArray(labels)) fail('bad-value', 'keyIds / keyLabels');
  return { keyIds: ids.map((x, i) => parseString(x, `keyIds[${i}]`)), keyLabels: labels.map((x, i) => parseString(x, `keyLabels[${i}]`)) };
}

function validateCommon(v: unknown): CommonOptions {
  const c = obj(v, 'common');
  const simRaw = c.simulator;
  let simulator: CommonOptions['simulator'] = null;
  if (simRaw !== null && simRaw !== undefined) {
    const s = obj(simRaw, 'common.simulator');
    simulator = { kind: s.kind === null || s.kind === undefined ? null : parseKind(s.kind, 'common.simulator.kind') };
  }
  if (c.output !== 'json' && c.output !== 'text') fail('bad-value', 'common.output');
  if (c.progress !== null && c.progress !== undefined && c.progress !== 'ndjson') fail('bad-value', 'common.progress');
  return {
    output: c.output,
    utf8: parseBool(c.utf8, 'common.utf8'),
    language: nullable(c.language, parseLanguage),
    resultFile: absOrNull(c.resultFile, 'common.resultFile'),
    reader: nullable(c.reader, (x) => parseString(x, 'common.reader')),
    waitSec: parseSeconds(c.waitSec, 'common.waitSec', CLI_MAX_WAIT_SEC),
    newTag: parseBool(c.newTag, 'common.newTag'),
    expectUid: nullable(c.expectUid, (x) => {
      const n = typeof x === 'string' ? normalizeUid(x) : null;
      if (!n || n !== x) fail('bad-value', 'common.expectUid');
      return n;
    }),
    dryRun: parseBool(c.dryRun, 'common.dryRun'),
    verify: parseBool(c.verify, 'common.verify'),
    timeoutSec: nullable(c.timeoutSec, (x) => parseSeconds(x, 'common.timeoutSec', CLI_MAX_TIMEOUT_SEC, false)),
    lockWaitSec: parseSeconds(c.lockWaitSec, 'common.lockWaitSec', CLI_MAX_WAIT_SEC),
    simulator,
    simState: absOrNull(c.simState, 'common.simState'),
    quiet: parseBool(c.quiet, 'common.quiet'),
    progress: c.progress === 'ndjson' ? 'ndjson' : null,
    diagnostics: parseBool(c.diagnostics, 'common.diagnostics'),
  };
}

function validateArgs<K extends CliCommandName>(command: K, v: unknown): CliCommandArgs[K] {
  const a = obj(v, 'args');
  const out = ((): CliCommandArgs[CliCommandName] => {
    switch (command as CliCommandName) {
      case 'help': {
        const topic = a.topic === null || a.topic === undefined ? null : a.topic;
        if (topic !== null && !isCliCommandName(topic)) fail('unknown-command');
        return { topic: topic as CliCommandName | null };
      }
      case 'version':
      case 'list-readers':
      case 'list-keys':
        return {};
      case 'read':
        return {
          ...keySel(a),
          noData: parseBool(a.noData, 'args.noData'),
          kind: nullable(a.kind, (x) => parseKind(x, 'args.kind')),
          details: parseBool(a.details, 'args.details'),
          forgetRefusedPassword: parseBool(a.forgetRefusedPassword, 'args.forgetRefusedPassword'),
        };
      case 'write-ndef':
        return {
          ...keySel(a),
          records: parseDrafts(a.records, 'args.records'),
          clear: parseBool(a.clear, 'args.clear'),
          forgetRefusedPassword: parseBool(a.forgetRefusedPassword, 'args.forgetRefusedPassword'),
        };
      case 'write-units': {
        const edits = a.edits;
        if (!Array.isArray(edits)) fail('bad-value', 'args.edits');
        const parsed = edits.map((x, i) => parseEdit(x, `args.edits[${i}]`));
        return {
          ...keySel(a),
          kind: parseKind(a.kind, 'args.kind'),
          edits: parsed,
          anyTag: parseBool(a.anyTag, 'args.anyTag'),
          allowProtected: parseBool(a.allowProtected, 'args.allowProtected'),
          allowIrreversible: parseBool(a.allowIrreversible, 'args.allowIrreversible'),
          forgetRefusedPassword: parseBool(a.forgetRefusedPassword, 'args.forgetRefusedPassword'),
        };
      }
      case 'issue': {
        const template = absOrNull(a.template, 'args.template');
        if (!template) fail('missing-option', 'args.template');
        if (a.resolvePending !== null && a.resolvePending !== undefined && a.resolvePending !== 'void') fail('bad-value', 'args.resolvePending');
        return {
          template,
          csv: absOrNull(a.csv, 'args.csv'),
          csvRow: nullable(a.csvRow, (x) => parseIntIn(x, 'args.csvRow', 1, 10_000_000)),
          row: nullable(a.row, (x) => stringMap(x, 'args.row')),
          inputs: nullable(a.inputs, (x) => stringMap(x, 'args.inputs')),
          requireBlank: parseBool(a.requireBlank, 'args.requireBlank'),
          resolvePending: a.resolvePending === 'void' ? 'void' : null,
          preview: parseBool(a.preview, 'args.preview'),
        };
      }
      case 'check-template': {
        const template = absOrNull(a.template, 'args.template');
        if (!template) fail('missing-option', 'args.template');
        return { template, csv: absOrNull(a.csv, 'args.csv') };
      }
    }
  })();
  return out as CliCommandArgs[K];
}

export const validateCliRequest: ValidateCliRequest = (value) => {
  try {
    const v = obj(value, 'request');
    if (!isCliCommandName(v.command)) fail('unknown-command');
    const command = v.command;
    let req = { command, common: validateCommon(v.common), args: validateArgs(command, v.args) } as CliRequest;
    if (v.secrets !== undefined) {
      const s = validateSecrets(v.secrets, command);
      if (!s.ok) return { ok: false, outcome: s.outcome };
      if (s.secrets) req = { ...req, secrets: s.secrets };
    }
    return { ok: true, request: finish(req) };
  } catch (e) {
    if (e instanceof UsageError) return { ok: false, outcome: e.outcome };
    throw e;
  }
};
