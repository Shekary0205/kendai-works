-- Google 2段階認証 (TOTP) ゲート
--
-- 団体の共有 Google アカウントに 2段階認証 (認証システム方式) を設定し、
-- そのセットアップキー (Base32 secret) を団体単位で保管する。
-- 6桁コードは Edge Function だけが生成し、発行のたびに「誰が・いつ・
-- どの端末/IP から」を totp_code_logs に記録する (ログイン者の特定用)。
--
-- secret はクライアントから読めてはいけないため、member select ポリシーは
-- 作らない (service_role のみアクセス可)。ログも Edge の管理者用 API 経由。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --file supabase/migrations/022_google_totp.sql

-- 1) 団体ごとの TOTP secret
CREATE TABLE IF NOT EXISTS public.organization_totp_secrets (
  organization_id text PRIMARY KEY,
  secret text NOT NULL,               -- Base32 正規化済み (大文字・空白除去)
  label text,                         -- 例: 対象の Gmail アドレス
  created_by uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.organization_totp_secrets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_org_totp_secrets ON public.organization_totp_secrets;
CREATE POLICY service_role_org_totp_secrets ON public.organization_totp_secrets
FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 2) コード発行ログ (ログイン者の特定用。解除後も履歴として残す)
CREATE TABLE IF NOT EXISTS public.totp_code_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  user_name text,
  ip text,
  user_agent text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_totp_code_logs_org_created
  ON public.totp_code_logs (organization_id, created_at DESC);

ALTER TABLE public.totp_code_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_role_totp_code_logs ON public.totp_code_logs;
CREATE POLICY service_role_totp_code_logs ON public.totp_code_logs
FOR ALL TO service_role USING (true) WITH CHECK (true);
