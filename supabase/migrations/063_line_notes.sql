-- LINEグループのノート (LINE のノートと同じように、グループに残しておける投稿。簡単な入力フォームを付けられる)
--
--  - line_notes          : ノート本体。グループ (line_groups) と、その団体に結び付く。
--                          fields は入力欄の配列 [{ id, type: 'date'|'text'|'choice', label, required, options?, multiple? }]
--                          responses_public: false のときは、ほかの人の回答を作成者と管理者だけが見られる
--  - line_note_responses : 回答 (1 人 1 件、送り直すと上書き)。answers は { 入力欄 id: 値 }
--  - line_note_comments  : コメント
--
-- どの表もブラウザからは触らず、Edge Function (service_role) だけが読み書きする (RLS 有効・ポリシー無し・権限取り消し)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --yes --file supabase/migrations/063_line_notes.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.line_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  -- 投稿したグループ。グループの結び付けを外してもノートは残す
  group_id text NOT NULL CHECK (group_id ~ '^C[0-9a-f]{32}$'),
  group_name text NOT NULL DEFAULT '',
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 5000),
  fields jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(fields) = 'array'),
  responses_public boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_line_notes_org_created ON public.line_notes (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_line_notes_group_created ON public.line_notes (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.line_note_responses (
  note_id uuid NOT NULL REFERENCES public.line_notes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  answers jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(answers) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, user_id)
);

CREATE TABLE IF NOT EXISTS public.line_note_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL REFERENCES public.line_notes(id) ON DELETE CASCADE,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_line_note_comments_note ON public.line_note_comments (note_id, created_at);

-- グループに送った記録に、ノートの知らせ (kind = 'note'、ref_key はノート ID) を足す
ALTER TABLE public.line_group_deliveries DROP CONSTRAINT IF EXISTS line_group_deliveries_kind_check;
ALTER TABLE public.line_group_deliveries ADD CONSTRAINT line_group_deliveries_kind_check CHECK (kind IN ('minute', 'attend', 'note'));

ALTER TABLE public.line_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_note_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_note_comments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.line_notes, public.line_note_responses, public.line_note_comments FROM anon, authenticated;

COMMIT;
