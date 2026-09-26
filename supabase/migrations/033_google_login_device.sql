-- Google 認証: 「はい」の前に本人が回答する「ログイン端末」を記録に残す
--   login_device        表示用の文字列 (例: "PC / Windows / Chrome", "スマホ / iPhone / iPhone 11")
--   login_device_detail 回答の内訳 {type, os, browser?, browserOther?, model?}
-- 032 より前の記録 (この列が無かった期間) は NULL のまま (画面では「未回答」)。
--
-- 適用方法:
--   npx supabase db query --linked --file supabase/migrations/033_google_login_device.sql

ALTER TABLE public.google_login_records
  ADD COLUMN IF NOT EXISTS login_device text,
  ADD COLUMN IF NOT EXISTS login_device_detail jsonb;
