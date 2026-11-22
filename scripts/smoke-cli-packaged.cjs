// パッケージ版のコマンド（design-cli §7.4）: npm run smoke:cli-packaged [exe のパス]
// release.yml の Windows のジョブ（smoke:packaged の隣）と手元で使う。先に npm run dist:dir か dist:win。
//
// release/win-unpacked/NFC Tag Studio.exe を一時の --user-data-dir で、窓を出さずにパイプ越しに起こし、次を見る。
//  1. --cli -- version --diagnostics → 0、isPackaged。--type=renderer の子プロセスが無い（OS のプロセス一覧で見る）
//  2. --cli -- list-readers → 0、service が unavailable でない（コマンドの道でも koffi を app.asar.unpacked から読めた）。
//     APDU は送らない（リーダーの一覧と ATR だけ）。CI のランナーにはリーダーが無い
//  3. --simulator の read と write-ndef → 0
//  4. --cli read（`--` が無い）→ 2
//  5. `--` の後の --type=renderer で落ちない（M12）
//  6. fuse つきでも stdout・標準入力（--request -）・終了コード・先頭の空行が開発用の exe と同じか（M1〜M3）を記録する
//  7. cmd /d /c nfcts.cmd version → 待つ・stdout・終了コード。nfcts.cmd が ASCII と CRLF か
//  8. PORTABLE_EXECUTABLE_FILE を受け継いだだけ（ポータブル版の別のアプリから呼ばれた zip 版）なら 0
//  9. 起動の時間（最初の 1 回 = 冷えた、2 回目から = 温まった）を記録する
// パッケージ版は NFCTS_NO_PCSC を無視する（D8）。手元で流すと list-readers は本物の PC/SC のリーダーの一覧を読む
// （SCardGetStatusChange だけ。接続も APDU もしない）。画面のアプリを開いていると、リーダーを使う要求は画面に任せる（via gui）
// ＝ただし一時の --user-data-dir なので、画面は userData を証明できず 3（gui-other-data）で断られる。
// 終了コード: 0 = 全部通った / 1 = どれかが違った（理由を出す）
'use strict';
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function parseArgs(argv) {
  const out = { exe: path.resolve(__dirname, '..', 'release', 'win-unpacked', 'NFC Tag Studio.exe') };
  for (const a of argv) {
    if (a.startsWith('--')) throw new Error(`知らない引数です: ${a}`);
    out.exe = path.resolve(a);
  }
  return out;
}

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const u = k.toUpperCase();
    if (v === undefined || u === 'ELECTRON_RUN_AS_NODE' || u === 'ELECTRON_NO_ATTACH_CONSOLE' || u.startsWith('NFCTS_') || u === 'PORTABLE_EXECUTABLE_FILE') continue;
    env[k] = v;
  }
  return { ...env, ...(extra ?? {}) };
}

/** Child processes of `pid` whose command line has --type=renderer (Windows: CIM). */
function rendererChildren(pid) {
  try {
    const ps = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | Where-Object { $_.CommandLine -like '*--type=renderer*' } | Measure-Object | Select-Object -ExpandProperty Count`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
    return Number(out.trim()) || 0;
  } catch {
    return -1;
  }
}

function runOnce(ctx, { args, raw, stdin, env, file, verbatim = false, watchChildren = false, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    const exe = file ?? ctx.exe;
    const argv = raw ?? [`--user-data-dir=${ctx.userData}`, '--cli', '--', ...args];
    const t0 = Date.now();
    const child = spawn(exe, argv, { cwd: ctx.dir, env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: verbatim });
    const out = [];
    const err = [];
    let renderers = 0;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    if (watchChildren) {
      setTimeout(() => {
        const n = rendererChildren(child.pid);
        if (n !== 0) renderers = n;
      }, 1500);
    }
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), ms: Date.now() - t0, renderers });
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function oneJson(buf) {
  const text = buf.toString('utf8');
  return { value: JSON.parse(text), leading: text.slice(0, text.length - text.trimStart().length) };
}

(async () => {
  if (process.platform !== 'win32') throw new Error('Windows でだけ流します（配布物は Windows の zip）');
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.exe)) throw new Error(`本体がありません: ${args.exe}（先に npm run dist:dir か npm run dist:win）`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfcts-cli-packaged-'));
  const ctx = { exe: args.exe, dir, userData: path.join(dir, 'user-data') };
  const problems = [];
  const record = {};
  const expectJson = (name, res, exit, check) => {
    if (exit !== undefined && res.code !== exit) problems.push(`${name}: 終了コード ${res.code}（期待 ${exit}）: ${res.stderr.trim().slice(-300)}`);
    let parsed = null;
    try {
      parsed = oneJson(res.stdout);
    } catch (e) {
      problems.push(`${name}: stdout が JSON の値 1 つではない（${e.message}）: ${JSON.stringify(res.stdout.toString('utf8').slice(0, 200))}`);
      return null;
    }
    if (parsed.value.exitCode !== res.code) problems.push(`${name}: JSON の exitCode ${parsed.value.exitCode} と終了コード ${res.code} が違う`);
    if (check && !check(parsed.value)) problems.push(`${name}: 中身が違う: ${JSON.stringify(parsed.value).slice(0, 300)}`);
    console.log(`[cli-packaged] ${name}: ${res.code} (${res.ms} ms)`);
    return parsed;
  };
  try {
    // 1 + 9 (cold, then warm)
    const cold = await runOnce(ctx, { args: ['version', '--diagnostics'] });
    const v = expectJson('version --diagnostics（冷えた）', cold, 0, (r) => r.ok && r.result && r.result.isPackaged === true);
    const warm = [];
    for (let i = 0; i < 3; i++) warm.push((await runOnce(ctx, { args: ['version'] })).ms);
    record.startMs = { cold: cold.ms, warm };
    if (v) record.stdoutLeading = JSON.stringify(v.leading);
    // No renderer process while a command waits (a tag is on the virtual reader; --new-tag waits for it to leave).
    const waiting = await runOnce(ctx, { args: ['read', '--simulator', 'NTAG213', '--new-tag', '--wait', '4'], watchChildren: true });
    if (waiting.renderers !== 0) problems.push(`--type=renderer の子プロセスがある（${waiting.renderers}）`);
    record.rendererChildren = waiting.renderers;
    // 2
    expectJson('list-readers', await runOnce(ctx, { args: ['list-readers'] }), 0, (r) => r.result && r.result.service !== 'unavailable');
    // 3
    expectJson('read --simulator', await runOnce(ctx, { args: ['read', '--simulator', 'NTAG213'] }), 0, (r) => r.tag && r.tag.kind === 'NTAG213');
    expectJson('write-ndef --simulator', await runOnce(ctx, { args: ['write-ndef', '--simulator', 'NTAG215', '--url', 'https://example.com/m/1'] }), 0, (r) => r.wrote === 'all');
    // 4
    expectJson('`--` が無い', await runOnce(ctx, { raw: [`--user-data-dir=${ctx.userData}`, '--cli', 'read'] }), 2);
    // 5
    const typeArg = await runOnce(ctx, { args: ['version', '--type=renderer'] });
    if (typeArg.code === 2147483651 || typeArg.code === -2147483645) problems.push('`--` の後の --type=renderer で落ちた（M12 と違う）');
    expectJson('`--` の後の --type=renderer', typeArg);
    // 6: stdin through --request -
    const viaStdin = await runOnce(ctx, { args: ['--request', '-'], stdin: JSON.stringify({ command: 'version' }) });
    expectJson('--request -（標準入力）', viaStdin, 0, (r) => r.command === 'version');
    record.stdinOk = viaStdin.code === 0;
    // 7: nfcts.cmd
    const cmdPath = path.join(path.dirname(args.exe), 'nfcts.cmd');
    if (!fs.existsSync(cmdPath)) problems.push(`nfcts.cmd が exe の隣に無い: ${cmdPath}`);
    else {
      const bytes = fs.readFileSync(cmdPath);
      if (![...bytes].every((b) => b < 0x80)) problems.push('nfcts.cmd に ASCII でない文字がある');
      const lf = bytes.filter((b) => b === 0x0a).length;
      const crlf = bytes.toString('latin1').split('\r\n').length - 1;
      if (lf !== crlf) problems.push(`nfcts.cmd の改行が CRLF でない（LF ${lf} / CRLF ${crlf}）`);
      // cmd /s /c ""<path>" args": cmd strips the outer quotes (the path may contain spaces).
      const viaCmd = await runOnce(ctx, { file: 'cmd.exe', raw: ['/d', '/s', '/c', `""${cmdPath}" version"`], verbatim: true });
      if (viaCmd.code !== 0) problems.push(`cmd /d /c nfcts.cmd version: 終了コード ${viaCmd.code}: ${viaCmd.stderr.trim().slice(-300)}`);
      if (viaCmd.stdout.length === 0) problems.push('cmd /d /c nfcts.cmd version: stdout が空');
      console.log(`[cli-packaged] nfcts.cmd version: ${viaCmd.code} (${viaCmd.ms} ms)`);
      // --json after the wrapper's --text wins (the last one given).
      const viaCmdJson = await runOnce(ctx, { file: 'cmd.exe', raw: ['/d', '/s', '/c', `""${cmdPath}" version --json"`], verbatim: true });
      expectJson('nfcts.cmd version --json', viaCmdJson, 0, (r) => r.command === 'version');
    }
    // 8. The variable is inherited by every child of a portable app: the zip exe still runs (only the
    //    exe unpacked by the portable launcher is refused; unit test isPortableLaunch).
    expectJson(
      'PORTABLE_EXECUTABLE_FILE を受け継いだ zip 版',
      await runOnce(ctx, { args: ['read', '--simulator', 'NTAG213'], env: { PORTABLE_EXECUTABLE_FILE: 'C:\\x\\other-app-portable.exe' } }),
      0,
      (r) => r.ok === true,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`[cli-packaged] 記録: ${JSON.stringify(record)}`);
  if (problems.length) {
    for (const p of problems) console.error(`[cli-packaged] NG: ${p}`);
    process.exit(1);
  }
  console.log('[cli-packaged] ok');
})().catch((e) => {
  console.error('[cli-packaged] FAILED', e && e.message ? e.message : e);
  process.exit(1);
});
