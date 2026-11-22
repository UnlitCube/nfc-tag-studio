// HW: FeliCa Lite-S on a REAL reader (2026-11-22: Sony PaSoRi 4.0 + a sacrificial
// Lite-S). Opt-in, see launch-hw.ts: NFCTS_HW_WRITE_UID names the card's IDm. Skips
// unless the tag on the reader is a FeliCa Lite-S.
//
// Through the screens, as an operator would: the home screen's auto-read (no
// "詳しく調べる" and no raw session for a FeliCa card, D16) -> binary edit -> write
// (verified) -> backup save -> the card changes -> "restore this tag" from the read
// document and from the saved file -> erase "all" (S_PAD0..13 to 00; REG / MC
// untouched). At the end S_PAD0..13 are put back to what they were.
// Only S_PAD0..13 are written: never REG, MC (a write-protect bit there is one-way)
// or the system blocks. A card with S_PAD blocks write-protected by MC (one-way) is
// tested too: the edits use the other blocks, the erase must leave the protected ones
// out, and a write to one must come back WRITE_FAILED with the card still in place
// (2026-11-22: a PaSoRi 4.0 answers it 01 A8 63 8A).
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { decodeFelicaMc } from '../../src/shared/felica';
import { isFelica, specFor } from '../../src/shared/tags';
import type { ReaderStatus, UnitStatus } from '../../src/shared/types';
import { bridge, confirmTarget, dialog, editByte, formatUid, nav, openFromHome, stubOpenDialog, stubSaveDialog, view } from '../e2e/helpers';
import { t } from '../e2e/i18n';
import { HW_OUT, expect, normUid, test, type HwApp } from './launch-hw';

/** S_PAD0..13 = grid units 0..13 (14 = REG, 15 = MC). */
const SPAD_LAST = 13;
const BLOCK = 16;

interface Img {
  uid: string;
  data: number[];
  unitStatus: UnitStatus[];
}

const block = (data: number[], unit: number): number[] => data.slice(unit * BLOCK, (unit + 1) * BLOCK);

async function hwShot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(HW_OUT, { recursive: true });
  await page.screenshot({ path: path.join(HW_OUT, `${name}.png`) });
}

async function status(hw: HwApp): Promise<ReaderStatus> {
  return bridge<ReaderStatus>(hw.page, 'getReaderStatus');
}

/** The allowed card is still the one on the reader the app uses. */
async function assertSameTag(hw: HwApp): Promise<void> {
  const s = await status(hw);
  if (s.activeReader !== hw.reader || !s.card || normUid(s.card.uid) !== hw.uid) {
    throw new Error(`[SAFETY] リーダーかカードが変わった: ${JSON.stringify({ reader: s.activeReader, uid: s.card?.uid })}`);
  }
}

/** Read the real card (checks only - no document is opened). */
async function readReal(hw: HwApp): Promise<Img> {
  await assertSameTag(hw);
  return bridge<Img>(hw.page, 'readTag', {});
}

/** S_PAD units the card's MC (unit 15) write-protects (one-way). */
function protectedSpad(data: number[]): number[] {
  const mc = decodeFelicaMc(new Uint8Array(block(data, 15)));
  return Array.from({ length: SPAD_LAST + 1 }, (_, u) => u).filter((u) => !mc.writable[u]);
}

async function writeTagRaw(hw: HwApp, writes: { unit: number; bytes: number[] }[]) {
  await assertSameTag(hw);
  for (const w of writes) {
    if (w.unit < 0 || w.unit > SPAD_LAST || w.bytes.length !== BLOCK) {
      throw new Error(`[SAFETY] S_PAD の外（ユニット ${w.unit}）には書かない`);
    }
  }
  const env = await hw.page.evaluate(
    async ([kind, uid, ws]) =>
      window.nfcBridge.writeTag({
        kind,
        expectedUid: uid,
        writes: ws.map((w) => ({ unit: w.unit, data: new Uint8Array(w.bytes) })),
        allowProtected: false,
        verify: true,
      }),
    [hw.kind, hw.uid, writes] as const,
  );
  if (!env.ok) throw new Error(`write failed: ${JSON.stringify(env.error)}`);
  return env.value;
}

/** Test set-up / clean-up writes, S_PAD0..13 only (never a write-protected one), with the IDm check of main. */
async function writeSpad(hw: HwApp, writes: { unit: number; bytes: number[] }[], prot: number[] = []): Promise<void> {
  await assertSameTag(hw);
  for (const w of writes) {
    if (w.unit < 0 || w.unit > SPAD_LAST || w.bytes.length !== BLOCK) {
      throw new Error(`[SAFETY] S_PAD の外（ユニット ${w.unit}）には書かない`);
    }
    if (prot.includes(w.unit)) throw new Error(`[TEST] 書込保護された S_PAD${w.unit} には書かない`);
  }
  const env = await hw.page.evaluate(
    async ([kind, uid, ws]) =>
      window.nfcBridge.writeTag({
        kind,
        expectedUid: uid,
        writes: ws.map((w) => ({ unit: w.unit, data: new Uint8Array(w.bytes) })),
        allowProtected: false,
        verify: true,
      }),
    [hw.kind, hw.uid, writes] as const,
  );
  if (!env.ok) throw new Error(`write failed: ${JSON.stringify(env.error)}`);
  if (env.value.failed.length || env.value.aborted) throw new Error(`write incomplete: ${JSON.stringify(env.value)}`);
}

async function confirmWrite(hw: HwApp, title: string, okText?: string): Promise<void> {
  const dlg = dialog(hw.page);
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('.modal-title')).toHaveText(title);
  await expect(dlg.getByTestId('confirm-target')).toHaveText(confirmTarget(hw.kind, hw.uid));
  if (okText) await expect(dlg.getByTestId('confirm-ok')).toHaveText(okText);
  await hw.page.waitForTimeout(400);
  await dlg.getByTestId('confirm-ok').click();
  await expect(dlg).toBeHidden();
}

/** REG and MC (units 14, 15) are what they were. */
function expectRegMcUnchanged(now: number[], before: number[], where: string): void {
  for (let u = SPAD_LAST + 1; u < specFor('FELICA_LITE_S').unitCount; u++) {
    expect(block(now, u), `${where}: unit ${u}`).toEqual(block(before, u));
  }
}

test('HW 実機の FeliCa Lite-S: 自動読み取り・バイナリ編集・バックアップから戻す・消去 → 元に戻す', async ({ hw }) => {
  test.skip(!isFelica(hw.kind), `FeliCa Lite-S だけが対象（置かれているのは ${hw.kind}）`);
  test.setTimeout(240_000);
  const { app, page } = hw;
  const timings: Record<string, number> = {};

  const before = await readReal(hw);
  fs.mkdirSync(HW_OUT, { recursive: true });
  fs.writeFileSync(path.join(HW_OUT, 'felica-before.json'), JSON.stringify(before));
  // Every grid block reads (MC has no read protection here; a write-protected block still reads).
  expect(before.unitStatus.every((s) => s === 'ok'), `読めなかったブロック: ${JSON.stringify(before.unitStatus)}`).toBe(true);
  const prot = protectedSpad(before.data);
  const open = Array.from({ length: SPAD_LAST + 1 }, (_, u) => u).filter((u) => !prot.includes(u));
  expect(open.length, '書けるブロックが 4 つ以上要る').toBeGreaterThanOrEqual(4);
  timings.protectedBlocks = prot.length;

  // Auto-read opens the card on the home screen; FeliCa gets no "詳しく調べる" (D16: NTAG only).
  const home = view(page, 'home');
  await expect(home.getByTestId('home-doc-body').getByTestId('uid-text')).toHaveText(formatUid(hw.uid), { timeout: 15_000 });
  await expect(home.getByTestId('home-read-details')).toHaveCount(0);
  const s0 = await status(hw);
  expect(s0.card?.rawSession, 'FeliCa のカードに raw session を開かない').not.toBe(true);
  await hwShot(page, 'HW-F0-home');

  try {
    await test.step('バイナリ編集: 2 バイト変えて書き込む → 読み直して一致', async () => {
      const hex = await openFromHome(page, 'hex');
      await expect(hex.getByTestId('hex-docbar')).toContainText(t('hex.doc.clean'));
      const ua = open.find((u) => u >= 1) ?? open[0];
      const ub = open[open.length - 1];
      const a = ua * BLOCK; // byte 0 of a writable block (S_PAD1 on a factory card)
      const b = ub * BLOCK + 15; // byte 15 of the last writable block (S_PAD13 on a factory card)
      const va = before.data[a] === 0xa5 ? '5A' : 'A5';
      const vb = before.data[b] === 0x5a ? 'A5' : '5A';
      await editByte(page, a, va);
      await editByte(page, b, vb);
      await expect(hex.getByTestId('hex-docbar')).toContainText(t('hex.doc.dirtyBlocks', { n: 2 }));
      await hex.getByTestId('hex-write').click();
      const t0 = Date.now();
      await confirmWrite(hw, t('hex.cf.sameTitle'));
      const last = hex.getByTestId('last-write');
      await expect(last).toHaveAttribute('data-tone', 'ok');
      timings.hexWriteMs = Date.now() - t0;
      await expect(last).toContainText(t('op.write.done'));
      await expect(page.getByTestId('nav-dirty')).toHaveCount(0);
      await hwShot(page, 'HW-F1-hex-written');

      const img = await readReal(hw);
      expect(img.data[a]).toBe(parseInt(va, 16));
      expect(img.data[b]).toBe(parseInt(vb, 16));
      expectRegMcUnchanged(img.data, before.data, 'バイナリ編集');
      await hex.getByTestId('hex-docbar').getByRole('button', { name: t('hex.doc.read'), exact: true }).click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(hex.getByTestId('hex-grid').locator('.hx-cell').nth(a)).toHaveText(va);
      await expect(hex.getByTestId('hex-docbar')).toContainText(t('hex.doc.clean'));
    });

    await test.step('バックアップ: 保存 → カードが変わる → 読んだ文書から戻す・保存したファイルから戻す', async () => {
      // D15: the home screen's own read as the backup source (read again: it holds the read from before the edit).
      const h = await nav(page, 'home');
      await h.getByTestId('home-read').click();
      await expect(dialog(page)).toHaveCount(0);
      const backup = await openFromHome(page, 'backup');
      await expect(backup.getByTestId('backup-source')).toBeVisible();
      const file = path.join(hw.dir, 'hw-felica.nfcdump');
      await stubSaveDialog(app, file);
      await backup.getByRole('button', { name: `${t('backup.save.button')}: ${t('backup.save.project')}`, exact: true }).click();
      await expect(backup.getByTestId('backup-saved')).toContainText('hw-felica.nfcdump');
      const saved = await readReal(hw);

      // From the read document.
      const [u5, u6] = [open[Math.min(2, open.length - 2)], open[Math.min(3, open.length - 1)]];
      await writeSpad(hw, [{ unit: u5, bytes: Array.from({ length: BLOCK }, (_, i) => 0xd0 + i) }], prot);
      await backup.getByTestId('backup-read-target').click();
      await expect(backup.getByTestId('backup-target')).toHaveAttribute('data-mode', 'restore');
      await expect(backup.getByTestId('backup-target')).toContainText(formatUid(hw.uid));
      await backup.getByTestId('backup-write').click();
      let t0 = Date.now();
      await confirmWrite(hw, t('backup.restore.confirmTitle'));
      await expect(backup.getByTestId('last-write')).toContainText(t('backup.restore.done'));
      timings.restoreFromDocMs = Date.now() - t0;
      expect(block((await readReal(hw)).data, u5)).toEqual(block(saved.data, u5));
      await hwShot(page, 'HW-F2-restored-from-doc');

      // From the saved file.
      await writeSpad(hw, [{ unit: u6, bytes: Array.from({ length: BLOCK }, (_, i) => 0xc0 + i) }], prot);
      await stubOpenDialog(app, file);
      await backup.getByRole('button', { name: t('backup.open.button'), exact: true }).first().click();
      await expect(backup.getByTestId('backup-source')).toContainText('hw-felica.nfcdump');
      await backup.getByTestId('backup-read-target').click();
      await expect(backup.getByTestId('backup-target')).toHaveAttribute('data-mode', 'restore');
      await backup.getByTestId('backup-write').click();
      t0 = Date.now();
      await confirmWrite(hw, t('backup.restore.confirmTitle'));
      await expect(backup.getByTestId('last-write')).toContainText(t('backup.restore.done'));
      timings.restoreFromFileMs = Date.now() - t0;
      const restored = await readReal(hw);
      for (let u = 0; u <= SPAD_LAST; u++) expect(block(restored.data, u), `S_PAD${u}`).toEqual(block(saved.data, u));
      expectRegMcUnchanged(restored.data, before.data, 'バックアップから戻す');
      await hwShot(page, 'HW-F3-restored-from-file');
    });

    await test.step('消去: 置いただけでは読み取らない → 読み取る → S_PAD0〜13 を 00 にする（REG・MC は残る）', async () => {
      const erase = await nav(page, 'erase');
      await page.waitForTimeout(1500);
      await expect(erase.getByTestId('erase-entry')).toBeVisible();
      await erase.getByTestId('erase-read').click();
      await expect(erase.getByTestId('erase-uid')).toHaveText(formatUid(hw.uid));
      // FeliCa Lite-S has no NDEF mapping in this app: only "all".
      await expect(erase.getByTestId('erase-mode-ndef')).toHaveCount(0);
      await expect(erase.getByTestId('erase-mode-all').locator('input')).toBeChecked();
      // The list names the protected blocks the erase would change (one already 00 is not in it).
      const lockedShown = prot.filter((u) => block(before.data, u).some((x) => x !== 0));
      if (lockedShown.length) await expect(erase.getByTestId('erase-mode-all')).toContainText(t('erase.mode.locked', { list: lockedShown.join(', ') }));
      else await expect(erase.getByTestId('erase-mode-all')).not.toContainText(t('erase.mode.locked', { list: '' }).trim());
      await hwShot(page, 'HW-F4-erase-read');
      const t0 = Date.now();
      await erase.getByTestId('erase-run').click();
      await confirmWrite(hw, t('erase.cf.title'), t('erase.run'));
      await expect(erase.getByTestId('last-write')).toHaveAttribute('data-tone', 'ok');
      timings.eraseAllMs = Date.now() - t0;
      const now = await readReal(hw);
      for (let u = 0; u <= SPAD_LAST; u++) {
        // A write-protected block is left out of the erase (it keeps what it had).
        expect(block(now.data, u), `S_PAD${u}`).toEqual(prot.includes(u) ? block(before.data, u) : new Array(BLOCK).fill(0));
      }
      expectRegMcUnchanged(now.data, before.data, '消去');
      await hwShot(page, 'HW-F5-erased');
      await erase.getByTestId('erase-exit').click();
      await expect(erase.getByTestId('erase-entry')).toBeVisible();
    });

    if (prot.length) {
      await test.step('書込保護されたブロックへの書き込み: WRITE_FAILED、カードは置かれたまま、中身は変わらない', async () => {
        // Its own content: should the protection not be in effect yet, nothing changes.
        const u = prot[0];
        const r = await writeTagRaw(hw, [{ unit: u, bytes: block(before.data, u) }]);
        expect(r.written, `S_PAD${u} の保護がまだ効いていない（MC を書いた後、カードを置き直していない?）`).toEqual([]);
        expect(r.failed).toEqual([{ unit: u, error: 'WRITE_FAILED' }]);
        expect(r.aborted).toBeNull();
        const s = await status(hw);
        expect(s.cardState).toBe('ready');
        expect(block((await readReal(hw)).data, u)).toEqual(block(before.data, u));
      });
    }
  } finally {
    // Put S_PAD0..13 back to what they were before the test (write-protected ones never changed).
    const now = await readReal(hw);
    const writes: { unit: number; bytes: number[] }[] = [];
    for (let u = 0; u <= SPAD_LAST; u++) {
      if (prot.includes(u)) continue;
      const want = block(before.data, u);
      if (block(now.data, u).some((x, i) => x !== want[i])) writes.push({ unit: u, bytes: want });
    }
    if (writes.length) await writeSpad(hw, writes);
  }
  const after = await readReal(hw);
  expect(after.data).toEqual(before.data);
  // D16: no raw session was opened for this card (the backend logs a failed / refused one).
  expect(hw.mainLog.join('').match(/raw session on|ending the raw session|raw session End/g)).toBeNull();
  fs.writeFileSync(path.join(HW_OUT, 'felica-timings.json'), JSON.stringify(timings, null, 2));
  expect(hw.errors).toEqual([]);
});
