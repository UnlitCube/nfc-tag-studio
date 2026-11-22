// The command line after `--cli --` -> ParsedArgs (design-cli §1.1 / §2.1).
// Owner: cli-commands (担当 2).
//
//   "NFC Tag Studio.exe" [--user-data-dir=<dir>] --cli -- [options] <command> [options] [positionals]
//
// Only the shape is checked here (the separator, known option names, values present).
// Which options a command takes, ranges and the merge with --request: request.ts.
//  - Nothing after `--` reaches Chromium (M11: `--type=renderer` anywhere before it
//    kills the process before JS runs), so `--` is required.
//  - Options may come before the command word (nfcts.cmd puts `--text` first).
//  - The trap names (--password ...) stop with USAGE secret-in-argv and their value is
//    never echoed - no argv value is ever put into an outcome (I4).
import { isCliCommandName } from '@shared/cli';
import type { CliCommandName, CliReason } from '@shared/cli';
import { TAG_KINDS } from '@shared/tags';
import type { CommandOutcome, ParseArgv, ParsedOption } from './types';
import { isSecretOptionName } from './secrets';

/** flag = no value; value = one value (next token or `=`); kind = an optional TagKind value (--simulator [kind]). */
export type OptionArity = 'flag' | 'value' | 'kind';

export interface OptionSpec {
  arity: OptionArity;
  /** Commands that take it; 'all' = a common option (design-cli §2.1). */
  commands: readonly CliCommandName[] | 'all';
  /** May be given more than once (each value kept, in order). */
  repeat?: boolean;
}

const KEYS_CMDS = ['read', 'write-ndef', 'write-units'] as const;

/** Every option of v1, without the dashes. */
export const OPTION_SPECS: Readonly<Record<string, OptionSpec>> = {
  // --- common (§2.1)
  json: { arity: 'flag', commands: 'all', repeat: true },
  text: { arity: 'flag', commands: 'all', repeat: true },
  utf8: { arity: 'flag', commands: 'all' },
  language: { arity: 'value', commands: 'all' },
  request: { arity: 'value', commands: 'all' },
  'result-file': { arity: 'value', commands: 'all' },
  reader: { arity: 'value', commands: 'all' },
  wait: { arity: 'value', commands: 'all' },
  'new-tag': { arity: 'flag', commands: 'all' },
  'expect-uid': { arity: 'value', commands: 'all' },
  'dry-run': { arity: 'flag', commands: 'all' },
  'no-verify': { arity: 'flag', commands: 'all' },
  timeout: { arity: 'value', commands: 'all' },
  'lock-wait': { arity: 'value', commands: 'all' },
  simulator: { arity: 'kind', commands: 'all' },
  'sim-state': { arity: 'value', commands: 'all' },
  quiet: { arity: 'flag', commands: 'all' },
  progress: { arity: 'value', commands: 'all' },
  diagnostics: { arity: 'flag', commands: 'all' },
  // --- keys (read / write-ndef / write-units)
  'key-id': { arity: 'value', commands: KEYS_CMDS, repeat: true },
  'key-label': { arity: 'value', commands: KEYS_CMDS, repeat: true },
  'forget-refused-password': { arity: 'flag', commands: KEYS_CMDS },
  // --- read
  'no-data': { arity: 'flag', commands: ['read'] },
  details: { arity: 'flag', commands: ['read'] },
  kind: { arity: 'value', commands: ['read', 'write-units'] },
  // --- write-ndef (`--text` is the output format: a text record is --text-record)
  url: { arity: 'value', commands: ['write-ndef'], repeat: true },
  'text-record': { arity: 'value', commands: ['write-ndef'], repeat: true },
  'text-lang': { arity: 'value', commands: ['write-ndef'], repeat: true },
  records: { arity: 'value', commands: ['write-ndef'] },
  clear: { arity: 'flag', commands: ['write-ndef'] },
  // --- write-units
  unit: { arity: 'value', commands: ['write-units'], repeat: true },
  start: { arity: 'value', commands: ['write-units'] },
  hex: { arity: 'value', commands: ['write-units'] },
  'any-tag': { arity: 'flag', commands: ['write-units'] },
  'allow-protected': { arity: 'flag', commands: ['write-units'] },
  'allow-irreversible': { arity: 'flag', commands: ['write-units'] },
  // --- issue / check-template (design-cli §5)
  template: { arity: 'value', commands: ['issue', 'check-template'] },
  csv: { arity: 'value', commands: ['issue', 'check-template'] },
  row: { arity: 'value', commands: ['issue'] },
  'require-blank': { arity: 'flag', commands: ['issue'] },
  'resolve-pending': { arity: 'value', commands: ['issue'] },
  preview: { arity: 'flag', commands: ['issue'] },
};

/** Names Chromium / Node read (design-cli §2.1): never options of ours. */
const RESERVED_EXACT = new Set(['lang', 'type', 'js-flags', 'no-sandbox', 'v', 'inspect', 'user-data-dir']);
const RESERVED_PREFIX = ['inspect', 'remote-debugging', 'enable-', 'disable-', 'js-flags'];

export function isReservedOptionName(name: string): boolean {
  const n = name.toLowerCase();
  return RESERVED_EXACT.has(n) || RESERVED_PREFIX.some((p) => n.startsWith(p));
}

/** An option name worth repeating back to the operator (never anything that could be a value). */
export function safeOptionName(name: string): string | null {
  return /^[a-z][a-z0-9-]{0,39}$/.test(name) && !/^[0-9a-f]{8,}$/i.test(name.replace(/-/g, '')) ? name : null;
}

export function usage(reason: CliReason, detail: string | null = null): CommandOutcome {
  return { code: 'USAGE', reason, detail };
}

const KIND_SET = new Set<string>(TAG_KINDS);

/** `--user-data-dir=<dir>` before `--` (the only Chromium switch we read). */
function userDataDirOf(before: readonly string[]): string | null {
  let dir: string | null = null;
  for (const a of before) {
    if (a.startsWith('--user-data-dir=')) dir = a.slice('--user-data-dir='.length);
  }
  return dir && dir.length > 0 ? dir : null;
}

/**
 * `--user-data-dir <dir>` (a space, no `=`): Chromium reads only the `=` form, so Electron
 * kept the default userData while we counted it as another one (2026-11-22 review: an
 * `issue --simulator` then wrote virtual UIDs into the real issue log). Refused.
 */
const USER_DATA_DIR_SPACED = usage('bad-value', 'write it as --user-data-dir=<folder> (Electron ignores "--user-data-dir <folder>")');

/**
 * `opts.defaultApp` (development: argv = [electron, <app dir>, ...]) / `isPackaged`
 * (argv = [exe, ...]) only decide where the app's own arguments start; whatever
 * Electron puts before `--cli` is not ours.
 */
export const parseArgv: ParseArgv = (argv, opts) => {
  const first = opts.defaultApp && !opts.isPackaged ? 2 : 1;
  const cli = argv.indexOf('--cli', Math.min(first, argv.length));
  const cliAt = cli >= 0 ? cli : argv.indexOf('--cli');
  if (cliAt < 0) return { ok: false, outcome: usage('missing-separator') };
  const sep = argv.indexOf('--', cliAt + 1);
  if (sep < 0) return { ok: false, outcome: usage('missing-separator') };
  if (argv.slice(Math.min(first, cliAt), sep).some((a) => a.toLowerCase() === '--user-data-dir')) {
    return { ok: false, outcome: { ...USER_DATA_DIR_SPACED } };
  }
  // Between --cli and --: nothing but --user-data-dir= (a forgotten `--` otherwise).
  for (let i = cliAt + 1; i < sep; i++) {
    const a = argv[i];
    if (a.startsWith('--user-data-dir=')) continue;
    const name = a.replace(/^-+/, '').split('=')[0];
    if (isSecretOptionName(name)) return { ok: false, outcome: usage('secret-in-argv') };
    return { ok: false, outcome: usage('missing-separator') };
  }
  const userDataDir = userDataDirOf(argv.slice(0, sep));
  const rest = argv.slice(sep + 1);

  // The trap names first, wherever they are (value never echoed, not even its length).
  for (const a of rest) {
    if (!a.startsWith('-') || a === '-') continue;
    const name = a.replace(/^-+/, '').split('=')[0];
    if (isSecretOptionName(name)) return { ok: false, outcome: usage('secret-in-argv') };
  }

  let command: CliCommandName | null = null;
  const options: ParsedOption[] = [];
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') {
      // A second `--`: everything after it is positional.
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (a.startsWith('-') && a !== '-') {
      if (!a.startsWith('--')) return { ok: false, outcome: usage('unknown-option', safeOptionName(a.replace(/^-+/, '')) ? `-${a.replace(/^-+/, '')}` : null) };
      const eq = a.indexOf('=');
      const name = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
      const inline = eq >= 0 ? a.slice(eq + 1) : null;
      if (name.length === 0) return { ok: false, outcome: usage('unknown-option') };
      if (isReservedOptionName(name)) return { ok: false, outcome: usage('reserved-option', safeOptionName(name) ? `--${name}` : null) };
      const spec = OPTION_SPECS[name];
      if (!spec) return { ok: false, outcome: usage('unknown-option', safeOptionName(name) ? `--${name}` : null) };
      if (spec.arity === 'flag') {
        if (inline !== null) return { ok: false, outcome: usage('bad-value', `--${name} takes no value`) };
        options.push({ name, value: null });
      } else if (spec.arity === 'kind') {
        if (inline !== null) options.push({ name, value: inline });
        else if (i + 1 < rest.length && KIND_SET.has(rest[i + 1].toUpperCase())) options.push({ name, value: rest[++i] });
        else options.push({ name, value: null });
      } else {
        let value = inline;
        if (value === null) {
          const next = rest[i + 1];
          // `-` is a value (stdin); another option is not (write it as --name=--x if needed).
          if (next === undefined || (next.startsWith('--') && next !== '-')) return { ok: false, outcome: usage('missing-option', `--${name} needs a value`) };
          value = next;
          i++;
        }
        options.push({ name, value });
      }
      continue;
    }
    if (command === null && positionals.length === 0) {
      if (!isCliCommandName(a)) return { ok: false, outcome: usage('unknown-command', /^[a-z][a-z-]{0,30}$/.test(a) ? a : null) };
      command = a;
      continue;
    }
    positionals.push(a);
  }
  return { ok: true, args: { userDataDir, command, options, positionals } };
};
