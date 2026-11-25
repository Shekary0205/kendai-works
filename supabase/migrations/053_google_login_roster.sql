-- Google 認証: ログインしたことのあるメンバーの名簿
--
-- コードの発行記録 (google_login_records) は IP やブラウザの情報を含むため、2週間で自動で消す
-- (Edge Function が発行・一覧のたびに 14日より古い行を削除する)。
-- その代わり、ログインしたことのあるメンバーを 1人1行で残す:
--   氏名、初めてのログイン日時、最後のログイン日時、最後のログイン端末、使ったログイン端末 (最大10件)、回数。
-- IP・ブラウザの情報 (user_agent) は名簿には残さない。
--
-- ブラウザからは読み書きさせない (Edge の service_role 経由のみ)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --file supabase/migrations/053_google_login_roster.sql

CREATE TABLE IF NOT EXISTS public.google_login_roster (
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  user_name text,
  first_login_at timestamp with time zone NOT NULL,
  last_login_at timestamp with time zone NOT NULL,
  last_login_device text,
  login_devices text[] NOT NULL DEFAULT '{}',   -- 使ったログイン端末 (新しい順、最大10件)
  login_count integer NOT NULL DEFAULT 1,
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_google_login_roster_org_last
  ON public.google_login_roster (organization_id, last_login_at DESC);

ALTER TABLE public.google_login_roster ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.google_login_roster FROM anon, authenticated;

-- これまでの発行記録から名簿を作る (2週間より古い記録が消える前に控える)
INSERT INTO public.google_login_roster
  (organization_id, user_id, user_name, first_login_at, last_login_at, last_login_device, login_devices, login_count)
SELECT
  r.organization_id,
  r.user_id,
  (array_agg(r.user_name ORDER BY r.created_at DESC) FILTER (WHERE r.user_name IS NOT NULL))[1],
  min(r.created_at),
  max(r.created_at),
  (array_agg(r.login_device ORDER BY r.created_at DESC) FILTER (WHERE r.login_device IS NOT NULL))[1],
  COALESCE((
    SELECT array_agg(d.login_device ORDER BY d.last_at DESC)
    FROM (
      SELECT x.login_device, max(x.created_at) AS last_at
      FROM public.google_login_records x
      WHERE x.organization_id = r.organization_id AND x.user_id = r.user_id AND x.login_device IS NOT NULL
      GROUP BY x.login_device
      ORDER BY max(x.created_at) DESC
      LIMIT 10
    ) d
  ), '{}'),
  count(*)
FROM public.google_login_records r
GROUP BY r.organization_id, r.user_id
ON CONFLICT (organization_id, user_id) DO NOTHING;
