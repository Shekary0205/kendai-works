-- Gmail 連携用スキーマ
--
-- 1) user_gmail_tokens: ユーザーごとの OAuth リフレッシュトークン
-- 2) gmail_draft_approvals: 団体内に共有された下書き
-- 3) gmail_draft_approval_grants: 個別の「確認」(送信許可) イベント

CREATE TABLE IF NOT EXISTS public.user_gmail_tokens (
  user_id uuid PRIMARY KEY,
  email text NOT NULL,
  refresh_token text NOT NULL,
  access_token text,
  token_expires_at timestamp with time zone,
  scope text,
  connected_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.user_gmail_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_gmail_tokens_self_select ON public.user_gmail_tokens;
CREATE POLICY user_gmail_tokens_self_select ON public.user_gmail_tokens
FOR SELECT USING (user_id = (SELECT auth.uid()));
DROP POLICY IF EXISTS service_role_user_gmail_tokens ON public.user_gmail_tokens;
CREATE POLICY service_role_user_gmail_tokens ON public.user_gmail_tokens
FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.gmail_draft_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  draft_id text NOT NULL,
  draft_owner_user_id uuid NOT NULL,
  subject text,
  to_recipients text,
  body_preview text,
  message_id text,
  sent_at timestamp with time zone,
  shared_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (organization_id, draft_id)
);
ALTER TABLE public.gmail_draft_approvals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gmail_draft_approvals_member_select ON public.gmail_draft_approvals;
CREATE POLICY gmail_draft_approvals_member_select ON public.gmail_draft_approvals
FOR SELECT USING (is_org_member(organization_id));
DROP POLICY IF EXISTS service_role_gmail_draft_approvals ON public.gmail_draft_approvals;
CREATE POLICY service_role_gmail_draft_approvals ON public.gmail_draft_approvals
FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.gmail_draft_approval_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id uuid NOT NULL REFERENCES public.gmail_draft_approvals(id) ON DELETE CASCADE,
  approver_user_id uuid NOT NULL,
  approved_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (approval_id, approver_user_id)
);
CREATE INDEX IF NOT EXISTS idx_gmail_grants_approval
  ON public.gmail_draft_approval_grants (approval_id);

ALTER TABLE public.gmail_draft_approval_grants ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gmail_grants_member_select ON public.gmail_draft_approval_grants;
CREATE POLICY gmail_grants_member_select ON public.gmail_draft_approval_grants
FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM public.gmail_draft_approvals a
    WHERE a.id = gmail_draft_approval_grants.approval_id
      AND is_org_member(a.organization_id)
  )
);
DROP POLICY IF EXISTS service_role_gmail_grants ON public.gmail_draft_approval_grants;
CREATE POLICY service_role_gmail_grants ON public.gmail_draft_approval_grants
FOR ALL TO service_role USING (true) WITH CHECK (true);
