// Secrets on the command line and in --request (design-cli §2.1 / §4.3, design-cli-delta 変更 A).
// Owner: cli-safety (担当 4). Implementation 2026-11-22.
//
// The only way in for a secret is `secrets` in the --request JSON (stdin or a file):
// never argv (task manager, audit log 4688, EDR, the PowerShell history keep it) and
// never environment variables (inherited by child processes). A secret is never
// echoed: no message, detail, history line or output carries its value (I4) - not
// even the name of an unknown field, which could itself be the value.
import type { CliCommandName } from '@shared/cli';
import { isMifare, isNtag, mifareIsTrailer, ntagPages, specFor, type TagKind } from '@shared/tags';
import type { CliSecrets, CliUnitEdit, CommandOutcome } from './types';

/** Options that would put a secret in argv: USAGE (secret-in-argv), the value never echoed (design-cli §2.1). */
export const SECRET_OPTION_NAMES = ['password', 'pwd', 'pin', 'pack', 'key-hex', 'secret'] as const;

/** Real options whose name looks like a secret but which carry no value (flags). */
const NOT_SECRET_OPTION_NAMES: readonly string[] = ['forget-refused-password'];

/**
 * Names that end in a secret word: `--ntag-password`, `--new-pwd`, `--key-a`,
 * `--mifare-key` ... (so the value after one is never reported as a stray positional).
 */
const SECRET_OPTION_RE = /(^|-)(password|passwd|passphrase|pwd|pin|pack|secret|key-?hex|raw-key|mifare-key|ntag-key|key-a|key-b)$/;

/**
 * `name` without the dashes, e.g. 'password'. True for SECRET_OPTION_NAMES and for
 * other names that end in a secret word (`ntag-password`, `key-a`, `mifare-key` ...),
 * except the real flag `forget-refused-password`.
 */
export function isSecretOptionName(name: string): boolean {
  const n = name.replace(/^-+/, '').toLowerCase();
  if (NOT_SECRET_OPTION_NAMES.includes(n)) return false;
  if ((SECRET_OPTION_NAMES as readonly string[]).includes(n)) return true;
  return SECRET_OPTION_RE.test(n);
}

/** A --key-id that is really a raw MIFARE key (12 hex digits): refused without echoing it. */
export function looksLikeRawKey(value: string): boolean {
  const s = value
    .trim()
    .replace(/^0x/i, '')
    .replace(/[\s:-]/g, '');
  return /^[0-9a-f]{12}$/i.test(s);
}

/** Commands that take `secrets` (ReadOptions.ntagPassword / WriteRequest.ntagPassword). */
export const SECRET_COMMANDS: readonly CliCommandName[] = ['read', 'write-ndef', 'write-units'];

/** Fields of `secrets` (only these are accepted). */
const SECRET_FIELDS = ['ntagPassword'] as const;

/** Wrong field names people are likely to try: named in the detail (from this list, never from the input). */
const LIKELY_WRONG_FIELDS: readonly string[] = ['password', 'pwd', 'ntagPwd', 'ntag_password', 'pin', 'pack', 'key', 'keyHex', 'mifareKey', 'keyA', 'keyB', 'secret'];

/**
 * Top-level --request fields that look like a secret put in the wrong place (e.g.
 * "ntagPassword" or "password" next to "command"): request.ts refuses them with
 * USAGE and a hint to use `secrets.ntagPassword`, without echoing the value.
 */
export function isSecretRequestField(name: string): boolean {
  if ((SECRET_FIELDS as readonly string[]).includes(name)) return true;
  if (LIKELY_WRONG_FIELDS.includes(name)) return true;
  const kebab = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase();
  return isSecretOptionName(kebab);
}

function usage(reason: 'bad-value' | 'unknown-option' | 'conflict', detail: string): { ok: false; outcome: CommandOutcome } {
  return { ok: false, outcome: { code: 'USAGE', reason, detail } };
}

/** NTAG password as PWD_AUTH sends it: separators removed, uppercase, 8 hex digits (4 bytes); null when not. */
export function normalizeNtagPassword(value: string): string | null {
  const s = value.replace(/[\s:-]/g, '').toUpperCase();
  return /^[0-9A-F]{8}$/.test(s) ? s : null;
}

/**
 * request.secrets -> normalised (ntagPassword = 8 hex digits, uppercase), or USAGE without the value.
 *  - undefined / null / {} (or every field null) -> no secrets (undefined)
 *  - not an object, a field that is not a string -> USAGE bad-value
 *  - an unknown field -> USAGE unknown-option (named only when it is one of the usual wrong names)
 *  - `command` given and it takes no secrets (anything but read / write-ndef / write-units) -> USAGE conflict
 */
export function validateSecrets(
  value: unknown,
  command?: CliCommandName,
): { ok: true; secrets: CliSecrets | undefined } | { ok: false; outcome: CommandOutcome } {
  if (value === undefined || value === null) return { ok: true, secrets: undefined };
  if (typeof value !== 'object' || Array.isArray(value)) return usage('bad-value', 'secrets must be a JSON object');
  const out: CliSecrets = {};
  for (const [name, v] of Object.entries(value as Record<string, unknown>)) {
    if (!(SECRET_FIELDS as readonly string[]).includes(name)) {
      const named = LIKELY_WRONG_FIELDS.find((f) => f === name);
      return usage(
        'unknown-option',
        named !== undefined
          ? `secrets.${named} is not accepted: the only field is secrets.ntagPassword`
          : 'secrets has an unknown field: the only field is secrets.ntagPassword',
      );
    }
    if (v === null || v === undefined) continue;
    if (typeof v !== 'string') return usage('bad-value', 'secrets.ntagPassword must be a string of 8 hex digits');
    const pw = normalizeNtagPassword(v);
    if (pw === null) return usage('bad-value', 'secrets.ntagPassword must be 8 hex digits (4 bytes)');
    out.ntagPassword = pw;
  }
  if (out.ntagPassword === undefined) return { ok: true, secrets: undefined };
  if (command !== undefined && !SECRET_COMMANDS.includes(command)) {
    return usage('conflict', `${command} takes no secrets (only read, write-ndef and write-units use secrets.ntagPassword)`);
  }
  return { ok: true, secrets: out };
}

/**
 * The units of `edits` (write-units) that would carry a secret: the NTAG PWD and
 * PACK pages, every MIFARE sector trailer (key A / key B). Given in argv (`--unit` /
 * `--start --hex`), their hex would be a new password or key on the command line:
 * argv.ts / request.ts refuse that with USAGE (secret-in-argv) and point to
 * --request; output.ts never prints their bytes (redactSecrets). Ascending.
 */
export function secretUnitsOf(kind: TagKind, edits: readonly CliUnitEdit[]): number[] {
  const spec = specFor(kind);
  const out = new Set<number>();
  for (const e of edits) {
    const count = Math.ceil(e.hex.length / 2 / spec.unitSize);
    for (let u = e.start; u < e.start + count && u < spec.unitCount; u++) {
      if (isNtag(kind)) {
        const p = ntagPages(kind);
        if (u === p.pwd || u === p.pack) out.add(u);
      } else if (isMifare(kind) && mifareIsTrailer(u)) {
        out.add(u);
      }
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}
