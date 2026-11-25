-- Web Push の購読を「ユーザー × 団体 × 端末 (endpoint)」で 1 行にする
--
-- これまでは一意キーが (user_id, organization_id) だったため、同じ人が PC とスマホなど
-- 2 台目の端末で通知を ON にすると、1 台目の行が上書きされて 1 台目に通知が届かなくなっていた。
-- 一意キーを (user_id, organization_id, endpoint) に変え、端末ごとに行を持てるようにする。
-- 送信側 (Edge Function) は endpoint ごとに 1 回だけ送るので、同じ端末に同じ通知が重なって届くことはない。
--
-- 既存の行は (user_id, organization_id) で一意なので、新しい一意キーにもそのまま収まる (行は変えない)。
--
-- あわせて、使われていない「ログイン中なら誰でも読み書きできる」ポリシーを外し、権限も取り消す
-- (今も authenticated に GRANT が無いので実害は無いが、endpoint と鍵を守るため。ブラウザからは触らず、Edge の service_role のみ)。
--
-- 反映の順番: 先に Edge Function を新しい版にする (新しい版は、このキーが無い間は旧キーで保存する)。
-- その後でこのファイルを当てる。逆にすると、古い版の Edge が旧キーで保存しようとして通知の ON が失敗する。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --file supabase/migrations/054_push_subscriptions_per_device.sql

BEGIN;

ALTER TABLE public.push_subscriptions
  ADD CONSTRAINT push_subscriptions_user_org_endpoint_key UNIQUE (user_id, organization_id, endpoint);

ALTER TABLE public.push_subscriptions
  DROP CONSTRAINT IF EXISTS push_subscriptions_user_id_organization_id_key;

-- 送信時の 404/410 で endpoint ごとに消すための索引
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint ON public.push_subscriptions (endpoint);

DROP POLICY IF EXISTS "authenticated_select" ON public.push_subscriptions;
DROP POLICY IF EXISTS "authenticated_insert" ON public.push_subscriptions;
DROP POLICY IF EXISTS "authenticated_delete" ON public.push_subscriptions;
REVOKE ALL ON TABLE public.push_subscriptions FROM anon, authenticated;

COMMIT;
