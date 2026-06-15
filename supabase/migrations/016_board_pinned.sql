-- ボード投稿のピン留め機能
-- pinned=true の投稿を一覧の最上部に表示する。ピン留めは管理者のみ。

ALTER TABLE board_posts ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE board_posts ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_board_posts_pinned ON board_posts(organization_id, pinned, pinned_at DESC);
