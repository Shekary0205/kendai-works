-- =====================================================================
-- 034: 会計カテゴリ（ラベル）
-- =====================================================================
-- 支出伺いに団体ごとのカテゴリ（名前＋色）を付けられるようにする。
--   * expense_categories: 団体ごとのカテゴリ定義（管理者・会計が登録/編集/削除）
--   * expense_requests.category_id: 支出伺いに付けたカテゴリ（任意）。
--     カテゴリを削除しても支出伺いは残り、カテゴリなし(NULL)になる。
-- フロントは直接読まない（Edge = service_role 経由のみ）。
-- 031 以降の方針どおり、新テーブルは RLS 有効 + anon/authenticated から全権限を剥奪する。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/034_expense_categories.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する（新 Edge はカテゴリ付き登録・絞り込み・
--    カテゴリ管理で expense_categories / expense_requests.category_id を参照する）。
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.expense_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  name text NOT NULL,
  color text NOT NULL DEFAULT '#3B82F6',
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT expense_categories_name_length CHECK (char_length(name) BETWEEN 1 AND 30),
  CONSTRAINT expense_categories_color_format CHECK (color ~ '^#[0-9A-Fa-f]{6}$')
);

-- 同じ団体内でカテゴリ名は重複不可
CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_categories_org_name
  ON public.expense_categories (organization_id, name);
CREATE INDEX IF NOT EXISTS idx_expense_categories_org
  ON public.expense_categories (organization_id);

ALTER TABLE public.expense_categories ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.expense_categories FROM anon, authenticated, PUBLIC;
DROP POLICY IF EXISTS service_role_all_expense_categories ON public.expense_categories;
CREATE POLICY service_role_all_expense_categories ON public.expense_categories
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 支出伺いにカテゴリ（任意）。カテゴリ削除時は NULL に戻す
ALTER TABLE public.expense_requests
  ADD COLUMN IF NOT EXISTS category_id uuid
    REFERENCES public.expense_categories (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_expense_requests_category_id
  ON public.expense_requests (category_id);
