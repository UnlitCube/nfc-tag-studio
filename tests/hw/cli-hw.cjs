// HW: the command (`--cli --`) on a REAL reader and a sacrificial tag (design-cli §7.5).
// Plain Node, no window (except the opt-in window checks at the end). The integrator runs it:
//
//   NFCTS_HW_WRITE_UID=<that tag's UID> npm run hw:cli            (npm run build first: hw:cli does it)
//   NFCTS_HW_CLI_WITH_GUI=1 ...   also check the app's window taking requests over (a window opens)
//
// Safety (CLAUDE.md, user-working-style 10):
//  - Without NFCTS_HW_WRITE_UID nothing runs. Every write carries --expect-uid <that UID>: another tag
//    on the reader stops the write before anything is sent (UID_MISMATCH, 15).
//  - Only user memory is written (NTAG user pages / one FeliCa Lite-S user block). Never lock bits,
//    CC, CFG, PWD / PACK, nor the NTAG203 counter (page 41). At the end the user memory is written
//    back and every unit compared.
//  - A temporary --user-data-dir: the real settings, issue log and keys are never touched.
//  - The PC/SC readers that are not contactless (USB token, YubiKey) only appear in list-readers
//    (SCardGetStatusChange: no connect, no APDU). Tell the owner the scope before each run.
//  - The UID is printed masked (first and last byte).
// Supported here: NTAG213 / 215 / 216, NTAG203 (2026-11-22) and FeliCa Lite-S (Sony PaSoRi 3.0 / 4.0). Not: MIFARE Classic.
// A check a kind cannot run is printed as "skipped: …" and counted in the last line
// (通過 / NG / 飛ばした): NDEF and the protected pages are NTAG only; issue uses an NDEF
// template on NTAG and a data schema on S_PAD0 on FeliCa Lite-S.
// Exit code: 0 = all checks passed, 1 = a check failed (see the lines), 2 = could not start.
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.realpathSync.native(path.resolve(__dirname, '..', '..'));
const PIPE = '\\\\.\\pipe\\nfc-tag-studio.reader-owner';
const URL = 'https://example.com/nfcts-hw';
const USER = {
  NTAG213: { start: 4, end: 39 },
  NTAG215: { start: 4, end: 129 },
  NTAG216: { start: 4, end: 225 },
  NTAG203: { start: 4, end: 39 },
  FELICA_LITE_S: { start: 0, end: 0 }, // one user block only (S_PAD0), written back at the end
};

const norm = (s) => String(s || '').replace(/[\s:-]/g, '').toUpperCase();
const mask = (uid) => (uid && uid.length > 4 ? `${uid.slice(0, 2)}…${uid.slice(-2)}` : '?');
const UID = norm(process.env.NFCTS_HW_WRITE_UID);

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const u = k.toUpperCase();
    if (v === undefined || u === 'ELECTRON_RUN_AS_NODE' || u === 'ELECTRON_NO_ATTACH_CONSOLE' || u === 'NFCTS_NO_PCSC' || u === 'PORTABLE_EXECUTABLE_FILE') continue;
    env[k] = v;
  }
  return { ...env, ...(extra || {}) };
}

function electronExe() {
  return require(path.join(ROOT, 'node_modules', 'electron'));
}

const ctx = { dir: '', userData: '', log: [] };

/** One command. Resolves { code, json, stderr, ms }. */
function cli(args, { stdin, timeoutMs = 90_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(electronExe(), [ROOT, `--user-data-dir=${ctx.userData}`, '--cli', '--', ...args], {
      cwd: ctx.dir,
      env: cleanEnv(),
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
      let json = null;
      try {
        json = JSON.parse(Buffer.concat(out).toString('utf8'));
      } catch {}
      const res = { code, json, stderr: Buffer.concat(err).toString('utf8'), ms: Date.now() - t0 };
      ctx.log.push({ args: args.filter((a) => norm(a) !== UID).join(' '), code, elapsedMs: json && json.elapsedMs, via: json && json.via, ms: res.ms });
      resolve(res);
    });
    child.stdin.end(stdin === undefined ? undefined : stdin);
  });
}

const problems = [];
const passed = [];
const skipped = [];
function check(name, ok, detail) {
  console.log(`[hw-cli] ${ok ? 'ok' : 'NG'}: ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) problems.push(name);
  else passed.push(name);
  return ok;
}
/** A check this tag kind cannot run: said out loud (2026-11-22 review: it used to be skipped silently). */
function skip(name, why) {
  console.log(`[hw-cli] skipped: ${name} (${why})`);
  skipped.push(`${name}: ${why}`);
}

/**
 * The issue template for the tag on the reader (step 7), or why there is none.
 * NTAG: NDEF with {{seq:4}}. FeliCa Lite-S (no NDEF template, design-cli §5.1): a data
 * schema writing the number into the first 4 bytes of S_PAD0 (the one user block this
 * script writes and restores). Others: none. Exported for tests/issue-template.test.ts.
 */
function issueTemplateFor(kind, id) {
  const base = {
    format: 'nfc-tag-studio/issue-template',
    version: 1,
    id,
    name: 'hw-cli',
    kind,
    sequence: { start: 1, step: 1 },
    csv: null,
    options: { verify: true, requireBlank: false, skipDuplicateUid: true },
    mifare: null,
    savedAt: '2026-11-22T00:00:00.000Z',
    appVersion: '0.0.0',
  };
  if (typeof kind === 'string' && kind.startsWith('NTAG')) {
    return { template: { ...base, template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/hw/{{seq:4}}' }] } } };
  }
  if (kind === 'FELICA_LITE_S') {
    const schema = {
      format: 'nfc-tag-studio/schema',
      version: 1,
      id: 'hw-cli-seq',
      name: 'hw-cli',
      description: '',
      tagKinds: ['FELICA_LITE_S'],
      area: { mode: 'raw', startUnit: USER.FELICA_LITE_S.start },
      size: 4,
      fields: [{ id: 'seq', label: 'seq', type: 'uint', offset: 0, length: 4, source: { kind: 'sequence', offset: 0 }, endian: 'be' }],
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
    };
    return { template: { ...base, template: { type: 'schema', schema, inputs: {} } } };
  }
  return { skip: `${kind}: this script has no issue template for it` };
}

function unitHex(json, unit, size) {
  const data = json && json.result && json.result.image && json.result.image.data;
  return typeof data === 'string' ? data.slice(unit * size * 2, (unit + 1) * size * 2).toUpperCase() : null;
}

async function readTag() {
  const r = await cli(['read', '--wait', '10', '--expect-uid', UID]);
  if (r.code !== 0 || !r.json || !r.json.result || !r.json.result.image) {
    const err = r.json && r.json.error ? JSON.stringify({ code: r.json.error.code, cause: r.json.error.cause, reason: r.json.error.reason, detail: r.json.error.detail }) : '(no JSON)';
    throw new Error(`読み取れない（${r.code}）: ${err} ${r.stderr.trim().slice(-200)}`);
  }
  return r.json;
}

/** hello on the real pipe: the role of its owner, or null. */
function helloRole() {
  return new Promise((resolve) => {
    const sock = net.connect(PIPE);
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    setTimeout(() => done(null), 2000);
    sock.on('error', () => done(null));
    sock.on('connect', () => sock.write('{"op":"hello","role":"cli","version":1}\n'));
    sock.on('data', (d) => {
      try {
        done(JSON.parse(String(d).split('\n')[0]).role);
      } catch {
        done(null);
      }
    });
  });
}

async function waitForRole(role, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await helloRole()) === role) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function startWindow() {
  // The same userData as the commands: the window proves it shares it (owner-secret) before a command
  // hands it a request; another userData is refused with 3 gui-other-data (2026-11-22 review fix).
  return spawn(electronExe(), [ROOT, `--user-data-dir=${ctx.userData}`], { cwd: ROOT, env: cleanEnv({ NFCTS_DIALOG_AUTO: 'proceed' }), stdio: 'ignore' });
}

async function main() {
  if (!UID) {
    console.log('[hw-cli] NFCTS_HW_WRITE_UID が無いので何もしません（捨ててよいタグの UID を指定したときだけ流します）');
    return 0;
  }
  if (!fs.existsSync(path.join(ROOT, 'out', 'main', 'index.js'))) {
    console.error('[hw-cli] out/ がありません（npm run hw:cli は build してから流します）');
    return 2;
  }
  if ((await helloRole()) !== null) {
    console.error('[hw-cli] 画面のアプリか別のコマンドがリーダーを使っています。閉じてから流してください。');
    return 2;
  }
  ctx.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfcts-hw-cli-'));
  ctx.userData = path.join(ctx.dir, 'user-data');
  console.log(`[hw-cli] 対象のタグ: UID ${mask(UID)}`);

  // 1. readers: names and ATRs only
  const lr = await cli(['list-readers']);
  check('list-readers → 0', lr.code === 0, lr.json && lr.json.result ? `autoPick ${lr.json.result.autoPick}` : lr.stderr.slice(-200));

  // 2. the original contents
  const original = await readTag();
  const kind = original.tag && original.tag.kind;
  const area = USER[kind];
  if (!area) {
    console.error(`[hw-cli] この台本は NTAG213/215/216・NTAG203 と FeliCa Lite-S だけ（置かれたタグ: ${kind}）`);
    return 2;
  }
  const size = original.result.image.unitSize;
  const userHex = original.result.image.data.slice(area.start * size * 2, (area.end + 1) * size * 2).toUpperCase();
  fs.writeFileSync(path.join(ctx.dir, 'original.json'), JSON.stringify(original));
  console.log(`[hw-cli] ${kind}: ${original.result.image.unitCount} ページ・ブロックを読んだ（元の中身を保存: ${path.join(ctx.dir, 'original.json')}）`);

  try {
    const isNtag = kind.startsWith('NTAG');
    // 3. NDEF (NTAG only: FeliCa Lite-S NDEF is not part of v1 checks here)
    if (isNtag) {
      const w = await cli(['write-ndef', '--url', URL, '--expect-uid', UID]);
      check('write-ndef --url → 0 / wrote all', w.code === 0 && w.json && w.json.wrote === 'all', `${w.code} ${w.json && w.json.elapsedMs} ms`);
      const r = await readTag();
      check('read: the URL is there', JSON.stringify(r.result.ndef || {}).includes(URL));
    } else {
      skip('write-ndef --url', `${kind}: NDEF is checked on NTAG only`);
    }
    // 4. one user unit
    const unit = isNtag ? area.start + 2 : area.start;
    const value = isNtag ? 'DEADBEEF' : '00112233445566778899AABBCCDDEEFF';
    const wu = await cli(['write-units', '--kind', kind, '--unit', `${unit}=${value}`, '--expect-uid', UID]);
    check(`write-units ${unit} → 0`, wu.code === 0 && wu.json && wu.json.wrote === 'all', `${wu.code}`);
    const afterUnit = await readTag();
    check(`read: unit ${unit} = ${value}`, unitHex(afterUnit, unit, size) === value);
    // 5. another UID: nothing written
    const wrong = UID.slice(0, -2) + (UID.slice(-2) === 'FF' ? '00' : 'FF');
    const wm = await cli(['write-units', '--kind', kind, '--unit', `${unit}=${isNtag ? '01020304' : value.replace(/./g, '1')}`, '--expect-uid', wrong]);
    check('another --expect-uid → 15', wm.code === 15, `${wm.code}`);
    check('… and the tag did not change', (await readTag()).result.image.data === afterUnit.result.image.data);
    // 6. protected pages without the flags: refused (NTAG203: also its dynamic lock 40 and counter 41 -
    //    every one irreversible; nothing is sent)
    if (isNtag) {
      // Pages 2 / 3 (static lock bytes, CC) differ from 00000000, and 00 changes nothing there even if it
      // were written (OTP: bits only go 0 -> 1): a real refusal is safe to try.
      for (const p of [2, 3]) {
        const wp = await cli(['write-units', '--kind', kind, '--unit', `${p}=00000000`, '--expect-uid', UID]);
        check(`write-units page ${p} without --allow-protected → 17`, wp.code === 17, `${wp.code}`);
      }
      // NTAG203 pages 40 (dynamic lock) / 41 (one-way counter) read 00000000 on a new tag: writing 00 is no
      // change (0, nothing sent - not a check of the gate), and a value that differs would be irreversible
      // if the gate failed. So the gate is checked with --dry-run (never writes): 2026-11-22 on hardware.
      if (kind === 'NTAG203') {
        for (const p of [40, 41]) {
          const now = unitHex(afterUnit, p, size);
          const other = (parseInt(now.slice(0, 2), 16) ^ 0x01).toString(16).padStart(2, '0').toUpperCase() + now.slice(2);
          const dr = await cli(['write-units', '--kind', kind, '--unit', `${p}=${other}`, '--expect-uid', UID, '--dry-run']);
          const gate = dr.json && dr.json.result && dr.json.result.gates;
          check(`write-units page ${p} --dry-run without --allow-protected → gate PROTECTED_UNIT, nothing written`, dr.code === 0 && !!gate && gate.code === 'PROTECTED_UNIT' && dr.json.wrote === 'none', `${dr.code} ${JSON.stringify(gate)}`);
        }
      }
      check('… and the tag did not change', (await readTag()).result.image.data === afterUnit.result.image.data);
    } else {
      skip('write-units on protected pages without --allow-protected', `${kind}: checked on NTAG only`);
    }
    // 7. issue one tag from a template, then the same tag again: duplicate
    //    (NTAG: NDEF template; FeliCa Lite-S: a data schema on S_PAD0)
    const plan = issueTemplateFor(kind, `tpl-hw-${Date.now()}`);
    if (plan.template) {
      const tpl = path.join(ctx.dir, 'hw.nfcissue');
      fs.writeFileSync(tpl, JSON.stringify(plan.template));
      const label = plan.template.template.type === 'ndef' ? 'NDEF' : 'schema';
      const i1 = await cli(['issue', '--template', tpl, '--expect-uid', UID]);
      check(`issue (${label} template) → 0`, i1.code === 0, `${i1.code} ${i1.json && i1.json.error ? i1.json.error.code : ''}`);
      const i2 = await cli(['issue', '--template', tpl, '--expect-uid', UID]);
      check(`issue (${label} template) again with the tag still placed → 30`, i2.code === 30, `${i2.code}`);
    } else {
      skip('issue', plan.skip);
    }
    // calls in a row: no BUSY / READER_IN_USE (13) between commands
    const row = [];
    for (let i = 0; i < 3; i++) row.push((await cli(['read', '--expect-uid', UID, '--no-data'])).code);
    check('3 reads in a row → 0 0 0', row.every((c) => c === 0), row.join(' '));
  } finally {
    // 8. write the user memory back, then compare every unit
    const back = await cli(['write-units', '--kind', kind, '--start', String(area.start), '--hex', userHex, '--expect-uid', UID]);
    check('write the user memory back → 0', back.code === 0, `${back.code}`);
    const now = await readTag().catch(() => null);
    check('every unit equals the original', !!now && now.result.image.data === original.result.image.data);
  }

  // 9. the window (opt-in: a window opens)
  if (process.env.NFCTS_HW_CLI_WITH_GUI === '1') {
    let gui = startWindow();
    try {
      check('the window owns the pipe', await waitForRole('gui', 30_000));
      const r = await cli(['read', '--expect-uid', UID, '--no-data']);
      check("read while the window is open → 0 via 'gui'", r.code === 0 && r.json && r.json.via === 'gui', `${r.code} ${r.json && r.json.via}`);
    } finally {
      gui.kill();
    }
    await waitForRole(null, 10_000);
    // A command waiting for a tag steps back when the window starts and hands the request over.
    const waiting = cli(['read', '--wait', '20', '--new-tag', '--expect-uid', UID, '--no-data']);
    await new Promise((r) => setTimeout(r, 2000));
    gui = startWindow();
    try {
      const w = await waiting;
      check("waiting command → handed to the window (via 'gui-handover')", w.json && w.json.via === 'gui-handover', `${w.code} ${w.json && w.json.via}`);
    } finally {
      gui.kill();
    }
  }

  console.log(`[hw-cli] 記録: ${JSON.stringify(ctx.log)}`);
  console.log(`[hw-cli] 通過 ${passed.length}・NG ${problems.length}・飛ばした ${skipped.length}${skipped.length ? `（${skipped.join(' / ')}）` : ''}`);
  return problems.length ? 1 : 0;
}

module.exports = { issueTemplateFor };

if (require.main === module) main()
  .then((code) => {
    // The window's processes may still hold files for a moment after kill (EPERM, 2026-11-22): retry, never fail on it.
    if (ctx.dir && code === 0) {
      try {
        fs.rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
      } catch (e) {
        console.log(`[hw-cli] 一時のフォルダーを消せなかった（後で消してください）: ${ctx.dir} (${e && e.code})`);
      }
    }
    else if (ctx.dir) console.log(`[hw-cli] 一時のフォルダー（元の中身を含む）: ${ctx.dir}`);
    process.exit(code);
  })
  .catch((e) => {
    console.error('[hw-cli] FAILED', e && e.message ? e.message : e);
    if (ctx.dir) console.log(`[hw-cli] 一時のフォルダー（元の中身を含む）: ${ctx.dir}`);
    process.exit(1);
  });
