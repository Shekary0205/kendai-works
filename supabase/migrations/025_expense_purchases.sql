-- 途中決算（買い出しの複数回記録）。
-- 1回の買い出しごとに「使った金額」と領収書を記録し、支出伺いの残金
-- （予定額 − 買い出し合計）を把握できるようにする。
-- 領収書は expense_receipts.purchase_id で各買い出し回に紐付ける（NULL は従来どおり支出伺い直下）。

CREATE TABLE IF NOT EXISTS expense_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id uuid NOT NULL,
  organization_id text NOT NULL,
  amount numeric NOT NULL DEFAULT 0,
  note text,
  created_by uuid,
  created_by_name text,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_expense_purchases_expense_id ON expense_purchases(expense_id);

ALTER TABLE expense_purchases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_role_all_expense_purchases ON expense_purchases;
CREATE POLICY service_role_all_expense_purchases ON expense_purchases
  FOR ALL TO service_role USING (true) WITH CHECK (true);

ALTER TABLE expense_receipts ADD COLUMN IF NOT EXISTS purchase_id uuid;
