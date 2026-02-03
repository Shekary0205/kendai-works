-- organization_members テーブル作成
-- Supabase Dashboard → SQL Editor で実行してください

-- テーブル作成
CREATE TABLE IF NOT EXISTS organization_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL,
  organization_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invited_by UUID REFERENCES auth.users(id),

  -- 同じユーザーが同じ団体に複数回登録されることを防ぐ
  UNIQUE(user_id, organization_id)
);

-- インデックス作成（クエリ高速化）
CREATE INDEX IF NOT EXISTS idx_org_members_user_id ON organization_members(user_id);
CREATE INDEX IF NOT EXISTS idx_org_members_org_id ON organization_members(organization_id);

-- Row Level Security 有効化
ALTER TABLE organization_members ENABLE ROW LEVEL SECURITY;

-- ポリシー: 同じ団体のメンバーのみ閲覧可能
CREATE POLICY "Users can view members of their organizations"
ON organization_members
FOR SELECT
USING (
  organization_id IN (
    SELECT om.organization_id FROM organization_members om WHERE om.user_id = auth.uid()
  )
);

-- ポリシー: サービスロール（バックエンド）からの挿入を許可
CREATE POLICY "Service role can insert members"
ON organization_members
FOR INSERT
WITH CHECK (true);

-- ポリシー: 管理者のみロール更新可能
CREATE POLICY "Admins can update member roles"
ON organization_members
FOR UPDATE
USING (
  EXISTS (
    SELECT 1 FROM organization_members om
    WHERE om.user_id = auth.uid()
    AND om.organization_id = organization_members.organization_id
    AND om.role = 'admin'
  )
);

-- ポリシー: 管理者または本人のみ削除可能
CREATE POLICY "Admins can delete members or users can leave"
ON organization_members
FOR DELETE
USING (
  user_id = auth.uid() OR
  EXISTS (
    SELECT 1 FROM organization_members om
    WHERE om.user_id = auth.uid()
    AND om.organization_id = organization_members.organization_id
    AND om.role = 'admin'
  )
);
