-- =====================================================================
-- 045: 年度切り替えをスケジュールとボードにも広げる
-- =====================================================================
-- 044 の続き。events / board_posts にも fiscal_year を足し、団体の「今の年度」で分ける。
--   * 既存の行はすべて、その団体の今の年度にする。
--   * 以後に登録される行は、挿入時のトリガー (044 の set_fiscal_year_on_insert) が今の年度を入れる。
--   * 新しい年度を始めるとき (start_fiscal_year) は、次の 2 つを必ず新しい年度へ移す:
--       - 切り替えた日 (日本時間) 以降の予定。先に登録しておいた 4 月の予定が消えないようにする。
--       - ピン留めされているボードの投稿。常に見せたい投稿が消えないようにする。
-- events / board_posts は authenticated が SELECT できる (既存の RLS のまま。fiscal_year 列も読める)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/045_fiscal_years_events_board.sql
-- ⚠️ 044 が適用済みであること。必ず Edge Function のデプロイより前に適用する
--    (新しい Edge は events を fiscal_year で絞り込む)。
--    旧 Edge・旧画面は fiscal_year を知らないが、列は NULL 可 + トリガーで入るので、適用後もそのまま動く。
-- =====================================================================

ALTER TABLE public.events      ADD COLUMN IF NOT EXISTS fiscal_year integer;
ALTER TABLE public.board_posts ADD COLUMN IF NOT EXISTS fiscal_year integer;

-- 既存の行を、その団体の今の年度にする（まだ入っていない行だけ。再実行しても変わらない）
UPDATE public.events t      SET fiscal_year = public.ensure_fiscal_year(t.organization_id) WHERE t.fiscal_year IS NULL;
UPDATE public.board_posts t SET fiscal_year = public.ensure_fiscal_year(t.organization_id) WHERE t.fiscal_year IS NULL;

DROP TRIGGER IF EXISTS events_set_fiscal_year ON public.events;
CREATE TRIGGER events_set_fiscal_year BEFORE INSERT ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.set_fiscal_year_on_insert();

DROP TRIGGER IF EXISTS board_posts_set_fiscal_year ON public.board_posts;
CREATE TRIGGER board_posts_set_fiscal_year BEFORE INSERT ON public.board_posts
  FOR EACH ROW EXECUTE FUNCTION public.set_fiscal_year_on_insert();

CREATE INDEX IF NOT EXISTS events_org_fiscal_year_idx      ON public.events (organization_id, fiscal_year);
CREATE INDEX IF NOT EXISTS board_posts_org_fiscal_year_idx ON public.board_posts (organization_id, fiscal_year);

-- 新しい年度を始める (044 の定義に、予定とピン留めの投稿の移動を足したもの。引数と戻り値は同じ)。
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

  -- 今日 (日本時間) 以降の予定は新しい年度へ
  UPDATE public.events e
  SET fiscal_year = nxt
  WHERE e.organization_id = org AND e.fiscal_year = cur
    AND e.event_date >= (now() AT TIME ZONE 'Asia/Tokyo')::date;

  -- ピン留めの投稿は新しい年度へ
  UPDATE public.board_posts b
  SET fiscal_year = nxt
  WHERE b.organization_id = org AND b.fiscal_year = cur AND b.pinned;

  RETURN nxt;
END;
$$;

REVOKE ALL ON FUNCTION public.start_fiscal_year(text, integer, boolean, boolean, uuid, text) FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.start_fiscal_year(text, integer, boolean, boolean, uuid, text) TO service_role;
