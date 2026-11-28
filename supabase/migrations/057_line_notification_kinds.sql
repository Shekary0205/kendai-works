-- LINE 連携の第 2 段階: 届く人が少ないお知らせを LINE でも送る
--
--  - line_links に、送る種類の設定を 3 つ足す (どれも既定はオン)
--      approvals_enabled     : 支出伺いの承認依頼 (承認する人へ) と、承認・却下・決算の結果 (申請した人へ)
--      join_requests_enabled : 団体への参加の申請が届いたこと (管理者へ)
--      tasks_enabled         : 担当している案件のタスクの期限が明日であること (前日 20 時ごろ)
--  - line_deliveries の kind に 'notify' (アプリ内通知と同時に送ったもの) と 'task_due' (タスクの期限) を足す
--
-- 反映の順番: この SQL を先に適用してから Edge Function を新しい版にする
--   (新しい Edge は上の列を読む。列だけ先にあっても今の Edge は触らないので影響はない)
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/057_line_notification_kinds.sql

BEGIN;

ALTER TABLE public.line_links
  ADD COLUMN IF NOT EXISTS approvals_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS join_requests_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS tasks_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE public.line_deliveries DROP CONSTRAINT IF EXISTS line_deliveries_kind_check;
ALTER TABLE public.line_deliveries ADD CONSTRAINT line_deliveries_kind_check
  CHECK (kind IN ('remind_day', 'remind_hour', 'minute', 'notify', 'task_due'));

COMMIT;
