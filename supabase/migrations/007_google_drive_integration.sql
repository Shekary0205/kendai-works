-- Google Drive 連携用のスキーマ追加。
--
-- - projects: Drive フォルダ (id / URL / 表示名) を保存するカラム
-- - organization_drive_settings: 団体ごとに Drive のルートフォルダを設定する。
--   このフォルダ配下に、プロジェクト作成時のサブフォルダが自動生成される。
--
-- 認証はサービスアカウント (Edge Function 環境変数 GOOGLE_SERVICE_ACCOUNT_JSON)。
-- 共有ドライブ側で、サービスアカウントの client_email を「コンテンツ管理者」
-- として共有しておくこと。

ALTER TABLE public.projects
ADD COLUMN IF NOT EXISTS drive_folder_id text,
ADD COLUMN IF NOT EXISTS drive_folder_url text,
ADD COLUMN IF NOT EXISTS drive_folder_name text;

CREATE TABLE IF NOT EXISTS public.organization_drive_settings (
  organization_id text PRIMARY KEY,
  root_folder_id text NOT NULL,
  root_folder_name text,
  root_folder_url text,
  configured_by uuid,
  configured_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

ALTER TABLE public.organization_drive_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_drive_settings_select ON public.organization_drive_settings;
CREATE POLICY org_drive_settings_select ON public.organization_drive_settings
FOR SELECT USING (is_org_member(organization_id));

DROP POLICY IF EXISTS service_role_drive_settings ON public.organization_drive_settings;
CREATE POLICY service_role_drive_settings ON public.organization_drive_settings
FOR ALL TO service_role USING (true) WITH CHECK (true);
