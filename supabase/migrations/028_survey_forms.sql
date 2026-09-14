-- 028_survey_forms.sql
-- 適用済み: 2026-09-14 本番 (survey_forms / survey_form_responses / bucket survey-files を作成)
-- アンケート機能（Google フォーム上位互換）のテーブル。
-- 旧実装は KV (kv_store_04680042 の surveys:{org} / survey_responses:{id} / survey_token:{token}) に
-- 配列を丸ごと read-modify-write しており同時回答で消失するため、行単位のテーブルへ移行する。
--
-- 注意: 本番には無関係の旧 `survey_responses`（イベント感想フォーム）テーブルが存在するため、
-- 名前は survey_forms / survey_form_responses とする。
--
-- 適用: npx supabase db query --linked -f supabase/migrations/028_survey_forms.sql
--       （$$ を含むため必ず -f で渡す。db push は移行履歴不一致のため使わない）

CREATE TABLE IF NOT EXISTS public.survey_forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,                       -- 'org-xxx' 形式（organization_members.organization_id）
  title text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  -- 'native' = アプリ内で作成 / 'google_form' = 外部 Google フォームを登録
  source_type text NOT NULL DEFAULT 'native' CHECK (source_type IN ('native', 'google_form')),
  -- 設問定義（survey_schema.ts の SurveySchema）
  schema jsonb NOT NULL DEFAULT '{"version":2,"sections":[]}'::jsonb,
  -- フォーム設定（survey_schema.ts の SurveySettings）
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- 外部 Google フォーム連携情報（survey_schema.ts の GoogleFormLink）。native は NULL
  google_form jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'closed')),
  closed_at timestamptz,
  published_at timestamptz,
  -- 公開回答リンク ?survey=<token>（旧 public_token と互換）
  public_token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  -- 回答数（トリガで維持）
  response_count integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_survey_forms_org_created ON public.survey_forms (organization_id, created_at DESC);
-- 他団体の閲覧者（settings.result_viewers）検索用
CREATE INDEX IF NOT EXISTS idx_survey_forms_settings_gin ON public.survey_forms USING gin (settings jsonb_path_ops);

CREATE TABLE IF NOT EXISTS public.survey_form_responses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  survey_id uuid NOT NULL REFERENCES public.survey_forms(id) ON DELETE CASCADE,
  organization_id text NOT NULL,                       -- survey_forms.organization_id の非正規化
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,   -- 公開 / Google 経由は NULL
  respondent_name text NOT NULL DEFAULT '',
  respondent_email text,
  respondent_organization_id text,                     -- 回答者の所属団体（接続団体からの回答用）
  respondent_organization_name text,
  channel text NOT NULL DEFAULT 'app' CHECK (channel IN ('app', 'public', 'google_form')),
  -- 重複判定キー（Edge が決める）:
  --   app かつ limit_one_response       → 'user:' || user_id
  --   public + collect_email + limit_one → 'email:' || lower(email)
  --   public + limit_one（メール無し）   → 'device:' || deviceKey
  --   google_form                        → 'gf:' || external_response_id
  --   それ以外                           → 'id:' || id
  dedupe_key text NOT NULL,
  -- 公開回答者の編集用シークレット（回答時に 1 回だけ返す）
  edit_token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  -- Google フォーム側の回答 ID（Forms API の responseId / シートの行キー）
  external_response_id text,
  -- 回答（survey_schema.ts の Answers）
  answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (survey_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_survey_form_responses_survey_submitted ON public.survey_form_responses (survey_id, submitted_at);
CREATE INDEX IF NOT EXISTS idx_survey_form_responses_user ON public.survey_form_responses (user_id, survey_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_survey_form_responses_external ON public.survey_form_responses (survey_id, external_response_id) WHERE external_response_id IS NOT NULL;

-- response_count 維持トリガ
CREATE OR REPLACE FUNCTION public.survey_form_responses_count_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.survey_forms SET response_count = response_count + 1, updated_at = now() WHERE id = NEW.survey_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.survey_forms SET response_count = GREATEST(response_count - 1, 0), updated_at = now() WHERE id = OLD.survey_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_survey_form_responses_count ON public.survey_form_responses;
CREATE TRIGGER trg_survey_form_responses_count
AFTER INSERT OR DELETE ON public.survey_form_responses
FOR EACH ROW EXECUTE FUNCTION public.survey_form_responses_count_sync();

-- RLS（認可は Edge (service_role) に委譲。メンバーには一覧の SELECT のみ許可）
ALTER TABLE public.survey_forms ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_role_all_survey_forms ON public.survey_forms;
CREATE POLICY service_role_all_survey_forms ON public.survey_forms
  FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS survey_forms_member_select ON public.survey_forms;
CREATE POLICY survey_forms_member_select ON public.survey_forms
  FOR SELECT TO authenticated USING (is_org_member(organization_id));

ALTER TABLE public.survey_form_responses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_role_all_survey_form_responses ON public.survey_form_responses;
CREATE POLICY service_role_all_survey_form_responses ON public.survey_form_responses
  FOR ALL TO service_role USING (true) WITH CHECK (true);
-- 回答本文は作成者 / 閲覧者のみ（Edge で判定）。authenticated に SELECT は与えない。

-- ファイル設問・設問画像用バケット（private。読み書きは Edge の service_role のみ）
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('survey-files', 'survey-files', false, 10485760)
ON CONFLICT (id) DO NOTHING;
