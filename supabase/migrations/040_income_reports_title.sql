-- =====================================================================
-- 040: 収入報告に「タイトル」を追加する（部門（担当）の代わり）
-- =====================================================================
-- 収入報告は部門ではなく、登録者が入力するタイトル（例: 協賛金（10月分））で見分けるようになった。
-- タイトルは Edge が必須として検証する（1〜100 文字）。department 列は使わなくなったが、
-- 既存の値を残すため列は消さない。
--
-- 既存の収入報告は、部門があればそれを、無ければ「収入報告」をタイトルにする。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/040_income_reports_title.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する（新 Edge は title 列に書き込む）。
-- =====================================================================

ALTER TABLE public.income_reports ADD COLUMN IF NOT EXISTS title text;

UPDATE public.income_reports
   SET title = COALESCE(NULLIF(btrim(department), ''), '収入報告')
 WHERE title IS NULL;

ALTER TABLE public.income_reports DROP CONSTRAINT IF EXISTS income_reports_title_length;
ALTER TABLE public.income_reports ADD CONSTRAINT income_reports_title_length
  CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 100);
