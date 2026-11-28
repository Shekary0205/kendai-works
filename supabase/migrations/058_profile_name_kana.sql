-- 氏名のふりがな (設定 > プロフィール設定 で入力する)
--
--  - ふりがなは他のプロフィール項目と同じく auth.users の user_metadata (nameKana) に入れる
--  - Edge がメンバー一覧でふりがなを返せるよう、public_user_profiles ビューの末尾に name_kana 列を足す
--    (CREATE OR REPLACE VIEW は末尾への追加だけ許されるので、既存の列はそのままの順番)
--  - ブラウザ (authenticated) には列単位で許可していないので、この列は Edge (service_role) だけが読む
--    (031 の GRANT SELECT (id, email, name, profile_image_url, busyness_level) はそのまま残る)
--
-- 反映の順番: この SQL を先に適用してから Edge Function を新しい版にする
--   (Edge はこの列が無くてもメンバー一覧を返せるように作ってあるが、ふりがなは出ない)
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/058_profile_name_kana.sql

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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
  COALESCE(raw_user_meta_data ->> 'livingSituation', ''::text) AS living_situation,
  COALESCE(raw_user_meta_data ->> 'nameKana', ''::text) AS name_kana
FROM auth.users u;

COMMIT;
