-- =====================================================================
-- 037: 協賛金の領収書（収入報告の協賛金明細から発行する）
-- =====================================================================
-- 入金確認済みの収入報告の「協賛金」明細 1 行につき 1 枚、領収書番号を自動で採番して記録する。
-- PDF はブラウザで生成する（藤龍祭_協賛金領収書テンプレート.docx と同じ体裁）。DB には番号と記載内容の控えだけを持つ。
--   * income_receipts: 発行した領収書の控え（宛名・敬称・金額・受領日・受領方法・発行日は発行時点の値を保存し、
--     あとで収入報告を編集しても領収書の記載は変わらない）。取り消しは voided_at を入れ、番号は再利用しない。
--     明細とは income_id + item_id（収入明細の items[].id）で結びつける。取り消していない領収書は明細ごとに 1 枚まで。
--   * income_receipt_settings: 団体・年度ごとの「次に発行する番号」の下限。実際の番号は
--     max(next_seq, その年度の発行済み最大番号 + 1)。番号の表記は「年度-3桁」（例: 2026-021）。
--   * income_reports.items の各明細に安定した id を振る（既存行の補完。以後は Edge が登録・編集時に付ける）。
-- フロントは直接読まない（Edge = service_role 経由のみ）。新テーブルは RLS 有効 + anon/authenticated から全権限を剥奪する。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/037_income_receipts.sql
-- ⚠️ 必ず Edge Function のデプロイより前に適用する。デプロイ後にもう一度流すと、その間に旧 Edge が
--    登録した明細にも id が補完される（何度流しても結果は同じ）。
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.income_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  -- 収入報告を削除しても番号の控えは残す（発行済みの領収書がある収入報告の削除は Edge が止める）
  income_id uuid REFERENCES public.income_reports (id) ON DELETE SET NULL,
  item_id text NOT NULL,
  fiscal_year integer NOT NULL,
  seq integer NOT NULL,
  receipt_number text NOT NULL,
  recipient text NOT NULL,
  honorific text NOT NULL DEFAULT '御中',
  amount bigint NOT NULL,
  received_date date NOT NULL,
  method text NOT NULL,
  issued_date date NOT NULL,
  issued_by uuid,
  issued_by_name text,
  voided_at timestamptz,
  voided_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT income_receipts_honorific_check CHECK (honorific IN ('御中', '様')),
  CONSTRAINT income_receipts_seq_positive CHECK (seq > 0),
  CONSTRAINT income_receipts_amount_positive CHECK (amount > 0),
  CONSTRAINT income_receipts_recipient_length CHECK (char_length(recipient) BETWEEN 1 AND 60)
);

-- 番号は団体・年度内で重複不可。取り消していない領収書は明細ごとに 1 枚まで
CREATE UNIQUE INDEX IF NOT EXISTS uq_income_receipts_number
  ON public.income_receipts (organization_id, fiscal_year, seq);
CREATE UNIQUE INDEX IF NOT EXISTS uq_income_receipts_active_item
  ON public.income_receipts (income_id, item_id) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_income_receipts_org
  ON public.income_receipts (organization_id, created_at);

ALTER TABLE public.income_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.income_receipts FROM anon, authenticated, PUBLIC;
DROP POLICY IF EXISTS service_role_all_income_receipts ON public.income_receipts;
CREATE POLICY service_role_all_income_receipts ON public.income_receipts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.income_receipt_settings (
  organization_id text NOT NULL,
  fiscal_year integer NOT NULL,
  next_seq integer NOT NULL DEFAULT 1,
  updated_by_name text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, fiscal_year),
  CONSTRAINT income_receipt_settings_next_seq_range CHECK (next_seq BETWEEN 1 AND 999999)
);

ALTER TABLE public.income_receipt_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.income_receipt_settings FROM anon, authenticated, PUBLIC;
DROP POLICY IF EXISTS service_role_all_income_receipt_settings ON public.income_receipt_settings;
CREATE POLICY service_role_all_income_receipt_settings ON public.income_receipt_settings
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 既存の収入明細に id を補完する（id の無い要素にだけ付ける）
UPDATE public.income_reports r
SET items = (
  SELECT jsonb_agg(
    CASE WHEN e ? 'id' THEN e ELSE e || jsonb_build_object('id', gen_random_uuid()::text) END
    ORDER BY ord
  )
  FROM jsonb_array_elements(r.items) WITH ORDINALITY AS t(e, ord)
)
WHERE jsonb_array_length(r.items) > 0
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.items) e WHERE NOT (e ? 'id'));

-- 藤龍祭実行委員会（org-002）は 2026 年度の協賛金領収書を手作業で 2026-020 まで発行済み。
-- アプリからは 2026-021 から発行する（会計設定からいつでも変更できる）
INSERT INTO public.income_receipt_settings (organization_id, fiscal_year, next_seq, updated_by_name)
VALUES ('org-002', 2026, 21, '初期設定（手作業で 2026-020 まで発行済み）')
ON CONFLICT (organization_id, fiscal_year) DO NOTHING;
