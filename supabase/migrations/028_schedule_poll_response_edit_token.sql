-- 日程調整の回答に「本人のみ編集・削除できる」ための秘密トークンを追加
-- 回答作成時にサーバーが発行し、回答者の端末(localStorage)にのみ返す。
-- 編集/削除時は edit_token の一致、またはログインユーザー(user_id)の一致を要求する。
ALTER TABLE schedule_poll_responses
  ADD COLUMN IF NOT EXISTS edit_token UUID NOT NULL DEFAULT gen_random_uuid();
