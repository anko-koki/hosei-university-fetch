# Hoppi VPN Helper for Linux

Ubuntu の常駐ヘルパーです。OCI Vault の資格情報で大学 VPN に接続し、CIS Moodle 宛ての IPv4 /32 を専用 PPP インターフェースに追加します。

## 対象環境

このヘルパーは **Linux ホスト**（Ubuntu 24.04 想定）専用です。次の前提を満たすサーバー／VM でのみ使用してください。

- **OCI Instance Principal** と OCI Python SDK による OCI Vault 認証
- **systemd** による常駐管理
- `openfortivpn` / `pppd` / `ip route` などの特権ネットワーク操作（root 権限）

通常のローカル PC（macOS / Linux / WSL2）で大学 VPN に接続する場合は、このヘルパーを使わず `vpn.mode: external` を使用してください（OS 標準の VPN クライアントや学内ネットワークなど、既存の経路をそのまま利用します）。

## 導入と管理

デーモン、インストーラー、テストの実行には **Python 3.11 以降** が必要です（`asyncio.timeout` と PEP 604 の共用体型注釈を使用しています）。`install.sh` はシステム変更を行う前に `python3` が 3.11 以降であることを確認し、満たさない場合は明確なエラーを表示して終了します。

Ubuntu 24.04 では、ディストリビューションの `python3`（3.11 以降）と、同じバージョンに対応する venv パッケージ、`openfortivpn`、`pppd`、`iproute2` が必要です。インストーラーは PyPI から OCI SDK を取得し、`/opt/hoppii-vpn-helper/venv` に導入します。アプリ、Python、SDK、systemd unit と環境ファイルの所有者・権限を検証します。

インストーラーはサービスを停止・再起動する前に `/etc/hoppii-vpn-helper/env` をシェル実行せず `KEY=VALUE` として検証し、デーモンと同じ設定検証（ソケットパス・ソケット親ディレクトリの所有者・権限、モード、存在するグループ名、各ポート、タイマー、`VPN_HELPER_USERNAME`、OCI Vault の参照先）を実行します。`VPN_HELPER_USERNAME` と OCI Vault の参照先（`OCI_VPN_SECRET_OCID` または `OCI_VAULT_ID` と `OCI_VPN_SECRET_NAME` の組）が実値で設定され、プレースホルダーや不正値が残っていないことを確認します。未設定または不正値の場合は、コード・systemd unit・`env.example` の配置と `systemctl daemon-reload` までを行い、`enable`／`restart` を保留します。新規インストール（サービスが未起動）では `/etc/hoppii-vpn-helper/env` を編集した後に `sudo systemctl enable --now hoppii-vpn-helper.service` を実行します。既存サービスが稼働中のアップグレードで検証に失敗した場合は、実行中のデーモンが旧コード・旧環境のまま残ることを警告し、設定更新後に `sudo systemctl enable hoppii-vpn-helper.service && sudo systemctl restart hoppii-vpn-helper.service` で再起動するよう案内します。

リポジトリのルートから実行します。

```bash
cd vpn-helper-linux
sudo bash install.sh
```

管理 CLI は任意のディレクトリから実行できます。

```bash
sudo hoppii-vpn-helper status
sudo hoppii-vpn-helper stop
```

既定のソケットは `root:root` の `0660` のため、通常は `sudo hoppii-vpn-helper status` のように root で実行します。`VPN_HELPER_SOCKET_GROUP` を設定すると、そのグループに所属する非 root ユーザーもソケットに接続でき、`status` とクライアント所有の `start` / `stop_owned` を実行できます。ただし、管理用の強制停止である `stop`（`sudo hoppii-vpn-helper stop`）は引き続き `root` 権限が必要です。

`/etc/hoppii-vpn-helper/env` には必須の `VPN_HELPER_USERNAME`（大学 VPN のユーザー名・学籍番号）と、OCI Vault の参照先として `OCI_VPN_SECRET_OCID` または `OCI_VAULT_ID` と `OCI_VPN_SECRET_NAME` の組を設定してください。`VPN_HELPER_USERNAME` や Vault 参照先が未設定、またはプレースホルダーのままの場合は起動時に明示的なエラーになり、デーモンはソケットを待ち受けません。インスタンスプリンシパルには `read secret-bundles` 権限が必要です。設定変更は `sudo systemctl restart hoppii-vpn-helper.service` で反映します。再インストール時も既存の設定値を引き継ぎます。パスワードは Vault から取得して `openfortivpn` の標準入力へ渡します。改行・CR・NUL を含む値は拒否します。

ソケットのグループを省略した場合、ソケットは `root:root` の `0660` になり、root 以外のクライアントは接続できません。その場合は `sudo hoppii-vpn-helper status` で状態を確認してください。university-fetch を実行する非 root ユーザーなど root 以外でヘルパーを使う場合は、そのユーザーが所属するグループを `VPN_HELPER_SOCKET_GROUP=<your-service-user-group>` として設定し、ソケットが `root:<group>` の `0660` になるようにしてください。インストーラーは `VPN_HELPER_SOCKET_GROUP` が未設定の場合に警告を表示します。ソケットパスの上書き方法はクライアントごとに異なり、Node クライアント（university-fetch / MCP サーバー）は `HOPPI_VPN_SOCKET_PATH`、Python CLI（`hoppii-vpn-helper`）は `VPN_HELPER_SOCKET_PATH` または `--socket-path` を使用します。`hoppii-vpn-helper status` と管理者用の `stop`（root 実行時）はソケットパスのみを使用し、`VPN_HELPER_USERNAME` は要求しません。

## Unix ソケットの契約

既定は `/run/hoppii-vpn-helper.sock`（`/var/run` 経由でもアクセス可）です。UTF-8 の JSON オブジェクトを 1 行ずつ送ります。1 リクエストの上限は改行を除いて 65,536 バイトです。超過時は `PAYLOAD_TOO_LARGE` を返して接続を閉じます。

| リクエスト | 応答と動作 |
| --- | --- |
| `status` | `status` を返します。`probe: true` で Moodle の TLS 到達性も確認します。起動予約中は `connecting`、プロセス起動前の `pid` は `null` です。サービス停止中はセッションと経路の終了処理が完了するまで `stopping` を返します。 |
| `start` | 起動を即時予約し、Vault 取得から経路追加までを既定 25 秒に制限します。プロセス起動後にセッション固有の `release_token` を含む `started`、接続中に `log`、終了時に `exit` または `error` を返します。VPN 接続完了のログは Moodle 宛て経路を追加してから送信します。 |
| `stop_owned` | `start` を送ったソケットからは `release_token` 不要で停止できます。別のソケットからは `owner` と `release_token` が現在のセッションと一致する場合のみ停止できます。不一致は `NOT_OWNER`、`attach` による利用登録が残る場合は `SESSION_IN_USE` を返します。 |
| `stop` | Linux の `SO_PEERCRED` で UID 0 を確認して停止します。`release_token` は要求せず、利用登録がある場合も停止できます。権限不足は `FORBIDDEN` です。 |
| `attach` | 別のソケットで接続済みセッションの利用を登録し、`attached` と `client` ID を返します。登録はソケットを閉じるまで有効です。 |

- `release_token` はセッション開始ごとに生成される高エントロピーの乱数で、`started` 応答で起動元ソケットにのみ返します。`stop_owned` を別ソケットから送る場合、`owner` が現在のセッションの `owner` と完全一致し、かつ `release_token` が `hmac.compare_digest` による定数時間比較で一致したときに限り停止を認めます。不一致時は `NOT_OWNER` を返し、トークンは応答・ログ・エラーに含めません。`status` 応答（`clients` や `recentLogs` を含む）にも `release_token` は一切含まれません。トークンは現在のセッションにのみ有効で、セッション終了後や新しいセッションへの切り替え後は無効になり、古いトークンでは現在のセッションを停止できません。
- 手動ログイン用にセッションを保持するクライアントは、`release_token` をプロファイルディレクトリ内の専用マーカーへ `0600` の権限で原子的に保存し、別プロセスの停止処理からその値を使って `stop_owned` を送れます。マーカーはシンボリックリンクや非通常ファイルを拒否し、トークンを CLI 出力やログへ表示しません。他のクライアントが `attach` で利用登録を持っている間は、起動元ソケットや正しい `release_token` を提示した場合でも `stop_owned` は `SESSION_IN_USE` を返します（管理者の `stop` のみ停止できます）。
- `start` は管理者設定のゲートウェイ・ユーザー・split モードに限定します。クライアントの `trustedCert` に値があれば `INVALID_REQUEST` です。証明書は通常の検証を行い、管理者が必要に応じて `VPN_HELPER_TRUSTED_CERT` を設定できます。Mac クライアントとのワイヤ互換のため、リクエストの `password` は読み捨てます。
- 起動が重複すると `SESSION_ACTIVE`。Vault 未設定・値なしは `CREDENTIAL_NOT_CONFIGURED`、その他の資格情報取得・検証エラーは `CREDENTIAL_FETCH_FAILED`、実行ファイルが見つからない場合は `BINARY_MISSING`、起動期限やその他の起動エラーは `START_FAILED` を返します。
- 起動中の停止、切断、サービス終了は予約を取り消します。起動元が応答を受信できる場合は `START_CANCELLED` を返します。接続確立後に起動元が切断した場合は、終了または最大接続時間（既定 30 分）までセッションを維持します。
- 停止完了は停止コマンドを送ったソケットに `stopped` で通知します。起動元からの停止では `stopped` の後に `exit` または `START_CANCELLED` を送ります。未接続状態でも停止応答を返します。後始末に失敗した場合は `STOP_FAILED` とし、`status.cleanupFailed` を `true` にし、詳細を `status.lastError` とサービスログに残します。管理者が残存プロセスや経路を確認するまで、そのサービスプロセス上の新規起動を拒否します。
- `status.clients` には起動元の表示名と利用登録 ID が入ります。現行の `src/core/vpn.mjs` はこの配列をアイドル停止の判断に使います。接続再利用時に `attach` を送らない既存クライアントの利用は、ヘルパーからは観測できません。
- 経路は専用 PPP インターフェースに `ip route add` で追加します。既存の Moodle 宛て /32 があれば起動を中止します。切断処理では VPN プロセスと pppd を回収し、セッションのデバイスとプロトコル番号で特定した経路を回収します。デフォルトルートと DNS は変更しません。
- 連続認証失敗が既定 3 回に達すると、既定 15 分間 `CIRCUIT_OPEN` を返します。失敗回数と期限は `/var/lib/hoppii-vpn-helper/circuit-breaker.json` に保存します。再起動後も `status.circuitBreaker` に反映されます。

## テスト

テストの実行にも Python 3.11 以降が必要です。リポジトリのルートから実行します。

```bash
python3 -m unittest discover -s vpn-helper-linux/tests -v
npm test
```
