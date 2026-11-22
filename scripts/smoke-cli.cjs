// コマンド（--cli --）の起動スモーク（design-cli §7.3）: npm run smoke:cli（= build の後にこれ）
//
// 開発用の electron.exe で out/ を、窓を出さずにパイプ越しに起こし、全コマンドの JSON・終了コード・
// 「stdout は JSON の値が 1 つ（前に空行が付くことがある）」を見る。フォーカスを取らないので、変えるたびに流してよい。
// - 実機に触れない: NFCTS_NO_PCSC=1、仮想リーダーだけ（--simulator）、koffi の番人（tests/e2e/no-pcsc-guard.cjs）を
//   -r で読み込み、アプリが koffi を読もうとした回数が 0 であることを確かめる。持ち主のパイプも取らない（PC/SC を使わない）。
// - 一時の --user-data-dir を使う（本物の設定・台帳・鍵に触れない）。
// - Linux の CI では回さない（Electron に表示が要る見込み）。Windows のランナーと手元で流す。
//
//   node scripts/smoke-cli.cjs [--keep]      --keep: 一時のフォルダーを消さない（中身を見る）
// 終了コード: 0 = 全部通った / 1 = どれかが違った（理由を出す）
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.realpathSync.native(path.resolve(__dirname, '..'));
const GUARD = path.join(ROOT, 'tests', 'e2e', 'no-pcsc-guard.cjs');
const KEEP = process.argv.includes('--keep');

function newestMtime(dir) {
  let best = { t: 0, file: '' };
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sub = newestMtime(p);
      if (sub.t > best.t) best = sub;
    } else {
      const t = fs.statSync(p).mtimeMs;
      if (t > best.t) best = { t, file: p };
    }
  }
  return best;
}

function checkBuilt() {
  const outMain = path.join(ROOT, 'out', 'main', 'index.js');
  if (!fs.existsSync(outMain)) throw new Error('out/main/index.js がありません（先に npm run build）');
  const src = newestMtime(path.join(ROOT, 'src'));
  if (src.t > fs.statSync(outMain).mtimeMs) throw new Error(`out/ が src/ より古い（${path.relative(ROOT, src.file)}）。先に npm run build`);
}

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const u = k.toUpperCase();
    if (v === undefined || u === 'ELECTRON_RUN_AS_NODE' || u === 'ELECTRON_NO_ATTACH_CONSOLE' || u.startsWith('NFCTS_') || u === 'PORTABLE_EXECUTABLE_FILE') continue;
    env[k] = v;
  }
  return { ...env, NFCTS_NO_PCSC: '1', ...extra };
}

/** -r wrapper: loads the E2E koffi guard and writes what it saw when the process exits. */
function writeGuardWrapper(dir) {
  const wrap = path.join(dir, 'guard-wrap.cjs');
  fs.writeFileSync(
    wrap,
    [
      "'use strict';",
      `require(${JSON.stringify(GUARD)});`,
      "const out = process.env.NFCTS_SMOKE_GUARD_OUT;",
      "process.on('exit', () => {",
      '  const g = globalThis.__NFCTS_E2E_GUARD;',
      "  try { require('node:fs').writeFileSync(out, JSON.stringify(g ? { installed: g.installed, appAttempts: g.appAttempts } : null)); } catch {}",
      '});',
      '',
    ].join('\n'),
  );
  return wrap;
}

function electronExe() {
  return require(path.join(ROOT, 'node_modules', 'electron'));
}

/** One run: `electron -r <wrap> <ROOT> --user-data-dir=<dir> <pre...> --cli -- <args...>` (or raw args). */
function runOnce(ctx, { args, raw, stdin, env, timeoutMs = 30_000 }) {
  return new Promise((resolve) => {
    const guardOut = path.join(ctx.dir, `guard-${ctx.n++}.json`);
    const argv = ['-r', ctx.wrap, ROOT, `--user-data-dir=${ctx.userData}`, ...(raw ?? ['--cli', '--', ...args])];
    const t0 = Date.now();
    const child = spawn(electronExe(), argv, {
      cwd: ctx.dir,
      env: cleanEnv({ NFCTS_SMOKE_GUARD_OUT: guardOut, ...(env ?? {}) }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      let guard = null;
      try {
        guard = JSON.parse(fs.readFileSync(guardOut, 'utf8'));
      } catch {}
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), guard, ms: Date.now() - t0 });
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

/** stdout = one JSON value (whitespace before it is allowed: Electron prints \r\n first, M2). */
function oneJson(buf) {
  const text = buf.toString('utf8');
  const value = JSON.parse(text); // throws on two values or garbage
  return { value, text, leading: text.slice(0, text.length - text.trimStart().length) };
}

const CASES = [
  {
    name: 'version',
    args: ['version'],
    exit: 0,
    check: (r) => r.command === 'version' && r.ok === true && r.format === 'nfc-tag-studio/cli-result',
  },
  { name: 'help', args: ['help'], exit: 0, check: (r) => r.command === 'help' },
  { name: 'help read', args: ['help', 'read'], exit: 0 },
  // The built-in public keys carry their (published) value in the label - the app's own label, as on
  // the screen. What must never appear is a key field: every entry is id / label / masked / builtin only.
  {
    name: 'list-keys（鍵そのものは出さない）',
    args: ['list-keys'],
    exit: 0,
    check: (r) =>
      Array.isArray(r.result && r.result.keys) &&
      r.result.keys.length > 0 &&
      r.result.keys.every((k) => Object.keys(k).every((f) => ['id', 'label', 'masked', 'builtin'].includes(f)) && /•|•/.test(k.masked)),
  },
  {
    name: '--request - を標準入力で（M3 の番人）',
    args: ['--request', '-'],
    stdin: JSON.stringify({ command: 'version' }),
    exit: 0,
    check: (r) => r.command === 'version',
  },
  { early: true, name: '`--` が無い → 2', raw: ['--cli', 'version'], exit: 2, check: (r) => r.error && r.error.code === 'USAGE' },
  { early: true, name: '知らないコマンド → 2', args: ['no-such-command'], exit: 2 },
  { early: true, name: '秘密を argv に → 2（値を出さない）', args: ['read', '--password', 'C0FFEE99'], exit: 2, check: (r, raw, res) => !raw.includes('C0FFEE99') && !res.stderr.includes('C0FFEE99') },
  { early: true, name: '`--` の後の --type=renderer で落ちない（M12）', args: ['version', '--type=renderer'], exitNot: [2147483651, -2147483645], check: (r) => typeof r.exitCode === 'number' },
  // PORTABLE_EXECUTABLE_FILE reaches every child of a portable app: only the exe the portable launcher
  // unpacked (%TEMP%\ns….tmp\app\) is refused (unit test: tests/cli-gui-server.test.ts isPortableLaunch).
  {
    name: 'PORTABLE_EXECUTABLE_FILE を受け継いだだけの exe → 動く（0）',
    args: ['read', '--simulator', 'NTAG213'],
    env: { PORTABLE_EXECUTABLE_FILE: 'C:\\x\\other-app-portable.exe' },
    exit: 0,
    check: (r) => r.ok === true && r.via === 'local',
  },
  { early: true, name: '--user-data-dir <dir>（空白で区切る）→ 2', raw: ['--user-data-dir', 'ud-spaced', '--cli', '--', 'version'], exit: 2, check: (r) => r.error && r.error.reason === 'bad-value' },
  {
    early: true,
    name: '標準入力の要求が UTF-8 でない（CP932）→ 2 not-utf8',
    args: ['--request', '-', '--simulator', 'NTAG213'],
    stdin: Buffer.concat([Buffer.from('{"command":"write-ndef","records":[{"kind":"text","text":"'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('"}]}')]),
    exit: 2,
    check: (r) => r.error && r.error.reason === 'not-utf8',
  },
  {
    name: 'read --simulator NTAG213',
    args: ['read', '--simulator', 'NTAG213'],
    exit: 0,
    check: (r) => r.tag && r.tag.kind === 'NTAG213' && r.via === 'local',
  },
  {
    name: 'read --simulator MIFARE_CLASSIC_4K（大きな出力が切れない）',
    args: ['read', '--simulator', 'MIFARE_CLASSIC_4K'],
    exit: 0,
    check: (r, raw) => r.tag && r.tag.kind === 'MIFARE_CLASSIC_4K' && raw.length > 8000,
  },
  { name: 'read --simulator FELICA_LITE_S', args: ['read', '--simulator', 'FELICA_LITE_S'], exit: 0 },
  {
    name: 'write-ndef --simulator（URL）',
    args: ['write-ndef', '--simulator', 'NTAG215', '--url', 'https://example.com/m/1001'],
    exit: 0,
    check: (r) => r.wrote === 'all',
  },
  { name: 'write-ndef --simulator --dry-run → 書かない', args: ['write-ndef', '--simulator', 'NTAG215', '--url', 'https://example.com/m/1', '--dry-run'], exit: 0, check: (r) => r.wrote === 'none' },
  {
    name: 'write-units の UID のページ → 17（書かない）',
    args: ['write-units', '--simulator', 'NTAG213', '--kind', 'NTAG213', '--unit', '0=04000000', '--any-tag'],
    exit: 17,
  },
  {
    name: '--progress ndjson（stderr の {"type": の行）',
    args: ['read', '--simulator', 'NTAG213', '--progress', 'ndjson'],
    exit: 0,
    check: (r, raw, res) => {
      const lines = res.stderr.split(/\r?\n/).filter((l) => l.startsWith('{"type":'));
      const events = lines.map((l) => JSON.parse(l));
      return events.length > 0 && events[events.length - 1].type === 'done';
    },
  },
  { name: '--text（人向け。JSON ではない）', args: ['--text', 'version'], exit: 0, text: true },
];

(async () => {
  checkBuilt();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfcts-smoke-cli-'));
  const ctx = { dir, userData: path.join(dir, 'user-data'), wrap: writeGuardWrapper(dir), n: 0 };
  const problems = [];
  const measured = [];
  try {
    // --sim-state: write in one process, read it in the next (the caller's CI story).
    const state = path.join(dir, 'sim-state.json');
    // --result-file is written for a USAGE too (a caller reading only the file must not see the last run's ok).
    const resultFile = path.join(dir, 'result.json');
    CASES.push(
      { name: '--sim-state 書く', args: ['write-ndef', '--simulator', 'NTAG213', '--sim-state', state, '--url', 'https://example.com/state'], exit: 0 },
      { name: '--sim-state 読む（前の起動の中身）', args: ['read', '--simulator', 'NTAG213', '--sim-state', state], exit: 0, check: (r, raw) => raw.includes('example.com/state') },
      { name: '--result-file（成功）', args: ['version', '--result-file', resultFile], exit: 0, check: () => JSON.parse(fs.readFileSync(resultFile, 'utf8')).exitCode === 0 },
      {
        early: true,
        name: '--result-file（USAGE でも書く）',
        args: ['read', '--result-file', resultFile, '--no-such-option'],
        exit: 2,
        check: () => JSON.parse(fs.readFileSync(resultFile, 'utf8')).exitCode === 2,
      },
    );
    for (const c of CASES) {
      const res = await runOnce(ctx, c);
      measured.push({ name: c.name, ms: res.ms, code: res.code });
      const label = `[smoke-cli] ${c.name}`;
      const fail = (why) => problems.push(`${c.name}: ${why}\n    stderr: ${res.stderr.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
      // A USAGE refusal exits before app.whenReady (no service, so koffi cannot load). app.exit there
      // ends the process without Node's 'exit' event, so the guard leaves no record (2026-11-22).
      if (res.guard === null && !c.early) fail('koffi の番人の記録が無い（-r が効いていない）');
      else if (res.guard && res.guard.appAttempts !== 0) fail(`アプリが koffi を読もうとした（${res.guard.appAttempts} 回）`);
      if (c.exit !== undefined && res.code !== c.exit) fail(`終了コード ${res.code}（期待 ${c.exit}）`);
      if (c.exitNot && c.exitNot.includes(res.code)) fail(`終了コード ${res.code}（Chromium が引数を解釈して落ちた）`);
      if (c.text) {
        if (res.stdout.length === 0) fail('stdout が空');
        console.log(`${label}: ${res.code} (${res.ms} ms)`);
        continue;
      }
      let parsed;
      try {
        parsed = oneJson(res.stdout);
      } catch (e) {
        fail(`stdout が JSON の値 1 つではない: ${e.message} / ${JSON.stringify(res.stdout.toString('utf8').slice(0, 200))}`);
        continue;
      }
      if (/[^\x00-\x7f]/.test(parsed.text)) fail('stdout に ASCII でない文字がある（既定は \\uXXXX に逃がす）');
      if (parsed.value.exitCode !== res.code) fail(`JSON の exitCode ${parsed.value.exitCode} と終了コード ${res.code} が違う`);
      if (c.check && !c.check(parsed.value, parsed.text, res)) fail(`中身が違う: ${parsed.text.slice(0, 300)}`);
      console.log(`${label}: ${res.code} (${res.ms} ms, 先頭の空白 ${JSON.stringify(parsed.leading)})`);
    }
  } finally {
    if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
    else console.log(`[smoke-cli] 一時のフォルダー: ${dir}`);
  }
  console.log(`[smoke-cli] 時間: ${JSON.stringify(measured.map((m) => m.ms))}`);
  if (problems.length) {
    for (const p of problems) console.error(`[smoke-cli] NG: ${p}`);
    process.exit(1);
  }
  console.log('[smoke-cli] ok');
})().catch((e) => {
  console.error('[smoke-cli] FAILED', e && e.message ? e.message : e);
  process.exit(1);
});
