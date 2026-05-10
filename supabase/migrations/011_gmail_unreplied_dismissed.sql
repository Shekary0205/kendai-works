-- 未返信リストの「確認済み」記録 (ユーザー × thread)
CREATE TABLE IF NOT EXISTS public.gmail_unreplied_dismissed (
  user_id uuid NOT NULL,
  thread_id text NOT NULL,
  dismissed_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_gmail_unreplied_dismissed_user
  ON public.gmail_unreplied_dismissed (user_id);

ALTER TABLE public.gmail_unreplied_dismissed ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gmail_unreplied_dismissed_self ON public.gmail_unreplied_dismissed;
CREATE POLICY gmail_unreplied_dismissed_self ON public.gmail_unreplied_dismissed
FOR ALL
USING (user_id = (SELECT auth.uid()))
WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS service_role_gmail_unreplied_dismissed ON public.gmail_unreplied_dismissed;
CREATE POLICY service_role_gmail_unreplied_dismissed ON public.gmail_unreplied_dismissed
FOR ALL TO service_role USING (true) WITH CHECK (true);
