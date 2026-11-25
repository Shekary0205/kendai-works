-- =====================================================================
-- 055: 予定に終了日 (end_date) を持たせる (複数日にまたがる予定)
-- =====================================================================
--   * events.end_date: 予定の最後の日。単日の予定は NULL のまま (既存の予定は全部 NULL = 変わらない)。
--   * 時刻は「開始日の start_time 〜 終了日の end_time」。単日の予定で end_time <= start_time の
--     ときに翌日終了とみなす扱いは今までどおり。
--   * 終了日は開始日より後、開始日から 90 日以内 (Edge の EVENT_MAX_SPAN_DAYS・画面と同じ)。
--   * 月の表・購読用の .ics は「その期間にかかる予定」を event_date <= 月末 AND
--     (event_date >= 月初 OR end_date >= 月初) で取るので、end_date に索引を付ける。
--   * 新しい年度を始める (start_fiscal_year) ときに新しい年度へ移す予定を、
--     「切り替えた日以降に始まる予定」から「切り替えた日以降まで続く予定」にする
--     (3/30〜4/2 のような年度をまたぐ予定が、新しい年度の表から消えないように)。
--     関数の引数・戻り値・それ以外の中身は 045 と同じ。
-- events は authenticated が SELECT できる (既存の RLS のまま。end_date 列も読める)。書き込みは Edge (service_role) だけ。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/055_events_end_date.sql
-- ⚠️ Edge Function のデプロイより前に適用する (新しい Edge は end_date を読み書きする)。
--    旧 Edge・旧画面は end_date を知らないが、列は NULL 可なので適用後もそのまま動く。
-- 元に戻す (複数日の予定がまだ無いうちだけ):
--   045 の start_fiscal_year を再適用してから ALTER TABLE public.events DROP COLUMN end_date;
-- =====================================================================

ALTER TABLE public.events ADD COLUMN IF NOT EXISTS end_date date;

ALTER TABLE public.events DROP CONSTRAINT IF EXISTS events_end_date_check;
ALTER TABLE public.events ADD CONSTRAINT events_end_date_check
  CHECK (end_date IS NULL OR (end_date > event_date AND end_date <= event_date + 90));

CREATE INDEX IF NOT EXISTS events_org_end_date_idx
  ON public.events (organization_id, end_date) WHERE end_date IS NOT NULL;

-- 新しい年度を始める (045 の定義のうち、予定を移す条件だけ COALESCE(end_date, event_date) に変える)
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

  -- 今日 (日本時間) 以降まで続く予定は新しい年度へ (複数日の予定は終了日で判定する)
  UPDATE public.events e
  SET fiscal_year = nxt
  WHERE e.organization_id = org AND e.fiscal_year = cur
    AND COALESCE(e.end_date, e.event_date) >= (now() AT TIME ZONE 'Asia/Tokyo')::date;

  -- ピン留めの投稿は新しい年度へ
  UPDATE public.board_posts b
  SET fiscal_year = nxt
  WHERE b.organization_id = org AND b.fiscal_year = cur AND b.pinned;

  RETURN nxt;
END;
$$;

REVOKE ALL ON FUNCTION public.start_fiscal_year(text, integer, boolean, boolean, uuid, text) FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.start_fiscal_year(text, integer, boolean, boolean, uuid, text) TO service_role;
