-- Gmail 連携を「メンバー単位」から「団体単位」へ変更。
-- 管理者がログインすると団体メンバー全員が同じ Gmail を共有して利用できる。
-- 未返信「確認済み」も団体単位に変更 (誰かが確認すれば全員から消える)。

-- 1) 団体ごとの Gmail OAuth トークン
CREATE TABLE IF NOT EXISTS public.organization_gmail_tokens (
  organization_id text PRIMARY KEY,
  email text NOT NULL,
  refresh_token text NOT NULL,
  access_token text,
  token_expires_at timestamp with time zone,
  scope text,
  connected_by uuid,
  connected_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.organization_gmail_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_gmail_tokens_member_select ON public.organization_gmail_tokens;
CREATE POLICY org_gmail_tokens_member_select ON public.organization_gmail_tokens
FOR SELECT USING (is_org_member(organization_id));

DROP POLICY IF EXISTS service_role_org_gmail_tokens ON public.organization_gmail_tokens;
CREATE POLICY service_role_org_gmail_tokens ON public.organization_gmail_tokens
FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 2) 未返信「確認済み」を団体単位に
DROP TABLE IF EXISTS public.gmail_unreplied_dismissed;
CREATE TABLE public.gmail_unreplied_dismissed (
  organization_id text NOT NULL,
  thread_id text NOT NULL,
  dismissed_by_user_id uuid,
  dismissed_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_gmail_unreplied_dismissed_org
  ON public.gmail_unreplied_dismissed (organization_id);

ALTER TABLE public.gmail_unreplied_dismissed ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gmail_unreplied_dismissed_member ON public.gmail_unreplied_dismissed;
CREATE POLICY gmail_unreplied_dismissed_member ON public.gmail_unreplied_dismissed
FOR ALL
USING (is_org_member(organization_id))
WITH CHECK (is_org_member(organization_id));

DROP POLICY IF EXISTS service_role_gmail_unreplied_dismissed ON public.gmail_unreplied_dismissed;
CREATE POLICY service_role_gmail_unreplied_dismissed ON public.gmail_unreplied_dismissed
FOR ALL TO service_role USING (true) WITH CHECK (true);
