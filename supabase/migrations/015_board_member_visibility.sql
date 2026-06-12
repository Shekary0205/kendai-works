-- ボード投稿を個別メンバーに共有できるようにする
-- visibility に 'members' を追加し、対象メンバーIDを member_ids 配列で保持。

ALTER TABLE board_posts ADD COLUMN IF NOT EXISTS member_ids UUID[] NOT NULL DEFAULT '{}';

-- visibility の CHECK 制約に 'members' を追加
ALTER TABLE board_posts DROP CONSTRAINT IF EXISTS board_posts_visibility_check;
ALTER TABLE board_posts ADD CONSTRAINT board_posts_visibility_check
  CHECK (visibility IN ('organization', 'department', 'members'));

-- 個別宛の絞り込み用 GIN インデックス
CREATE INDEX IF NOT EXISTS idx_board_posts_member_ids ON board_posts USING GIN (member_ids);
