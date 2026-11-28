-- =====================================================================
-- 061: 支出伺いの番号（団体・年度ごとの連番。重なってもよい）
-- =====================================================================
-- 支出伺いに、予算項目に関係なく団体・年度で共通の番号 request_number を付ける。
--   * 登録時（INSERT）に番号が無ければ、トリガーが「同じ団体・同じ年度の最大の番号 + 1」を入れる
--     （年度は予算項目の年度。予算項目に年度が無い古い行だけ登録日の 4 月始まり）。
--     同時に 2 件登録されても同じ番号にならないよう、団体・年度ごとに排他ロックを取る。
--   * 番号は印刷した支出伺いを提出する単位と合わせるため、あとから会計担当・管理者が直せ、
--     ほかの伺いと同じ番号にもできる（一意制約は付けない）。却下・削除で番号は詰めない。
--   * 既存の行には、団体・年度ごとに登録順（created_at, id）で 1 から付ける（番号が空の行だけ）。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --yes --file supabase/migrations/061_expense_request_number.sql
-- ⚠️ Edge Function のデプロイより前に適用する（新しい Edge は request_number 列を読み書きする）。
--    旧 Edge は列を知らないが、列は NULL 可 + トリガーで入るので、適用後も旧 Edge はそのまま動く。
-- =====================================================================

ALTER TABLE public.expense_requests ADD COLUMN IF NOT EXISTS request_number integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'expense_requests_request_number_range'
      AND conrelid = 'public.expense_requests'::regclass
  ) THEN
    ALTER TABLE public.expense_requests
      ADD CONSTRAINT expense_requests_request_number_range
      CHECK (request_number IS NULL OR request_number BETWEEN 1 AND 99999);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS expense_requests_org_request_number_idx
  ON public.expense_requests (organization_id, request_number);

-- 支出伺いの年度（予算項目の年度。無ければ登録日の年度）
CREATE OR REPLACE FUNCTION public.expense_request_fiscal_year(p_budget_item_id uuid, p_created_at timestamptz)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT b.fiscal_year FROM public.budget_items b WHERE b.id = p_budget_item_id),
    public.fiscal_year_of(COALESCE(p_created_at, now()))
  );
$$;

-- 登録時に番号を付ける
CREATE OR REPLACE FUNCTION public.expense_requests_set_request_number()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  y integer;
  n integer;
BEGIN
  IF NEW.request_number IS NOT NULL THEN
    RETURN NEW;
  END IF;
  y := public.expense_request_fiscal_year(NEW.budget_item_id, NEW.created_at);
  -- 同じ団体・年度の登録を順番に処理する（トランザクションの終わりまで）
  PERFORM pg_advisory_xact_lock(hashtext('expense_request_number:' || NEW.organization_id || ':' || y::text));
  SELECT max(e.request_number) INTO n
  FROM public.expense_requests e
  JOIN public.budget_items b ON b.id = e.budget_item_id
  WHERE e.organization_id = NEW.organization_id
    AND COALESCE(b.fiscal_year, public.fiscal_year_of(e.created_at)) = y;
  NEW.request_number := COALESCE(n, 0) + 1;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS expense_requests_set_request_number ON public.expense_requests;
CREATE TRIGGER expense_requests_set_request_number BEFORE INSERT ON public.expense_requests
  FOR EACH ROW EXECUTE FUNCTION public.expense_requests_set_request_number();

-- 既存の行に番号を付ける（番号が空の行だけ。すでに番号のある行の続きから、登録順に）
WITH yearly AS (
  SELECT e.id,
         e.organization_id,
         public.expense_request_fiscal_year(e.budget_item_id, e.created_at) AS y,
         e.created_at
  FROM public.expense_requests e
),
base AS (
  SELECT yr.organization_id, yr.y, COALESCE(max(e.request_number), 0) AS last_no
  FROM yearly yr
  JOIN public.expense_requests e ON e.id = yr.id
  GROUP BY yr.organization_id, yr.y
),
numbered AS (
  SELECT yr.id,
         b.last_no + row_number() OVER (PARTITION BY yr.organization_id, yr.y ORDER BY yr.created_at, yr.id) AS no
  FROM yearly yr
  JOIN public.expense_requests e ON e.id = yr.id
  JOIN base b ON b.organization_id = yr.organization_id AND b.y = yr.y
  WHERE e.request_number IS NULL
)
UPDATE public.expense_requests e
SET request_number = numbered.no
FROM numbered
WHERE e.id = numbered.id;
