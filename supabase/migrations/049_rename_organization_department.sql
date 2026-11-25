-- =====================================================================
-- 049: 部門名の変更
-- =====================================================================
-- 部門名は ID ではなく文字のまま、いくつかの表に入っている。名前を変えるときは、
-- それらを 1 つのトランザクションでまとめて書き換えないと、所属・ボードの公開範囲・案件の担当部門が
-- 古い名前のまま残り、表示や閲覧権限 (043 の board_posts の RLS は部門名で照合) がずれる。
--
-- 書き換える場所 (すべて同じ団体の行だけ):
--   * organization_departments.name             … 部門そのもの
--   * organization_member_departments.department … メンバーの所属
--   * board_posts.department / departments[]     … 部門向けのボード投稿
--   * projects.department / departments[]        … 案件の担当部門
--   * income_reports.department                  … 旧形式の収入報告 (040 以降は書き込まないが、古い行に残る)
--
-- 議事録の meeting_minutes.department は議事録のカテゴリ名で、団体の部門とは別物なので触らない。
--
-- Edge (service_role) からだけ呼ぶ。anon / authenticated には実行権限を付けない。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/049_rename_organization_department.sql
-- ⚠️ Edge Function のデプロイより前に適用する (新しい Edge の部門名変更 API がこの関数を呼ぶ)。
--    関数だけ先にあっても旧 Edge は呼ばないので影響はない。
-- =====================================================================

CREATE OR REPLACE FUNCTION public.rename_organization_department(
  p_organization_id text,
  p_old_name text,
  p_new_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new text := btrim(coalesce(p_new_name, ''));
BEGIN
  IF v_new = '' OR char_length(v_new) > 30 THEN
    RAISE EXCEPTION 'invalid_name' USING ERRCODE = '22023';
  END IF;
  IF v_new = p_old_name THEN
    RETURN;
  END IF;

  -- 対象の部門を押さえる (同時に別の変更が走っても順番に処理される)
  PERFORM 1 FROM organization_departments
    WHERE organization_id::text = p_organization_id AND name = p_old_name
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (SELECT 1 FROM organization_departments
             WHERE organization_id::text = p_organization_id AND name = v_new) THEN
    RAISE EXCEPTION 'duplicate' USING ERRCODE = '23505';
  END IF;

  UPDATE organization_departments
    SET name = v_new
    WHERE organization_id::text = p_organization_id AND name = p_old_name;

  UPDATE organization_member_departments
    SET department = v_new
    WHERE organization_id::text = p_organization_id AND department = p_old_name;

  UPDATE board_posts
    SET departments = array_replace(departments, p_old_name, v_new)
    WHERE organization_id::text = p_organization_id AND p_old_name = ANY (departments);
  UPDATE board_posts
    SET department = v_new
    WHERE organization_id::text = p_organization_id AND department = p_old_name;

  UPDATE projects
    SET departments = array_replace(departments, p_old_name, v_new)
    WHERE organization_id::text = p_organization_id AND p_old_name = ANY (departments);
  UPDATE projects
    SET department = v_new
    WHERE organization_id::text = p_organization_id AND department = p_old_name;

  UPDATE income_reports
    SET department = v_new
    WHERE organization_id::text = p_organization_id AND department = p_old_name;
END;
$$;

REVOKE ALL ON FUNCTION public.rename_organization_department(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rename_organization_department(text, text, text) TO service_role;
