-- =====================================================================
-- 051: Google Drive の見直し
-- =====================================================================
--   1. ピンを個人のものにする (団体全員で共有していたピンをやめる)
--      * organization_drive_pins に user_id を足し、一意を (団体, 人, ファイル) に変える
--      * 既存のピンは、ピン留めした人 (pinned_by) のピンとして残す。pinned_by が無いものは消す
--   2. アクセス履歴をやめる (drive_access_log を消す。記録はもう取らない)
--   3. アプリから追加したファイルの記録 (drive_uploads)
--      * 一覧に「追加した人」を出すのと、新着ファイルの通知を二重に出さないために使う
--   4. 新着ファイルの確認位置 (organization_drive_settings に 2 列)
--      * new_files_checked_at   … 最後に新着を確認した時刻 (確認は 10 分に 1 回まで)
--      * new_files_seen_until   … ここまでに作られたファイルは通知済み
--
-- フロントはこれらの表を直接読まない (Edge = service_role 経由のみ)。
-- drive_uploads は団体削除 (purgeOrganizationData) で消す。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/051_drive_personal_pins.sql
-- ⚠️ Edge Function のデプロイの直前に適用する。適用してから新しい Edge が出るまでの間は、
--    旧 Edge のピン留めとアクセス履歴の記録が失敗する (画面は失敗を無視するので、ほかへの影響はない)。
-- =====================================================================

BEGIN;

-- 1. 個人のピン
ALTER TABLE public.organization_drive_pins ADD COLUMN IF NOT EXISTS user_id uuid;
UPDATE public.organization_drive_pins SET user_id = pinned_by WHERE user_id IS NULL;
DELETE FROM public.organization_drive_pins WHERE user_id IS NULL;
ALTER TABLE public.organization_drive_pins ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE public.organization_drive_pins
  DROP CONSTRAINT IF EXISTS organization_drive_pins_organization_id_drive_file_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS organization_drive_pins_org_user_file_key
  ON public.organization_drive_pins (organization_id, user_id, drive_file_id);
DROP INDEX IF EXISTS public.idx_drive_pins_org;
CREATE INDEX IF NOT EXISTS idx_drive_pins_org_user
  ON public.organization_drive_pins (organization_id, user_id, pinned_at DESC);
-- 団体の全員が読めた方針はやめる (読み書きは Edge = service_role のみ)
DROP POLICY IF EXISTS drive_pins_select ON public.organization_drive_pins;

-- 2. アクセス履歴をやめる
DROP TABLE IF EXISTS public.drive_access_log;

-- 3. アプリから追加したファイル
CREATE TABLE IF NOT EXISTS public.drive_uploads (
  organization_id text NOT NULL,
  drive_file_id text NOT NULL,
  user_id uuid NOT NULL,
  file_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, drive_file_id)
);
ALTER TABLE public.drive_uploads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_role_drive_uploads ON public.drive_uploads;
CREATE POLICY service_role_drive_uploads ON public.drive_uploads
  FOR ALL TO service_role USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.drive_uploads FROM anon, authenticated;
GRANT ALL ON TABLE public.drive_uploads TO service_role;

-- 4. 新着ファイルの確認位置
ALTER TABLE public.organization_drive_settings ADD COLUMN IF NOT EXISTS new_files_checked_at timestamptz;
ALTER TABLE public.organization_drive_settings ADD COLUMN IF NOT EXISTS new_files_seen_until timestamptz;

COMMIT;
