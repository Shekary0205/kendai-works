-- =====================================================================
-- 038: 収入報告の「部門（担当）」を任意にする
-- =====================================================================
-- 部門は団体に登録済みの部門（organization_departments）からプルダウンで選ぶ任意項目になった。
-- 選ばない場合は NULL（空文字は入れない）。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/038_income_reports_department_optional.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する（新 Edge は部門なしを NULL で保存する）。
-- =====================================================================

ALTER TABLE public.income_reports ALTER COLUMN department DROP NOT NULL;
ALTER TABLE public.income_reports DROP CONSTRAINT IF EXISTS income_reports_department_length;
ALTER TABLE public.income_reports ADD CONSTRAINT income_reports_department_length
  CHECK (department IS NULL OR char_length(department) BETWEEN 1 AND 50);
