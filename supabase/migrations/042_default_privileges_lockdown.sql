-- =====================================================================
-- 042: 新しく作るテーブル・関数に anon / authenticated の権限を自動で付けない
-- =====================================================================
-- 背景 (2026-10-29 全体監査 D1-11):
--   * public スキーマの既定権限 (postgres が作るもの) が、テーブルは anon / authenticated に全権限、
--     シーケンスは rwU、関数は EXECUTE を自動で付ける設定だった。さらに関数は PostgreSQL の既定で
--     PUBLIC にも EXECUTE が付く。新しいテーブルを足すたびに手で REVOKE しており (031 / 036 / 037 / 039 / 041)、
--     1 回でも忘れると未ログインの公開キーから読み書き・削除できてしまう。
--   * 古い補助関数 (is_member / is_admin / is_org_member / is_org_admin / generate_invite_code) は
--     PUBLIC と anon が実行できるままだった。
--
-- 方針:
--   * public スキーマで postgres が今後作るテーブル・シーケンスは、anon / authenticated に何も付けない。
--   * postgres が今後作る関数は、PUBLIC / anon / authenticated に EXECUTE を付けない。PUBLIC への既定の EXECUTE は
--     スキーマ単位の設定では外せないので、関数だけはスキーマを限定しない (全スキーマの既定) で外す。
--   * service_role / postgres への既定の権限はそのまま (Edge は service_role で動くので影響なし)。
--   * 既存の補助関数は anon と PUBLIC から外す。is_* は多くの RLS ポリシー (TO public) が使っており、
--     ログインユーザーの直接 SELECT と Realtime で評価されるので authenticated には残す。
--     generate_invite_code は organizations.invite_code の既定値で、insert するのは service_role だけなので
--     authenticated からも外す。
--   * トリガー関数 (handle_new_user など) は API から呼べないので触らない。
--   * supabase_admin が作るものの既定権限は postgres からは変えられないので対象外。
--
-- 今後の注意: ブラウザから直接読むテーブルや、ブラウザから呼ぶ RPC を新しく作るときは、
--   GRANT SELECT ... TO authenticated / GRANT EXECUTE ... TO authenticated を migration に明記すること。
--   public 以外のスキーマに postgres が作る関数は service_role にも自動では付かないので、
--   Edge から呼ぶなら GRANT EXECUTE ... TO service_role も書くこと (public の関数は service_role に自動で付く)。
--   RLS ポリシーから呼ぶ関数 (is_org_member など) を新しく作る・DROP して作り直すときも、同じ migration で
--   GRANT EXECUTE ... TO authenticated を書くこと。付け忘れると、その関数を使うテーブルへの直接 SELECT と
--   Realtime が 42501 で全部失敗する (CREATE OR REPLACE なら既存の権限は残る)。
--   storage スキーマの postgres の既定権限も同じく閉じる (今は postgres が storage に作ったものは無い)。
--
-- 元に戻す場合:
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage GRANT ALL ON TABLES TO anon, authenticated;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage GRANT ALL ON SEQUENCES TO anon, authenticated;
--   ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
--   GRANT EXECUTE ON FUNCTION public.is_member(uuid), public.is_admin(uuid), public.is_org_member(text),
--     public.is_org_admin(text), public.generate_invite_code(integer) TO PUBLIC, anon, authenticated;
-- =====================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 今後 postgres が public に作るテーブル・シーケンス・関数
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;
-- 関数の PUBLIC への既定の EXECUTE (スキーマを限定しないと外せない)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- storage スキーマにも postgres の既定権限で anon / authenticated に全権限が付く設定があったので外す
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;

-- 既存の補助関数
REVOKE EXECUTE ON FUNCTION
  public.is_member(uuid),
  public.is_admin(uuid),
  public.is_org_member(text),
  public.is_org_admin(text)
FROM anon, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.generate_invite_code(integer) FROM anon, authenticated, PUBLIC;

COMMIT;
