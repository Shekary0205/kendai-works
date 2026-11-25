-- =====================================================================
-- 047: 日程調整の締切日・回答してほしいメンバー・再通知
-- =====================================================================
-- * deadline        : 締切の日時 (任意)。過ぎると回答を受け付けない (Edge が判定)。
-- * target_user_ids : 回答してほしい団体メンバー。作成・編集時に新しく選ばれた人へ通知し、
--                     画面ではこの人たちのうち未回答の人を一覧にする。
-- * reminded_at     : 未回答の人へ最後に再通知した日時 (送りすぎを防ぐ)。
-- 回答とメンバーの紐づけは既存の schedule_poll_responses.user_id を使う (列の追加なし)。
-- 1 人のメンバーにつき 1 回答とするため、user_id のある回答に一意の索引を付ける。
--   既に同じメンバーの回答が複数ある場合は、古い方の紐づけだけを外してから索引を作る
--   (回答そのものは消さない。名前つきの回答として残る)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/047_schedule_poll_targets_deadline.sql
-- ⚠️ Edge Function のデプロイより前に適用する (新しい Edge はこれらの列を読む)。
--    列だけ先にあっても旧 Edge は触らないので影響はない。
-- =====================================================================

ALTER TABLE public.schedule_polls
  ADD COLUMN IF NOT EXISTS deadline timestamptz,
  ADD COLUMN IF NOT EXISTS target_user_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS reminded_at timestamptz;

-- 同じメンバーの回答が複数あるときは、いちばん新しいもの以外の紐づけを外す
UPDATE public.schedule_poll_responses r
SET user_id = NULL
WHERE r.user_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.schedule_poll_responses n
    WHERE n.poll_id = r.poll_id
      AND n.user_id = r.user_id
      AND (n.updated_at > r.updated_at OR (n.updated_at = r.updated_at AND n.id > r.id))
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_schedule_responses_poll_user
  ON public.schedule_poll_responses (poll_id, user_id)
  WHERE user_id IS NOT NULL;
