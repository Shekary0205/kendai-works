-- パフォーマンス最適化
-- 1) public_user_profiles ビューに living_situation を追加し、
--    Edge の listUsers / getUserById（N+1）を public_user_profiles の一括取得に置換できるようにする。
--    （列は末尾追加のみ。CREATE OR REPLACE VIEW の制約に準拠）
CREATE OR REPLACE VIEW public.public_user_profiles AS
SELECT id,
  COALESCE(email, ''::character varying) AS email,
  COALESCE(raw_user_meta_data ->> 'name', ''::text) AS name,
  COALESCE(raw_user_meta_data ->> 'profile_image_url', raw_user_meta_data ->> 'profileImageUrl', ''::text) AS profile_image_url,
  COALESCE(raw_user_meta_data ->> 'faculty', ''::text) AS faculty,
  COALESCE(raw_user_meta_data ->> 'department', ''::text) AS department,
  COALESCE(raw_user_meta_data ->> 'course', ''::text) AS course,
  COALESCE(raw_user_meta_data ->> 'grade', ''::text) AS grade,
  COALESCE((raw_user_meta_data ->> 'busynessLevel')::integer, 3) AS busyness_level,
  COALESCE(raw_user_meta_data ->> 'livingSituation', ''::text) AS living_situation
FROM auth.users u;

-- 2) 未読通知クエリ（user/organization 単位）の部分インデックス
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON public.notifications (user_id) WHERE is_read = false;
CREATE INDEX IF NOT EXISTS idx_notifications_org_unread ON public.notifications (organization_id) WHERE is_read = false;
