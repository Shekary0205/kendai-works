-- ボード投稿を複数部門に共有できるようにする
-- 既存の単一 department カラムに加え、複数部門を保持する departments 配列を追加。
-- Supabase Dashboard → SQL Editor で実行、または supabase MCP の apply_migration で適用。

ALTER TABLE board_posts ADD COLUMN IF NOT EXISTS departments TEXT[] NOT NULL DEFAULT '{}';

-- 既存の単一部門公開の投稿を配列へバックフィル
UPDATE board_posts
SET departments = ARRAY[department]
WHERE department IS NOT NULL
  AND department <> ''
  AND (departments IS NULL OR departments = '{}');

-- 部門での絞り込み用 GIN インデックス
CREATE INDEX IF NOT EXISTS idx_board_posts_departments ON board_posts USING GIN (departments);
