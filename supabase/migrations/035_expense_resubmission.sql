-- =====================================================================
-- 035: 支出伺いの編集・再提出
-- =====================================================================
-- 一度提出した支出伺いを申請者本人・会計担当・管理者が編集できるようにする。
-- 編集して再提出すると status は承認待ち(pending)に戻り、承認・業務フローの記録はリセットされる。
-- 再提出したことを承認者が分かるよう、最後に再提出した日時と人を記録する（NULL = 再提出なし。承認で外れる）。
-- 決算承認待ち(settlement_review)・決算済み(settled)・削除申請中(delete_requested)は編集できない（Edge で判定）。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/035_expense_resubmission.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する（新 Edge の編集ルートがこの列を更新する）。
-- =====================================================================

ALTER TABLE public.expense_requests ADD COLUMN IF NOT EXISTS resubmitted_at timestamptz;
ALTER TABLE public.expense_requests ADD COLUMN IF NOT EXISTS resubmitted_by_name text;

-- 内容の版番号。編集（再提出）のたびに 1 増え、他の操作（承認・カテゴリ変更・業務フロー更新など）では変わらない。
-- 承認・却下・編集の保存時に「画面で見ていた版」と一致するかを確かめ、見ていない修正内容を承認したり、
-- 他の人の修正を黙って上書きしたりしないようにする（既存の行は 0）。
ALTER TABLE public.expense_requests ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0;
