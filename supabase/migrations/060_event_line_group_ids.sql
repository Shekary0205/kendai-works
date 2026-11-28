-- 予定ごとに、出席ボタンを送る LINE グループを選ぶ
--  - events.line_group_ids: 送る先のグループ ID (line_groups.group_id)。空のときは団体に結び付けたすべてのグループに送る
--    (この列を入れる前に「LINEグループに出席ボタンを送る」をオンにした予定のため)
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --yes --file supabase/migrations/060_event_line_group_ids.sql

ALTER TABLE public.events ADD COLUMN IF NOT EXISTS line_group_ids text[] NOT NULL DEFAULT '{}';
