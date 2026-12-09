# KENDAI WORKS

学生団体の運営をアプリでまとめて管理できるWebアプリ。
日程調整や情報共有、議事録の作成や会計管理など、学生のみで運営するにはハードルの高い業務をサポートし、PC操作に不慣れな学生でも本部運営へ参加できるよう補助します。

- 公開サイト: https://kendai-works.vercel.app
- Android アプリ: Capacitor で Web 版を包んだネイティブアプリ（`android/`）

## スクリーンショット

スマホ版（iPhone、テーマは Frutiger Aero）。団体名・人名・金額はすべて架空のデータです。

| ホーム | ボード | スケジュール | 会計 | メニュー |
| :---: | :---: | :---: | :---: | :---: |
| <img src="docs/screenshots/home.jpg" alt="ホーム" width="160"> | <img src="docs/screenshots/board.jpg" alt="ボード" width="160"> | <img src="docs/screenshots/schedule.jpg" alt="スケジュール" width="160"> | <img src="docs/screenshots/accounting.jpg" alt="会計" width="160"> | <img src="docs/screenshots/menu.jpg" alt="メニュー" width="160"> |

PC版（幅1024px以上で左に常設メニューが出るレイアウトに切り替わります）

<img src="docs/screenshots/pc-home.jpg" alt="PC版のホーム" width="800">

## 作った理由

所属する学生団体では、予定の連絡は LINE、出欠はフォーム、会計は Excel、議事録は個人のメモと、情報があちこちに散らばっていました。
引き継ぎのたびに情報が失われるのを防ぐため、団体の運営に必要な機能をひとつのアプリにまとめることにしました。

## 主な機能

| 分類 | 機能 |
| --- | --- |
| 予定 | 共有カレンダー、日程調整、出欠の回答と集計、カレンダーアプリへの登録 |
| 情報共有 | 掲示板、議事録、マニュアル、お知らせと既読・リアクション |
| お金・モノ | 会計（収入・支出、予算超過の申請、精算用 Excel の出力）、備品管理 |
| 組織 | 複数団体の切り替え、部署・メンバー管理、招待と参加承認、年度の切り替え |
| アンケート | 設問の作成と回答、Google フォームとの連携 |
| 外部連携 | Google ドライブ（プロジェクトごとのフォルダ作成・共有）、LINE への送信 |
| 見た目 | 団体ごとのテーマ設定、スマホと PC それぞれの画面レイアウト |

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
docs/         仕様メモ、ストア公開手順など
```

## 開発の進め方

デザインは Figma で作り、Figma Make で書き出したコードを土台に開発を始めました。
その後の実装は AI コーディングエージェント（Claude Code）と一緒に進めています。
自分は要件の整理、仕様の判断、動作確認とレビューを担当し、変更は 1 件ずつブランチとプルリクエストに分けて取り込んでいます。

## 手元で動かす

```bash
npm ci
npm run dev        # 開発サーバー
npm run check      # 型チェック → テスト → ビルド
```

Supabase の接続先などは `.env.local` に設定します（`.env` 系のファイルはリポジトリに含めていません）。

## 作者

シェカリ裕真（高崎健康福祉大学）
