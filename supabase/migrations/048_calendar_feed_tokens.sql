-- =====================================================================
-- 048: カレンダーの購読用URL
-- =====================================================================
-- スケジュールの予定を、端末のカレンダー (iPhone・Googleカレンダー・Outlook など) で「購読」するための、
-- 人ごとの秘密の鍵を持つ。カレンダーのアプリはログインできないので、URL に入れた鍵で本人を見分ける。
--   * 1人1行。鍵を作り直すと古い URL は使えなくなる。購読をやめると行ごと消す。
--   * 中身は配信のたびに作る。本人が今も入っている団体の予定だけを、アプリと同じ見え方の決まり
--     (限定公開は参加者と作成者だけ) で出す。団体を抜ければ、その団体の予定は次の更新で消える。
--   * only_participating = true なら、本人が参加者に入っている予定 (と本人が作った予定) だけを出す。
--   * フロントはこの表を直接読まない (Edge = service_role 経由のみ)。anon / authenticated には何も付けない。
--   * アカウントを消すと一緒に消える (auth.users への外部キー)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/048_calendar_feed_tokens.sql
-- ⚠️ Edge Function のデプロイより前に適用する。表だけ先にあっても旧 Edge は触らないので影響はない。
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.calendar_feed_tokens (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  token text NOT NULL,
  only_participating boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_fetched_at timestamptz,
  -- 推測できない長さの英数字だけを受け付ける (Edge で 32 バイトの乱数から作る)
  CONSTRAINT calendar_feed_tokens_token_format CHECK (token ~ '^[A-Za-z0-9_-]{40,64}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS calendar_feed_tokens_token_key ON public.calendar_feed_tokens (token);

ALTER TABLE public.calendar_feed_tokens ENABLE ROW LEVEL SECURITY;

-- ポリシーは作らない = service_role 以外は読めない
REVOKE ALL ON public.calendar_feed_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.calendar_feed_tokens TO service_role;
