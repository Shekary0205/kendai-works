-- TOTP コード発行後の「実際のログイン」の記録
--
-- 1) 自己申告: コード発行者が「このコードでログインした」を押した時刻
-- 2) 自動検知: Google が新しい端末/ブラウザからのログイン時にアカウント自身へ
--    送るセキュリティ通知メールを、既存の Gmail 連携 (readonly) で取り込み、
--    発行ログと時刻で突合する (google_login_alerts.matched_log_id)
--
-- 適用方法:
--   npx supabase db query --linked --file supabase/migrations/023_totp_login_tracking.sql

-- 1) 自己申告カラム
ALTER TABLE public.totp_code_logs
  ADD COLUMN IF NOT EXISTS used_reported_at timestamp with time zone;

-- 2) Google セキュリティ通知 (ログイン検知)
CREATE TABLE IF NOT EXISTS public.google_login_alerts (
  organization_id text NOT NULL,
  gmail_message_id text NOT NULL,
  occurred_at timestamp with time zone,
  subject text,
  snippet text,
  matched_log_id uuid,   -- 時刻突合で対応づいた totp_code_logs.id (前後の発行)
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, gmail_message_id)
);
CREATE INDEX IF NOT EXISTS idx_google_login_alerts_org_occurred
  ON public.google_login_alerts (organization_id, occurred_at DESC);

ALTER TABLE public.google_login_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_google_login_alerts ON public.google_login_alerts;
CREATE POLICY service_role_google_login_alerts ON public.google_login_alerts
FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 3) スキャンの間引き (発行ログ画面を開いたとき 5 分以上経っていれば再取込)
ALTER TABLE public.organization_totp_secrets
  ADD COLUMN IF NOT EXISTS login_scan_at timestamp with time zone;
