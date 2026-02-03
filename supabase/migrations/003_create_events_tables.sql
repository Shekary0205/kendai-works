-- スケジュール機能用テーブル作成
-- Supabase Dashboard → SQL Editor で実行してください

-- =====================================================
-- 1. events テーブル（イベント）
-- =====================================================
CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id TEXT NOT NULL,
  title TEXT NOT NULL,
  event_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  description TEXT,
  color TEXT NOT NULL DEFAULT 'bg-blue-500',
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_events_org_id ON events(organization_id);
CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);
CREATE INDEX IF NOT EXISTS idx_events_org_date ON events(organization_id, event_date);
CREATE INDEX IF NOT EXISTS idx_events_created_by ON events(created_by);

-- RLS有効化
ALTER TABLE events ENABLE ROW LEVEL SECURITY;

-- RLSポリシー
CREATE POLICY "Service role can do anything on events"
ON events FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 2. event_participants テーブル（参加者）
-- =====================================================
CREATE TABLE IF NOT EXISTS event_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(event_id, user_id)
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_event_participants_event_id ON event_participants(event_id);
CREATE INDEX IF NOT EXISTS idx_event_participants_user_id ON event_participants(user_id);

-- RLS有効化
ALTER TABLE event_participants ENABLE ROW LEVEL SECURITY;

-- RLSポリシー
CREATE POLICY "Service role can do anything on event_participants"
ON event_participants FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 3. event_shared_organizations テーブル（共有団体）
-- =====================================================
CREATE TABLE IF NOT EXISTS event_shared_organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  shared_organization_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(event_id, shared_organization_id)
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_event_shared_orgs_event_id ON event_shared_organizations(event_id);
CREATE INDEX IF NOT EXISTS idx_event_shared_orgs_org_id ON event_shared_organizations(shared_organization_id);

-- RLS有効化
ALTER TABLE event_shared_organizations ENABLE ROW LEVEL SECURITY;

-- RLSポリシー
CREATE POLICY "Service role can do anything on event_shared_organizations"
ON event_shared_organizations FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 4. event_comments テーブル（コメント）
-- =====================================================
CREATE TABLE IF NOT EXISTS event_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- インデックス
CREATE INDEX IF NOT EXISTS idx_event_comments_event_id ON event_comments(event_id);
CREATE INDEX IF NOT EXISTS idx_event_comments_user_id ON event_comments(user_id);
CREATE INDEX IF NOT EXISTS idx_event_comments_created_at ON event_comments(event_id, created_at);

-- RLS有効化
ALTER TABLE event_comments ENABLE ROW LEVEL SECURITY;

-- RLSポリシー
CREATE POLICY "Service role can do anything on event_comments"
ON event_comments FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 完了メッセージ
-- =====================================================
-- 以下の4テーブルが作成されました:
-- 1. events - イベント情報
-- 2. event_participants - イベント参加者
-- 3. event_shared_organizations - 他団体への共有設定
-- 4. event_comments - イベントへのコメント
