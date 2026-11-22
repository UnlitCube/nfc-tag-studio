// Logic smoke test (vitest-independent). Written when vitest could not start here
// (2026-11-12; the cause was a lower-case drive letter in the cwd, now handled by
// scripts/run-vitest.cjs - see CLAUDE.md). `npm run unit` is the real suite; this
// compiles src/shared with tsc and asserts the critical / recently fixed pure
// logic (FeliCa MC masks, NTAG lock state, the write planner's per-kind rules)
// plus core sanity, as a fast extra guard in `npm test`. Run:
//   npm run test:smoke
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfc-smoke-'));
try {
  const tsc = require.resolve('typescript/bin/tsc');
  const files = ['src/shared/felica.ts', 'src/shared/tag/ntag.ts', 'src/shared/tag/plan.ts', 'src/shared/tags.ts', 'src/shared/hex.ts', 'src/shared/types.ts', 'src/shared/cli.ts', 'src/shared/tag/risk.ts'];
  execFileSync(
    process.execPath,
    [tsc, '--rootDir', 'src/shared', '--outDir', outDir, '--module', 'commonjs', '--target', 'es2020', '--moduleResolution', 'node', '--skipLibCheck', '--esModuleInterop', ...files],
    { cwd: root, stdio: 'inherit' },
  );

  const { decodeFelicaMc, encodeFelicaMc } = require(path.join(outDir, 'felica.js'));
  const { readNtagLockState, buildNtagLockUserAreaWrites, readNtagConfig } = require(path.join(outDir, 'tag', 'ntag.js'));
  const { factoryImage, specFor, ntagPages, imageSize, kindFromCc, kindFromVersion, kindFromFelicaSystemCode, FELICA_LITE_S_SYSTEM_CODE } = require(path.join(outDir, 'tags.js'));
  const { bytesToHex, hexToBytes } = require(path.join(outDir, 'hex.js'));
  const { planWrites } = require(path.join(outDir, 'tag', 'plan.js'));
  const { EXIT_CODES, wroteOf, writeCodeOf } = require(path.join(outDir, 'cli.js'));
  const { classifyWriteRisk } = require(path.join(outDir, 'tag', 'risk.js'));

  let pass = 0;
  const fails = [];
  const ok = (name, cond) => (cond ? pass++ : fails.push(name));
  const arr = (x) => Array.from(x);
  const eq = (a, b) => arr(a).length === arr(b).length && arr(a).every((v, i) => v === arr(b)[i]);

  // --- hex ---
  ok('hex round-trip', bytesToHex(hexToBytes('04A1B2C3')) === '04A1B2C3');

  // --- identification ---
  ok('kindFromCc NTAG213', kindFromCc(Uint8Array.from([0xe1, 0x10, 0x12, 0x00])) === 'NTAG213');
  ok('kindFromCc NTAG215', kindFromCc(Uint8Array.from([0xe1, 0x10, 0x3e, 0x00])) === 'NTAG215');
  ok('kindFromVersion NTAG216', kindFromVersion(Uint8Array.from([0x00, 0x04, 0x04, 0x02, 0x01, 0x00, 0x13, 0x03])) === 'NTAG216');
  ok('kindFromFelicaSystemCode 0x88B4', kindFromFelicaSystemCode(FELICA_LITE_S_SYSTEM_CODE) === 'FELICA_LITE_S');
  ok('kindFromFelicaSystemCode other null', kindFromFelicaSystemCode(0x0003) === null);

  // --- factory images ---
  ok('NTAG213 image size 180', imageSize('NTAG213') === 180);
  ok('MIFARE 4K image size 4096', imageSize('MIFARE_CLASSIC_4K') === 4096);

  // --- FeliCa MC (fixed: masks at MC[6:12], MC[2]=system write enable) ---
  const IDM = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const mcUnit = specFor('FELICA_LITE_S').unitCount - 1;
  const mcOf = (img) => decodeFelicaMc(img.subarray(mcUnit * 16, mcUnit * 16 + 16));
  {
    const img = factoryImage('FELICA_LITE_S', IDM);
    ok('FeliCa factory MC = FF FF FF 01 07', eq(img.subarray(mcUnit * 16, mcUnit * 16 + 5), [0xff, 0xff, 0xff, 0x01, 0x07]));
    const mc = mcOf(img);
    ok('FeliCa factory all writable', mc.writable.slice(0, 15).every(Boolean));
    ok('FeliCa factory none read-protected', !mc.readProtected.slice(0, 15).some(Boolean));
    ok('FeliCa factory systemBlocksWritable', mc.systemBlocksWritable === true);
  }
  {
    const mc = mcOf(factoryImage('FELICA_LITE_S', IDM));
    mc.writable[5] = false;
    mc.writable[14] = false;
    const out = encodeFelicaMc(mc);
    ok('FeliCa write mask block5 -> MC[8] bit5', (out[8] & (1 << 5)) === (1 << 5));
    ok('FeliCa write mask REG(14) -> MC[9] bit6', (out[9] & (1 << 6)) === (1 << 6));
    ok('FeliCa mask duplicated MC[10]/MC[11]', out[10] === out[8] && out[11] === out[9]);
    ok('FeliCa MC[0]/MC[1] left as factory (not the mask)', out[0] === 0xff && out[1] === 0xff);
    const re = decodeFelicaMc(out);
    ok('FeliCa decode writable[5]=false', re.writable[5] === false);
    ok('FeliCa decode writable[14]=false', re.writable[14] === false);
    ok('FeliCa decode writable[4]=true', re.writable[4] === true);
  }

  // --- write planner: MIFARE rules only for MIFARE (2026-11-12: plan.ts treated
  //     FeliCa blocks 3/7/11 as MIFARE sector trailers and refused to write them) ---
  {
    const base = { kind: 'FELICA_LITE_S', uid: '0102030405060708', data: factoryImage('FELICA_LITE_S', IDM), unitStatus: new Array(specFor('FELICA_LITE_S').unitCount).fill('ok'), readAt: 0 };
    const edited = new Uint8Array(base.data);
    for (const u of [3, 7, 11]) edited[u * 16] = 0x5a;
    const plan = planWrites('FELICA_LITE_S', base, edited, { includeProtected: false });
    const units = plan.writes.map((w) => w.unit);
    ok('FeliCa S_PAD3/7/11 edits are planned', [3, 7, 11].every((u) => units.includes(u)));
    ok('FeliCa S_PAD3/7/11 not forbidden', ![3, 7, 11].some((u) => plan.forbiddenUnits.includes(u)));
  }

  // --- NTAG lock state (fixed: byte3=0xBD is not a lock bit, gran=2) ---
  const NUID = Uint8Array.from([0x04, 0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6]);
  const p213 = ntagPages('NTAG213');
  {
    const data = factoryImage('NTAG213', NUID);
    data.set([0x00, 0x00, 0x00, 0xbd], p213.dynLock * 4);
    const st = readNtagLockState('NTAG213', data);
    ok('NTAG factory byte3=0xBD -> blockLocked false', st.blockLocked === false);
    ok('NTAG factory -> no locked pages', st.lockedPages.length === 0);
  }
  {
    const data = factoryImage('NTAG213', NUID);
    data.set([0x01, 0x00, 0x00, 0xbd], p213.dynLock * 4);
    const st = readNtagLockState('NTAG213', data);
    ok('NTAG213 dyn byte0 bit0 locks page 16', st.lockedPages.includes(16));
    ok('NTAG213 dyn byte0 bit0 locks page 17', st.lockedPages.includes(17));
    ok('NTAG213 dyn byte0 bit0 NOT page 18', !st.lockedPages.includes(18));
    ok('NTAG213 single page-lock bit -> blockLocked false', st.blockLocked === false);
  }
  {
    const img = factoryImage('NTAG213', NUID);
    const writes = buildNtagLockUserAreaWrites('NTAG213', img);
    const locked = new Uint8Array(img);
    for (const w of writes) locked.set(w.data, w.unit * 4);
    const st = readNtagLockState('NTAG213', locked);
    ok('NTAG lock-all ccLocked', st.ccLocked === true);
    ok('NTAG lock-all blockLocked', st.blockLocked === true);
    ok('NTAG lock-all page 16 & 39', st.lockedPages.includes(16) && st.lockedPages.includes(39));
  }

  // --- NTAG config factory sanity ---
  {
    const cfg = readNtagConfig('NTAG213', factoryImage('NTAG213', NUID));
    ok('NTAG config factory AUTH0=0xFF', cfg.auth0 === 0xff);
    ok('NTAG config factory PROT=false CFGLCK=false', cfg.prot === false && cfg.cfgLock === false);
    ok('NTAG config factory strongModulation=true', cfg.strongModulation === true);
  }

  // --- NTAG203 (2026-11-22): the Type 2 rules without CFG / PWD. Page 40 lock bits per
  //     the NXP NTAG203 data sheet Rev. 3.0 Fig 7; page 41 = the one-way counter ---
  {
    const img203 = factoryImage('NTAG203', NUID);
    ok('NTAG203 image size 168', imageSize('NTAG203') === 168);
    ok('NTAG203 factory -> no locked pages', readNtagLockState('NTAG203', img203).lockedPages.length === 0);
    const d = Uint8Array.from(img203);
    d[40 * 4] = 0x02; // byte 0 bit 1 = pages 16-19
    const st = readNtagLockState('NTAG203', d);
    ok('NTAG203 dyn byte0 bit1 locks pages 16-19 only', eq(st.lockedPages, [16, 17, 18, 19]) && st.blockLocked === false);
    const c = Uint8Array.from(img203);
    c[40 * 4 + 1] = 0x10; // byte 1 bit 4 = the counter
    ok('NTAG203 dyn byte1 bit4 locks the counter page 41', eq(readNtagLockState('NTAG203', c).lockedPages, [41]));
    const base = { kind: 'NTAG203', uid: '04A1B2C3D4E5F6', data: img203, unitStatus: new Array(42).fill('ok'), readAt: 0 };
    const user = Uint8Array.from(img203);
    user[10 * 4] = 0xa5;
    ok('NTAG203 user page planned', eq(planWrites('NTAG203', base, user, { includeProtected: false }).writes.map((w) => w.unit), [10]));
    const cnt = Uint8Array.from(img203);
    cnt[41 * 4] = 0x05;
    const risk = classifyWriteRisk('NTAG203', base, cnt);
    ok('NTAG203 counter start value -> protected + irreversible', risk.protectedUnits.includes(41) && risk.irreversible.some((x) => x.unit === 41 && x.code === 'COUNTER'));
  }

  // --- the command's public promise (D17-D20, src/shared/cli.ts): 0 done / 20-23 partly written / else nothing ---
  {
    const res = (o) => ({ uid: '04', written: [], failed: [], verified: true, mismatched: [], aborted: null, notAttempted: [], ...o });
    const lifted = res({ written: [4], aborted: 'CARD_REMOVED', notAttempted: [5] });
    const unverified = res({ written: [4], verified: false, aborted: 'CARD_REMOVED' });
    ok('cli exit: written all -> all / no error', wroteOf(res({ written: [4, 5] }), {}) === 'all' && writeCodeOf(res({ written: [4, 5] }), {}) === null);
    ok('cli exit: lifted midway -> partial / 20', wroteOf(lifted, {}) === 'partial' && EXIT_CODES[writeCodeOf(lifted, {})] === 20);
    // 2026-11-22 review: lifted while the FIRST unit was sent - it may be on the tag, never "nothing written" (19).
    const cutFirst = res({ failed: [{ unit: 4, error: 'CARD_REMOVED' }], aborted: 'CARD_REMOVED', notAttempted: [5] });
    ok('cli exit: lifted during the first unit -> partial / 20', wroteOf(cutFirst, {}) === 'partial' && EXIT_CODES[writeCodeOf(cutFirst, {})] === 20);
    ok('cli exit: read-back differs -> 21', EXIT_CODES[writeCodeOf(res({ written: [4], verified: false, mismatched: [4] }), {})] === 21);
    ok('cli exit: lifted before verify -> all / 22', wroteOf(unverified, {}) === 'all' && EXIT_CODES[writeCodeOf(unverified, {})] === 22);
    ok('cli exit: unknown write error -> 23', EXIT_CODES[writeCodeOf(null, { unknown: true })] === 23);
    ok('cli exit: refusals are never 20-23', [EXIT_CODES.UID_MISMATCH, EXIT_CODES.PROTECTED_UNIT, EXIT_CODES.IRREVERSIBLE, EXIT_CODES.WRITE_FAILED].every((c) => c < 20 || c > 23));
    // An NTAG213 static lock bit (page 2 byte 2) is irreversible: the command needs --allow-irreversible.
    const base = factoryImage('NTAG213', NUID);
    const img = { kind: 'NTAG213', uid: '04A1B2C3D4E5F6', data: base, unitStatus: new Array(45).fill('ok') };
    const edited = Uint8Array.from(base);
    edited[2 * 4 + 2] |= 0x10;
    const risk = classifyWriteRisk('NTAG213', img, edited);
    ok('cli risk: NTAG static lock bit -> protected + irreversible', risk.protectedUnits.includes(2) && risk.irreversible.some((x) => x.unit === 2));
    const user = Uint8Array.from(base);
    user[10 * 4] = 0xa5;
    const r2 = classifyWriteRisk('NTAG213', img, user);
    ok('cli risk: a user page is neither', r2.protectedUnits.length === 0 && r2.irreversible.length === 0);
  }

  console.log(`\nsmoke-logic: ${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.log('  FAIL: ' + f);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
