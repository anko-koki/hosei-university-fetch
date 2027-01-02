<img src="assets/icon.svg" width="64" height="64" alt="">

# university-fetch

法政大学向け・読み取り専用の講義資料・学務情報取得ツール（**CLI / MCP 両対応**）。
Antigravity / Codex / Claude Desktop など特定の AI 製品に依存せず、構造化 JSON（CLI）または標準 MCP stdio サーバー（`university-fetch-mcp`）として利用できます。
Codex などの CLI エージェントは MCP サーバーを起動せず CLI のみで全機能を利用でき、MCP 対応クライアントは `university-fetch-mcp` で標準 MCP を利用できます。

> **非公式ツールに関する免責**
> 本ツールは非公式の個人開発ソフトウェアであり、法政大学および各システム提供元とは一切関係ありません。利用は自己責任とし、法政大学および各システムの利用規約・ガイドラインを遵守してください。

## クイックスタート（最短 3 ステップ）

1. **セットアップ**: リポジトリのルートで `npm run setup`（または `./scripts/install.sh`）を実行します。認証不要のコマンドだけ使う場合は `./scripts/install.sh --skip-browser` で Playwright Chromium の導入を省略できます。
2. **初期設定と環境診断**: `university-fetch init --pretty` の後、`university-fetch doctor --pretty` で依存・設定・保存先を確認します。
3. **使い始める**: 検索・台帳検査などの認証不要コマンドはそのまま実行できます。認証が必要な LMS 操作（WebClass / Hoppii / CIS Moodle）の前にだけ `university-fetch login --pretty` を実行し、ログイン後の専用 CDP ブラウザは MCP の `pipe` 引き継ぎまたは `university-fetch browser-stop` まで残します。

```bash
# 最短の流れ（セットアップ後に実行）
university-fetch init --pretty
university-fetch doctor --pretty
university-fetch login --pretty   # 認証が必要な LMS 操作の前だけ
university-fetch brief --pretty   # 毎朝のまとめ（要ログイン）
```

## やりたいこと別コマンド早見表

| やりたいこと | コマンド例 | ログイン | 備考 |
| --- | --- | --- | --- |
| 毎朝のまとめ（時間割・締切・未読 Hoppii・学部お知らせ） | `university-fetch brief --pretty` | 要（`--include faculty_news` など認証不要の範囲は不要） | 読み取り専用・Hoppii 既読化ゼロ |
| 新着差分の確認 | `university-fetch get-course-updates --source all --pretty` | 要（`site` のみは不要） | 例外: ローカル基準スナップショットを保存・更新 |
| 講義資料の取得 | `university-fetch resolve-items ...` → `university-fetch fetch-items --input -` | 要（`site` のみは不要） | 例外: ローカル保存・台帳更新。`--dry-run` で予定確認可 |
| 台帳と記録ファイルの整合検査 | `university-fetch ledger-check --verify-hash --pretty` | 不要 | 読み取り専用・完全オフライン |
| 取得済み資料の検索 | `university-fetch search-materials --query "Sample" --pretty` | 不要 | ローカル台帳のメタデータのみ（PDF 本文は検索しない） |
| シラバス検索・詳細 | `university-fetch search-syllabus --query "線形代数" --pretty` / `university-fetch get-syllabus-info --course C0103 --pretty` | 不要 | 読み取り専用・公開 Web シラバス |
| 図書館 OPAC 検索・詳細 | `university-fetch search-opac --query "Python" --pretty` / `university-fetch get-opac-item --bibid 1234567890 --pretty` | 不要 | 読み取り専用（予約・貸出延長・ILL なし） |
| 学部お知らせ | `university-fetch list-faculty-news --faculty "理工学部" --pretty` | 不要 | 詳細は `get-faculty-news-item` |
| 時間割・締切 | `university-fetch get-timetable --pretty` / `university-fetch get-due-items --days 7 --pretty` | 時間割は WebClass 利用時に要、締切は WebClass / Moodle 利用時に要（`site` のみは不要） | 読み取り専用 |
| 環境診断・仕様確認 | `university-fetch doctor --pretty` / `university-fetch schema --pretty` | 不要 | 仕様は機械可読 JSON で取得 |

## 目次

- はじめに
  - [クイックスタート（最短 3 ステップ）](#クイックスタート最短-3-ステップ)
  - [やりたいこと別コマンド早見表](#やりたいこと別コマンド早見表)
  - [実行形態](#実行形態)
  - [機能構成（全 21 ツール・7 系統）](#機能構成全-21-ツール7-系統)
  - [教材の取り扱い](#教材の取り扱い)
  - [読み取り専用の安全境界（と明示的な例外 3 点）](#読み取り専用の安全境界と明示的な例外-3-点)
  - [対応範囲（全学部共通 vs 情報科学部向け）](#対応範囲全学部共通-vs-情報科学部向け)
  - [Gmail 連携について](#gmail-連携について)
  - [対応 OS](#対応-os)
- セットアップと認証
  - [セットアップ手順](#セットアップ手順)
  - [認証情報の扱い](#認証情報の扱い)
  - [VPN ヘルパーと CIS Moodle 接続](#vpn-ヘルパーと-cis-moodle-接続)
- コマンド・リファレンス
  - [3層資料取得コマンド（CLI）](#3層資料取得コマンドcli)
  - [優先度高オプション（絞り込み・安全確認）](#優先度高オプション絞り込み安全確認)
  - [締切・時間割・タスク差分](#締切時間割タスク差分)
  - [取得済み資料の検索](#取得済み資料の検索)
  - [シラバス検索・詳細（CLI）](#シラバス検索詳細cli)
  - [図書館 OPAC 検索・詳細（CLI）](#図書館-opac-検索詳細cli)
  - [学部お知らせ（CLI）](#学部お知らせcli)
  - [MCP サーバー不要での利用（Codex などの CLI エージェント向け）](#mcp-サーバー不要での利用codex-などの-cli-エージェント向け)
  - [コマンド仕様の自己探索（schema）](#コマンド仕様の自己探索schema)
  - [科目一覧の差分](#科目一覧の差分)
  - [Hoppii ポータル（メッセージ・Web掲示板）](#hoppii-ポータルメッセージweb掲示板)
  - [台帳記録ファイルの検証（ledger-check・ログイン不要・完全オフライン）](#台帳記録ファイルの検証ledger-checkログイン不要完全オフライン)
  - [統合サマリー（brief）](#統合サマリーbrief)
  - [自己案内 next_steps と followup_hints（runtime.json）](#自己案内-next_steps-と-followup_hintsruntimejson)
  - [MCP サーバー設定](#mcp-サーバー設定)
  - [MCP 全 21 ツール ↔ CLI コマンド完全対応表](#mcp-全-21-ツール--cli-コマンド完全対応表)
- 開発
  - [テスト](#テスト)
  - [ライセンス](#ライセンス)

## 実行形態

本ツールは、**各利用者が自分の法政大学アカウントを使用し、自分の PC（ローカル端末）上でローカル CLI / ローカル MCP サーバーとして立てて使う**前提で設計されています。共有サーバーや代理収集サービスではなく、ローカル端末上で各自のアカウント・保存先を使用する前提です。

- 共有サーバー運用やアカウント共有は想定していません。
- 設定ファイル・ブラウザプロファイル・台帳はリポジトリ外（既定: `~/.config/university-fetch/`）に保存します。
- キャッシュは `~/.cache/university-fetch/` に保存します。

## 機能構成（全 21 ツール・7 系統）

本ツールは **全 21 ツール・7 系統**で構成されます。21 個の MCP ツールはすべて CLI からも同じコア実装を直接呼び出せます。

| 系統 | 対象 / 主なツール |
| --- | --- |
| 1. 認証・環境状態 | `auth_status` / `auth-status`、`doctor`、`config`、`init` などの状態確認 |
| 2. LMS 科目・資料取得（WebClass / CIS Moodle / 授業専用サイト `site`） | `list_courses`、`list_items`、`resolve_items`、`fetch_items`、`search_materials`（取得済み資料検索）、`get_course_updates`（科目一覧差分）、`ledger_check` / `ledger-check`（台帳記録ファイルのオフライン検証） |
| 3. 締切・タスク差分 | `get_due_items` / `get-due-items`、`sweep_due_text` / `sweep-due-text`、`diff_tasks` / `diff-tasks`、`brief` / `brief`（時間割・締切・未読 Hoppii・学部お知らせの統合サマリー） |
| 4. 時間割・シラバス | `get_timetable` / `get-timetable`、`get_syllabus_info` / `get-syllabus-info`、`search_syllabus` / `search-syllabus` |
| 5. 図書館 OPAC | `search_opac` / `search-opac`、`get_opac_item` / `get-opac-item` |
| 6. 学部お知らせ | `list_faculty_news` / `list-faculty-news`、`get_faculty_news_item` / `get-faculty-news-item` |
| 7. Hoppii ポータル（メッセージ・Web 掲示板） | `list_hoppii_items` / `list-hoppii-items`、`get_hoppii_item` / `get-hoppii-item` |

## 教材の取り扱い

ダウンロードした講義資料・シラバス・掲示内容等の教材は、**私的学習の範囲内でのみ利用**し、**第三者への再配布・公開は行わないでください**。

## 読み取り専用の安全境界（と明示的な例外 3 点）

原則として、**課題提出・小テストや試験の受験開始・出席登録・掲示板投稿・削除・移動・OPAC の予約/貸出延長/ILL**などの変更系機能は実装・許可していません。通信層で許可ホスト・経路・メソッドを限定する読み取り専用ガードを備えています（認証・同意、閲覧用 AJAX、資料閲覧開始の確認済み単発 POST を除く）。

**明示的な例外 3 点**:

1. **`get_hoppii_item` / `get-hoppii-item`**: 詳細取得に伴い、WebClass / Hoppii 側の仕様により対象のお知らせ・メッセージが**既読化**される場合があります。既読状態を変更したくない場合は `list_hoppii_items` / `list-hoppii-items` のみを使用してください。
2. **`get_course_updates` / `get-course-updates`**: 前回一覧との差分検出のため、**ローカル環境**（`~/.config/university-fetch/course-snapshots/`）に基準スナップショットファイルを保存・更新します。LMS 側は一切変更しません。
3. **`fetch_items` / `fetch-items`**: 取得した資料をローカル（`base_dir`）へ保存し、`~/.config/university-fetch/manifest.json` の台帳を更新します。LMS 側は一切変更しません。

## 対応範囲（全学部共通 vs 情報科学部向け）

| 区分 | 対応ソース / 機能 | 備考 |
| --- | --- | --- |
| **全学部共通** | WebClass（Hoppii 経由） | 科目・資料一覧、解決、ダウンロード、締切取得 |
| **全学部共通** | Hoppii ポータル | メッセージ・Web掲示板の一覧・詳細 |
| **全学部共通** | シラバス（`syllabus`） | 検索・詳細取得（公開 Web シラバス） |
| **全学部共通** | 図書館 OPAC（`opac`） | 蔵書検索・書誌/所蔵詳細（ログイン不要・公開） |
| **全学部共通** | 学部お知らせ（`faculty-news`） | 学部公式サイトのお知らせ一覧・詳細 |
| **情報科学部（CIS）向け** | CIS Moodle（`moodle`） | 学外利用時は VPN 接続が必要（OS 側 VPN・学内ネットワークは `external`、VPN ヘルパーは `helper`、Moodle を使わない場合のみ `disabled`） |
| **情報科学部（CIS）向け** | 授業専用サイト（`site`） | `~/.config/university-fetch/course-sites.json` で設定したサイト |

## Gmail 連携について

Gmail 連携は意図的に `university-fetch` に組み込んでいません。大学からのメールを LMS・時間割・締切と組み合わせる場合は、AI クライアント側の Gmail 拡張 / コネクタ（extension / connector）を併用してください。

## 対応 OS

- **macOS**
- **Linux**
- **Windows**: WSL2 上の Linux 環境として利用してください。

## セットアップ手順

### 1. 前提ソフトウェア

- **Node.js >= 22.1**（`22.1.0` 以上。`URL.parse` を使用するため Node.js 22.1.0 以上が必要）
- **qpdf**（PDF ページツリー検証に使用）
- **lsof** と **ps**（`procps`。専用 Chromium ブラウザの所有権確認に使用。Linux では `sudo apt-get install -y lsof procps` で導入できる `lsof` と `procps` パッケージが必要。macOS は標準の `/usr/sbin/lsof` と `/bin/ps` を使用）
- **Python 3.8+**（任意）: 読み取り専用の CLI/MCP や `fetch-items`・`get-course-updates` を含む全 21 ツールは Python なしで動作します。任意の `oci_vault` 認証バックエンドを利用する場合のみ必要です。`oci_vault` 用の Python は `UNIVERSITY_FETCH_OCI_PYTHON` または `runtime.json` の `auth.oci_python` を優先し（汎用の `UNIVERSITY_FETCH_PYTHON` / `python_bin` より優先、`~/` 展開対応）、未指定時は汎用の `UNIVERSITY_FETCH_PYTHON` または `runtime.json` の `python_bin` を使用します。
- **Playwright Chromium**（`./scripts/install.sh` で既定インストール。`search-opac`・`search-syllabus`・`list-faculty-news`・`search-materials`・`site` など認証不要の CLI コマンドのみ使う場合は不要で、`./scripts/install.sh --skip-browser` でインストールを省略可能。後から `npx playwright install chromium` で追加可能。LMS ブラウザ操作（`login`・WebClass・Moodle・Hoppii）には Playwright Chromium が必要です）
- **libsecret-tools**（任意: Linux の `secret_service` 認証バックエンドで `auth-set` / `auth-clear` を使用する場合に必要。`sudo apt-get install -y libsecret-tools` で導入）
- macOS の `keychain` 認証バックエンドは標準の `/usr/bin/security` のみを使用するため、Swift ツールチェーンや Xcode Command Line Tools は不要です。

```bash
# macOS
brew install qpdf lsof

# Linux (Debian/Ubuntu)
sudo apt-get install -y qpdf lsof procps
```

Linux / WSL2 では、Playwright Chromium の実行に必要な OS 共有ライブラリを Debian/Ubuntu などの対応ディストリビューションで導入してください。

```bash
sudo npx playwright install-deps chromium
```

手動ログイン（`university-fetch login`）はヘッド付き（headed）ブラウザを起動するため、動作する GUI ディスプレイが必要です。WSL2 では WSLg、Linux では X11 または Wayland のデスクトップセッションで実行してください。ブラウザが起動しない場合は、WSL2 では WSLg が有効か（必要に応じて `wsl --update`）、Linux では `$DISPLAY` または `$WAYLAND_DISPLAY` が設定されているかを確認してください。

### 2. インストール

```bash
npm run setup
# または
./scripts/install.sh

# 認証不要の CLI コマンドのみ使う場合（Playwright Chromium の導入を省略）
./scripts/install.sh --skip-browser
```

セットアップスクリプトは Node.js >= 22.1 / qpdf を確認し、Python 3.8+ は任意の `oci_vault` 利用時のみ必要です（未導入でもそのまま利用可能）。Python 3.8+ を使う場合、`oci_vault` 用は `UNIVERSITY_FETCH_OCI_PYTHON` または `runtime.json` の `auth.oci_python` を優先し（汎用の `UNIVERSITY_FETCH_PYTHON` / `python_bin` より優先、`~/` 展開対応）、未指定時は汎用の `UNIVERSITY_FETCH_PYTHON` または `runtime.json` の `python_bin` を使用します。Playwright Chromium は既定でインストール・確認されますが、`--skip-browser` を指定すると省略できます（`lsof` と `ps` が見つからない場合は警告と導入コマンドを表示）。グローバルランチャー `university-fetch` を配置します（macOS では書き込み可能かつ PATH に含まれる `/opt/homebrew/bin` や `/usr/local/bin`、それ以外および Linux では `~/.local/bin` に配置。`--bin-dir <dir>` または `UNIVERSITY_FETCH_BIN_DIR` で変更可能）。再実行しても既存の設定・台帳・ブラウザプロファイル・資格情報は破壊されません。

### 3. 初期設定・環境診断・初回ログイン

```bash
# 1. 対話式初期設定ウィザード（非対話環境では --yes と各種フラグを指定）
university-fetch init --pretty

# 例: 非対話での初期設定（--create-base-dir を付けると未作成の base_dir を安全に作成）
university-fetch init --yes --base-dir ~/Documents/university-materials --create-base-dir --faculty-code AK --backend none --vpn-mode external --pretty

# 2. 依存・設定・保存先・認証・Moodle 到達性・VPN の一括診断
#    既定の時間割ファイルが不正な場合は --timetable <path> で有効なファイルを指定可能
university-fetch doctor --pretty

# 3. 初回ログイン（認証が必要な LMS 操作の前に CLI で実行。
#    ログイン後は専用 CDP ブラウザを MCP の pipe 引き継ぎまたは browser-stop まで残す）
university-fetch login --pretty

# 4. 履修科目のフォルダ対応表を初期化・追加
#    既定保存先: ~/.config/university-fetch/course-folders.json（--course-map <path> で変更可能）
university-fetch courses init --pretty
university-fetch courses add --code S0001 --folder "Sample Course" --webclass-code S0001 --moodle-id 9001 --pretty
university-fetch courses add --code S0002 --folder "Sample Course 2" --webclass-code S0002 --alias "Sample2" --pretty
```

> **重要**: 認証が必要な LMS 操作（WebClass / Hoppii / CIS Moodle）では、非対話の MCP サーバー（`university-fetch-mcp`）を利用する前に **CLI（`university-fetch login`）で専用ブラウザプロファイルにセッションを作成してから** MCP サーバーを起動してください（CLI のみで利用する場合も同じく `university-fetch login` が必要です）。`university-fetch login` はヘッド付きブラウザでログインページのタブを開くので、ブラウザ上でログインを完了し、**専用 CDP ブラウザを起動したままにしてください**。この専用 CDP ブラウザは、MCP サーバーを `pipe` トランスポートで起動して引き継ぐか（引き継ぎ時にセッション Cookie を自動的に移行し、所有する専用 CDP ブラウザを自動停止します）、明示的に `university-fetch browser-stop` を実行するまで残してください（セッションのみの Cookie を CLI コマンド間で保持するため）。`search_materials` / `search_opac` / `search_syllabus` / `list_faculty_news` など認証不要・ローカルのツールは、CLI / MCP のどちらからも事前ログインなしで利用できます。

### 保存先 `base_dir` と科目フォルダ設定（`course-folders.json`）

保存先の正本は `~/.config/university-fetch/course-folders.json` です。`base_dir`（既定: `~/Documents/university-materials`）と科目フォルダ対応（`courses`）を管理します。`university-fetch init --base-dir <path>` で保存先を指定でき、非対話実行では `--create-base-dir` を付けると未作成の `base_dir` を安全に作成します。科目対応は `university-fetch courses init` と `university-fetch courses add` で登録します（`--course-map <path>` で別ファイルを指定可能）。

```bash
# 保存先 base_dir を指定して初期設定（未作成なら --create-base-dir で作成）
university-fetch init --yes --base-dir ~/Documents/university-materials --create-base-dir --faculty-code AK --backend none --vpn-mode external --pretty

# 科目フォルダ対応表の初期化・追加（既定: ~/.config/university-fetch/course-folders.json）
university-fetch courses init --pretty
university-fetch courses add --code S0003 --folder "Sample Course 3" --webclass-code S0003 --alias "Sample3" --pretty
```

リポジトリ内の `config/course-folders.json` は `base_dir` の既定値だけを持つ空テンプレート（`courses: []`）です。実データは `~/.config/university-fetch/course-folders.json` に置いてください。取得開始前に `base_dir` の実在を確認し、未存在の場合はディレクトリを新規作成せず `BASE_DIR_UNAVAILABLE` で停止します。

### 4. 設定管理コマンド

```bash
university-fetch config path --pretty
university-fetch config show --pretty
university-fetch config set default_faculty_code AK --pretty
university-fetch config set vpn.mode external --pretty
university-fetch config unset default_faculty_code --pretty
```

CLI ワークフローでは `browser.transport` を変更せず、既定の `cdp` のままにしてください。`university-fetch login` が開いたタブでログインを完了した後は、セッションのみの Cookie を CLI コマンド間で保持するため、専用 CDP ブラウザを、MCP サーバーを `pipe` トランスポートで起動して引き継ぐまで（引き継ぎ時にセッション Cookie を自動的に移行し、所有する専用 CDP ブラウザを自動停止します）、または `university-fetch browser-stop` を実行するまで起動したままにしてください。CLI のみで作業を終える場合は `university-fetch browser-stop` で明示的に停止してください。`browser.transport` を `pipe` に設定すると手動ログインで作成したセッションのみの Cookie が CLI コマンド間で失われます。`pipe` トランスポートのブラウザは所有プロセスの終了時に閉じられるため、長時間起動する MCP サーバー専用として、下記の MCP クライアント設定の `env` に `"UNIVERSITY_FETCH_BROWSER_TRANSPORT": "pipe"` を指定して使用してください（CLI / `runtime.json` のグローバル設定にはしないでください）。

リポジトリ内の `config/course-folders.json`・`config/course-sites.json`・`config/timetable.json` は空のテンプレートです。実データは `~/.config/university-fetch/` 配下で管理します。

### 授業専用サイト（`site`）の `course-sites.json`

`site` ソースでは `~/.config/university-fetch/course-sites.json`（`--course-sites <path>` または `UNIVERSITY_FETCH_COURSE_SITES_PATH` で変更可能）に授業専用サイトを登録します。リポジトリ同梱の `config/course-sites.json` は空のテンプレート（`{"courses": []}`）のまま変更しないでください。実データはユーザー設定側に配置してください。

```json
{
  "courses": [
    {
      "course_code": "C0001",
      "course_name": "Sample Course",
      "course_url": "https://course.example/sample/",
      "parser": "logic-schedule"
    }
  ]
}
```

- `courses` は配列で、各要素に空でない文字列の `course_code` / `course_name` / `course_url` と `parser` が必要です。
- `course_code` は `[A-Za-z0-9._-]+` のみ使用でき、大文字小文字を無視して一意である必要があります。
- `course_url` は `https://` で始まり、ユーザー情報・クエリ・フラグメントを含まず、パスが `/` で終わる URL（末尾 `/` 必須）である必要があります。正規化後の URL も一意である必要があります。
- `parser` は現在 `logic-schedule` のみ対応しています（「スライド」列を含む時間割表から資料リンク・日程・締切を抽出）。
- 授業は `course_code`・`course_name`・`course_url`、または `course-folders.json` のマッピング（`site:` キー）で指定できます。

## 認証情報の扱い

認証には普段使いのブラウザと分離された専用 Chromium プロファイル（`~/.config/university-fetch/browser-profile`）を使用します。パスワード等の資格情報を平文設定ファイル（`runtime.json` など）に保存することはありません。

| バックエンド | 既定 OS / 用途 | 概要 |
| --- | --- | --- |
| `keychain` | **macOS 既定** | macOS Keychain に保存（`auth-set` / `auth-clear` 対応。保存・取得とも標準の `/usr/bin/security` を使用し Swift / Xcode Command Line Tools は不要） |
| `none` | **Linux 既定** | 専用ブラウザでの手動ログインのみ（`university-fetch login`） |
| `secret_service` | Linux オプション | libsecret / D-Bus Secret Service（ヘッドレス/WSL2 では利用不可の場合あり） |
| `command` | 共通オプション | 外部コマンド（例: `op`、`pass`、`bw` 等）から動的取得 |
| `oci_vault` | 共通オプション | OCI Vault（OCI Instance Principal 環境と OCI Python SDK が必要）から動的取得 |

```bash
# 現在の認証バックエンドと状態を確認
university-fetch auth-status --pretty
```

### 認証バックエンドの切り替えと資格情報の登録（`auth-set`）

非対話 `init --yes --backend none` 等で `auth.backend` が `none` になっている場合、`auth-set` で資格情報を登録する前に利用するバックエンドへ切り替えてください。`keychain`（macOS）は保存・取得の両方で標準の `/usr/bin/security` を使用します（Swift ツールチェーンや Xcode Command Line Tools は `auth-set` / `auth-clear` に不要です）。`secret_service`（Linux の Secret Service 利用可能環境）は `libsecret-tools`（`secret-tool`）が必要です。`auth.backend` が `none` のまま手動ログインのみで運用する場合は `auth-set` は不要です。

```bash
# macOS
university-fetch config set auth.backend keychain

# Linux (Secret Service 利用可能環境)
university-fetch config set auth.backend secret_service
```

```bash
# keychain / secret_service 利用時の資格情報登録（セッション切れ時の自動再ログイン用）
# パスワードは画面に表示されず、コマンドライン引数にも渡されません。
# Moodle 用
STUDENT_ID="your-student-id"
(
  trap 'unset PASS' EXIT
  IFS= read -rs PASS || exit $?
  printf '%s' "$PASS" | university-fetch auth-set --source moodle --username "$STUDENT_ID"
)
```

```bash
# WebClass 用
STUDENT_ID="your-student-id"
(
  trap 'unset PASS' EXIT
  IFS= read -rs PASS || exit $?
  printf '%s' "$PASS" | university-fetch auth-set --source webclass --username "$STUDENT_ID"
)
```

自動ログインにはサーキットブレーカーがあり、連続失敗時は資格情報の送信を停止します。

### macOS Keychain の注意点

- macOS の `keychain` バックエンドは資格情報の保存（`auth-set` / `auth-clear`）と取得の両方に標準の `/usr/bin/security` を使用します。Swift ツールチェーンや Xcode Command Line Tools は必要ありません。
- **VPN 資格情報（`vpn.mode: helper` で `hoppi-vpn-helper` を使う場合）**: 初回登録は `hoppi-vpn-helper` の CLI（`vpn-credentials.cjs set`）から行うと、登録直後から `/usr/bin/security` が信頼された状態になります。`Hoppi VPN.app` から登録した場合は、初回の CLI 利用時に macOS が `/usr/bin/security` へのアクセス許可（「常に許可」/ Always Allow）を求めることがあります。
- **専用 Chromium（`Chromium Safe Storage`）**: CLI は既定の `cdp` トランスポートで稼働中の専用ブラウザを再利用するため、通常のコマンド実行では確認ダイアログは出ません。ただし初回起動時、再起動後（`university-fetch browser-stop` の後を含む）、または Playwright Chromium の更新後は、macOS の `Chromium Safe Storage` 確認ダイアログが表示されることがあります。

## VPN ヘルパーと CIS Moodle 接続

**CIS Moodle（`moodle`）は情報科学部（CIS）向けの機能です。** 学外から CIS Moodle にアクセスする場合は、大学の VPN 接続または別途構成する VPN ヘルパーが必要です。`runtime.json` の `vpn.mode`（または `university-fetch config set vpn.mode external` のように指定）で動作を選択できます。通常のローカル macOS / Linux / WSL2 環境では、OS 側 VPN や学内ネットワークをそのまま利用できる **`vpn.mode: external` を推奨**します。

| `vpn.mode` | 説明 |
| --- | --- |
| `external` | OS 側の VPN（大学公式 VPN クライアント等）や学内ネットワークなど、利用者が既に接続している経路をそのまま使用（VPN ヘルパーは使用しない）。学内ネットワークや OS レベルで VPN 接続している場合はこれを選択 |
| `helper` | 別途構成する VPN ヘルパーソケット経由で必要時のみ接続（macOS / Linux 向けヘルパーは独立リポジトリ [anko-koki/hoppi-vpn-helper](https://github.com/anko-koki/hoppi-vpn-helper) で提供） |
| `disabled` | **CIS Moodle へのアクセスを完全に無効化**（CIS Moodle を使わない場合専用）。`moodle` を明示指定した操作はエラーになり、`all` 指定時も Moodle は対象外。学内ネットワークや OS 側 VPN を使う場合は `disabled` ではなく `external` を選択 |

- `external` は CIS Moodle への到達性を確認し、到達できない場合は接続方法を案内するエラーになります。
- `disabled` は「VPN を使わない」設定ではなく「CIS Moodle 機能自体を使わない」設定です。学内ネットワーク利用時や OS 側 VPN 接続時に `disabled` を設定すると CIS Moodle にアクセスできなくなります。
- **Linux 向け VPN ヘルパー（独立リポジトリ [anko-koki/hoppi-vpn-helper](https://github.com/anko-koki/hoppi-vpn-helper) の [`linux/`](https://github.com/anko-koki/hoppi-vpn-helper/tree/main/linux)）は、OCI の Instance Principal 環境（OCI Python SDK 導入済み）向けです。** このヘルパーは systemd と特権ネットワーク操作（ルート権限でのトンネル・経路設定）を前提とし、**Python 3.11+** が必要であり、OCI 環境を持たない通常のローカル PC での利用を想定していません。通常のローカル macOS / Linux / WSL2 では `external` を使用してください。
- **`oci_vault` 認証バックエンド単体（VPN ヘルパーを使わない構成）が必要とするのは、OCI の Instance Principal 環境と OCI Python SDK のみです。** systemd や特権ネットワーク操作は必要ありません。OCI 環境を持たない通常のローカル PC では `command` や `keychain` / `secret_service` など他の認証バックエンドを使用してください。
- **macOS 向け VPN ヘルパーはこのリポジトリに同梱されていません。** macOS で `helper` モードを使う場合は、独立リポジトリ [anko-koki/hoppi-vpn-helper](https://github.com/anko-koki/hoppi-vpn-helper) の [`macos/`](https://github.com/anko-koki/hoppi-vpn-helper/tree/main/macos)（v1.2.4 以降、[Releases](https://github.com/anko-koki/hoppi-vpn-helper/releases) から入手）を別途インストールしてください。macOS の `helper` モードは macOS Keychain（`university-fetch:vpn`、存在しない場合は `local.hoppiidesk.app.vpn` にフォールバック）に保存された VPN 資格情報を参照できます。VPN 資格情報は `hoppi-vpn-helper` の CLI（`vpn-credentials.cjs set`）から登録すると `/usr/bin/security` が最初から信頼されます。`Hoppi VPN.app` から登録した場合は、初回の CLI 利用時に macOS が `/usr/bin/security` への「常に許可」（Always Allow）を求めることがあります。

VPN ヘルパーのセットアップ・更新手順は、macOS・Linux ともに独立リポジトリ [anko-koki/hoppi-vpn-helper](https://github.com/anko-koki/hoppi-vpn-helper) を参照してください。macOS 向けは [`macos/`](https://github.com/anko-koki/hoppi-vpn-helper/tree/main/macos) と [Releases](https://github.com/anko-koki/hoppi-vpn-helper/releases)、Linux 向け（OCI Instance Principal、OCI Python SDK、systemd、特権ネットワーク要件、Python 3.11+ を含む）は [`linux/`](https://github.com/anko-koki/hoppi-vpn-helper/tree/main/linux) にあります。

## 3層資料取得コマンド（CLI）

```bash
# 層1: 科目・項目一覧
university-fetch list-courses --source all --pretty
university-fetch list-items --source webclass --course S0001 --pretty
university-fetch list-items --source moodle --course "Sample Course" --pretty

# 層2〜層3: 項目解決（読み取り専用）→ ダウンロード・検証・台帳記録（manifest.json）
university-fetch resolve-items --source webclass --course S0001 --items wc:S0001:fe36be8672d3 \
  | university-fetch fetch-items --input - --actor local --pretty

# 専用ブラウザの停止
university-fetch browser-stop --pretty
```

`resolve-items` と `fetch-items` は並列数を制御する `--concurrency <1..6>`（既定 4）と、MCP 形式の JSON をファイルまたは標準入力から渡す `--args-file <path|->` も受け付けます。`fetch-items` は従来どおり `--input <path|->` も使用できます。また、`resolve-items` を通さず `--items <id1,id2,...>`（別名 `--item-ids`）で item_id を直接指定してライブ再解決・取得することも、`--dry-run` で教材ファイルのダウンロード・コースフォルダ/一時ステージ作成・`manifest.json`/`.pending` の更新を行わずに予定だけを確認することもできます（LMS のライブ再解決には `resolve-items` と同様に専用ブラウザセッションを使用します）。`--items` と `--input` / `--args-file` 内の `resolved_items` は同時指定できません（`--args-file` 内の `item_ids` は明示フラグで上書き可能です）。

### 優先度高オプション（絞り込み・安全確認）

```bash
# 未取得の項目だけを種別・キーワードで絞り込む
university-fetch list-items --source webclass --course C0101 --unfetched-only --kinds file,quiz --query "第1回" --pretty

# スナップショットを書き換えずに差分だけ確認する
university-fetch get-course-updates --source webclass --course C0101 --no-commit --unfetched-only --kinds added,renamed --pretty

# Hoppii の未読項目を条件付きで確認する
university-fetch list-hoppii-items --source all --unread-only --query "事務" --limit 20 --since 2026-12-01 --pretty

# 教材ファイルのダウンロード等を行わず、ダウンロード予定だけを確認する（LMS のライブ再解決には専用ブラウザセッションを使用）
university-fetch fetch-items --items wc:C0101:0123456789ab --dry-run --pretty
```

- `list-items`: `unfetched_only` / `--unfetched-only`、`kinds` / `--kinds <csv>`（`file` など）、`query` / `--query <text>` で絞り込み、指定時は `total_items` を返します。
- `get-course-updates`: `no_commit` / `--no-commit` でスナップショットを書き換えずに比較（`committed: false`、基準未作成は `baseline_missing`）、`unfetched_only` / `--unfetched-only` と `kinds` / `--kinds <csv>`（`added`・`renamed`・`became_available`・`became_unavailable`・`removed`）で候補を絞り込み、指定時は `total_candidates` を返します。
- `list-hoppii-items`: `unread_only` / `--unread-only`、`query` / `--query <text>`、`limit` / `--limit <1..500>`、`since` / `--since <YYYY-MM-DD|ISO-8601>` に対応し、指定時は `total_count` と `truncated` を返します（既読化・キャッシュ汚染はありません）。
- `fetch-items`: `item_ids` / `--items`（別名 `--item-ids`）と `dry_run` / `--dry-run` に対応します。`dry_run: true` は教材ファイルのダウンロード・コースフォルダ/一時ステージ作成・`manifest.json`/`.pending` の更新を行わず（LMS のライブ再解決には `resolve_items` と同様に専用ブラウザセッションを使用する）、`.pending` ジャーナルを再生せずに `would_fetch` と `summary.would_fetch` を返します。

## 締切・時間割・タスク差分

```bash
university-fetch get-due-items --days 7 --pretty
university-fetch sweep-due-text --source webclass --course S0001 --pretty
university-fetch get-timetable --date 2026-12-04 --pretty
university-fetch diff-tasks --source moodle --course moodle:1001 --input notion-tasks.json --pretty
```

- `get-due-items` / `sweep-due-text`: 課題・テスト等の正式締切と本文中の期日候補を抽出します。`get-due-items` は `--include-body` / `--no-body` で本文スイープの有無を切り替えられます。
- `get-timetable`: WebClass 時間割と `~/.config/university-fetch/timetable.json` の補完・学年暦・教室変更を組み合わせます。
- `diff-tasks`: 外部タスク一覧（JSON）と LMS 上の活動を読み取り専用で突合します。タスク一覧は `--input <path|->` のほか、MCP 形式の `notion_tasks` を含む JSON を `--args-file <path|->` で渡すこともできます。

### `diff-tasks` 入力 JSON（Notion タスク一覧）の仕様

`university-fetch diff-tasks --input notion-tasks.json`（または `--input -` で標準入力）に渡す JSON は、**呼び出し時点の Notion タスク全件を含む完全なスナップショット**を表す配列です（最大 5,000 件）。差分対象だけを渡すと未登録・取消候補などの判定が不正確になるため、現在のタスクを省略せず渡してください。Notion API への接続は行いません。

- **必須フィールド**:
  - `url`: HTTPS の Notion ページ URL。ホストは `app.notion.com` / `notion.so` / `www.notion.so` のいずれかで、ユーザー名・パスワード・ポートを含みません。パス末尾は 32 桁の 16 進ページ ID または UUID 形式（`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`）で終わる必要があります。ページ重複は拒否されます。
  - `title`: 空でない文字列。
  - `category`: `大学課題` または `試験・小テスト`。
  - `status`: `未着手` / `進行中` / `完了` / `提出済み` / `差し戻し` / `取り下げ`。
- **任意フィールド**（文字列または `null`）: `course_code` / `course_name` / `lms_url` / `formal_due_at`。`formal_due_at` は有効な日付またはタイムゾーンを明示した日時（公式締切のみを記載し、計画上の締切は含めない）。`lms_url` は対応する LMS 活動または設定済み授業サイト資料の URL。上記以外の未知のプロパティは拒否されます。

```json
[
  {
    "url": "https://www.notion.so/Sample-Assignment-0123456789abcdef0123456789abcdef",
    "title": "Sample Assignment 1",
    "category": "大学課題",
    "status": "未着手",
    "course_code": "webclass:S0001",
    "course_name": "Sample Course",
    "lms_url": null,
    "formal_due_at": "2026-12-15T23:59:00+09:00"
  },
  {
    "url": "https://www.notion.so/Sample-Quiz-abcdef01-2345-6789-abcd-ef0123456789",
    "title": "Sample Quiz 1",
    "category": "試験・小テスト",
    "status": "進行中",
    "course_code": "moodle:9001",
    "formal_due_at": "2026-12-20"
  }
]
```

## 取得済み資料の検索

`search-materials`（別名 `search_materials`）は `~/.config/university-fetch/manifest.json` に記録された取得済み資料の**メタデータ**（タイトル・ファイル名・科目など）を検索します（ネットワーク通信・ファイル書込みなし）。**検索対象はローカル取得台帳のメタデータであり、PDF や文書内の本文（フルテキスト）は検索しません。** MCP ツール `search_materials` と同じコア実装を使用します。

```bash
# 取得済み資料をタイトル・ファイル名で検索
university-fetch search-materials --query "Sample" --pretty

# ソースや科目を絞り込んで検索
university-fetch search-materials --query "Sample" --source webclass --course S0001 --pretty

# 件数上限・拡張子・取得日時・実ファイル存在を指定して検索
university-fetch search-materials --query "Sample" --limit 20 --ext pdf,pptx --since 2026-04-01 --check-exists --pretty
university-fetch search-materials --query "Sample" --ext .PDF --pretty
```

フラグは `--query`（必須）、`--source`（`webclass` / `moodle` / `site` / `all`、既定 `all`）、`--course`、`--manifest`、`--course-map` に加え、以下に対応します。

| CLI フラグ | MCP 入力 | 説明 |
| --- | --- | --- |
| `--limit <1..500>` | `limit` | 返却件数の上限。`count`・`total_count`・`truncated` を返します。 |
| `--ext <ext1,ext2,...>`（別名 `--extensions`） | `extensions`（配列） | 拡張子で絞り込みます。CLI ではカンマ区切り（例: `--ext pdf,pptx`、`--ext .PDF`）。大文字小文字を無視し、先頭の `.` は正規化されます。 |
| `--since <YYYY-MM-DD\|ISO-8601>` | `since` | `fetched_at` に対する厳密な日付・タイムスタンプ下限で絞り込みます。 |
| `--check-exists` | `check_exists` | ディスク上の実ファイル存在を検査し、各結果に `exists: true/false`、トップレベルに `missing_count` を返します。ファイルが欠けていても検索自体は失敗させません。 |

## シラバス検索・詳細（CLI）

公開 Web シラバスの検索と詳細取得は、MCP ツール `search_syllabus` / `get_syllabus_info` と同じコア実装を CLI コマンド `search-syllabus` / `get-syllabus-info` から直接利用できます（ログイン不要・読み取り専用）。

```bash
# 科目名の部分一致でシラバスを検索（全学部対象・当年度・春学期）
university-fetch search-syllabus --query "線形代数" --year 2026 --term spring --pretty

# 学部を指定して検索
university-fetch search-syllabus --query "線形代数" --faculty "デザイン工学部" --pretty

# 検索結果の detail_args をそのまま詳細取得に渡す
university-fetch search-syllabus --query "線形代数" \
  | jq '.candidates[0].detail_args' \
  | university-fetch get-syllabus-info --args-file - --pretty

# 授業コード・履修科目名を指定して詳細取得
university-fetch get-syllabus-info --course C0103 --year 2026 --term spring --pretty
university-fetch get-syllabus-info --course "Sample Course" --pretty
```

`search-syllabus` は `--query`（必須）、`--faculty`、`--year`、`--term`（`spring` / `fall`）に対応します。`get-syllabus-info` は `--course`、`--year`、`--term`、`--faculty-code`、`--syllabus-id` に対応します。

## 図書館 OPAC 検索・詳細（CLI）

法政大学図書館 OPAC の公開検索と書誌・所蔵詳細は、MCP ツール `search_opac` / `get_opac_item` と同じコア実装を CLI コマンド `search-opac` / `get-opac-item` から直接利用できます（ログイン不要・読み取り専用。予約・貸出延長・ILL などの変更操作はありません）。

```bash
# 蔵書検索（ログイン不要・公開情報のみ）
university-fetch search-opac --query "Python" --per-page 20 --pretty
university-fetch search-opac --title "情報" --author "Sample" --year-from 2020 --year-to 2026 --pretty

# 検索結果の detail_args をそのまま詳細取得に渡す
university-fetch search-opac --query "Python" \
  | jq '.items[0].detail_args' \
  | university-fetch get-opac-item --args-file - --pretty

# 書誌 ID を指定して書誌詳細・所蔵・貸出状態を取得（--no-loan-status で貸出照会を省略）
university-fetch get-opac-item --bibid 1234567890 --pretty
university-fetch get-opac-item --bibid 1234567890 --no-loan-status --pretty
```

`search-opac` は `--query` / `--title` / `--author` / `--publisher` / `--isbn` / `--issn` / `--subject` / `--call-number` / `--ncid` から 1〜3 項目と、`--library` / `--material-type` / `--year-from` / `--year-to` / `--sort` / `--page` / `--per-page` に対応します。`get-opac-item` は `--bibid`（必須）、`--record-type`、`--include-loan-status` / `--no-loan-status` に対応します。

## 学部お知らせ（CLI）

学部公式サイトのお知らせ一覧と詳細は、MCP ツール `list_faculty_news` / `get_faculty_news_item` と同じコア実装を CLI コマンド `list-faculty-news` / `get-faculty-news-item` から直接利用できます（ログイン不要・読み取り専用）。

```bash
# 学部公式サイトのお知らせ一覧（新しい順）
university-fetch list-faculty-news --faculty "理工学部" --max-items 20 --pretty
university-fetch list-faculty-news --faculty "情報科学部" --year 2026 --audience students --pretty

# 一覧の detail_args をそのまま詳細取得に渡す
university-fetch list-faculty-news --faculty "理工学部" \
  | jq '.items[0].detail_args' \
  | university-fetch get-faculty-news-item --args-file - --pretty
```

`list-faculty-news` は `--faculty`（必須）、`--year`、`--audience`、`--source`、`--max-items`、`--refresh` に対応します。`get-faculty-news-item` は `--faculty`、`--source`、`--item-id`、`--year`、`--refresh`（または一覧の `detail_args` を `--args-file -`）に対応します。

## MCP サーバー不要での利用（Codex などの CLI エージェント向け）

21 個の MCP ツールはすべて CLI から同じコア実装を直接呼び出せます。Codex などの CLI エージェントは `university-fetch-mcp` を起動せずに `university-fetch` コマンドだけで作業できます。

- **出力**: 既定は 1 行のコンパクトな機械可読 JSON（標準出力）です。人間向けに整形する場合だけ `--pretty` を付けます。
- **エラー**: エラー時は `{ "ok": false, "error": { "code", "message", ... } }` の構造化 JSON を返し、非ゼロ終了コードで終了します（エラーは `1`、一部成功は `2`、全件成功・取得済みは `0`）。
- **引数 JSON の受け渡し**: `--args-file <path|->` で MCP 形式の JSON オブジェクトをファイルまたは標準入力（`-`）から渡せます。明示した CLI フラグは `--args-file` の同名フィールドを上書きします。`diff-tasks` の `notion_tasks` のような配列・ネストを含む引数にも利用できます。
- **`detail_args` のパイプ**: `search-syllabus` / `search-opac` / `list-faculty-news` / `list-hoppii-items` が返す `detail_args` は、`jq` で取り出して対応する `get-*` コマンドへ `--args-file -` でそのままパイプできます。

```bash
# エージェントからは CLI を直接呼び出す（MCP サーバー起動不要）
university-fetch auth-status
university-fetch list-courses --source all
university-fetch list-items --source webclass --course S0001
university-fetch resolve-items --source webclass --course S0001 --items wc:S0001:fe36be8672d3 --concurrency 4

# MCP 形式の JSON をファイルから渡す（明示フラグは JSON の値を上書き）
university-fetch search-opac --args-file ./opac-search.json --pretty
university-fetch get-syllabus-info --args-file ./syllabus-detail.json --term fall

# search-opac の detail_args をそのまま get-opac-item に渡す
university-fetch search-opac --query "Python" \
  | jq '.items[0].detail_args' \
  | university-fetch get-opac-item --args-file -
```

## コマンド仕様の自己探索（`schema`）

`university-fetch schema` は、CLI コマンド一覧（MCP ツール対応の 21 コマンドと、`init`・`doctor`・`config`・`courses`・`login`・`browser-stop`・`auth-set`・`auth-clear` などの CLI 専用コマンド）を機械可読 JSON で返します。`university-fetch schema <command>`（例: `university-fetch schema search-materials --pretty`、snake_case 別名の `university-fetch schema search_materials --pretty` も可）で各コマンドの引数・説明を取得できます。Codex などの CLI エージェントは MCP サーバーを起動せずに `schema` で仕様を自己探索できます。

```bash
university-fetch schema --pretty
university-fetch schema search-materials --pretty
university-fetch schema search_materials --pretty
```

## 科目一覧の差分

```bash
university-fetch get-course-updates --source webclass --course S0001 --pretty
```

初回実行時にローカル基準（`~/.config/university-fetch/course-snapshots/`）を作成し、2回目以降に追加・削除・改題・公開状態の変化を候補として返します（LMS 側は変更しません）。

## Hoppii ポータル（メッセージ・Web掲示板）

```bash
university-fetch list-hoppii-items --source all --pretty
university-fetch get-hoppii-item --item-id hoppii:bulletin:12345 --pretty
```

`list-hoppii-items` は既読化せずに一覧を取得します。`get-hoppii-item` は詳細閲覧に伴いサーバー側で既読化される場合があります。フラグは `--folder`（別名 `--message-folder`）、`--range`（別名 `--message-range`）、`--scope`（別名 `--bulletin-scope`）、`--max-pages`、`--refresh` に対応し、`--year` は `list-hoppii-items` 専用です（`get-hoppii-item` では指定できません）。`list-hoppii-items` は `--year` も受け付け、`get-hoppii-item` は `--item-id` を指定します。一覧の `detail_args` は `--args-file -` でそのまま `get-hoppii-item` に渡せます。

## 台帳記録ファイルの検証（ledger-check・ログイン不要・完全オフライン）

`ledger_check` / `ledger-check` は `~/.config/university-fetch/manifest.json`（ローカル取得台帳）と記録済みファイルをオフラインで検査します。ログイン・ネットワーク通信・ファイル変更は行いません。

```bash
# 台帳に記録されたファイルの存在とサイズを確認
university-fetch ledger-check --pretty

# 科目を絞り、SHA-256 ハッシュ検証と欠損ファイルのみの表示を行う
university-fetch ledger-check --source site --course S0001 --verify-hash --missing-only --pretty
```

- `source`（`all` / `webclass` / `moodle` / `site`、既定 `all`）、`course`、`verify_hash` / `--verify-hash`、`missing_only` / `--missing-only` に対応します。
- 結果には `summary`、`issues`、`refetch_item_ids`、`warnings`、`next_steps` が含まれます。不整合・欠損ファイルは自動取得されず、`next_steps` が `--dry-run` 付きの再取得確認を案内します。

## 統合サマリー（brief）

`brief` / `brief` は時間割（`timetable`）・締切（`due`）・未読 Hoppii（`hoppii`）・学部お知らせ（`faculty_news`）を 1 回の読み取り専用呼び出しでまとめます。教材のダウンロードや Hoppii の既読化は行いません（`get_hoppii_item` は使用しません）。

```bash
# 今日（Asia/Tokyo）から 7 日先までの締切を含む統合サマリー
university-fetch brief --pretty

# 対象セクションと期間、取得件数を指定
university-fetch brief --date 2026-12-31 --include timetable,due --days 7 --pretty
university-fetch brief --exclude faculty_news --news-max-items 10 --hoppii-limit 20 --pretty
```

- `date`（`YYYY-MM-DD`、既定は Asia/Tokyo の今日）、`days`（0〜366、既定 7）、`include` / `exclude`（`timetable`・`due`・`hoppii`・`faculty_news` の配列、CLI はカンマ区切りの `--include <csv>` / `--exclude <csv>`）、`unread_only`（既定 true、CLI `--unread-only`）、`include_body`（既定 true、CLI `--include-body` / `--no-body`）、`source`（既定 `all`）、`faculty`、`news_max_items`（1〜100、既定 10、CLI `--news-max-items`）、`hoppii_limit`（1〜100、既定 20、CLI `--hoppii-limit`）、`refresh`（既定 false）に対応します。
- 結果には `ok`、`partial`、`included_sections`、`summary`、`sections`、`errors`、`warnings`、`next_steps`、`timings_ms` が含まれます。`ok: false` は MCP `isError: true` / CLI 終了コード 1、`partial: true` は CLI 終了コード 2 です。
- 既定の全セクションでは Hoppii / WebClass を参照するため、事前に `university-fetch login` でログインしてください（`--include faculty_news` 単独など認証不要の範囲はログインなしで利用できます）。

## 自己案内 next_steps と followup_hints（runtime.json）

`get_due_items` / `get_course_updates` / `ledger_check` / `brief` の結果には、次に確認・実行する候補を構造化した配列 `next_steps` が含まれます。各要素は `id`、`kind`（`fetch_suggestion` / `external_check` / `custom_hint`）、`priority`（`high` / `medium` / `low`）、`title`、`message`、`source`（`builtin` / `runtime_config`）と、必要に応じて `channel`、`suggested_command`、`suggested_mcp_tool`、`suggested_args`、`item_ids` を持ちます。

- `fetch_suggestion`: 未取得の新着・更新候補や `ledger_check` の不整合・欠損ファイルについて、自動取得せず `--dry-run` で計画確認してから `fetch-items` を実行するよう案内します（`item_ids` は先頭 20 件のプレビュー、超過時は `total_item_ids` と `truncated: true`）。
- `external_check`: 既定では `brief` / `get_due_items` / `get_course_updates` に、LMS に載らない大学メール（Gmail 等）や Google Classroom 等のあわせ確認を案内する項目が付きます（Gmail 連携自体は本ツールに組み込まず、AI クライアント側の拡張 / コネクタを併用します）。
- `followup_hints`: `~/.config/university-fetch/runtime.json` の `followup_hints` で独自の確認項目や既定の外部確認の抑止を設定できます（最大 20 件、`university-fetch config show` では機密をサニタイズして表示）。以下の例は汎用の設定例です。

```json
{
  "followup_hints": {
    "mode": "append",
    "disable_default_external_checks": false,
    "items": [
      {
        "id": "course_portal_check",
        "kind": "custom_hint",
        "priority": "medium",
        "channel": "course_portal",
        "commands": ["brief", "get_due_items"],
        "title": "授業専用ポータルの確認",
        "message": "連携済みの授業専用ポータルに新しい連絡がないか確認してください。",
        "suggested_command": "university-fetch list-items --source site --course S0001"
      }
    ]
  }
}
```

- `mode` は `append`（既定・組み込み項目に追記、同じ `id` は上書き）または `replace`（組み込みの `external_check` を置き換え）、`disable_default_external_checks: true` で既定の外部確認のみを抑止できます。
- ユーザー定義 `items[].kind` は `external_check` または `custom_hint` のみ指定できます（`fetch_suggestion` は組み込み専用で設定からは生成・上書きできません）。`items[].id` に組み込み `fetch_suggestion` の予約 ID（`refetch_ledger_issues` / `fetch_unfetched_updates`）は使用できません。
- `commands` は `all` または `brief` / `ledger_check` / `get_due_items` / `get_course_updates`（snake_case / kebab-case）を指定します。`title`・`message`・`channel`・`suggested_command` は出力時にサニタイズされます。`message` は改行・タブを除く制御文字を拒否します。

## MCP サーバー設定

標準 MCP プロトコル（`initialize` / `tools/list` / `tools/call`）準拠の stdio サーバーです。認証が必要な LMS 操作（WebClass / Hoppii / CIS Moodle）では、MCP サーバーを起動する前に CLI（`university-fetch login --pretty`）でログインを完了してください。ログイン後に開く専用 CDP ブラウザは、MCP サーバーを `pipe` トランスポートで起動して引き継ぐまで起動したままにしてください。`pipe` への引き継ぎ時には既存の所有 CDP ブラウザからセッション Cookie を自動的に移行し、その所有 CDP ブラウザを自動停止します。引き継ぎずに CLI だけで終える場合は `university-fetch browser-stop` で明示的に停止してください。認証不要・ローカルの MCP ツール（`search_materials` / `search_opac` / `search_syllabus` / `list_faculty_news` など）は事前ログインなしで利用できます。

```json
{
  "mcpServers": {
    "university-fetch": {
      "command": "university-fetch-mcp",
      "env": {
        "UNIVERSITY_FETCH_BROWSER_TRANSPORT": "pipe"
      }
    }
  }
}
```

上記の `env: { "UNIVERSITY_FETCH_BROWSER_TRANSPORT": "pipe" }` は長時間起動する MCP サーバー専用です。`pipe` のブラウザは所有プロセス（MCP サーバー）の終了時に閉じられます。CLI コマンドでは既定の `cdp` トランスポートを維持し、`university-fetch login` で開いた専用 CDP ブラウザを、MCP サーバーの `pipe` 引き継ぎ（セッション Cookie を自動的に移行し、所有する専用 CDP ブラウザを自動停止します）または明示的な `university-fetch browser-stop` まで残して、セッションのみの Cookie を保持してください。

### MCP 全 21 ツール ↔ CLI コマンド完全対応表

21 個の MCP ツールはすべて CLI から同じコア実装を直接呼び出せます。CLI の正規コマンドは kebab-case で、MCP ツール名と同じ snake_case（例: `list-courses` / `list_courses`）も別名として受け付けます。`--args-file <path|->` は 21 個の MCP 対応コマンド（`auth-status`〜`brief`）で利用でき（`init`・`doctor`・`config`・`courses`・`schema` などの CLI 専用コマンドは対象外）、`university-fetch schema <command>` で各コマンドの機械可読な仕様を確認できます。

| # | MCP ツール | CLI コマンド（正規形） | ログイン | 読み取り専用・例外 |
| --- | --- | --- | --- | --- |
| 1 | `auth_status` | `auth-status` | 不要 | 読み取り専用（資格情報の有無のみを返し、秘密は返さない） |
| 2 | `list_courses` | `list-courses` | WebClass / Moodle は要、`site` は不要 | 読み取り専用 |
| 3 | `list_items` | `list-items` | WebClass / Moodle は要、`site` は不要 | 読み取り専用 |
| 4 | `resolve_items` | `resolve-items` | LMS は要、`site` は不要 | 読み取り専用（提出・受験開始なし） |
| 5 | `fetch_items` | `fetch-items` | LMS は要、`site` は不要 | ローカルへ保存・台帳更新（LMS 側は変更しない） |
| 6 | `get_due_items` | `get-due-items` | 要（`site` のみは不要） | 読み取り専用 |
| 7 | `sweep_due_text` | `sweep-due-text` | 要（`site` のみは不要） | 読み取り専用 |
| 8 | `get_timetable` | `get-timetable` | WebClass 利用時は要 | 読み取り専用 |
| 9 | `get_syllabus_info` | `get-syllabus-info` | 不要（履修一覧参照時は WebClass 要） | 読み取り専用 |
| 10 | `search_syllabus` | `search-syllabus` | 不要 | 読み取り専用 |
| 11 | `search_opac` | `search-opac` | 不要 | 読み取り専用 |
| 12 | `get_opac_item` | `get-opac-item` | 不要 | 読み取り専用（予約・貸出延長・ILL なし） |
| 13 | `list_faculty_news` | `list-faculty-news` | 不要 | 読み取り専用 |
| 14 | `get_faculty_news_item` | `get-faculty-news-item` | 不要 | 読み取り専用 |
| 15 | `diff_tasks` | `diff-tasks` | LMS は要、`site` のみは不要 | 読み取り専用（Notion へ接続しない） |
| 16 | `search_materials` | `search-materials` | 不要 | 読み取り専用（ローカル台帳のメタデータのみ、PDF 本文は検索しない、ネットワーク通信・書込みなし） |
| 17 | `get_course_updates` | `get-course-updates` | 要（`site` のみは不要） | 例外: ローカル基準スナップショットを保存・更新（LMS 側は変更しない） |
| 18 | `list_hoppii_items` | `list-hoppii-items` | 要 | 読み取り専用（既読化しない） |
| 19 | `get_hoppii_item` | `get-hoppii-item` | 要 | 例外: 詳細取得に伴い対象が既読化される場合あり（`read_state_changed` 等で開示） |
| 20 | `ledger_check` | `ledger-check` | 不要 | 読み取り専用（ログイン不要・完全オフライン。台帳記録ファイルの存在・サイズ・任意の SHA-256 ハッシュを確認） |
| 21 | `brief` | `brief` | 既定では要（認証不要セクションのみなら不要） | 読み取り専用（Hoppii 既読化ゼロ。時間割・締切・未読 Hoppii・学部お知らせの統合サマリー） |

## テスト

```bash
npm test
```

- `npm test`: macOS / Linux 共通の Node.js テストスイート（ブラウザ連携テストを含むため、Playwright Chromium の導入環境で実行）。
- VPN ヘルパーのテストスイートは独立リポジトリ [anko-koki/hoppi-vpn-helper](https://github.com/anko-koki/hoppi-vpn-helper) にあります。

## ライセンス

[MIT License](LICENSE)
