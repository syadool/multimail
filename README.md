# multimail

AI アシスト付きのマルチアカウント・デスクトップメールクライアント。
Gmail / Outlook (Microsoft 365) / 汎用 IMAP・SMTP をひとつの受信箱で扱い、
Claude によるスレッド要約・返信下書き・自動分類を提供します。

## 構成

| パス              | 内容                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------- |
| `apps/desktop`    | Tauri v2 アプリ。UI は React + TypeScript（`src/`）、メール処理は Rust（`src-tauri/`） |
| `apps/server`     | Cloudflare Workers（Hono）。認証・AI 中継・課金・同期 API。DB は D1                    |
| `packages/shared` | デスクトップとサーバーで共有する zod スキーマ（API 契約）                              |

設計方針:

- メールの取得・送信は端末から各プロバイダへ直接行い、認証トークンは OS のキーチェーンにのみ保存する。
- AI 呼び出しはサーバー経由（利用量の計測・無料枠・サブスク判定）。
- multimail 自体へのログインはパスキーのみ（パスワードなし）。システムブラウザでサーバーのページを開き、ループバック + PKCE でアプリに戻る。
- 設定・接続アカウントの一覧（サーバー設定のみ）・下書きはサーバーで同期する（AES-GCM、ユーザー別の鍵）。メールのパスワードやトークンは同期しない。

## 開発

必要なもの: Node.js 22、pnpm 10、Rust stable、[Tauri の OS 依存パッケージ](https://v2.tauri.app/start/prerequisites/)。

```bash
pnpm install
```

```bash
pnpm dev:desktop   # Tauri アプリを起動（Vite dev server も起動）
```

```bash
pnpm dev:server    # Workers をローカル起動（http://localhost:8787）
```

### Gmail / Outlook のサインイン（OAuth）

Gmail と Outlook は OAuth でサインインします。開発者がそれぞれのクライアントを登録し、
ビルド時（または実行時）に環境変数で渡します。値はアプリに埋め込まれるため秘密情報ではありません。

| 変数                                                            | 取得元                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULTIMAIL_GOOGLE_CLIENT_ID` / `MULTIMAIL_GOOGLE_CLIENT_SECRET` | Google Cloud Console → OAuth クライアント ID（種類: デスクトップアプリ）。Gmail API を有効化し、スコープ `gmail.modify` と `gmail.send` を同意画面に追加                                                                                                                            |
| `MULTIMAIL_MS_CLIENT_ID`                                        | Microsoft Entra 管理センター → アプリの登録（サポートされるアカウント: 任意の組織 + 個人アカウント）。プラットフォーム「モバイルとデスクトップ」にリダイレクト URI `http://localhost/callback` を追加。API のアクセス許可 `Mail.ReadWrite` `Mail.Send` `User.Read` `offline_access` |

```bash
MULTIMAIL_GOOGLE_CLIENT_ID=... MULTIMAIL_GOOGLE_CLIENT_SECRET=... MULTIMAIL_MS_CLIENT_ID=... pnpm dev:desktop
```

未設定の場合、Gmail / Outlook の追加はエラーになります（IMAP は使えます）。

### サーバー（パスキーでのログインと同期）

```bash
cp apps/server/.dev.vars.example apps/server/.dev.vars   # JWT_SECRET と SYNC_KEK を設定（コメントの openssl コマンドで生成）
```

```bash
pnpm --filter @multimail/server db:migrate:local
```

```bash
pnpm dev:server    # ログインページ（/auth/）をビルドしてから http://localhost:8787 で起動
```

デスクトップアプリの接続先は `MULTIMAIL_SERVER_URL`（既定 `http://localhost:8787`）です。
設定 → multimail アカウント → 「パスキーでサインイン」でブラウザが開きます。
WebAuthn の RP は `wrangler.toml` の `RP_ID` / `RP_ORIGIN` で、本番ドメインは公開前に決めます。

ログインページを本物の WebAuthn で確かめるスクリプト（Chromium の仮想認証器を使用、要 Playwright）:

```bash
node apps/server/e2e/passkey.cjs
```

その出力のリフレッシュトークンを使うと、デスクトップの同期エンジンを実サーバーに対して動かせます:

```bash
cd apps/desktop/src-tauri && MULTIMAIL_CLOUD_TEST_URL=http://localhost:8787 MULTIMAIL_CLOUD_TEST_RT_A=... MULTIMAIL_CLOUD_TEST_RT_B=... cargo test --test cloud_server
```

### AI（Claude）

`apps/server/.dev.vars` に `ANTHROPIC_API_KEY` を設定すると AI 機能が使えます（本番は `wrangler secret put ANTHROPIC_API_KEY`）。
未設定のあいだ、`/v1/ai/*` は 501 を返します。1 日の上限は `wrangler.toml` の `AI_DAILY_LIMIT_FREE` / `AI_DAILY_LIMIT_PRO` です（UTC 0 時にリセット）。

- メール本文は第三者からの信頼できないデータとして扱い、プロンプトでは指示と分けて渡します
- 安全性の判定で Opus が断ったときは、サーバー側のフォールバック（`fallbacks: "default"`）で別のモデルが再試行します
- 失敗した呼び出しと断られた呼び出しは回数に数えません

### 課金（Stripe）

Pro プランは月額 500 円・年額 5,000 円（税込）、AI は 1 日 300 回、初回だけ 14 日間の無料体験です。
アプリは Stripe の Checkout とカスタマーポータルをブラウザで開くだけで、カード情報を扱いません。
プランを変えるのは署名付きの Webhook だけです。

Stripe ダッシュボードでの準備:

1. 商品「multimail Pro」を作り、JPY の継続価格を 2 つ作る（月 500 円・年 5,000 円、税込 = tax behavior を inclusive）。価格 ID を `wrangler.toml` の `STRIPE_PRICE_MONTHLY` / `STRIPE_PRICE_YEARLY` に書く
2. Webhook エンドポイント `https://<サーバー>/v1/billing/webhook` を作る。イベントは `checkout.session.completed` と `customer.subscription.created` / `updated` / `deleted` / `paused` / `resumed`
3. カスタマーポータルで、支払い方法の変更、請求書の履歴、解約（期間の終わりに解約）、月額と年額の切り替えをオンにする
4. シークレットを登録する: `wrangler secret put STRIPE_SECRET_KEY` と `wrangler secret put STRIPE_WEBHOOK_SECRET`

ローカルでは `.dev.vars` に `STRIPE_SECRET_KEY`（テストキー）を書き、Stripe CLI で Webhook を転送します:

```bash
stripe listen --forward-to localhost:8787/v1/billing/webhook
```

表示された `whsec_...` を `.dev.vars` の `STRIPE_WEBHOOK_SECRET` に書きます。
シークレットキーがないあいだ、アップグレードは 501（`billing_unavailable`）を返し、アプリのボタンは無効になります。
`past_due`（カードの再試行中）のあいだは Pro のままにします。
アカウントを削除すると、先に Stripe の顧客を削除してサブスクリプションをその場で止めます。

**公開前に必須**: 特定商取引法に基づく表記、利用規約、プライバシーポリシー（マイルストーン 6）。

### ブラウザだけで UI を触る

`pnpm --filter @multimail/desktop dev` を実行して http://localhost:1420 を開くと、
Tauri の外ではモックのバックエンド（サンプルメール）で UI が動きます。

### チェック

```bash
pnpm typecheck && pnpm test && pnpm format:check
```

```bash
cd apps/desktop/src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

IMAP/SMTP の結合テストは GreenMail を起動して `MULTIMAIL_GREENMAIL=1` で実行します（CI では自動）:

```bash
docker run --rm -p 3025:3025 -p 3143:3143 -e GREENMAIL_OPTS="-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap -Dgreenmail.users=test:pw@localhost -Dgreenmail.hostname=0.0.0.0" greenmail/standalone:2.1.9
```

```bash
cd apps/desktop/src-tauri && MULTIMAIL_GREENMAIL=1 cargo test --test imap_greenmail
```

## ロードマップ

1. 基盤（モノレポ・Tauri/Workers 雛形・i18n・CI）✓
2. メール基盤（IMAP/SMTP・Gmail・Outlook、ローカルキャッシュ、統合受信箱、作成/返信/転送）✓
3. サーバーのアカウント・同期（パスキー、端末管理、設定・アカウント一覧・下書きの同期）✓
   - 未対応: メールによるアカウント復旧（パスキーを複数登録して備える）、本番 RP ドメイン、Cloudflare Rate Limiting
4. AI（要約・返信の下書き・自動分類）✓
   - 要約と返信の下書きは Claude Opus 5.5、分類は Claude Haiku 5.5。サーバー経由で呼び、1 日 30 回まで（無料プラン）
   - 自動分類は既定でオフ（設定 → AI でオン）。結果は端末にだけ保存
   - 未対応: ストリーミング表示、IMAP で本文を開いていないメールの分類は件名・差出人のみ
5. 課金（Stripe、無料枠 + Pro の月額・年額）✓
   - Pro は月 500 円 / 年 5,000 円、AI 1 日 300 回、初回 14 日間無料。Stripe の Checkout とポータルをブラウザで開く
   - 未対応: Stripe のテストモードを使った通し確認（この開発環境からは api.stripe.com に届かないため、偽の Stripe と署名付き Webhook でテスト）
6. 公開準備（署名・自動更新・Google/Microsoft の審査・ポリシー類）
