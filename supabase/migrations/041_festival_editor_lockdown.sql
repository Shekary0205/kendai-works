-- =====================================================================
-- 041: 藤龍祭版の謎解きアプリの編集用関数を、外 (anon / authenticated) から呼べなくする
-- =====================================================================
-- 背景 (2026-10-29 全体監査 D1-13):
--   * publish_festival / change_festival_password は SECURITY DEFINER で anon が実行でき、
--     呼ぶたびに festival_secrets のパスワードをコスト 10 の bcrypt で照合する。
--     レート制限がないので、連打されると KENDAI と共有の DB の CPU を占有されうる。
--     パスワードを総当たりで当てられると festival_projects (イベントの公開データ) を書き換えられる。
--   * festival_projects は anon / authenticated に SELECT 以外 (TRUNCATE / REFERENCES / TRIGGER / MAINTAIN)
--     も付いていた (PostgREST からは TRUNCATE できないが、不要な権限)。
--
-- 方針 (2026-10-30 ユーザー判断: 企画は終了しており、保存できなくてよい。039 の続き):
--   * 2 つの関数から anon / authenticated / PUBLIC の EXECUTE を外す。
--   * festival_projects は anon / authenticated を SELECT だけにする
--     (藤龍祭版のページ表示に必要。公開ポリシー festival_projects_public_read はそのまま)。
--   * festival_secrets はもともと postgres / service_role だけなので触らない。
--   * KENDAI WORKS 本体はこれらを使っていない。
--
-- 影響: 藤龍祭版のページは今までどおり開ける。編集画面 (/editor) からの公開とパスワード変更は失敗する。
--       イベントの内容を直すときは、ダッシュボードか service_role で festival_projects を更新する。
-- 注意: public の既定権限で、作り直した関数・テーブルには anon の権限が自動で付く。藤龍祭版の
--       セットアップ SQL (20260916_festival_projects.sql) や 039 の対象テーブルを作り直したら、
--       039 / 041 の REVOKE をもう一度流すこと。
--
-- 元に戻す場合:
--   GRANT EXECUTE ON FUNCTION public.publish_festival(text, text, text, jsonb),
--     public.change_festival_password(text, text, text) TO anon, authenticated;
--   GRANT TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE public.festival_projects TO anon, authenticated;
-- =====================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 編集用関数 (bcrypt 照合つき) を外から呼べなくする
REVOKE EXECUTE ON FUNCTION
  public.publish_festival(text, text, text, jsonb),
  public.change_festival_password(text, text, text)
FROM anon, authenticated, PUBLIC;

-- 公開データは読み取りだけ残す
REVOKE ALL ON TABLE public.festival_projects FROM anon, authenticated, PUBLIC;
GRANT SELECT ON TABLE public.festival_projects TO anon, authenticated;

COMMIT;
