-- Google 認証 (団体の共有 Google アカウントの 2段階認証コード発行)
--
-- 団体の Google アカウントに 2段階認証 (認証システム方式) を設定し、そのセットアップキー
-- (Base32) を団体単位で保管する。6桁コードは Edge Function だけが生成する。
-- メンバーが「Googleアカウントにログインする」→ 確認で「はい」を押した時点で
-- google_login_records に 1 行 (日時・ユーザー・端末) を記録し、その記録に紐づけて
-- 1時間のあいだ最新のコードを表示できる (Google 側のコード自体は 30 秒ごとに変わる)。
--
-- どちらのテーブルもブラウザからは読み書きさせない (Edge の service_role 経由のみ)。
-- 新規テーブルは既定で anon/authenticated に全権限が付くため、作成時に剥奪する。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --file supabase/migrations/032_google_login_codes.sql

-- 1) 団体ごとのセットアップキー
CREATE TABLE IF NOT EXISTS public.organization_totp_secrets (
  organization_id text PRIMARY KEY,
  secret text NOT NULL,               -- Base32 正規化済み (大文字・空白除去)
  label text,                         -- 例: 対象の Google アカウントのアドレス
  created_by uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.organization_totp_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_totp_secrets FROM anon, authenticated;

-- 2) ログイン記録 (「はい」を押した日時とユーザー)。キーを解除しても履歴として残す
CREATE TABLE IF NOT EXISTS public.google_login_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  user_name text,
  ip text,
  user_agent text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),  -- 「はい」を押した日時 (ログイン日時)
  expires_at timestamp with time zone NOT NULL,                -- コードを表示できる期限 (created_at + 1時間)
  ended_at timestamp with time zone,                           -- 期限前に表示を終了した日時
  last_code_at timestamp with time zone                        -- 最後にコードを表示した日時
);
CREATE INDEX IF NOT EXISTS idx_google_login_records_org_created
  ON public.google_login_records (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_google_login_records_org_user
  ON public.google_login_records (organization_id, user_id, created_at DESC);

ALTER TABLE public.google_login_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.google_login_records FROM anon, authenticated;
