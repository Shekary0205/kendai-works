-- 氏名のふりがな と 学年の自動繰り上げ
--
-- [ふりがな] (設定 > プロフィール設定 で入力する)
--  - ふりがなは他のプロフィール項目と同じく auth.users の user_metadata (nameKana) に入れる
--  - Edge がメンバー一覧でふりがなを返せるよう、public_user_profiles ビューの末尾に name_kana 列を足す
--    (CREATE OR REPLACE VIEW は末尾への追加だけ許されるので、既存の列はそのままの順番)
--  - ブラウザ (authenticated) には列単位で許可していないので、この列は Edge (service_role) だけが読む
--    (031 の GRANT SELECT (id, email, name, profile_image_url, busyness_level) はそのまま残る)
--
-- [学年の自動繰り上げ]
--  - 3 月・4 月の毎日 0:10 (日本時間) に Edge の /users/grade-promotion/cron を呼ぶ (pg_cron 'grade-promotion')。
--    年度が変わった日 (4/1) に、学年が入っている全員の学年を 1 つ上げる (薬学部は 6 年、ほかは 4 年まで)。
--    ほかの日は上げる人がいないので何もしない。合言葉は 056 で作った line_cron_keys を使う。
--  - 止めるとき: SELECT cron.unschedule('grade-promotion');
--
-- 反映の順番: この SQL を先に適用してから Edge Function を新しい版にする
--   (Edge はこの列が無くてもメンバー一覧を返せるように作ってあるが、ふりがなは出ない。
--    定期実行は 3 月・4 月にしか動かないので、Edge が後でも害は無い)
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/058_profile_kana_grade.sql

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

-- 学年の自動繰り上げ (同じ名前の登録があれば置き換わる)。UTC で 3/31 15:10 = 日本時間 4/1 0:10
SELECT cron.schedule(
  'grade-promotion',
  '10 15 * 3,4 *',
  $cron$
  SELECT net.http_post(
    url := 'https://kbqsdmladecqxgejlriq.supabase.co/functions/v1/make-server-04680042/users/grade-promotion/cron',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-key', (SELECT key FROM public.line_cron_keys WHERE id = 1)),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);

COMMIT;
