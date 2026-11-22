// Secrets of the `nfcts` command (src/main/cli/secrets.ts, design-cli §2.1 / §4.3,
// design-cli-delta 変更 A): the only way in is `secrets` in the --request JSON, never
// argv and never environment variables, and a secret is never echoed (I4).
// Pure logic: no Electron, no reader. Run: node scripts/run-vitest.cjs run tests/cli-secrets.test.ts
import { describe, expect, it } from 'vitest';
import {
  SECRET_COMMANDS,
  SECRET_OPTION_NAMES,
  isSecretOptionName,
  isSecretRequestField,
  looksLikeRawKey,
  normalizeNtagPassword,
  secretUnitsOf,
  validateSecrets,
} from '../src/main/cli/secrets';
import { CLI_COMMANDS } from '@shared/cli';

/** Every option name the design gives a real meaning (design-cli §2.1 / §2.3 / §5, delta 変更 A). */
const REAL_OPTIONS = [
  'json', 'text', 'utf8', 'language', 'request', 'result-file', 'reader', 'wait', 'new-tag', 'expect-uid',
  'dry-run', 'no-verify', 'timeout', 'lock-wait', 'simulator', 'sim-state', 'quiet', 'progress', 'diagnostics',
  'key-id', 'key-label', 'no-data', 'kind', 'details', 'forget-refused-password', 'url', 'text-lang', 'records',
  'clear', 'unit', 'start', 'hex', 'any-tag', 'allow-protected', 'allow-irreversible', 'template', 'csv', 'row',
  'require-blank', 'resolve-pending', 'preview', 'user-data-dir',
];

describe('argv: names that would carry a secret (secret-in-argv)', () => {
  it('the contract list, with or without dashes, any case', () => {
    for (const n of SECRET_OPTION_NAMES) {
      expect(isSecretOptionName(n), n).toBe(true);
      expect(isSecretOptionName(`--${n}`), n).toBe(true);
      expect(isSecretOptionName(n.toUpperCase()), n).toBe(true);
    }
  });

  it('other names that end in a secret word are caught too (the value after them is never a stray positional)', () => {
    for (const n of ['ntag-password', 'new-password', 'passwd', 'new-pwd', 'ntag-pwd', 'mifare-key', 'key-a', 'key-b', 'keyhex', 'raw-key', 'api-secret', 'ntag-pin', 'ntag-pack']) {
      expect(isSecretOptionName(n), n).toBe(true);
    }
  });

  it('no real option is taken for a secret (forget-refused-password is a flag)', () => {
    for (const n of REAL_OPTIONS) expect(isSecretOptionName(n), n).toBe(false);
    for (const n of ['spin', 'pinned', 'package', 'keyid', 'hex']) expect(isSecretOptionName(n), n).toBe(false);
  });
});

describe('argv: a --key-id that is a raw MIFARE key', () => {
  it('12 hex digits, with or without separators / 0x', () => {
    for (const v of ['FFFFFFFFFFFF', 'a0a1a2a3a4a5', 'FF:FF:FF:FF:FF:FF', 'ff ff ff ff ff ff', 'D3-F7-D3-F7-D3-F7', '0xA0A1A2A3A4A5', ' FFFFFFFFFFFF ']) {
      expect(looksLikeRawKey(v), v).toBe(true);
    }
  });

  it('key-store ids and labels are not keys', () => {
    for (const v of ['key-A1B2C3D4E5F6', 'builtin-default', 'builtin-mad', '会員証の鍵', 'FFFFFFFFFFF', 'FFFFFFFFFFFFF', 'GFFFFFFFFFFF', '']) {
      expect(looksLikeRawKey(v), v).toBe(false);
    }
  });
});

describe('--request: secrets', () => {
  it('no secrets: undefined / null / {} / a null field', () => {
    for (const v of [undefined, null, {}, { ntagPassword: null }]) expect(validateSecrets(v)).toEqual({ ok: true, secrets: undefined });
  });

  it('ntagPassword is normalised to 8 uppercase hex digits', () => {
    expect(validateSecrets({ ntagPassword: '1a2b3c4d' })).toEqual({ ok: true, secrets: { ntagPassword: '1A2B3C4D' } });
    expect(validateSecrets({ ntagPassword: '1A:2B:3C:4D' })).toEqual({ ok: true, secrets: { ntagPassword: '1A2B3C4D' } });
    expect(validateSecrets({ ntagPassword: ' 1a 2b 3c 4d ' })).toEqual({ ok: true, secrets: { ntagPassword: '1A2B3C4D' } });
    expect(normalizeNtagPassword('ffffffff')).toBe('FFFFFFFF');
    expect(normalizeNtagPassword('FFFFFFF')).toBe(null);
  });

  it('a bad value is USAGE (bad-value), and the value never appears in the outcome (I4)', () => {
    const bad: unknown[] = [
      { ntagPassword: '1A2B3C4' }, // 7 digits
      { ntagPassword: '1A2B3C4D5E' }, // 10 digits
      { ntagPassword: 'S3CRETPW' }, // not hex
      { ntagPassword: 0x1a2b3c4d },
      { ntagPassword: ['1A2B3C4D'] },
      'S3CRETPW',
      ['1A2B3C4D'],
      42,
    ];
    for (const v of bad) {
      const r = validateSecrets(v);
      expect(r.ok, JSON.stringify(v)).toBe(false);
      if (r.ok) continue;
      expect(r.outcome.code).toBe('USAGE');
      expect(r.outcome.reason).toBe('bad-value');
      const text = JSON.stringify(r.outcome);
      for (const s of ['1A2B3C4', '1A2B3C4D5E', 'S3CRETPW', String(0x1a2b3c4d)]) expect(text).not.toContain(s);
    }
  });

  it('an unknown field is USAGE (unknown-option); only names from our own list are named, never one from the input', () => {
    const r1 = validateSecrets({ password: 'S3CRETPW' });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.outcome).toMatchObject({ code: 'USAGE', reason: 'unknown-option' });
      expect(r1.outcome.detail).toContain('secrets.password');
      expect(r1.outcome.detail).toContain('secrets.ntagPassword');
      expect(JSON.stringify(r1.outcome)).not.toContain('S3CRETPW');
    }
    // the field NAME could itself be the secret
    const r2 = validateSecrets({ DEADBEEF: true });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.outcome).toMatchObject({ code: 'USAGE', reason: 'unknown-option' });
      expect(JSON.stringify(r2.outcome)).not.toContain('DEADBEEF');
    }
    // a valid password next to an unknown field: still refused, still not echoed
    const r3 = validateSecrets({ ntagPassword: '1A2B3C4D', keyHex: 'FFFFFFFFFFFF' });
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      const text = JSON.stringify(r3.outcome);
      expect(text).not.toContain('1A2B3C4D');
      expect(text).not.toContain('FFFFFFFFFFFF');
    }
  });

  it('only read / write-ndef / write-units take a password; another command with one is USAGE (conflict)', () => {
    expect([...SECRET_COMMANDS].sort()).toEqual(['read', 'write-ndef', 'write-units']);
    for (const command of CLI_COMMANDS) {
      const r = validateSecrets({ ntagPassword: '1A2B3C4D' }, command);
      if (SECRET_COMMANDS.includes(command)) expect(r, command).toEqual({ ok: true, secrets: { ntagPassword: '1A2B3C4D' } });
      else {
        expect(r.ok, command).toBe(false);
        if (!r.ok) {
          expect(r.outcome).toMatchObject({ code: 'USAGE', reason: 'conflict' });
          expect(JSON.stringify(r.outcome)).not.toContain('1A2B3C4D');
        }
      }
    }
    // no password: every command is fine
    for (const command of CLI_COMMANDS) expect(validateSecrets({}, command)).toEqual({ ok: true, secrets: undefined });
  });
});

describe('--request: a secret outside `secrets`', () => {
  it('ntagPassword / password / keyHex next to "command" are caught', () => {
    for (const n of ['ntagPassword', 'password', 'pwd', 'ntagPwd', 'keyHex', 'mifareKey', 'keyA', 'pin', 'pack', 'secret', 'newPassword']) {
      expect(isSecretRequestField(n), n).toBe(true);
    }
  });

  it('the real request fields are not', () => {
    for (const n of [
      'command', 'reader', 'wait', 'newTag', 'expectUid', 'dryRun', 'verify', 'records', 'url', 'text', 'keyIds', 'keyLabels',
      'kind', 'edits', 'unit', 'start', 'hex', 'anyTag', 'allowProtected', 'allowIrreversible', 'forgetRefusedPassword',
      'template', 'csv', 'row', 'inputs', 'requireBlank', 'resolvePending', 'preview', 'secrets', 'details', 'noData', 'clear',
    ]) {
      expect(isSecretRequestField(n), n).toBe(false);
    }
  });
});

describe('write-units: the units whose hex would be a password or a key', () => {
  it('NTAG: the PWD and PACK pages, also when an edit flows into them', () => {
    // NTAG213: CFG0 41, CFG1 42, PWD 43, PACK 44
    expect(secretUnitsOf('NTAG213', [{ start: 43, hex: '1A2B3C4D' }])).toEqual([43]);
    expect(secretUnitsOf('NTAG213', [{ start: 42, hex: '00'.repeat(12) }])).toEqual([43, 44]);
    expect(secretUnitsOf('NTAG213', [{ start: 4, hex: '00'.repeat(8) }, { start: 41, hex: '00'.repeat(4) }])).toEqual([]);
    expect(secretUnitsOf('NTAG215', [{ start: 133, hex: '00'.repeat(8) }])).toEqual([133, 134]);
  });

  it('MIFARE: every sector trailer (key A / key B), data blocks are not', () => {
    expect(secretUnitsOf('MIFARE_CLASSIC_1K', [{ start: 7, hex: 'FF'.repeat(16) }])).toEqual([7]);
    expect(secretUnitsOf('MIFARE_CLASSIC_1K', [{ start: 4, hex: '00'.repeat(64) }])).toEqual([7]);
    expect(secretUnitsOf('MIFARE_CLASSIC_1K', [{ start: 4, hex: '00'.repeat(48) }])).toEqual([]);
    expect(secretUnitsOf('MIFARE_CLASSIC_4K', [{ start: 143, hex: '00'.repeat(16) }])).toEqual([143]); // sector 32 (16 blocks) trailer
  });

  it('FeliCa Lite-S: no key in the grid', () => {
    expect(secretUnitsOf('FELICA_LITE_S', [{ start: 0, hex: '00'.repeat(16 * 16) }])).toEqual([]);
  });
});
