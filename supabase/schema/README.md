# 本番DBの現在の定義 (読み取り専用スナップショット)

2026-11-23 に本番 (project ref `kbqsdmladecqxgejlriq`) から `supabase db dump --remote -s public` で取得した **定義のみ** (データ行なし)。

- `schema.sql` … public スキーマの全定義 (テーブル・制約・インデックス・RLS とポリシー・ビュー・関数・トリガー)。84テーブル、すべて RLS 有効。
- `storage_buckets.txt` … Storage バケット設定 (6件)。storage スキーマのポリシーは未取得。
- `table_column_counts.txt` … テーブルごとのカラム数。

## 位置づけ
`supabase/migrations/` には budget_items / expense_requests / projects などの CREATE TABLE が無い (ダッシュボードで直接作成されたため)。このスナップショットが「現在の正」の記録。年度切り替えなどのスキーマ変更前に、この内容を基準にする。
**このファイルを本番へ適用してはいけない** (参照用)。変更したら再取得して差分をコミットする。
