# KENDAI WORKS

学生団体の運営をアプリでまとめて管理できるWebアプリ。
日程調整や情報共有、議事録の作成や会計管理など、学生のみで運営するにはハードルの高い業務をサポートし、PC操作に不慣れな学生でも本部運営へ参加できるよう補助する。

- 公開サイト: https://kendai-works.vercel.app

## スクリーンショット

スマホ版（iPhone）。
団体名・人名・金額はすべて架空のデータである。

| ホーム | ボード | スケジュール | 会計 | メニュー |
| :---: | :---: | :---: | :---: | :---: |
| <img src="docs/screenshots/home.jpg" alt="ホーム" width="160"> | <img src="docs/screenshots/board.jpg" alt="ボード" width="160"> | <img src="docs/screenshots/schedule.jpg" alt="スケジュール" width="160"> | <img src="docs/screenshots/accounting.jpg" alt="会計" width="160"> | <img src="docs/screenshots/menu.jpg" alt="メニュー" width="160"> |

PC版（幅1024px以上でPCレイアウトに切り替わる）

<img src="docs/screenshots/pc-home.jpg" alt="PC版のホーム" width="800">

## 作った理由
本学は福祉系の大学であり、PC操作に不慣れな学生が多いため学生団体の本部メンバー参加へのハードルが上がっていた。
議事録の作成や会計管理など、定型書類の作成・管理を全てスマホ上で完結できるWEBアプリを導入することで誰でも本部業務に参加しやすい環境を整備した。
また年度を跨いだ情報共有に課題があったため、スケジュールやマニュアル等様々なデータを統合的に管理し次世代につなぐことができる機能を実装している。

## 主な機能

| 画面 | 機能 |
| --- | --- |
| ホーム画面 | 出席ボタン(イベント参加者の記録)、やることリスト、各機能への遷移ボタン、全体通知の掲示・閲覧 |
| ボード画面 | 団体ごとの掲示板。情報の共有や、SNSとして利用可能 |
| スケジュール | 日程の共有や記録、議事録との紐付け、予定のリマインド |
| 会計 | 会計書類の自動作成、引き出し申請や予算管理。領収書の記録と発行、収入の登録 |
| その他 | アンケート、日程調整、Todoリスト、議事録作成、備品管理表とマニュアル共有。Google認証(団体共有アカウントの管理、名簿管理)|
| 外部連携 | LINE連携(グループLINEへのリマインドやトーク上での操作)、Googleドライブへのアクセス・履歴管理 |

## 技術構成

- フロントエンド: React 18 / TypeScript / Vite / Tailwind CSS v4 / Radix UI
- バックエンド: Supabase（認証、PostgreSQL、Row Level Security、Edge Functions）
- ホスティング: Vercel（`api/` に OGP 生成などのサーバー関数）
- モバイル: Capacitor 8（Android、プッシュ通知）
- 品質: Vitest による単体テスト、GitHub Actions で型チェック・テスト・ビルドを自動実行（`.github/workflows/check.yml`）

```
src/          画面とコンポーネント
supabase/     DB のマイグレーション、Edge Functions
api/          Vercel のサーバー関数
android/      Capacitor の Android プロジェクト
scripts/      型チェック、帳票テンプレートの生成、Android のリリースビルド
docs/         README 用のスクリーンショット、データ削除の台帳
```

## 開発の進め方

初期デザインは Figma で作り、Figma Make で書き出したコードを土台に開発を始めた。
その後の実装は AI コーディングエージェント（Claude Code）を用いて作業を進めている。
自身は要件の整理、仕様の判断、動作確認とレビューを担当している。

## 手元で動かす

```bash
npm ci
npm run dev        # 開発サーバー
npm run check      # 型チェック → テスト → ビルド
```

Supabase の接続先などは `.env.local` に設定します（`.env` 系のファイルはリポジトリに含めていません）。

## ライセンス表記

使用しているフォント・UI コンポーネントのライセンスは [ATTRIBUTIONS.md](ATTRIBUTIONS.md) にまとめています。

## 作者

シェカリ裕真（高崎健康福祉大学）
