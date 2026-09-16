-- 全体通知の絵文字リアクションを匿名化する（029 では記名だった）
--
-- ボードの board_reactions と同じ方式に揃える:
--   - 誰が押したかを保存しない（user_name 列を削除。user_id はトグル/重複防止のためだけに保持）
--   - RLS の SELECT は「自分の行」だけ。他人の行は管理者でも PostgREST 経由では読めない
--   - 件数は SECURITY DEFINER の RPC で emoji ごとの集計のみ返す
-- 既読 (announcement_reads) は記名のまま（管理者が既読メンバーを確認する機能のため）。

-- 誰が押したかの手がかりになる名前スナップショットを削除
ALTER TABLE public.announcement_reactions DROP COLUMN IF EXISTS user_name;

-- 同一団体のメンバーなら全行見えていたポリシーを、自分の行だけに絞る
DROP POLICY IF EXISTS announcement_reactions_select ON public.announcement_reactions;
CREATE POLICY announcement_reactions_select ON public.announcement_reactions
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

-- 件数だけを返す集計 RPC（誰が押したかは返さない）。
-- 自分が所属する団体の通知のみ集計対象にする。
CREATE OR REPLACE FUNCTION public.announcement_reaction_counts(p_announcement_ids uuid[])
RETURNS TABLE(announcement_id uuid, emoji text, cnt bigint)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT r.announcement_id, r.emoji, count(*)::bigint
  FROM public.announcement_reactions r
  WHERE r.announcement_id = ANY(p_announcement_ids)
    AND EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.user_id = (SELECT auth.uid())
        AND m.organization_id = r.organization_id
    )
  GROUP BY r.announcement_id, r.emoji;
$function$;

REVOKE ALL ON FUNCTION public.announcement_reaction_counts(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.announcement_reaction_counts(uuid[]) TO authenticated;
