// The public codes of the `nfcts` command (src/shared/cli.ts): every ErrorCode has
// an exit code, the table is frozen (it is a public API once released), what a
// write reached the tag (wroteOf) and which code wins (23 > 20 > 21 > 22).
// Pure logic: no Electron, no reader. Run: node scripts/run-vitest.cjs run tests/cli-codes.test.ts
import { describe, expect, it } from 'vitest';
import {
  CLI_COMMANDS,
  CLI_MESSAGES,
  CLI_ONLY_CODES,
  CLI_REASONS,
  CLI_RESULT_FORMAT,
  CLI_RESULT_VERSION,
  EXIT_CODES,
  EXIT_OK,
  cliMessage,
  exitCodeOf,
  exitMeaning,
  isCliCode,
  isCliCommandName,
  isCliOnlyCode,
  isCliReason,
  writeCodeOf,
  wroteOf,
} from '@shared/cli';
import type { CliCode, Wrote } from '@shared/cli';
import { ERROR_MESSAGES } from '@shared/errorMessages';
import type { ErrorCode, WriteResult } from '@shared/types';

const ERROR_CODES = Object.keys(ERROR_MESSAGES) as ErrorCode[];

function res(p: Partial<WriteResult>): WriteResult {
  return { uid: '04A1B2C3D4E5F6', written: [], failed: [], verified: null, mismatched: [], aborted: null, notAttempted: [], ...p };
}
const OK = { rejected: false, unknown: false };

describe('exit codes', () => {
  it('every ErrorCode has an exit code (runtime check of the satisfies guard)', () => {
    expect(ERROR_CODES.length).toBeGreaterThan(20);
    for (const code of ERROR_CODES) {
      expect(isCliCode(code), code).toBe(true);
      expect(Number.isInteger(EXIT_CODES[code]), code).toBe(true);
    }
  });

  it('every code (ErrorCode + CLI-only) maps to 1..255, never 0 and never 4 (WRITE_NOT_ALLOWED was dropped)', () => {
    const all = Object.keys(EXIT_CODES) as CliCode[];
    expect(all.sort()).toEqual([...ERROR_CODES, ...CLI_ONLY_CODES].sort());
    for (const code of all) {
      const n = EXIT_CODES[code];
      expect(n, code).toBeGreaterThan(0);
      expect(n, code).toBeLessThanOrEqual(255);
      expect(n, code).not.toBe(4);
    }
    expect('WRITE_NOT_ALLOWED' in EXIT_CODES).toBe(false);
  });

  it('a CLI-only code never shadows an ErrorCode', () => {
    for (const code of CLI_ONLY_CODES) expect(ERROR_CODES).not.toContain(code);
  });

  it('the table is frozen (design-cli §3.3 minus 4; IRREVERSIBLE = 17)', () => {
    expect({ ...EXIT_CODES }).toEqual({
      INTERNAL: 1,
      USAGE: 2,
      INVALID_INPUT: 2,
      APP_RUNNING: 3,
      FILE_ERROR: 5,
      TEMPLATE_INVALID: 5,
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
      WRITE_PARTIAL: 20,
      VERIFY_FAILED: 21,
      NOT_VERIFIED: 22,
      WRITE_UNKNOWN: 23,
      DUPLICATE_UID: 30,
      NOT_BLANK: 31,
      ROW_INVALID: 32,
      ROWS_EXHAUSTED: 33,
      PENDING_UNRESOLVED: 34,
      CANCELLED: 130,
    });
  });

  it('exitCodeOf: null is success (0)', () => {
    expect(EXIT_OK).toBe(0);
    expect(exitCodeOf(null)).toBe(0);
    expect(exitCodeOf('WRITE_PARTIAL')).toBe(20);
    expect(exitCodeOf('CANCELLED')).toBe(130);
  });

  it('exitMeaning: 0 done, 20-23 check the tag, anything else nothing written', () => {
    expect(exitMeaning(0)).toBe('done');
    for (const n of [20, 21, 22, 23]) expect(exitMeaning(n)).toBe('check-tag');
    for (const n of [1, 2, 3, 5, 10, 17, 19, 24, 30, 34, 130]) expect(exitMeaning(n)).toBe('not-written');
    // Only the four "half-written" codes land in 20-23.
    const checkTag = (Object.keys(EXIT_CODES) as CliCode[]).filter((c) => exitMeaning(EXIT_CODES[c]) === 'check-tag').sort();
    expect(checkTag).toEqual(['NOT_VERIFIED', 'VERIFY_FAILED', 'WRITE_PARTIAL', 'WRITE_UNKNOWN']);
  });
});

describe('messages and names', () => {
  it('every CLI-only code has a ja and an en message', () => {
    expect(Object.keys(CLI_MESSAGES).sort()).toEqual([...CLI_ONLY_CODES].sort());
    for (const code of CLI_ONLY_CODES) {
      expect(CLI_MESSAGES[code].ja.trim(), code).not.toBe('');
      expect(CLI_MESSAGES[code].en.trim(), code).not.toBe('');
      expect(CLI_MESSAGES[code].ja, code).not.toBe(CLI_MESSAGES[code].en);
    }
  });

  it('cliMessage: ErrorCode from errorMessages.ts, CLI-only from CLI_MESSAGES', () => {
    expect(cliMessage('NO_CARD', 'ja')).toBe(ERROR_MESSAGES.NO_CARD.ja);
    expect(cliMessage('NO_CARD', 'en')).toBe(ERROR_MESSAGES.NO_CARD.en);
    expect(cliMessage('WRITE_PARTIAL', 'ja')).toBe(CLI_MESSAGES.WRITE_PARTIAL.ja);
    expect(cliMessage('IRREVERSIBLE', 'en')).toBe(CLI_MESSAGES.IRREVERSIBLE.en);
    for (const code of Object.keys(EXIT_CODES) as CliCode[]) {
      expect(cliMessage(code, 'ja'), code).toBeTruthy();
      expect(cliMessage(code, 'en'), code).toBeTruthy();
    }
  });

  it('the Japanese CLI messages keep the screen words (D7 / U7, tests/i18n.test.ts)', () => {
    const banned = [/読み込/u, /かざ/u, /タグ(を|が)外/u, /単位/u, /(?<!スマート|IC |マイナンバー|住民基本台帳|クレジット)カード/u, /\.\.\./u, /�/u];
    for (const code of CLI_ONLY_CODES) {
      for (const re of banned) expect(re.test(CLI_MESSAGES[code].ja), `${code}: ${re.source}`).toBe(false);
      expect(/\bunwritten\b/i.test(CLI_MESSAGES[code].en), code).toBe(false);
    }
  });

  it('format, commands, reasons and the type guards', () => {
    expect(CLI_RESULT_FORMAT).toBe('nfc-tag-studio/cli-result');
    expect(CLI_RESULT_VERSION).toBe(1);
    expect([...CLI_COMMANDS]).toEqual(['help', 'version', 'list-readers', 'list-keys', 'read', 'write-ndef', 'write-units', 'issue', 'check-template']);
    expect(isCliCommandName('read')).toBe(true);
    expect(isCliCommandName('apdu')).toBe(false);
    expect(isCliCode('NO_CARD')).toBe(true);
    expect(isCliCode('USAGE')).toBe(true);
    expect(isCliCode('WRITE_NOT_ALLOWED')).toBe(false);
    expect(isCliCode('toString')).toBe(false);
    expect(isCliOnlyCode('USAGE')).toBe(true);
    expect(isCliOnlyCode('NO_CARD')).toBe(false);
    expect(new Set(CLI_REASONS).size).toBe(CLI_REASONS.length);
    for (const r of ['gui-busy', 'needs-allow-irreversible', 'no-secure-storage', 'refused-before', 'secret-in-argv', 'not-contactless']) {
      expect(isCliReason(r), r).toBe(true);
    }
    expect(isCliReason('nope')).toBe(false);
  });
});

// Every shape a writeTag call can end in (contract.ts), with what reached the tag
// and the code. `exit` is what the caller learns from the exit code alone.
const CASES: { name: string; res: WriteResult | null; flags?: Partial<typeof OK> & { rejectedCode?: ErrorCode; planned?: number[] }; wrote: Wrote; code: CliCode | null }[] = [
  { name: 'OpError rejection (before the first unit)', res: null, flags: { rejected: true, rejectedCode: 'UID_MISMATCH' }, wrote: 'none', code: 'UID_MISMATCH' },
  { name: 'OpError rejection without a code', res: null, flags: { rejected: true }, wrote: 'none', code: 'INTERNAL' },
  {
    name: 'not an OpError while writing (wins over everything)',
    res: res({ written: [4], failed: [{ unit: 5, error: 'WRITE_FAILED' }], notAttempted: [6], aborted: 'CARD_REMOVED', verified: false, mismatched: [4] }),
    flags: { unknown: true },
    wrote: 'unknown',
    code: 'WRITE_UNKNOWN',
  },
  { name: 'not an OpError, no result', res: null, flags: { unknown: true }, wrote: 'unknown', code: 'WRITE_UNKNOWN' },
  { name: 'no result and no flag', res: null, wrote: 'none', code: 'INTERNAL' },
  { name: 'nothing to write', res: res({ verified: true }), wrote: 'none', code: null },
  { name: 'the first unit refused', res: res({ failed: [{ unit: 4, error: 'ACCESS_DENIED' }], notAttempted: [5, 6] }), wrote: 'none', code: 'WRITE_FAILED' },
  { name: 'removed before the first unit', res: res({ aborted: 'CARD_REMOVED', notAttempted: [4, 5] }), wrote: 'none', code: 'CARD_REMOVED' },
  // 番人（2026-11-22 review「最初の単位を送っている途中でタグが離れると wrote none・19」）: runUnitWrites puts the
  // unit cut mid-write into `failed` (its outcome is unknown). It may be on the tag: never "nothing written".
  {
    name: 'removed while the first unit was sent (it may be on the tag)',
    res: res({ failed: [{ unit: 4, error: 'CARD_REMOVED' }], aborted: 'CARD_REMOVED', notAttempted: [5, 6] }),
    wrote: 'partial',
    code: 'WRITE_PARTIAL',
  },
  {
    name: 'the only unit cut mid-write (stopped answering)',
    res: res({ failed: [{ unit: 4, error: 'CARD_UNRESPONSIVE' }], aborted: 'CARD_UNRESPONSIVE' }),
    wrote: 'partial',
    code: 'WRITE_PARTIAL',
  },
  {
    name: 'refused units, then the tag was found gone (which refusals were the tag leaving is unknown)',
    res: res({ failed: [{ unit: 4, error: 'WRITE_FAILED' }, { unit: 5, error: 'WRITE_FAILED' }], aborted: 'CARD_REMOVED' }),
    wrote: 'partial',
    code: 'WRITE_PARTIAL',
  },
  {
    name: 'a refusal that stopped the write (not a lost link): nothing written',
    res: res({ failed: [{ unit: 4, error: 'ACCESS_DENIED' }], notAttempted: [5, 6], aborted: 'ACCESS_DENIED' }),
    wrote: 'none',
    code: 'WRITE_FAILED',
  },
  {
    name: 'with the plan: a unit neither written, failed nor left untried was in flight',
    res: res({ aborted: 'CARD_REMOVED', notAttempted: [5, 6] }),
    flags: { planned: [4, 5, 6] },
    wrote: 'partial',
    code: 'WRITE_PARTIAL',
  },
  {
    name: 'with the plan: every unit left untried -> nothing written',
    res: res({ aborted: 'CARD_REMOVED', notAttempted: [4, 5, 6] }),
    flags: { planned: [4, 5, 6] },
    wrote: 'none',
    code: 'CARD_REMOVED',
  },
  { name: 'all written and verified', res: res({ written: [4, 5, 6], verified: true }), wrote: 'all', code: null },
  { name: 'all written, verify off', res: res({ written: [4, 5, 6], verified: null }), wrote: 'all', code: null },
  {
    name: 'all written, removed during the read-back (NOT_VERIFIED)',
    res: res({ written: [4, 5, 6], verified: false, aborted: 'CARD_REMOVED' }),
    wrote: 'all',
    code: 'NOT_VERIFIED',
  },
  { name: 'removed mid-write', res: res({ written: [4, 5], notAttempted: [6], aborted: 'CARD_REMOVED' }), wrote: 'partial', code: 'WRITE_PARTIAL' },
  {
    name: 'a unit refused mid-way, then stopped',
    res: res({ written: [4], failed: [{ unit: 5, error: 'ACCESS_DENIED' }], notAttempted: [6], aborted: 'ACCESS_DENIED' }),
    wrote: 'partial',
    code: 'WRITE_PARTIAL',
  },
  {
    name: 'a unit refused, the rest written, read-back differs (20 > 21)',
    res: res({ written: [4, 6], failed: [{ unit: 5, error: 'WRITE_FAILED' }], verified: false, mismatched: [5] }),
    wrote: 'partial',
    code: 'WRITE_PARTIAL',
  },
  { name: 'all sent, read-back differs', res: res({ written: [4, 5, 6], verified: false, mismatched: [5] }), wrote: 'partial', code: 'VERIFY_FAILED' },
  {
    name: 'read-back differs, then removed (21 > 22)',
    res: res({ written: [4, 5, 6], verified: false, mismatched: [5], aborted: 'CARD_REMOVED' }),
    wrote: 'partial',
    code: 'VERIFY_FAILED',
  },
];

describe('wroteOf / writeCodeOf', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const flags = { ...OK, ...c.flags };
      expect(wroteOf(c.res, flags)).toBe(c.wrote);
      expect(writeCodeOf(c.res, flags)).toBe(c.code);
    });
  }

  it('the exit code alone tells the caller whether the tag must be checked', () => {
    for (const c of CASES) {
      const flags = { ...OK, ...c.flags };
      const meaning = exitMeaning(exitCodeOf(writeCodeOf(c.res, flags)));
      const wrote = wroteOf(c.res, flags);
      if (wrote === 'none') expect(meaning, c.name).not.toBe('check-tag');
      if (wrote === 'partial' || wrote === 'unknown') expect(meaning, c.name).toBe('check-tag');
      if (wrote === 'all') expect(meaning, c.name).toBe(c.code === 'NOT_VERIFIED' ? 'check-tag' : 'done');
    }
  });

  it('rejected wins over a result (contract: an OpError means nothing was sent)', () => {
    const r = res({ written: [4] });
    expect(wroteOf(r, { rejected: true, unknown: false })).toBe('none');
    expect(writeCodeOf(r, { rejected: true, unknown: false, rejectedCode: 'BUSY' })).toBe('BUSY');
  });
});
