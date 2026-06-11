-- ボード機能（投稿型情報共有）用テーブル作成
-- チャット機能を廃止し、その枠に「ボード」を新設する。
-- Supabase Dashboard → SQL Editor で実行、または supabase MCP の apply_migration で適用。

-- =====================================================
-- 1. board_posts テーブル（投稿）
-- =====================================================
CREATE TABLE IF NOT EXISTS board_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  -- 公開範囲: 'organization'（団体全体） / 'department'（特定部門のみ）
  visibility TEXT NOT NULL DEFAULT 'organization' CHECK (visibility IN ('organization', 'department')),
  -- visibility='department' のとき対象部門名。'organization' のときは NULL
  department TEXT,
  -- 添付画像の Storage パス配列（meeting-minutes バケット内 board/ 配下）
  image_paths TEXT[] NOT NULL DEFAULT '{}',
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_board_posts_org_id ON board_posts(organization_id);
CREATE INDEX IF NOT EXISTS idx_board_posts_org_created ON board_posts(organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_board_posts_created_by ON board_posts(created_by);
CREATE INDEX IF NOT EXISTS idx_board_posts_org_dept ON board_posts(organization_id, department) WHERE department IS NOT NULL;

-- RLS有効化（認可は Edge Function / service role に委譲）
ALTER TABLE board_posts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role can do anything on board_posts"
ON board_posts FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 2. board_comments テーブル（コメント）
-- =====================================================
CREATE TABLE IF NOT EXISTS board_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  board_post_id UUID NOT NULL REFERENCES board_posts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_board_comments_post_id ON board_comments(board_post_id);
CREATE INDEX IF NOT EXISTS idx_board_comments_user_id ON board_comments(user_id);
CREATE INDEX IF NOT EXISTS idx_board_comments_post_created ON board_comments(board_post_id, created_at);

-- RLS有効化
ALTER TABLE board_comments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role can do anything on board_comments"
ON board_comments FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 完了メッセージ
-- =====================================================
-- 以下の2テーブルが作成されました:
-- 1. board_posts - ボード投稿（テキスト＋画像、公開範囲: 団体/部門）
-- 2. board_comments - 投稿へのコメント
