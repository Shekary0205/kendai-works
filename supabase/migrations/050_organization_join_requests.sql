-- =====================================================================
-- 050: 参加の承認 (団体ごとに承認制を選べる)
-- =====================================================================
-- 既定はいまどおり「招待コード・招待リンクで即参加」。管理者が承認制をオンにした団体だけ、
-- 招待で参加しようとした人は organization_join_requests に「承認待ち」として入り、
-- 管理者が承認したときに初めて organization_members に入る。
--
--   * organization_join_settings  … 団体ごとの設定 (行が無い = 承認制オフ)
--   * organization_join_requests  … 承認待ちの申請 (承認・見送りをしたら行を消す。1 団体 1 人 1 行)
--
-- フロントはこの表を直接読まない (Edge = service_role 経由のみ)。anon / authenticated には何も付けない。
-- 団体削除 (purgeOrganizationData) とアカウント削除で消す。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/050_organization_join_requests.sql
-- ⚠️ Edge Function のデプロイより前に適用する (新しい Edge は参加のたびに設定の表を読み、団体削除でも消すため)。
--    表だけ先にあっても旧 Edge は触らないので影響はない。
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.organization_join_settings (
  organization_id text PRIMARY KEY,
  approval_required boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);

CREATE TABLE IF NOT EXISTS public.organization_join_requests (
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  organization_name text,
  user_name text,
  user_email text,
  invited_by uuid,
  -- どこから申請したか: code (招待コード) / link (招待リンク) / signup (新規登録と同時)
  via text NOT NULL DEFAULT 'code' CHECK (via IN ('code', 'link', 'signup')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE INDEX IF NOT EXISTS organization_join_requests_user_idx
  ON public.organization_join_requests (user_id);

ALTER TABLE public.organization_join_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_join_requests ENABLE ROW LEVEL SECURITY;

-- 042 で既定の権限は外してあるが、念のため明示する (ポリシーは作らない = service_role 以外は読めない)
REVOKE ALL ON public.organization_join_settings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.organization_join_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.organization_join_settings TO service_role;
GRANT ALL ON public.organization_join_requests TO service_role;
