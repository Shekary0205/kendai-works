-- LINE 連携 (LINE 公式アカウントの Messaging API で、本人の LINE にお知らせを送る)
--
--  - line_links        : アプリのユーザーと LINE のユーザー ID の対応 (1 人 1 件)。送る種類の設定も持つ。
--  - line_link_codes   : 連携のための確認コード (10 分で失効、1 人 1 件)。
--  - line_deliveries   : 送ったお知らせの記録。同じ予定・同じ議事録を同じ人へ二重に送らないため。
--  - line_cron_keys    : 定期実行 (pg_cron) から Edge Function を呼ぶときの合言葉。ここで生成するので人手は要らない。
--
-- どの表もブラウザからは触らず、Edge Function (service_role) だけが読み書きする (RLS 有効・ポリシー無し・権限取り消し)。
--
-- 定期実行: 10 分ごとに Edge Function の /line/cron を呼び、予定のリマインドを送る。
--   pg_cron と pg_net の拡張を使う (Supabase の全プランで使える)。
--   LINE の Secret (LINE_CHANNEL_ACCESS_TOKEN / LINE_CHANNEL_SECRET) が未登録の間は、Edge 側が何もせずに返す。
--
-- 反映の順番: 先に Edge Function を新しい版にする (古い版には /line/cron が無く、10 分ごとに 404 が記録されるだけで害は無い)。
--
-- 止めるとき: SELECT cron.unschedule('line-reminders');
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --file supabase/migrations/056_line_notifications.sql

BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS public.line_links (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  line_user_id text NOT NULL UNIQUE CHECK (line_user_id ~ '^U[0-9a-f]{32}$'),
  -- false: LINE で公式アカウントをブロックした (送らない。友だちに戻すと true に戻る)
  active boolean NOT NULL DEFAULT true,
  remind_day_before boolean NOT NULL DEFAULT true,
  remind_hour_before boolean NOT NULL DEFAULT false,
  minutes_enabled boolean NOT NULL DEFAULT true,
  linked_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.line_link_codes (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE CHECK (code ~ '^[0-9]{6}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.line_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- remind_day / remind_hour / minute
  kind text NOT NULL CHECK (kind IN ('remind_day', 'remind_hour', 'minute')),
  -- リマインドは「予定 ID|日付|開始時刻」(日時を変えたら新しい予定として送り直す)、議事録は議事録 ID
  ref_key text NOT NULL,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  organization_id text,
  sent_by uuid,
  sent_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, ref_key, user_id)
);
CREATE INDEX IF NOT EXISTS idx_line_deliveries_org_sent ON public.line_deliveries (organization_id, sent_at);

CREATE TABLE IF NOT EXISTS public.line_cron_keys (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  key text NOT NULL
);
INSERT INTO public.line_cron_keys (id, key)
VALUES (1, encode(extensions.gen_random_bytes(32), 'hex'))
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.line_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_link_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.line_cron_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.line_links, public.line_link_codes, public.line_deliveries, public.line_cron_keys FROM anon, authenticated;

-- 10 分ごとに予定のリマインドを確認する (同じ名前の登録があれば置き換わる)
SELECT cron.schedule(
  'line-reminders',
  '*/10 * * * *',
  $cron$
  SELECT net.http_post(
    url := 'https://kbqsdmladecqxgejlriq.supabase.co/functions/v1/make-server-04680042/line/cron',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-key', (SELECT key FROM public.line_cron_keys WHERE id = 1)),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);

COMMIT;
