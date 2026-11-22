// The command line of `nfcts` (src/main/cli/argv.ts + request.ts): the `--cli --`
// separator, the defaults, the Chromium / Node names refused, the trap names that
// never echo their value, --request merged with argv (conflicts), UID / hex
// normalisation, and the pipe's validateCliRequest. Pure logic: no Electron, no reader.
// Run: node scripts/run-vitest.cjs run tests/cli-argv.test.ts
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { parseArgv } from '../src/main/cli/argv';
import { buildCliRequest, normalizeUid, validateCliRequest } from '../src/main/cli/request';
import { DEFAULT_COMMON_OPTIONS } from '../src/main/cli/types';
import type { BuildRequestDeps, CliRequest, CommandOutcome } from '../src/main/cli/types';

const CWD = resolve('/work/dir');
const EXE = 'C:\\Tools\\NFC Tag Studio\\NFC Tag Studio.exe';

function parse(rest: string[], before: string[] = []) {
  return parseArgv([EXE, ...before, '--cli', '--', ...rest], { isPackaged: true, defaultApp: false });
}

function deps(over: Partial<BuildRequestDeps> & { stdin?: string; files?: Record<string, string> } = {}): BuildRequestDeps {
  return {
    readStdin: over.readStdin ?? (() => over.stdin ?? ''),
    readFile:
      over.readFile ??
      ((p: string) => {
        const f = over.files?.[p];
        if (f === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        return new TextEncoder().encode(f);
      }),
    cwd: over.cwd ?? CWD,
  };
}

/** argv -> request, or the outcome of the first failure. */
function req(rest: string[], d: BuildRequestDeps = deps()): { ok: true; request: CliRequest } | { ok: false; outcome: CommandOutcome } {
  const p = parse(rest);
  if (!p.ok) return p;
  return buildCliRequest(p.args, d);
}

function expectUsage(r: { ok: boolean; outcome?: CommandOutcome }, reason: string): CommandOutcome {
  expect(r.ok).toBe(false);
  const o = (r as { outcome: CommandOutcome }).outcome;
  expect(o.code).toBe('USAGE');
  expect(o.reason).toBe(reason);
  return o;
}

describe('the separator and the shape (parseArgv)', () => {
  it('`--cli --` is required (M11: nothing after it reaches Chromium)', () => {
    expectUsage(parseArgv([EXE, '--cli', 'read'], { isPackaged: true, defaultApp: false }), 'missing-separator');
    expectUsage(parseArgv([EXE, 'read'], { isPackaged: true, defaultApp: false }), 'missing-separator');
    expect(parse(['read']).ok).toBe(true);
  });

  it('reads --user-data-dir before `--`, refuses it after (a Chromium switch)', () => {
    const p = parse(['read'], ['--user-data-dir=C:\\tmp\\ud']);
    expect(p.ok && p.args.userDataDir).toBe('C:\\tmp\\ud');
    const between = parseArgv([EXE, '--cli', '--user-data-dir=C:\\x', '--', 'version'], { isPackaged: true, defaultApp: false });
    expect(between.ok && between.args.userDataDir).toBe('C:\\x');
    expectUsage(parse(['read', '--user-data-dir=C:\\x']), 'reserved-option');
  });

  // 番人（2026-11-22 review「--user-data-dir <dir>（空白で区切った形）を既定でない userData と数えるが、
  // Electron はこの形を無視する」）: refused, the `=` form named; the folder itself is never echoed.
  it('--user-data-dir <dir> (a space): USAGE bad-value, before or after --cli', () => {
    for (const argv of [
      [EXE, '--user-data-dir', 'C:\\tmp\\ci', '--cli', '--', 'issue', '--simulator'],
      [EXE, '--cli', '--user-data-dir', 'C:\\tmp\\ci', '--', 'read'],
      [EXE, '--user-data-dir', '--cli', '--', 'read'],
    ]) {
      const p = parseArgv(argv, { isPackaged: true, defaultApp: false });
      expectUsage(p, 'bad-value');
      if (!p.ok) {
        expect(p.outcome.detail).toContain('--user-data-dir=<folder>');
        expect(p.outcome.detail).not.toContain('tmp');
      }
    }
    const dev = parseArgv(['electron.exe', '.', '--user-data-dir', 'C:\\d', '--cli', '--', 'read'], { isPackaged: false, defaultApp: true });
    expectUsage(dev, 'bad-value');
  });

  it('the development layout (electron <app dir> ...) parses the same', () => {
    const p = parseArgv(['electron.exe', '.', '--user-data-dir=C:\\d', '--cli', '--', 'read', '--wait', '5'], { isPackaged: false, defaultApp: true });
    expect(p.ok && p.args.command).toBe('read');
  });

  it('options may come before the command word (nfcts.cmd puts --text first)', () => {
    const p = parse(['--text', 'read', '--wait', '30']);
    expect(p.ok && p.args.command).toBe('read');
    expect(p.ok && p.args.options).toEqual([
      { name: 'text', value: null },
      { name: 'wait', value: '30' },
    ]);
  });

  it('--simulator takes an optional kind (a command word is never a kind)', () => {
    const a = parse(['--simulator', 'NTAG213', 'read']);
    expect(a.ok && a.args.options).toEqual([{ name: 'simulator', value: 'NTAG213' }]);
    expect(a.ok && a.args.command).toBe('read');
    const b = parse(['--simulator', 'read']);
    expect(b.ok && b.args.options).toEqual([{ name: 'simulator', value: null }]);
  });

  it('refuses the names Chromium / Node read', () => {
    for (const n of ['--type=renderer', '--lang=ja', '--inspect', '--inspect-brk=9229', '--remote-debugging-port=9222', '--js-flags=--x', '--no-sandbox', '--disable-gpu', '--enable-logging', '--v=1']) {
      expectUsage(parse(['read', n]), 'reserved-option');
    }
  });

  it('unknown options / commands are USAGE', () => {
    expectUsage(parse(['read', '--frobnicate']), 'unknown-option');
    expectUsage(parse(['read', '-x']), 'unknown-option');
    expectUsage(parse(['erase']), 'unknown-command');
    expectUsage(parse(['read', '--wait']), 'missing-option');
  });

  it('trap names stop with secret-in-argv and the value is never echoed (I4)', () => {
    const SECRET = 'S3CR3TVALUE9';
    for (const args of [
      ['read', '--password', SECRET],
      ['read', `--pwd=${SECRET}`],
      ['write-ndef', '--pin', SECRET],
      ['read', '--pack', SECRET],
      ['read', `--key-hex=${SECRET}`],
      ['read', '--secret', SECRET],
      ['read', '--ntag-password', SECRET],
      ['--password', SECRET, 'read'],
    ]) {
      const p = parse(args);
      const o = expectUsage(p, 'secret-in-argv');
      expect(JSON.stringify(o)).not.toContain(SECRET);
    }
    // Between --cli and -- as well.
    const between = parseArgv([EXE, '--cli', `--password=${SECRET}`, '--', 'read'], { isPackaged: true, defaultApp: false });
    expect(JSON.stringify(expectUsage(between, 'secret-in-argv'))).not.toContain(SECRET);
  });

  it('--forget-refused-password is a real flag, not a trap name', () => {
    expect(parse(['read', '--forget-refused-password']).ok).toBe(true);
  });
});

describe('the request (buildCliRequest)', () => {
  it('defaults are DEFAULT_COMMON_OPTIONS', () => {
    const r = req(['read']);
    expect(r.ok && r.request.common).toEqual(DEFAULT_COMMON_OPTIONS);
    expect(r.ok && r.request.args).toEqual({ keyIds: [], keyLabels: [], noData: false, kind: null, details: false, forgetRefusedPassword: false });
  });

  it('--json / --text: the last one wins', () => {
    const a = req(['--text', 'read', '--json']);
    expect(a.ok && a.request.common.output).toBe('json');
    const b = req(['--json', 'read', '--text']);
    expect(b.ok && b.request.common.output).toBe('text');
  });

  it('ranges and values', () => {
    expectUsage(req(['read', '--wait', '301']), 'bad-value');
    expectUsage(req(['read', '--wait', '-1']), 'bad-value');
    expectUsage(req(['read', '--wait', 'abc']), 'bad-value');
    expectUsage(req(['read', '--timeout', '0']), 'bad-value');
    expectUsage(req(['read', '--language', 'fr']), 'bad-value');
    expectUsage(req(['read', '--progress', 'json']), 'bad-value');
    expectUsage(req(['read', '--kind', 'NTAG999']), 'bad-value');
    const ok = req(['read', '--wait', '2.5', '--timeout', '60', '--progress', 'ndjson', '--language', 'en']);
    expect(ok.ok && ok.request.common).toMatchObject({ waitSec: 2.5, timeoutSec: 60, progress: 'ndjson', language: 'en' });
  });

  it('--expect-uid is normalised (":" / spaces / "-" removed, uppercase)', () => {
    const r = req(['read', '--expect-uid', '04:a1-b2 c3d4e5f6']);
    expect(r.ok && r.request.common.expectUid).toBe('04A1B2C3D4E5F6');
    expect(normalizeUid('04a1b2c3')).toBe('04A1B2C3');
    expect(normalizeUid('04A1B2')).toBeNull();
    expect(normalizeUid('zz112233')).toBeNull();
    expectUsage(req(['read', '--expect-uid', '12345']), 'bad-value');
  });

  it('an option the command does not take is unknown-option', () => {
    expectUsage(req(['read', '--url', 'https://example.com']), 'unknown-option');
    expectUsage(req(['version', '--any-tag']), 'unknown-option');
  });

  it('--new-tag needs --wait; --sim-state needs --simulator', () => {
    expectUsage(req(['read', '--new-tag']), 'conflict');
    expect(req(['read', '--new-tag', '--wait', '10']).ok).toBe(true);
    expectUsage(req(['read', '--sim-state', 'x.json']), 'conflict');
  });

  it('relative paths become absolute against the cwd', () => {
    const r = req(['read', '--simulator', '--sim-state', 'tag.json', '--result-file', 'out\\r.json']);
    expect(r.ok && r.request.common.simState).toBe(resolve(CWD, 'tag.json'));
    expect(r.ok && r.request.common.resultFile).toBe(resolve(CWD, 'out\\r.json'));
  });

  it('--request: JSON keys are the camelCase option names; argv and JSON must agree', () => {
    const json = JSON.stringify({ command: 'read', wait: 10, expectUid: '04a1b2c3d4e5f6', noData: true });
    const a = req(['--request', '-'], deps({ stdin: json }));
    expect(a.ok && a.request.command).toBe('read');
    expect(a.ok && a.request.common).toMatchObject({ waitSec: 10, expectUid: '04A1B2C3D4E5F6' });
    expect(a.ok && a.request.command === 'read' && a.request.args.noData).toBe(true);
    // Same value on both sides: fine. Different: conflict.
    expect(req(['read', '--wait', '10', '--request', '-'], deps({ stdin: json })).ok).toBe(true);
    expectUsage(req(['read', '--wait', '5', '--request', '-'], deps({ stdin: json })), 'conflict');
    expectUsage(req(['write-ndef', '--request', '-'], deps({ stdin: json })), 'conflict');
  });

  it('--request: an unknown key, a secret in the wrong place, a broken or huge JSON', () => {
    expectUsage(req(['--request', '-'], deps({ stdin: '{"command":"read","nope":1}' })), 'unknown-option');
    const leak = req(['--request', '-'], deps({ stdin: '{"command":"read","password":"11223344"}' }));
    expect(JSON.stringify(expectUsage(leak, 'secret-in-argv'))).not.toContain('11223344');
    const broken = req(['--request', '-'], deps({ stdin: '{"command":"read","x":"SECRETPART' }));
    expect(JSON.stringify(expectUsage(broken, 'bad-value'))).not.toContain('SECRETPART');
    expectUsage(req(['--request', '-'], deps({ stdin: `{"command":"read","p":"${'x'.repeat(1024 * 1024)}"}` })), 'request-too-large');
    expectUsage(req(['--request', '-'], deps({ stdin: '[1,2]' })), 'bad-value');
    expectUsage(req(['--request', '-'], deps({ stdin: '{"wait":1}' })), 'missing-option');
  });

  it('--request <file> that is not UTF-8: USAGE not-utf8 (the reason a non-UTF-8 stdin gets too), no byte of it echoed', () => {
    const d = deps({ readFile: () => Uint8Array.from([0x7b, 0x22, 0x63, 0x22, 0x3a, 0x22, 0x83, 0x8e, 0x22, 0x7d]) });
    const o = expectUsage(req(['--request', 'r.json'], d), 'not-utf8');
    expect(JSON.stringify(o)).not.toMatch(/\\u0083|�/u);
  });

  it('--request <file>: a missing file is FILE_ERROR without the path', () => {
    const r = req(['--request', 'C:\\secret-name\\req.json']);
    expect(r.ok).toBe(false);
    const o = (r as { outcome: CommandOutcome }).outcome;
    expect(o.code).toBe('FILE_ERROR');
    expect(JSON.stringify(o)).not.toContain('secret-name');
    const f = resolve(CWD, 'req.json');
    expect(req(['--request', 'req.json'], deps({ files: { [f]: '\uFEFF{"command":"version"}' } })).ok).toBe(true);
  });

  it('secrets: only in --request, normalised; a command without secrets refuses them', () => {
    const r = req(['--request', '-'], deps({ stdin: '{"command":"read","secrets":{"ntagPassword":"aa:bb:cc:dd"}}' }));
    expect(r.ok && r.request.secrets).toEqual({ ntagPassword: 'AABBCCDD' });
    const bad = req(['--request', '-'], deps({ stdin: '{"command":"read","secrets":{"ntagPassword":"123"}}' }));
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain('"123"');
    expect(req(['--request', '-'], deps({ stdin: '{"command":"version","secrets":{"ntagPassword":"AABBCCDD"}}' })).ok).toBe(false);
  });
});

describe('write-ndef records', () => {
  it('--url / --text-record in order, --text-lang after its text record', () => {
    const r = req(['write-ndef', '--url', 'https://example.com/m/1', '--text-record', 'こんにちは', '--text-lang', 'ja', '--text-record', 'hi']);
    expect(r.ok && r.request.command === 'write-ndef' && r.request.args.records).toEqual([
      { kind: 'uri', uri: 'https://example.com/m/1' },
      { kind: 'text', text: 'こんにちは', lang: 'ja', encoding: 'utf8' },
      { kind: 'text', text: 'hi', lang: 'en', encoding: 'utf8' },
    ]);
    expectUsage(req(['write-ndef', '--text-lang', 'ja', '--url', 'x']), 'bad-value');
  });

  it('`--text` is the output format: `write-ndef --text hello` is refused with a hint (never a text record by accident)', () => {
    const o = expectUsage(req(['write-ndef', '--text', 'hello']), 'bad-value');
    expect(o.detail).toContain('--text-record');
  });

  it('--records <file|->, records in --request (fields completed), --clear', () => {
    const recs = JSON.stringify([{ kind: 'text', text: 'a' }, { kind: 'wifi', ssid: 'net', password: 'pw' }]);
    const r = req(['write-ndef', '--records', '-'], deps({ stdin: recs }));
    expect(r.ok && r.request.command === 'write-ndef' && r.request.args.records).toEqual([
      { kind: 'text', text: 'a', lang: 'en', encoding: 'utf8' },
      { kind: 'wifi', ssid: 'net', auth: 'wpa2-personal', encryption: 'aes', password: 'pw', hidden: false },
    ]);
    expect(req(['--request', '-'], deps({ stdin: '{"command":"write-ndef","url":"https://example.com"}' })).ok).toBe(true);
    expectUsage(req(['write-ndef', '--records', '-', '--request', '-'], deps({ stdin: '{}' })), 'conflict');
    expectUsage(req(['write-ndef', '--records', '-', '--url', 'x'], deps({ stdin: recs })), 'conflict');
    expectUsage(req(['write-ndef']), 'missing-option');
    expectUsage(req(['write-ndef', '--clear', '--url', 'x']), 'conflict');
    const clear = req(['write-ndef', '--clear']);
    expect(clear.ok && clear.request.command === 'write-ndef' && clear.request.args).toMatchObject({ clear: true, records: [] });
    expectUsage(req(['write-ndef', '--records', '-'], deps({ stdin: '[{"kind":"nope"}]' })), 'bad-value');
  });
});

describe('write-units edits', () => {
  it('--unit N=hex and --start/--hex; the size must fit the kind', () => {
    const r = req(['write-units', '--kind', 'NTAG213', '--unit', '4=0102 0304', '--start', '5', '--hex', 'aabbccdd11223344', '--any-tag']);
    expect(r.ok && r.request.command === 'write-units' && r.request.args.edits).toEqual([
      { start: 4, hex: '01020304' },
      { start: 5, hex: 'AABBCCDD11223344' },
    ]);
    expectUsage(req(['write-units', '--kind', 'NTAG213', '--unit', '4=010203', '--any-tag']), 'bad-value');
    expectUsage(req(['write-units', '--kind', 'MIFARE_CLASSIC_1K', '--unit', '4=01020304', '--any-tag']), 'bad-value');
    expectUsage(req(['write-units', '--kind', 'NTAG213', '--unit', '45=01020304', '--any-tag']), 'bad-value');
    expectUsage(req(['write-units', '--kind', 'NTAG213', '--unit', '4=0102030405060708', '--unit', '5=01020304', '--any-tag']), 'conflict');
  });

  it('--kind is required; exactly one of --expect-uid / --any-tag', () => {
    expectUsage(req(['write-units', '--unit', '4=01020304', '--any-tag']), 'missing-option');
    expectUsage(req(['write-units', '--kind', 'NTAG213', '--unit', '4=01020304']), 'missing-option');
    expectUsage(req(['write-units', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag', '--expect-uid', '04A1B2C3D4E5F6']), 'conflict');
  });

  it('a new PWD / PACK / sector trailer on the command line is a secret in argv; through --request it is accepted', () => {
    const o = expectUsage(req(['write-units', '--kind', 'NTAG213', '--unit', '43=11223344', '--expect-uid', '04A1B2C3D4E5F6']), 'secret-in-argv');
    expect(JSON.stringify(o)).not.toContain('11223344');
    expectUsage(req(['write-units', '--kind', 'MIFARE_CLASSIC_1K', '--start', '7', '--hex', 'A1A2A3A4A5A6FF078069FFFFFFFFFFFF', '--expect-uid', '04A1B2C3']), 'secret-in-argv');
    const viaJson = req(['--request', '-'], deps({ stdin: JSON.stringify({ command: 'write-units', kind: 'NTAG213', edits: [{ start: 43, hex: '11223344' }], expectUid: '04A1B2C3D4E5F6' }) }));
    expect(viaJson.ok).toBe(true);
  });
});

describe('help / check-template / issue', () => {
  it('help takes a command name', () => {
    const r = req(['help', 'read']);
    expect(r.ok && r.request.command === 'help' && r.request.args.topic).toBe('read');
    expectUsage(req(['help', 'erase']), 'unknown-command');
  });

  it('check-template takes the template as a positional (absolute)', () => {
    const r = req(['check-template', 'a.nfcissue', '--csv', 'rows.csv']);
    expect(r.ok && r.request.command === 'check-template' && r.request.args).toEqual({ template: resolve(CWD, 'a.nfcissue'), csv: resolve(CWD, 'rows.csv') });
  });

  it('issue: --template required, --row needs --csv, row / inputs only through --request', () => {
    expectUsage(req(['issue']), 'missing-option');
    expectUsage(req(['issue', '--template', 't.nfcissue', '--row', '3']), 'conflict');
    const r = req(['--request', '-'], deps({ stdin: JSON.stringify({ command: 'issue', template: 't.nfcissue', row: { member_no: '1001' }, inputs: { branch: 'site-a' } }) }));
    expect(r.ok && r.request.command === 'issue' && r.request.args).toMatchObject({ template: resolve(CWD, 't.nfcissue'), row: { member_no: '1001' }, inputs: { branch: 'site-a' }, csv: null, csvRow: null });
  });
});

describe('validateCliRequest (a request from the reader-owner pipe)', () => {
  it('a request built from argv validates to itself (through JSON, as the pipe sends it)', () => {
    for (const args of [
      ['read', '--wait', '5', '--key-label', 'shop'],
      ['write-ndef', '--url', 'https://example.com', '--expect-uid', '04A1B2C3D4E5F6'],
      ['write-units', '--kind', 'NTAG215', '--unit', '4=01020304', '--any-tag', '--dry-run'],
      ['issue', '--template', 't.nfcissue', '--csv', 'r.csv', '--row', '2'],
      ['list-readers'],
      ['help'],
    ]) {
      const built = req(args);
      expect(built.ok, args.join(' ')).toBe(true);
      const request = (built as { request: CliRequest }).request;
      const v = validateCliRequest(JSON.parse(JSON.stringify(request)));
      expect(v.ok && v.request, args.join(' ')).toEqual(request);
    }
  });

  it('refuses wrong shapes, relative paths and secrets that are not 8 hex digits', () => {
    const base = (req(['read']) as { request: CliRequest }).request;
    expect(validateCliRequest(null).ok).toBe(false);
    expect(validateCliRequest({ ...base, command: 'erase' }).ok).toBe(false);
    expect(validateCliRequest({ ...base, common: { ...base.common, waitSec: 999 } }).ok).toBe(false);
    expect(validateCliRequest({ ...base, common: { ...base.common, resultFile: 'relative.json' } }).ok).toBe(false);
    expect(validateCliRequest({ ...base, args: { ...base.args, keyIds: 'x' } }).ok).toBe(false);
    const s = validateCliRequest({ ...base, secrets: { ntagPassword: 'aabbccdd' } });
    expect(s.ok && s.request.secrets).toEqual({ ntagPassword: 'AABBCCDD' });
    expect(validateCliRequest({ ...base, secrets: { ntagPassword: 'x' } }).ok).toBe(false);
  });
});
