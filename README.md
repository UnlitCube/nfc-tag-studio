# NFC Tag Studio

[![ci](https://github.com/UnlitCube/nfc-tag-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/UnlitCube/nfc-tag-studio/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/UnlitCube/nfc-tag-studio?include_prereleases&label=release)](https://github.com/UnlitCube/nfc-tag-studio/releases)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.en.md) ・ [紹介ページ](https://unlitcube.github.io/nfc-tag-studio/) ・ [使い方（Wiki）](https://github.com/UnlitCube/nfc-tag-studio/wiki) ・ [ダウンロード](https://github.com/UnlitCube/nfc-tag-studio/releases)

自組織で管理する NFC タグ（NTAG213/215/216・NTAG203・MIFARE Classic 1K/4K・FeliCa Lite-S）を、**読み取り・編集・書き込み・バックアップ・一括発行**する Windows のデスクトップアプリです。社員証や会員証への ID の採番、URL や Wi-Fi の設定の書き込みに使えます。無料・MIT ライセンス。

![読み取りの画面。リーダーの上のタグと、開いている文書の 2 つの欄](docs/images/ja/home.png)

> **対象と前提**: 管理・運用する権限を持っているタグに使うためのアプリです。UID（製造番号）は書き換えず、複製もしません。MIFARE Classic の鍵の解析はせず、運用者が登録した鍵だけで開きます。他人のカードの不正な複製や認証の回避には使えない作りです（[安全の約束](https://github.com/UnlitCube/nfc-tag-studio/wiki/安全の約束)）。

## できること

| 画面 | できること |
|---|---|
| 読み取り | タグを置くと自動で読み取り、UID・種類・容量・NDEF・ロックの状態を表示。読めなかった領域は理由（鍵・パスワードが必要／通信が途切れた）ごとに示す |
| NDEF 編集 | URL・テキスト・Wi-Fi・連絡先（vCard）・アプリの起動（AAR）・MIME・External・スマートポスター。容量のメーターつき |
| バイナリ編集 | ページ／ブロックごとに 1 バイトずつ編集。領域の色分け・ビットの意味の解説・構造の境目・連番の増減・設定の解説つき編集 |
| バックアップ・複製 | `.nfcdump`・`.bin`・Flipper の `.nfc` に保存し、同じタグや別のタグに書き戻す（データ領域だけ。UID は複製されない） |
| 消去 | タグの NDEF を空にする、またはデータ領域をすべて消す（UID・ロック・設定・パスワード・鍵は変わらない。消す直前に読み直して、別のタグには書かない） |
| 完全初期化 | データ・設定・パスワード・MIFARE の鍵とアクセス条件を、工場出荷時の状態に戻す（上級者モード。ロックビットなど物理的に戻せないものは書かずに理由を出す） |
| 一括発行 | 連番・CSV・NDEF・複製を、タグを置き替えながら 1 枚ずつ書き込む。発行済みのスキップ・照合・止めた所から再開・発行台帳（CSV） |
| データスキーマ | 社員 ID などを、どの位置にどの形式で書くかを画面で組み立て、`.nfcschema` に保存 |
| MIFARE 鍵 | 運用している鍵を登録（伏字で表示し、Windows の DPAPI で暗号化して保存）。公開されている標準の鍵は同梱 |
| 仮想リーダー | リーダーが無くても、読み取りから一括発行まで一通り試せる |
| コマンド | ほかのアプリから、引数で読み取り・NDEF の書き込み・ページ／ブロックの書き込み・テンプレートからの発行を呼べる。結果は JSON と終了コード（下の「ほかのアプリから使う」） |

日本語と英語・ライトとダークのテーマ・効果音・初回のガイド・各画面のヘルプ（F1）があります。

<table>
  <tr>
    <td><img src="docs/images/ja/ndef.png" alt="NDEF 編集の画面" width="400"></td>
    <td><img src="docs/images/ja/hex.png" alt="バイナリ編集の画面" width="400"></td>
  </tr>
  <tr>
    <td><img src="docs/images/ja/issue.png" alt="一括発行の画面" width="400"></td>
    <td><img src="docs/images/ja/backup.png" alt="バックアップ・複製の画面" width="400"></td>
  </tr>
</table>

## 必要なもの

- Windows 10 / 11（64 ビット）
- PC/SC で使える NFC リーダー。無くても、アプリに内蔵の仮想リーダーで試せます。

| リーダー | NTAG213/215/216 | FeliCa Lite-S | MIFARE Classic | 確かめ方 |
|---|---|---|---|---|
| Sony PaSoRi 4.0 | 読み書き・パスワード認証・カウンタ・署名（Windows） | 読み書き | まだ確かめていません | 実物で確認（NTAG213・FeliCa Lite-S） |
| Sony PaSoRi 3.0（RC-S380） | 読み書き（パスワード認証・カウンタ・署名は不可） | 読み書き | まだ確かめていません | 実物で確認 |
| ACR122U など | 読み書き・パスワード認証・カウンタ・署名 | 読み書き | 運用者の鍵で読み書き | 仮想リーダーで確認（実物は未確認） |

NTAG203（NTAG21x の前の世代）も、どのリーダーでも NTAG213/215/216 と同じように使えます: 読み書き・NDEF・消去・完全初期化・バックアップ・一括発行・コマンド。パスワード保護・署名・NFC カウンタの機能は、タグ自体にありません（パスワード欄と［詳しく調べる］は出ません）。容量情報（CC）が NTAG213 と同じなので、アプリはタグの答え方で見分けます。実物では、Sony PaSoRi 4.0 で読み取りの応答を確かめました（2026-11-22）。

詳しくは Wiki の [対応リーダーとタグ](https://github.com/UnlitCube/nfc-tag-studio/wiki/対応リーダーとタグ) を見てください。

## インストール

1. [Releases](https://github.com/UnlitCube/nfc-tag-studio/releases) から、`NFC-Tag-Studio-<版>-win-x64-portable.exe`（そのまま起動）か `NFC-Tag-Studio-<版>-win-x64.zip`（展開して起動）をダウンロードします。インストールは不要です。
2. 起動します。コード署名をしていないため、初めは Windows の SmartScreen の確認が出ます。［詳細情報］→［実行］で起動できます。
3. リーダーを USB に接続し、タグを置きます（Sony PaSoRi は「NFC ポートソフトウェア」を入れておきます）。

設定・登録した鍵・発行台帳は `%APPDATA%\NFC Tag Studio` に保存します。手順の詳細とアンインストールは Wiki の [インストール](https://github.com/UnlitCube/nfc-tag-studio/wiki/インストール) にあります。

## ほかのアプリから使う（コマンド）

zip 版を展開したフォルダーの `NFC Tag Studio.exe` を、`--cli --` の後にコマンドを付けて起動します。窓は開かず、結果を標準出力の JSON と終了コード（0 = 済んだ、20〜23 = 途中まで書いた、それ以外 = 何も書いていない）で返します。どの言語からも子プロセスとして呼べます。cmd から打つときは、同じフォルダーの `nfcts.cmd` を使います。

```text
"NFC Tag Studio.exe" --cli -- read --wait 30
nfcts write-ndef --url https://example.com/m/1001 --expect-uid 04A1B2C3D4E5F6
```

- 画面のアプリが起動していれば、その要求は画面のアプリが実行します（同じリーダーを 2 つのアプリで取り合わないため）。
- UID は書き換えません。保護領域は上級者モードと `--allow-protected`・`--expect-uid`、取り消せない変更はさらに `--allow-irreversible` が要ります。パスワードはコマンドラインでは渡せません（標準入力の JSON で渡します）。
- portable 版からは使えません。引数・JSON の形・終了コードの一覧と、Python・Node・C#・PowerShell の例は [docs/CLI.md](docs/CLI.md) にあります。

## 既知の制限

- Windows（x64）専用です。macOS・Linux 向けの配布物はありません。
- Sony PaSoRi 3.0 などストレージ方式だけのリーダーでは、NTAG のパスワード認証・NFC カウンタ・署名の読み取りは使えません。PaSoRi 4.0 では使えます（Windows のみ。パスワードを入れた読み書きと［詳しく調べる］のときだけ、リーダーの生コマンドの経路を使います）。
- ACR122U などのリーダーと MIFARE Classic は、仮想リーダーでだけ確かめています。
- FeliCa は Lite-S だけに対応しています（交通系 IC などは対象外。暗号の認証（MAC）は使えません）。
- NTAG203 のページ 40（動的ロック）・41（片方向のカウンタ）は、書くと戻せません。動的ロックのビットの割り当てはデータシートによるもので、ロックしたタグでは確かめていません。
- 0.x の間はベータ版です。変更の記録は [CHANGELOG.md](CHANGELOG.md) にあります。

## 開発

Node.js 22.12 以上（配布物は [`.node-version`](.node-version) の版で作ります）。

```bash
npm ci             # 依存の導入（Electron 本体の取得も自動）
npm run dev        # 開発起動（start-dev.bat をダブルクリックでも可）
npm test           # 型検査 + 単体テスト + ロジックのスモーク
npm run e2e        # 画面の流れ（仮想リーダーだけ。実機には触れない）
npm run dist:win   # release/ に portable の exe と zip を作る
```

- 構成: Electron + electron-vite + React 19 + TypeScript + zustand。PC/SC は koffi で `winscard.dll` を直接呼びます。
- `src/shared/` は main・renderer・テストが共有する純粋なロジック（タグのメモリマップ・NDEF・データスキーマ）、`src/main/` は PC/SC・仮想リーダー・発行エンジン、`src/renderer/` は画面です。
- 設計の正典は [docs/DESIGN.md](docs/DESIGN.md)、作業の罠の台帳は [CLAUDE.md](CLAUDE.md)、リリースの手順は [docs/RELEASING.md](docs/RELEASING.md) です。
- 参加のしかたは [CONTRIBUTING.md](CONTRIBUTING.md)、脆弱性の報告は [SECURITY.md](SECURITY.md) を見てください。

## ライセンス

MIT License（[LICENSE](LICENSE)）。同梱する第三者のソフトのライセンスは [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)、商標などは [docs/LEGAL.md](docs/LEGAL.md) にあります。

NFC Tag Studio は NXP Semiconductors・ソニー・Advanced Card Systems・NFC Forum の製品ではなく、各社から提携・承認を受けたものではありません。MIFARE・NTAG は NXP B.V.、FeliCa・PaSoRi はソニーグループ株式会社の商標です。

## 免責

本ソフトウェアは現状のまま提供されます。タグへの書き込みには、取り消せないものがあります（ロック・パスワード・書込保護）。大切なタグは先にバックアップを取ってから使ってください。
