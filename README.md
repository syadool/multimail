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
- 設定・AI の分類/要約結果・下書きはサーバーで同期する。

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

サーバーのシークレットは `apps/server/.dev.vars.example` を `.dev.vars` にコピーして設定します。
D1 のローカルマイグレーション:

```bash
pnpm --filter @multimail/server db:migrate:local
```

### チェック

```bash
pnpm typecheck && pnpm test && pnpm format:check
```

```bash
cd apps/desktop/src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

## ロードマップ

1. 基盤（モノレポ・Tauri/Workers 雛形・i18n・CI）← いまここ
2. メール基盤（IMAP/SMTP → Gmail → Outlook、ローカルキャッシュ、統合受信箱）
3. サーバーのアカウント・同期
4. AI（要約 → 返信下書き → 自動分類）
5. 課金（Stripe、無料枠 + 月額）
6. 公開準備（署名・自動更新・Google/Microsoft の審査・ポリシー類）
