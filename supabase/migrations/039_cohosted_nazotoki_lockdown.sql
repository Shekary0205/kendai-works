-- =====================================================================
-- 039: 同居している謎解きアプリのテーブルを、外 (anon / authenticated) から閉じる
-- =====================================================================
-- 背景 (2026-10-29 全体監査 D1-07):
--   * 同じプロジェクトに、謎解き企画のアプリ 2 つが直接 REST でつないでいた。
--       - 4 月版  kendai-nazotoki-fes-2026.vercel.app（学籍番号 7 桁 + 氏名で登録、約 270 人）
--       - 藤龍祭版 toryusai-nazotoki.vercel.app（ランダムな引き継ぎコード + ニックネーム）
--   * accounts の「Anyone can read own account by student_id」は名前と違って
--     SELECT TO anon USING true で、公開キーだけで全員の学籍番号と氏名を読めた。
--     survey_responses / fully_cleared_users / cleared_departments も同様に全件読めた。
--   * user_clear_progress ビューは所有者 postgres・security_invoker なしで RLS を素通りし、
--     anon が全件 (学籍番号・氏名・進捗) を読めた。
--   * anon / authenticated にこれらのテーブルの全権限 (INSERT/UPDATE/DELETE/TRUNCATE 含む) が付いていた。
--   * verify_participant (SECURITY DEFINER) で、学籍番号と氏名の組が実在するかを誰でも確かめられた。
--
-- 方針 (2026-10-30 ユーザー判断: 企画は終了しており、保存できなくてよい):
--   * 個人情報の 4 テーブルと進捗ビューから anon / authenticated / PUBLIC の権限を全部外す。
--   * USING true / WITH CHECK true の許可ポリシーも消す (誤って GRANT し直しても開かないように)。RLS は有効のまま。
--   * ビューは security_invoker にして、呼んだ側の権限と RLS で評価させる。
--   * verify_participant の EXECUTE を外す (引き継ぎログイン専用で、氏名照合の手段になる)。
--   * KENDAI WORKS 本体はこれらを一切使っていない (src / Edge に参照なし。Edge は service_role で影響なし)。
--   * 触らないもの: festival_projects の公開 SELECT (藤龍祭版のページ表示に必要・個人情報なし)、
--     festival_secrets / publish_festival / change_festival_password (D1-13・別対応)、toryusai_save_*。
--   * データは消さない (所有者はダッシュボード / service_role で引き続き読める)。
--
-- 影響: 両アプリともページは開き、端末の中では遊べる。accounts / cleared_departments /
--       fully_cleared_users / survey_responses への登録・クリア記録・アンケートと、
--       verify_participant による引き継ぎログインは失敗する (アプリ側は失敗を無視するか、接続エラーを表示する)。
--       藤龍祭版のセーブコード (Edge 関数 toryusai-save-code → toryusai_private.saves、ゲーム状態のみで
--       個人情報なし) は service_role 経由なので本 migration の影響を受けず、引き続き動く。
--
-- 元に戻す場合 (企画を再開するとき。ただし全件読める状態に戻るので、再開前に読み取りを RPC に置き換えること):
--   GRANT ALL ON TABLE public.accounts, public.cleared_departments, public.fully_cleared_users,
--     public.survey_responses, public.user_clear_progress TO anon, authenticated;
--   ALTER VIEW public.user_clear_progress RESET (security_invoker);
--   GRANT EXECUTE ON FUNCTION public.verify_participant(text, text) TO anon, authenticated;
--   CREATE POLICY "Anyone can insert accounts" ON public.accounts FOR INSERT TO anon WITH CHECK (true);
--   CREATE POLICY "Anyone can read own account by student_id" ON public.accounts FOR SELECT TO anon USING (true);
--   CREATE POLICY "Anyone can insert cleared departments" ON public.cleared_departments FOR INSERT TO anon WITH CHECK (true);
--   CREATE POLICY "Anyone can read cleared departments" ON public.cleared_departments FOR SELECT TO anon USING (true);
--   CREATE POLICY fully_cleared_anyone_can_insert ON public.fully_cleared_users FOR INSERT TO public WITH CHECK (true);
--   CREATE POLICY fully_cleared_anyone_can_select ON public.fully_cleared_users FOR SELECT TO public USING (true);
--   CREATE POLICY survey_anyone_can_insert ON public.survey_responses FOR INSERT TO public WITH CHECK (true);
--   CREATE POLICY survey_anyone_can_select ON public.survey_responses FOR SELECT TO public USING (true);
-- =====================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 権限を全部外す (PostgREST 経由の読み書き・削除・TRUNCATE をすべて止める)
REVOKE ALL ON TABLE
  public.accounts,
  public.cleared_departments,
  public.fully_cleared_users,
  public.survey_responses,
  public.user_clear_progress
FROM anon, authenticated, PUBLIC;

-- ビューを呼び出し側の権限で評価する (所有者 postgres の権限で RLS を素通りしないように)
ALTER VIEW public.user_clear_progress SET (security_invoker = true);

-- 全件を許していたポリシーを消す (RLS は有効のまま = 許可ポリシーなしで全拒否)
DROP POLICY IF EXISTS "Anyone can insert accounts" ON public.accounts;
DROP POLICY IF EXISTS "Anyone can read own account by student_id" ON public.accounts;
DROP POLICY IF EXISTS "Anyone can insert cleared departments" ON public.cleared_departments;
DROP POLICY IF EXISTS "Anyone can read cleared departments" ON public.cleared_departments;
DROP POLICY IF EXISTS fully_cleared_anyone_can_insert ON public.fully_cleared_users;
DROP POLICY IF EXISTS fully_cleared_anyone_can_select ON public.fully_cleared_users;
DROP POLICY IF EXISTS survey_anyone_can_insert ON public.survey_responses;
DROP POLICY IF EXISTS survey_anyone_can_select ON public.survey_responses;

-- 学籍番号と氏名の照合 (引き継ぎログイン) を止める
REVOKE EXECUTE ON FUNCTION public.verify_participant(text, text) FROM anon, authenticated, PUBLIC;

COMMIT;

NOTIFY pgrst, 'reload schema';
