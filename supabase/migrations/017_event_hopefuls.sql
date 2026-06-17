-- 参加希望者（担当者にはならなかったが参加を希望していたメンバー）
CREATE TABLE IF NOT EXISTS event_hopefuls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(event_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_event_hopefuls_event_id ON event_hopefuls(event_id);
CREATE INDEX IF NOT EXISTS idx_event_hopefuls_user_id ON event_hopefuls(user_id);

ALTER TABLE event_hopefuls ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Service role can do anything on event_hopefuls"
ON event_hopefuls FOR ALL USING (true) WITH CHECK (true);
