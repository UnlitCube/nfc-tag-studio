// What stdout carries (src/main/cli/output.ts) and the words for people
// (src/main/cli/messages.ts): one JSON value, ASCII by default (M8: PowerShell 5.1 /
// CP932), the documented key order, the message of a reason, `wrote` / `write` only
// for the write commands, and the screen's word rules (U7 / D7) on every sentence.
// Run: node scripts/run-vitest.cjs run tests/cli-output.test.ts
import { describe, expect, it } from 'vitest';
import { CLI_REASONS, cliMessage } from '@shared/cli';
import type { CliProgressEvent, CliResult } from '@shared/cli';
import { escapeNonAscii, formatResult, outcomeOfError, planWarnings, renderResult } from '../src/main/cli/output';
import { CLI_TEXT, REASON_TEXT, allCliTexts, helpText, progressText } from '../src/main/cli/messages';
import { OpError } from '../src/main/errors';
import type { CommandOutcome, RenderMeta } from '../src/main/cli/types';

const META: RenderMeta = { command: 'read', app: '0.1.3', lang: 'ja', via: 'local', elapsedMs: 12.4 };

function render(o: CommandOutcome, meta: Partial<RenderMeta> = {}): CliResult {
  return renderResult(o, { ...META, ...meta });
}

describe('renderResult', () => {
  it('success: the documented keys in the documented order, no wrote / write for a read', () => {
    const r = render({ code: null, result: { x: 1 } });
    expect(Object.keys(r)).toEqual(['format', 'version', 'app', 'ok', 'command', 'exitCode', 'error', 'via', 'reader', 'tag', 'result', 'warnings', 'elapsedMs']);
    expect(r).toMatchObject({ format: 'nfc-tag-studio/cli-result', version: 1, app: '0.1.3', ok: true, exitCode: 0, error: null, via: 'local', result: { x: 1 }, warnings: [], elapsedMs: 12 });
  });

  it('a write command always has wrote and write (write null when it never started)', () => {
    const r = render({ code: 'NO_CARD', wrote: 'none', write: null }, { command: 'write-ndef' });
    expect(Object.keys(r)).toEqual(['format', 'version', 'app', 'ok', 'command', 'exitCode', 'error', 'via', 'reader', 'tag', 'wrote', 'write', 'result', 'warnings', 'elapsedMs']);
    expect(r.wrote).toBe('none');
    expect(r.write).toBeNull();
    expect(r.exitCode).toBe(11);
  });

  it('error: code, cause, reason, message (outcome.message > the reason > the code), detail', () => {
    const a = render({ code: 'NO_READER', reason: 'not-contactless' });
    expect(a.error).toEqual({ code: 'NO_READER', cause: null, reason: 'not-contactless', message: REASON_TEXT['not-contactless']?.ja, detail: null });
    expect(a.exitCode).toBe(10);
    const b = render({ code: 'WRITE_PARTIAL', cause: 'CARD_REMOVED', detail: 'not attempted 5' }, { lang: 'en' });
    expect(b.error).toEqual({ code: 'WRITE_PARTIAL', cause: 'CARD_REMOVED', reason: null, message: cliMessage('WRITE_PARTIAL', 'en'), detail: 'not attempted 5' });
    expect(b.exitCode).toBe(20);
    const c = render({ code: 'IRREVERSIBLE', reason: 'needs-allow-irreversible', message: 'own sentence' });
    expect(c.error?.message).toBe('own sentence');
    expect(c.exitCode).toBe(17);
  });

  it('outcomeOfError: OpError keeps its code / detail; anything else is INTERNAL; a stop says why', () => {
    expect(outcomeOfError(new OpError('CARD_REMOVED', 'rv 0x80100069'), null)).toEqual({ code: 'CARD_REMOVED', detail: 'rv 0x80100069' });
    expect(outcomeOfError(new TypeError('x is undefined\nat line 2'), null)).toEqual({ code: 'INTERNAL', detail: 'TypeError: x is undefined' });
    const ac = new AbortController();
    ac.abort('gui-started');
    expect(outcomeOfError(new OpError('CANCELLED'), ac.signal)).toEqual({ code: 'CANCELLED', reason: 'gui-started' });
    const ac2 = new AbortController();
    ac2.abort();
    expect(outcomeOfError(new OpError('CANCELLED'), ac2.signal)).toEqual({ code: 'CANCELLED', reason: 'interrupted' });
  });

  it('plan warnings get English words in English', () => {
    const w = planWarnings([{ unit: 0, code: 'UID_READONLY', severity: 'warn', message: 'UID（製造番号）は書き換えできません。' }], 'en');
    expect(w[0].message).toMatch(/UID/);
    expect(w[0].message).not.toMatch(/[぀-ヿ]/);
  });
});

describe('formatResult', () => {
  const result = render({ code: null, tag: { uid: '04A1B2C3D4E5F6', kind: 'NTAG213', kindSource: 'cc', uidStable: true, atr: null }, result: { name: 'リーダー😀', s: 'a b' } });

  it('JSON: exactly one value, ASCII only by default, parses back to the same result', () => {
    const out = formatResult(result, { output: 'json', utf8: false, lang: 'ja' });
    expect(out.endsWith('\n')).toBe(true);
    expect(out.trim().split('\n')).toHaveLength(1);
    for (const ch of out) expect(ch.charCodeAt(0)).toBeLessThan(0x80);
    expect(JSON.parse(`\r\n${out}`)).toEqual(result); // Electron's leading blank line is JSON whitespace (M2)
  });

  it('--utf8 keeps the characters', () => {
    const out = formatResult(result, { output: 'json', utf8: true, lang: 'ja' });
    expect(out).toContain('リーダー😀');
    expect(JSON.parse(out)).toEqual(result);
  });

  it('escapeNonAscii escapes surrogate pairs as two valid escapes', () => {
    expect(escapeNonAscii(JSON.stringify('😀'))).toBe('"\\ud83d\\ude00"');
    expect(JSON.parse(escapeNonAscii(JSON.stringify('日本語')))).toBe('日本語');
  });

  it('--text: the outcome, the tag and the exit code for people', () => {
    const ok = formatResult(result, { output: 'text', utf8: false, lang: 'ja' });
    expect(ok).toContain(CLI_TEXT.done.ja);
    expect(ok).toContain('NTAG213 · UID 04A1B2C3D4E5F6');
    expect(ok).toContain('終了コード: 0');
    const bad = formatResult(render({ code: 'UID_MISMATCH', detail: 'expected 04AABBCCDDEEFF' }, { lang: 'en' }), { output: 'text', utf8: false, lang: 'en' });
    expect(bad).toContain(cliMessage('UID_MISMATCH', 'en'));
    expect(bad).toContain('Exit code: 15');
  });

  it('--text read: the NDEF records and the data per page', () => {
    const r = render({
      code: null,
      result: {
        image: { kind: 'NTAG213', unitSize: 4, unitCount: 2, data: '0102030405060708', unitStatus: ['ok', 'denied'], redacted: [], readAt: 0 },
        ndef: { state: 'records', records: [{ kind: 'uri', uri: 'https://example.com' }] },
      },
    });
    const t = formatResult(r, { output: 'text', utf8: false, lang: 'ja' });
    expect(t).toContain('URI: https://example.com');
    expect(t).toContain('0: 01 02 03 04');
    expect(t).toContain('1: 05 06 07 08  (denied)');
  });
});

// The screen's word rules (tests/i18n.test.ts BANNED_JA / BANNED_EN), on every CLI sentence.
const BANNED_JA = [/読み込/u, /かざ/u, /タグ(を|が)外/u, /単位/u, /(?<!スマート|IC |マイナンバー|住民基本台帳|クレジット)カード/u, /\.\.\./u, /�/u];
const BANNED_EN = [/\bunwritten\b/i];

describe('words for people', () => {
  it('the rule can fail (negative control)', () => {
    expect(BANNED_JA.some((re) => re.test('3 単位を書き込みました'))).toBe(true);
    expect(BANNED_JA.some((re) => re.test('カードを置いてください'))).toBe(true);
    expect(BANNED_JA.some((re) => re.test('IC カード（マイナンバーカードなど）'))).toBe(false);
  });

  it('every Japanese sentence keeps the screen word rules (help included)', () => {
    const hits: string[] = [];
    for (const [k, v] of [...allCliTexts('ja'), ['help', helpText(null, 'ja')] as [string, string]]) for (const re of BANNED_JA) if (re.test(v)) hits.push(`${k}: ${re.source}`);
    expect(hits).toEqual([]);
  });

  it('every English sentence keeps the D12 words', () => {
    const hits: string[] = [];
    for (const [k, v] of allCliTexts('en')) for (const re of BANNED_EN) if (re.test(v)) hits.push(`${k}: ${re.source}`);
    expect(hits).toEqual([]);
  });

  it('ja and en exist together, with the same {placeholders}', () => {
    const ph = (s: string) => (s.match(/\{(\w+)\}/g) ?? []).sort();
    for (const [k, v] of Object.entries(CLI_TEXT)) {
      expect(v.ja.length, k).toBeGreaterThan(0);
      expect(v.en.length, k).toBeGreaterThan(0);
      expect(ph(v.ja), k).toEqual(ph(v.en));
    }
    for (const k of Object.keys(REASON_TEXT)) expect((CLI_REASONS as readonly string[]).includes(k), k).toBe(true);
  });

  it('a line for each progress event but done', () => {
    const events: CliProgressEvent[] = [
      { type: 'waiting', reader: 'PaSoRi', waitMs: 10_000, newTag: false },
      { type: 'waiting', reader: 'PaSoRi', waitMs: 0, newTag: false },
      { type: 'waiting', reader: null, waitMs: 5000, newTag: true },
      { type: 'tag', uid: '04A1B2C3D4E5F6', kind: 'NTAG213' },
      { type: 'tag', uid: null, kind: null },
      { type: 'writing', uid: '04A1B2C3D4E5F6', units: 3 },
      { type: 'remove-tag', uid: null },
    ];
    for (const e of events) for (const lang of ['ja', 'en'] as const) expect(progressText(e, lang), `${e.type} ${lang}`).toMatch(/\S/);
    expect(progressText({ type: 'waiting', reader: 'R', waitMs: 10_000, newTag: false }, 'ja')).toContain('最大 10 秒');
    expect(progressText({ type: 'done', ok: true, exitCode: 0 }, 'ja')).toBeNull();
  });
});
