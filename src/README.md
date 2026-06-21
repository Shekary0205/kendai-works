# KENDAI WORKS

学生団体のためのスケジュール管理・メッセンジャーアプリケーション

## ⚡ クイックスタート

**「Invalid login credentials」エラーが表示されていますか？**

👉 **[クイックスタートガイド](./QUICK_START.md)** を読んで、今すぐアカウントを作成してログインしましょう！

### 簡単3ステップ

1. **新規登録ボタンをクリック**
2. **必要な情報を入力**（名前、メールアドレス、所属団体、パスワード）
3. **ログイン**

詳しくは [QUICK_START.md](./QUICK_START.md) をご覧ください。

## 機能

- 🔐 Supabase認証（ログイン・新規登録・パスワードリセット）
- 👥 複数学生団体の管理
- 📅 共有カレンダー
- ✅ Todoリスト
- 💬 チャット機能
- 🔔 通知機能
- 📊 案件管理
- 📚 マニュアル管理
- ⚙️ メンバー管理

## 対応団体

- 学友会執行部
- 藤龍祭実行委員会
- 体育祭実行委員会
- 部長会
- KPAL

## 技術スタック

- **フロントエンド**: React, TypeScript
- **スタイリング**: Tailwind CSS v4
- **認証・DB**: Supabase (Auth, Database, Storage)
- **バックエンド**: Supabase Edge Functions (Hono)
- **アイコン**: Lucide React

## 開発環境のセットアップ

### 必要な環境

- Node.js 18.x以上
- npm または yarn

### インストール

```bash
# パッケージのインストール
npm install

# または
yarn install
```

### 環境変数の設定

Figma Makeで実行する場合は、環境変数は自動的に設定されます。

### 開発サーバーの起動

```bash
npm run dev

# または
yarn dev
```

ブラウザで [http://localhost:3000](http://localhost:3000) を開いてください。

## 初回ログイン方法

詳しくは **[QUICK_START.md](./QUICK_START.md)** をご覧ください。

### 新規登録

1. トップ画面で「新規登録」ボタンをクリック
2. 以下の情報を入力：
   - 名前
   - メールアドレス
   - 所属団体（複数選択可）
   - パスワード（8文字以上）
3. 利用規約に同意
4. 「アカウントを作成」ボタンをクリック

### ログイン

1. 登録したメールアドレスとパスワードでログイン
2. 所属団体を選択
3. ダッシュボードが表示されます

## プロジェクト構造

```
/
├── app/                    # Next.js App Router
│   └── page.tsx           # メインページ
├── components/            # Reactコンポーネント
│   ├── Dashboard.tsx      # ダッシュボード
│   ├── LoginForm.tsx      # ログインフォーム
│   ├── RegistrationForm.tsx  # 新規登録フォーム
│   ├── Chat.tsx           # チャット
│   ├── SharedCalendar.tsx # カレンダー
│   ├── ProjectManagement.tsx # プロジェクト管理（タスク管理）
│   └── ...
├── supabase/              # Supabaseバックエンド
│   └── functions/
│       └── server/
│           └── index.tsx  # Edge Function
├── utils/                 # ユーティリティ
│   └── supabase/         # Supabase設定
└── styles/               # スタイル
    └── globals.css       # グローバルCSS
```

## 認証フロー

1. **新規登録**: ユーザー情報と所属団体を登録
2. **ログイン**: メールアドレスとパスワードでログイン
3. **団体選択**: 所属団体から活動する団体を選択
4. **ダッシュボード**: 選択した団体のダッシュボードに遷移

## トラブルシューティング

### "Invalid login credentials" エラー

まだアカウントが作成されていません。**[QUICK_START.md](./QUICK_START.md)** の手順に従って新規登録してください。

### その他の問題

以下のドキュメントを確認してください：

- **クイックスタート**: [QUICK_START.md](./QUICK_START.md)
- **データベース設定**: [DATABASE_SETUP.md](./DATABASE_SETUP.md)
- **セットアップ**: [SETUP.md](./SETUP.md)

## ライセンス

このプロジェクトは学生団体向けに開発されています。
