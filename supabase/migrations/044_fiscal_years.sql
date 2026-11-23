-- =====================================================================
-- 044: 年度切り替え（会計・案件・議事録を年度ごとに分ける）
-- =====================================================================
-- 団体ごとに「今の年度」を持ち、管理者が「新しい年度を始める」を押したときだけ次の年度へ進む
-- （4 月 1 日になっても自動では進まない）。
--   * organization_fiscal_years: 団体が始めた年度の一覧。いちばん大きい fiscal_year が今の年度。
--   * budget_items / income_reports / projects / meeting_minutes に fiscal_year を足す。
--     支出伺い (expense_requests) は予算項目にぶら下がるので列は足さない（予算項目の年度 = 支出伺いの年度）。
--   * 既存の行はすべて、適用時点の年度（4 月始まり・日本時間。2026-11 なら 2026）にする。
--   * 以後に登録される行は、挿入時のトリガーがその団体の今の年度を入れる（Edge の各登録処理は変えなくてよい）。
-- フロントは organization_fiscal_years を直接読まない（Edge = service_role 経由のみ）。
-- meeting_minutes は authenticated が SELECT できる（既存の RLS のまま。fiscal_year 列も読める）。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/044_fiscal_years.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する（新しい Edge は fiscal_year 列で絞り込む）。
--    旧 Edge は fiscal_year を知らないが、列は NULL 可 + トリガーで入るので、適用後も旧 Edge はそのまま動く。
-- =====================================================================

-- 4 月始まりの年度（日本時間）
CREATE OR REPLACE FUNCTION public.fiscal_year_of(ts timestamptz)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT (EXTRACT(YEAR FROM (ts AT TIME ZONE 'Asia/Tokyo'))::integer
          - CASE WHEN EXTRACT(MONTH FROM (ts AT TIME ZONE 'Asia/Tokyo')) < 4 THEN 1 ELSE 0 END);
$$;

CREATE TABLE IF NOT EXISTS public.organization_fiscal_years (
  organization_id text NOT NULL,
  fiscal_year integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  started_by uuid,
  started_by_name text,
  PRIMARY KEY (organization_id, fiscal_year),
  CONSTRAINT organization_fiscal_years_year_range CHECK (fiscal_year BETWEEN 2000 AND 2200)
);

ALTER TABLE public.organization_fiscal_years ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_fiscal_years FROM anon, authenticated, PUBLIC;
DROP POLICY IF EXISTS service_role_all_organization_fiscal_years ON public.organization_fiscal_years;
CREATE POLICY service_role_all_organization_fiscal_years ON public.organization_fiscal_years
  TO service_role USING (true) WITH CHECK (true);
GRANT ALL ON TABLE public.organization_fiscal_years TO service_role;

-- 団体の今の年度を返す。まだ 1 つも無い団体（この移行より後に作られた団体）は、その時点の年度で作る。
CREATE OR REPLACE FUNCTION public.ensure_fiscal_year(org text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  y integer;
BEGIN
  SELECT max(fiscal_year) INTO y FROM public.organization_fiscal_years WHERE organization_id = org;
  IF y IS NULL THEN
    y := public.fiscal_year_of(now());
    INSERT INTO public.organization_fiscal_years (organization_id, fiscal_year)
    VALUES (org, y)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN y;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_fiscal_year(text) FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.ensure_fiscal_year(text) TO service_role;

-- 列の追加
ALTER TABLE public.budget_items    ADD COLUMN IF NOT EXISTS fiscal_year integer;
ALTER TABLE public.income_reports  ADD COLUMN IF NOT EXISTS fiscal_year integer;
ALTER TABLE public.projects        ADD COLUMN IF NOT EXISTS fiscal_year integer;
ALTER TABLE public.meeting_minutes ADD COLUMN IF NOT EXISTS fiscal_year integer;

-- 既存の団体に、今の年度を 1 つ作る（すでにあれば何もしない）
INSERT INTO public.organization_fiscal_years (organization_id, fiscal_year)
SELECT o.id::text, public.fiscal_year_of(now())
FROM public.organizations o
WHERE NOT EXISTS (
  SELECT 1 FROM public.organization_fiscal_years f WHERE f.organization_id = o.id::text
);

-- 既存の行を、その団体の今の年度にする（まだ入っていない行だけ。再実行しても変わらない）
UPDATE public.budget_items t SET fiscal_year = public.ensure_fiscal_year(t.organization_id) WHERE t.fiscal_year IS NULL;
UPDATE public.income_reports t SET fiscal_year = public.ensure_fiscal_year(t.organization_id) WHERE t.fiscal_year IS NULL;
UPDATE public.projects t SET fiscal_year = public.ensure_fiscal_year(t.organization_id) WHERE t.fiscal_year IS NULL;
UPDATE public.meeting_minutes t SET fiscal_year = public.ensure_fiscal_year(t.organization_id) WHERE t.fiscal_year IS NULL;

-- 登録時に、その団体の今の年度を入れる
CREATE OR REPLACE FUNCTION public.set_fiscal_year_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.fiscal_year IS NULL THEN
    NEW.fiscal_year := public.ensure_fiscal_year(NEW.organization_id);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.set_fiscal_year_on_insert() FROM anon, authenticated, PUBLIC;

DROP TRIGGER IF EXISTS budget_items_set_fiscal_year ON public.budget_items;
CREATE TRIGGER budget_items_set_fiscal_year BEFORE INSERT ON public.budget_items
  FOR EACH ROW EXECUTE FUNCTION public.set_fiscal_year_on_insert();

DROP TRIGGER IF EXISTS income_reports_set_fiscal_year ON public.income_reports;
CREATE TRIGGER income_reports_set_fiscal_year BEFORE INSERT ON public.income_reports
  FOR EACH ROW EXECUTE FUNCTION public.set_fiscal_year_on_insert();

DROP TRIGGER IF EXISTS projects_set_fiscal_year ON public.projects;
CREATE TRIGGER projects_set_fiscal_year BEFORE INSERT ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.set_fiscal_year_on_insert();

DROP TRIGGER IF EXISTS meeting_minutes_set_fiscal_year ON public.meeting_minutes;
CREATE TRIGGER meeting_minutes_set_fiscal_year BEFORE INSERT ON public.meeting_minutes
  FOR EACH ROW EXECUTE FUNCTION public.set_fiscal_year_on_insert();

CREATE INDEX IF NOT EXISTS budget_items_org_fiscal_year_idx    ON public.budget_items (organization_id, fiscal_year);
CREATE INDEX IF NOT EXISTS income_reports_org_fiscal_year_idx  ON public.income_reports (organization_id, fiscal_year);
CREATE INDEX IF NOT EXISTS projects_org_fiscal_year_idx        ON public.projects (organization_id, fiscal_year);
CREATE INDEX IF NOT EXISTS meeting_minutes_org_fiscal_year_idx ON public.meeting_minutes (organization_id, fiscal_year);

-- 新しい年度を始める（1 回の呼び出しの中ですべて行う。途中で失敗したら何も変わらない）。
--   expected_year: 画面が見ていた今の年度。ずれていたら（二重押し・ほかの管理者が先に始めた）何もしない。
--   carry_budget_items: 承認済みの予算項目を、同じ名前・説明・金額で新しい年度に作る。
--   carry_projects: 完了していない案件を新しい年度へ移す。
-- 戻り値は新しい年度。呼び出せるのは service_role (Edge) だけ。権限の確認は Edge が行う。
CREATE OR REPLACE FUNCTION public.start_fiscal_year(
  org text,
  expected_year integer,
  carry_budget_items boolean,
  carry_projects boolean,
  by_user uuid,
  by_name text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  cur integer;
  nxt integer;
BEGIN
  -- 同じ団体の切り替えが同時に走らないようにする
  PERFORM pg_advisory_xact_lock(hashtext('fiscal_year:' || org));

  cur := public.ensure_fiscal_year(org);
  IF cur IS DISTINCT FROM expected_year THEN
    RAISE EXCEPTION 'fiscal_year_changed' USING ERRCODE = 'P0001';
  END IF;
  nxt := cur + 1;
  -- 暦の上の年度より 2 つ以上先へは進めない（押し間違いで何年も先へ進むのを防ぐ）
  IF nxt > public.fiscal_year_of(now()) + 1 THEN
    RAISE EXCEPTION 'fiscal_year_too_far' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.organization_fiscal_years (organization_id, fiscal_year, started_by, started_by_name)
  VALUES (org, nxt, by_user, by_name);

  IF carry_budget_items THEN
    INSERT INTO public.budget_items (
      organization_id, name, description, budget_amount, status,
      created_by, created_by_name, approved_by, approved_by_name, approved_at, fiscal_year
    )
    SELECT b.organization_id, b.name, b.description, b.budget_amount, 'approved',
           b.created_by, b.created_by_name, b.approved_by, b.approved_by_name, b.approved_at, nxt
    FROM public.budget_items b
    WHERE b.organization_id = org AND b.fiscal_year = cur AND b.status = 'approved'
    ORDER BY b.created_at;
  END IF;

  IF carry_projects THEN
    UPDATE public.projects p
    SET fiscal_year = nxt
    WHERE p.organization_id = org AND p.fiscal_year = cur AND p.status IS DISTINCT FROM 'completed';
  END IF;

  RETURN nxt;
END;
$$;

REVOKE ALL ON FUNCTION public.start_fiscal_year(text, integer, boolean, boolean, uuid, text) FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.start_fiscal_year(text, integer, boolean, boolean, uuid, text) TO service_role;
