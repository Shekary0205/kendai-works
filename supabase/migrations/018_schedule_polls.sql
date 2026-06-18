-- 日程調整（調整さん風）機能
-- 公開リンク(public_token)で候補日時への参加可否(○△×)を集計する。
-- 認可は Edge Function / service role に委譲（RLSは service role 全許可のみ）。

-- =====================================================
-- 1. schedule_polls（日程調整本体）
-- =====================================================
CREATE TABLE IF NOT EXISTS schedule_polls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  -- 候補日時: [{ id, label, sortKey }] の配列
  candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- 公開リンク用トークン（認証不要でアクセス）
  public_token UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_schedule_polls_org ON schedule_polls(organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_schedule_polls_token ON schedule_polls(public_token);

ALTER TABLE schedule_polls ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Service role can do anything on schedule_polls"
ON schedule_polls FOR ALL USING (true) WITH CHECK (true);

-- =====================================================
-- 2. schedule_poll_responses（回答）
-- =====================================================
CREATE TABLE IF NOT EXISTS schedule_poll_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  poll_id UUID NOT NULL REFERENCES schedule_polls(id) ON DELETE CASCADE,
  -- ログインユーザーの場合は user_id、公開リンク経由は NULL
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  respondent_name TEXT NOT NULL,
  comment TEXT,
  -- 候補IDごとの可否: { "<candidateId>": "maru" | "sankaku" | "batsu" }
  marks JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_schedule_responses_poll ON schedule_poll_responses(poll_id, created_at);

ALTER TABLE schedule_poll_responses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Service role can do anything on schedule_poll_responses"
ON schedule_poll_responses FOR ALL USING (true) WITH CHECK (true);
