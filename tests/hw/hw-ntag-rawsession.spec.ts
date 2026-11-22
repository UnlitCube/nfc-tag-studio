// HW: raw session on a REAL Sony PaSoRi 4.0 (D16, 2026-11-22) with a REAL, sacrificial NTAG.
// Opt-in TWICE, because it writes the password configuration (see launch-hw.ts):
//   NFCTS_HW_WRITE_UID=<UID of the sacrificial tag> NFCTS_HW_ALLOW_PASSWORD=1 npm run hw:write
// Skipped without NFCTS_HW_ALLOW_PASSWORD=1, and unless the active reader can open a raw
// session (ReaderStatus.activeRawSession).
//
// IF IT DIES HALF-WAY and the tag stays protected: the password is 12345678 (PACK ABCD).
// Put the protection back with the app on a PaSoRi 4.0 (or an ACR122U): binary edit ->
// enter the password 12345678 -> read -> advanced mode -> set AUTH0 (CFG0 byte 3) to FF,
// PROT off, then PWD FFFFFFFF / PACK 0000 -> write. Or run this spec again: its finally
// writes the factory protection back with the password before anything else fails.
//
// What it checks (all through main's real read / write paths, like the other HW specs):
//  - ReadOptions.details reads the model (GET_VERSION) and the originality signature in a
//    raw session, and the tag stays "placed" for the app across the session (no removal).
//  - a password set on the tag (PROT = read + write, AUTH0 = first user page + 10) makes the
//    protected pages unreadable / unwritable without it, and readable / writable with it.
//  - a wrong password is tried once and only leaves the protected pages "denied".
// It writes the password configuration (PWD / PACK / CFG1 / CFG0) and ALWAYS puts the factory
// protection back with the password (AUTH0 = FF, PROT = 0, PWD = FFFFFFFF, PACK = 0000) in a
// finally. Lock bits and CFGLCK are never written. The user memory is restored at the end.
import fs from 'node:fs';
import path from 'node:path';
import { isNtag, ntagPages, specFor } from '../../src/shared/tags';
import type { AppSettings, ReaderStatus, TagImage, WriteResult } from '../../src/shared/types';
import { bridge, pageBytes } from '../e2e/helpers';
import { HW_OUT, expect, normUid, test, type HwApp } from './launch-hw';

interface Img {
  uid: string;
  kind: TagImage['kind'];
  data: number[];
  unitStatus: TagImage['unitStatus'];
  readAt: number;
  ntag?: { version: string | null; counter: number | null; signature: string | null };
}

const PASSWORD = '12345678';
const PACK = [0xab, 0xcd, 0x00, 0x00];
const FACTORY_PWD = [0xff, 0xff, 0xff, 0xff];

async function assertSameTag(hw: HwApp): Promise<ReaderStatus> {
  const s = await bridge<ReaderStatus>(hw.page, 'getReaderStatus');
  if (s.activeReader !== hw.reader || !s.card || normUid(s.card.uid) !== hw.uid) {
    throw new Error(`[SAFETY] リーダーかタグが変わった: ${JSON.stringify({ reader: s.activeReader, uid: s.card?.uid, state: s.cardState })}`);
  }
  return s;
}

async function read(hw: HwApp, opts: { ntagPassword?: string; details?: boolean } = {}): Promise<Img> {
  await assertSameTag(hw);
  console.log(`[step] read ${opts.ntagPassword ? 'with a password' : ''} ${opts.details ? 'details' : ''}`);
  return bridge<Img>(hw.page, 'readTag', opts);
}

async function write(
  hw: HwApp,
  writes: { unit: number; bytes: number[] }[],
  opts: { ntagPassword?: string; allowProtected?: boolean },
): Promise<WriteResult> {
  await assertSameTag(hw);
  console.log(`[step] write ${writes.map((w) => w.unit).join(',')} ${opts.ntagPassword ? 'with a password' : ''}`);
  const env = await hw.page.evaluate(
    async ([kind, uid, ws, o]) =>
      window.nfcBridge.writeTag({
        kind,
        expectedUid: uid,
        writes: ws.map((w) => ({ unit: w.unit, data: new Uint8Array(w.bytes) })),
        allowProtected: !!o.allowProtected,
        verify: true,
        ntagPassword: o.ntagPassword,
      }),
    [hw.kind, hw.uid, writes, opts] as const,
  );
  if (!env.ok) throw new Error(`write failed: ${JSON.stringify(env.error)}`);
  return env.value as WriteResult;
}

test('HW PaSoRi 4.0 raw session: 詳しく調べる・パスワード保護の読み書き → 工場出荷時の保護と元の中身に戻す', async ({ hw }) => {
  test.setTimeout(240_000);
  const { page } = hw;
  test.skip(process.env.NFCTS_HW_ALLOW_PASSWORD !== '1', 'パスワード保護を書くので、NFCTS_HW_ALLOW_PASSWORD=1 のときだけ流す');
  const status = await assertSameTag(hw);
  test.skip(!status.activeRawSession, `raw session を開けるリーダーではない（${hw.reader}）`);
  // NTAG21x only: an NTAG203 has no password and gets no raw session (D16).
  test.skip(!isNtag(hw.kind), `NTAG213/215/216 だけが対象（置かれているのは ${hw.kind}）`);
  expect(status.activeDriver, 'ふだんの方式は storage のまま（D16）').toBe('storage');

  const p = ntagPages(hw.kind);
  const userFirst = specFor(hw.kind).userStartUnit;
  // NTAG213: page 0x0E - NOT a multiple of 4 on purpose: an unauthenticated 4-page read of
  // pages 12-15 crosses AUTH0 and the tag wraps to page 0 there (measured 2026-11-22), so
  // this also checks that pages 14-15 come out 'denied', not with the UID in them.
  const auth0 = userFirst + 10;
  const timings: Record<string, number> = {};

  const before = await read(hw);
  fs.mkdirSync(HW_OUT, { recursive: true });
  fs.writeFileSync(path.join(HW_OUT, 'rawsession-before.json'), JSON.stringify(before));
  const cfg0 = pageBytes(before.data, p.cfg0);
  const cfg1 = pageBytes(before.data, p.cfg1);
  // Preconditions: protection off, CFGLCK off, AUTHLIM = 0 (a wrong password can never lock it out).
  expect(cfg0[3], 'AUTH0 はメモリの外（保護なし）であること').toBeGreaterThan(p.cfg1);
  expect(cfg1[0] & 0x40, 'CFGLCK が立っていないこと').toBe(0);
  expect(cfg1[0] & 0x07, 'AUTHLIM が 0 であること（誤ったパスワードで締め出されない）').toBe(0);
  expect(before.unitStatus.every((u) => u === 'ok'), '全ページが読めること').toBe(true);

  // Advanced mode (protected pages): this test's own user-data, never the operator's settings.
  const s = await bridge<AppSettings>(page, 'getSettings');
  await bridge(page, 'saveSettings', { ...s, advancedMode: true });

  // --- 1. details: model + signature over a raw session; the tag stays placed --------------
  let t0 = Date.now();
  const det = await read(hw, { details: true });
  timings.detailsReadMs = Date.now() - t0;
  expect(det.ntag?.version, 'GET_VERSION が読めること').toMatch(/^00040402010(00F|011|013)03$/i); // NTAG213 / 215 / 216
  expect(det.ntag?.signature ?? '', '署名（32 バイト）が読めること').toMatch(/^[0-9A-F]{64}$/i);
  expect(det.data, 'details の読み取りも、storage の読み取りと同じ中身').toEqual(before.data);
  await page.waitForTimeout(1500);
  const afterDetails = await assertSameTag(hw);
  expect(afterDetails.cardState, 'セッションの後も、タグは置かれたまま（取り外しを出さない）').toBe('ready');

  const userSample = pageBytes(before.data, auth0);
  let armed = false;
  try {
    // --- 2. arm the password: PWD, PACK, CFG1 (PROT = read + write), CFG0 (AUTH0) last -----
    const pwd = PASSWORD.match(/../g)!.map((h) => parseInt(h, 16));
    armed = true; // from here on, the finally puts the factory protection back
    const arm = await write(
      hw,
      [
        { unit: p.pwd, bytes: pwd },
        { unit: p.pack, bytes: PACK },
        { unit: p.cfg1, bytes: [cfg1[0] | 0x80, cfg1[1], cfg1[2], cfg1[3]] },
        { unit: p.cfg0, bytes: [cfg0[0], cfg0[1], cfg0[2], auth0] },
      ],
      { allowProtected: true },
    );
    expect(arm.failed, `保護の設定の書き込み: ${JSON.stringify(arm)}`).toEqual([]);
    expect(arm.aborted).toBeNull();

    // A raw session re-selects the tag, so the new AUTH0 / PROT apply from here on.
    // --- 3. without the password: protected pages are denied ------------------------------
    // (a) the storage transport (what the automatic read does): on a PaSoRi 4.0 the refusal
    // is 6A 82 and leaves the tag IDLE - it must come out as "denied", not as a lifted tag.
    await read(hw, { details: true }); // re-select once so the new protection applies
    const plainProtected = await read(hw);
    for (let u = auth0; u < specFor(hw.kind).unitCount; u++) {
      expect(plainProtected.unitStatus[u], `storage: パスワード無しではページ ${u} は読めない`).toBe('denied');
    }
    for (let u = 0; u < auth0; u++) expect(plainProtected.unitStatus[u], `storage: ページ ${u} は読める`).toBe('ok');
    expect((await assertSameTag(hw)).cardState).toBe('ready');
    // (b) a raw session (details): the same
    const noPw = await read(hw, { details: true });
    for (let u = auth0; u < specFor(hw.kind).unitCount; u++) {
      expect(noPw.unitStatus[u], `パスワード無しではページ ${u} は読めない`).toBe('denied');
    }
    for (let u = 0; u < auth0; u++) expect(noPw.unitStatus[u], `ページ ${u} は読める`).toBe('ok');

    // --- 4. with the password: everything reads, and writes go through ---------------------
    t0 = Date.now();
    const withPw = await read(hw, { ntagPassword: PASSWORD });
    timings.passwordReadMs = Date.now() - t0;
    for (let u = 0; u < specFor(hw.kind).unitCount; u++) {
      if (u === p.pwd || u === p.pack) continue; // always read back as 00
      expect(withPw.unitStatus[u], `パスワードありでページ ${u} が読める`).toBe('ok');
    }
    expect(pageBytes(withPw.data, auth0)).toEqual(userSample);

    t0 = Date.now();
    const w1 = await write(hw, [{ unit: auth0, bytes: [0xa5, 0x5a, 0xc3, 0x3c] }], { ntagPassword: PASSWORD });
    timings.passwordWriteMs = Date.now() - t0;
    expect(w1.written, `パスワードありの書き込み: ${JSON.stringify(w1)}`).toEqual([auth0]);
    expect(w1.verified).toBe(true);

    // without the password, the same page is refused (storage path: the reader answers 63 00)
    const w2 = await write(hw, [{ unit: auth0, bytes: [0x00, 0x00, 0x00, 0x00] }], {});
    expect(w2.written, `パスワード無しの書き込みは断られる: ${JSON.stringify(w2)}`).toEqual([]);
    const check = await read(hw, { ntagPassword: PASSWORD });
    expect(pageBytes(check.data, auth0), '断られた書き込みは中身を変えない').toEqual([0xa5, 0x5a, 0xc3, 0x3c]);

    // --- 5. a wrong password: tried once, protected pages stay denied, nothing breaks -----
    const wrong = await read(hw, { ntagPassword: 'DEADBEEF' });
    expect(wrong.unitStatus[auth0]).toBe('denied');
    expect(wrong.unitStatus[0]).toBe('ok');
    await assertSameTag(hw);
  } finally {
    if (armed) {
      // Protection off first (AUTH0 = FF), then PROT, PWD, PACK and the user page. Tried up
      // to 3 times (a tag that is settling after a session); never leave the tag protected
      // silently - the header says how to recover by hand.
      let off: WriteResult | null = null;
      let lastErr: unknown = null;
      // If a try got as far as the PWD page, the tag's password is FFFFFFFF from then on
      // (and main no longer sends a password the tag refused): alternate the two.
      const passwords = [PASSWORD, 'FFFFFFFF', PASSWORD];
      for (let attempt = 0; attempt < passwords.length && !(off && off.failed.length === 0 && !off.aborted); attempt++) {
        if (attempt > 0) await page.waitForTimeout(1500);
        try {
          off = await write(
            hw,
            [
              { unit: p.cfg0, bytes: cfg0 },
              { unit: p.cfg1, bytes: cfg1 },
              { unit: p.pwd, bytes: FACTORY_PWD },
              { unit: p.pack, bytes: [0x00, 0x00, 0x00, 0x00] },
              { unit: auth0, bytes: userSample },
            ],
            { ntagPassword: passwords[attempt], allowProtected: true },
          );
        } catch (e) {
          lastErr = e;
        }
      }
      fs.writeFileSync(path.join(HW_OUT, 'rawsession-restore.json'), JSON.stringify(off ?? { error: String(lastErr) }));
      expect(off?.failed, `工場出荷時の保護に戻す（失敗したらヘッダの手順で戻す。PWD=12345678）: ${JSON.stringify(off ?? String(lastErr))}`).toEqual([]);
    }
  }

  // --- 6. back to what it was: the storage read sees the original image ------------------
  const now = await read(hw);
  expect(now.unitStatus.every((u) => u === 'ok'), '戻した後は全ページが読める').toBe(true);
  expect(now.data, '全ページが元と一致').toEqual(before.data);
  const factoryPw = await read(hw, { ntagPassword: 'FFFFFFFF' });
  expect(factoryPw.unitStatus.every((u) => u === 'ok')).toBe(true);
  fs.writeFileSync(path.join(HW_OUT, 'rawsession-timings.json'), JSON.stringify(timings, null, 2));
});
