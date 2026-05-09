-- 団体ごとの Drive ファイル / フォルダのピン留め
CREATE TABLE IF NOT EXISTS public.organization_drive_pins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  drive_file_id text NOT NULL,
  name text,
  mime_type text,
  web_view_link text,
  icon_link text,
  pinned_by uuid,
  pinned_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (organization_id, drive_file_id)
);

CREATE INDEX IF NOT EXISTS idx_drive_pins_org
  ON public.organization_drive_pins (organization_id, pinned_at DESC);

ALTER TABLE public.organization_drive_pins ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS drive_pins_select ON public.organization_drive_pins;
CREATE POLICY drive_pins_select ON public.organization_drive_pins
FOR SELECT USING (is_org_member(organization_id));

DROP POLICY IF EXISTS service_role_drive_pins ON public.organization_drive_pins;
CREATE POLICY service_role_drive_pins ON public.organization_drive_pins
FOR ALL TO service_role USING (true) WITH CHECK (true);
