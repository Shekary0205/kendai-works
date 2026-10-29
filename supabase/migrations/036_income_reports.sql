-- =====================================================================
-- 036: 収入報告（会計記入様式２（収入）をアプリに取り込む）
-- =====================================================================
-- 協賛金・企画売上などの収入を「収入報告書」1 枚単位で登録する。
--   * 1 行 = 収入報告書 1 件（部門（担当）・記入日・記入者・入金確認者・添付書類・特記事項）
--   * items = 収入明細の配列（jsonb）。1 要素 = 明細 1 行:
--       { date: 'YYYY-MM-DD',                               入金日
--         category: 'sales' | 'sponsorship' | 'other',      区分（企画売上 / 協賛金 / その他収入）
--         source: text,                                     内容・入金元（企画名／企業・団体名）
--         method: 'cash' | 'transfer' | 'other',            入金方法（現金 / 振込 / その他）
--         amount: integer,                                  金額（円）
--         note: text }                                      備考
--   * status: pending = 入金確認待ち / confirmed = 入金確認済み（入金確認者 = confirmed_by_name）
--   * revision: 内容の版番号。編集のたびに +1（確認・確認取り消しでは不変）。
--     入金確認と編集の保存は「画面で見ていた版」を条件に更新し、見ていない内容を確認したり
--     他の人の編集を黙って上書きしたりしないようにする（expense_requests.revision と同じ考え方）。
-- フロントは直接読まない（Edge = service_role 経由のみ）。
-- 031 以降の方針どおり、新テーブルは RLS 有効 + anon/authenticated から全権限を剥奪する。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/036_income_reports.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する（新 Edge の収入ルートがこのテーブルを参照する）。
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.income_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  department text NOT NULL,
  report_date date NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_amount bigint NOT NULL DEFAULT 0,
  attachments text[] NOT NULL DEFAULT '{}',
  attachment_other text,
  remarks text,
  status text NOT NULL DEFAULT 'pending',
  confirmed_by uuid,
  confirmed_by_name text,
  confirmed_at timestamptz,
  revision integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL,
  created_by_name text,
  updated_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT income_reports_status_check CHECK (status IN ('pending', 'confirmed')),
  CONSTRAINT income_reports_items_is_array CHECK (jsonb_typeof(items) = 'array'),
  CONSTRAINT income_reports_total_nonnegative CHECK (total_amount >= 0),
  CONSTRAINT income_reports_department_length CHECK (char_length(department) BETWEEN 1 AND 50)
);

CREATE INDEX IF NOT EXISTS idx_income_reports_org_date
  ON public.income_reports (organization_id, report_date DESC, created_at DESC);

ALTER TABLE public.income_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.income_reports FROM anon, authenticated, PUBLIC;
DROP POLICY IF EXISTS service_role_all_income_reports ON public.income_reports;
CREATE POLICY service_role_all_income_reports ON public.income_reports
  FOR ALL TO service_role USING (true) WITH CHECK (true);
