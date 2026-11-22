// 開発中のコマンド（design-cli §1.6）: npm run cli -- <コマンド> [引数…]
//
//   npm run cli -- read --simulator NTAG213
//   npm run --silent cli -- version          ← 機械で読むとき（npm の見出しの行が stdout を汚さない）
//   npm run cli -- --user-data-dir=C:\tmp\u read --wait 10
//
// - out/main/index.js が src より古ければ止め、npm run build を促す（E2E の起動と同じ判定）。
// - cwd とパスは realpathSync.native で本当の表記にそろえる（小文字のドライブ文字の罠。CLAUDE.md）。
//   cwd は npm を起こした場所（INIT_CWD）。--request <ファイル> などの相対パスがそこから読まれる。
// - 環境から ELECTRON_RUN_AS_NODE と ELECTRON_NO_ATTACH_CONSOLE を、大小文字を問わず消す。
// - --user-data-dir が無ければ、開発専用の場所（%LOCALAPPDATA%\nfc-tag-studio-dev-cli）を付けて
//   stderr に出す。開発の起動と配布版は同じ %APPDATA%\NFC Tag Studio を使うので、本物の台帳と鍵に触れないため。
// - 画面のアプリ（npm run dev・配布版）が開いていても、この分離は保たれる: 画面は自分の userData の秘密
//   （userData/owner-secret）でしか証明できないので、userData が違うコマンドは画面に任せず、ローカルでも走らずに
//   終了コード 3（APP_RUNNING、reason gui-other-data）で終わる（2026-11-22 のレビューの指摘。前は画面が本物の
//   台帳・鍵で黙って実行していた。番人は tests/reader-owner.test.ts・tests/cli-gui-server.test.ts の gui-other-data）。
//   画面に任せる流れを開発中に試すときは、画面も同じ userData で起動する（electron . --user-data-dir=<同じ場所>）。
// - electron.exe <ROOT> --user-data-dir=… --cli -- … を stdio: 'inherit' で起こし、終了コードをそのまま返す。
// - 実機のリーダーを使う（PC/SC を止めるのは --simulator か NFCTS_NO_PCSC=1）。書き込みのコマンドはタグに書く。
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.realpathSync.native(path.resolve(__dirname, '..'));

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

/** Throws with a sentence when out/ is missing or older than src/. */
function checkBuilt() {
  const outMain = path.join(ROOT, 'out', 'main', 'index.js');
  if (!fs.existsSync(outMain)) throw new Error('out/main/index.js がありません。先に npm run build を流してください。');
  const src = newestMtime(path.join(ROOT, 'src'));
  if (src.t > fs.statSync(outMain).mtimeMs) {
    throw new Error(`out/ が src/ より古い（${path.relative(ROOT, src.file)} の方が新しい）。先に npm run build を流してください。`);
  }
}

function cleanEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const u = k.toUpperCase();
    if (v === undefined || u === 'ELECTRON_RUN_AS_NODE' || u === 'ELECTRON_NO_ATTACH_CONSOLE') continue;
    out[k] = v;
  }
  return out;
}

/** Leading --user-data-dir=<dir> / --user-data-dir <dir> belong before --cli (a Chromium switch). */
function splitArgs(argv) {
  const rest = [...argv];
  let userData = null;
  while (rest.length > 0) {
    const a = rest[0];
    if (a.startsWith('--user-data-dir=')) {
      userData = a.slice('--user-data-dir='.length);
      rest.shift();
    } else if (a === '--user-data-dir' && rest.length > 1) {
      userData = rest[1];
      rest.splice(0, 2);
    } else break;
  }
  return { userData, rest };
}

function electronExe() {
  // node_modules/electron/index.js returns the path of electron.exe (dist/).
  return require(path.join(ROOT, 'node_modules', 'electron'));
}

function main() {
  try {
    checkBuilt();
  } catch (e) {
    console.error(`[cli] ${e.message}`);
    process.exit(2);
  }
  const { userData, rest } = splitArgs(process.argv.slice(2));
  const cwd = fs.realpathSync.native(process.env.INIT_CWD || process.cwd());
  let dir = userData ? path.resolve(cwd, userData) : null;
  if (!dir) {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    dir = path.join(base, 'nfc-tag-studio-dev-cli');
    console.error(`[cli] 開発用の userData: ${dir}`);
  }
  const args = [ROOT, `--user-data-dir=${dir}`, '--cli', '--', ...rest];
  const child = spawn(electronExe(), args, { cwd, env: cleanEnv(process.env), stdio: 'inherit', windowsHide: true });
  // Ctrl+C reaches the child through the console; this process only waits for it.
  for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, () => undefined);
  child.on('error', (err) => {
    console.error(`[cli] electron を起動できません: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (require.main === module) main();

module.exports = { splitArgs, cleanEnv };
