-- KENDAI 経由で Drive ファイルを開いたユーザーのアクセスログ
-- 管理者のみが閲覧可能 (admin role + service_role)
CREATE TABLE IF NOT EXISTS public.drive_access_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  drive_file_id text NOT NULL,
  file_name text,
  mime_type text,
  via text,
  accessed_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_drive_access_log_org_time
  ON public.drive_access_log (organization_id, accessed_at DESC);

ALTER TABLE public.drive_access_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS drive_access_log_admin_select ON public.drive_access_log;
CREATE POLICY drive_access_log_admin_select ON public.drive_access_log
FOR SELECT USING (is_org_admin(organization_id));

DROP POLICY IF EXISTS drive_access_log_member_insert ON public.drive_access_log;
CREATE POLICY drive_access_log_member_insert ON public.drive_access_log
FOR INSERT
WITH CHECK (
  is_org_member(organization_id)
  AND user_id = (SELECT auth.uid())
);

DROP POLICY IF EXISTS service_role_drive_access_log ON public.drive_access_log;
CREATE POLICY service_role_drive_access_log ON public.drive_access_log
FOR ALL TO service_role USING (true) WITH CHECK (true);
