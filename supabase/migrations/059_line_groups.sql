-- グループLINE: 公式アカウントを入れたグループを団体に結び付ける
--
--  - line_groups           : 結び付けたグループ (グループ ID は LINE の C で始まる ID)。1 グループは 1 団体。
--  - line_group_codes      : 結び付けのための確認コード (8 桁、10 分で失効、団体ごとに 1 件)。管理者だけが出せる。
--  - line_group_deliveries : グループに送った記録 (同じ議事録・同じ予定の出席ボタンを同じグループに二度送らない。送信数はグループの人数分)。
--  - events.line_group_attend : 予定が始まったときに、団体のLINEグループへ出席ボタンを送るか (予定ごとに選ぶ、初期はオフ)。
--
-- どの表もブラウザからは触らず、Edge Function (service_role) だけが読み書きする (RLS 有効・ポリシー無し・権限取り消し)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --yes --file supabase/migrations/059_line_groups.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.line_groups (
  group_id text PRIMARY KEY CHECK (group_id ~ '^C[0-9a-f]{32}$'),
  organization_id text NOT NULL,
  group_name text NOT NULL DEFAULT '',
  -- false: 公式アカウントがグループから外された (送らない)
  active boolean NOT NULL DEFAULT true,
  linked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_line_groups_org ON public.line_groups (organization_id);

CREATE TABLE IF NOT EXISTS public.line_group_codes (
  organization_id text PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code ~ '^[0-9]{8}$'),
  created_by uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.line_group_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- minute: 議事録 (ref_key は議事録 ID) / attend: 出席ボタン (ref_key は「予定 ID|日付|開始時刻」)
  kind text NOT NULL CHECK (kind IN ('minute', 'attend')),
  ref_key text NOT NULL,
  group_id text NOT NULL,
  organization_id text,
  -- 送ったときのグループの人数 (送信数として数えられた数の目安)
  member_count integer NOT NULL DEFAULT 0,
  sent_by uuid,
  sent_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, ref_key, group_id)
);
CREATE INDEX IF NOT EXISTS idx_line_group_deliveries_org_sent ON public.line_group_deliveries (organization_id, sent_at);

ALTER TABLE public.events ADD COLUMN IF NOT EXISTS line_group_attend boolean NOT NULL DEFAULT false;

ALTER TABLE public.line_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_group_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_group_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.line_groups, public.line_group_codes, public.line_group_deliveries FROM anon, authenticated;

COMMIT;
