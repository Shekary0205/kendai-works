-- 043: 限定公開イベントと部門・個別宛の掲示板投稿を、データベース側でも守る
--
-- 背景:
--   カレンダーと掲示板はブラウザから events / event_participants / board_posts を直接 SELECT し、
--   「参加者にのみ表示」「部門限定」「個別宛」の絞り込みをフロント側だけで行っていた。
--   本番の定義 (supabase/schema/schema.sql, 2026-11-23 取得) では他団体の行は既に見えないが、
--   同じ団体のメンバーなら anon キー + 自分のトークンで限定公開の行も読める状態だった。
--   Realtime (postgres_changes) も RLS に従うので、この修正で限定公開イベントの変更通知も絞られる。
--
-- 方針:
--   - 判定はフロント (SharedCalendar.tsx の canSee / Board.tsx の visiblePosts) と
--     Edge Function の掲示板リアクション権限チェックに合わせる。
--   - 書き込みは今までどおり Edge Function (service_role) 経由なので、service_role のポリシーは変えない。
--   - 何度流しても同じ結果になるように書く。

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. リポジトリの古いマイグレーション (003, 013) にある「TO 指定なし USING (true)」のポリシーを消す。
--    本番には存在しない (service_role_* / board_posts_service に置き換え済み) ので、本番では何もしない。
--    リポジトリから環境を作り直したときに全ロールへ全行が見える状態にならないようにするため。
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Service role can do anything on events" ON public.events;
DROP POLICY IF EXISTS "Service role can do anything on event_participants" ON public.event_participants;
DROP POLICY IF EXISTS "Service role can do anything on event_shared_organizations" ON public.event_shared_organizations;
DROP POLICY IF EXISTS "Service role can do anything on event_comments" ON public.event_comments;
DROP POLICY IF EXISTS "Service role can do anything on board_posts" ON public.board_posts;
DROP POLICY IF EXISTS "Service role can do anything on board_comments" ON public.board_comments;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'events' AND policyname = 'service_role_events') THEN
    CREATE POLICY service_role_events ON public.events TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'event_participants' AND policyname = 'service_role_event_participants') THEN
    CREATE POLICY service_role_event_participants ON public.event_participants TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'event_shared_organizations' AND policyname = 'service_role_event_shared_orgs') THEN
    CREATE POLICY service_role_event_shared_orgs ON public.event_shared_organizations TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'event_comments' AND policyname = 'service_role_event_comments') THEN
    CREATE POLICY service_role_event_comments ON public.event_comments TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'board_posts' AND policyname = 'board_posts_service') THEN
    CREATE POLICY board_posts_service ON public.board_posts TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'board_comments' AND policyname = 'board_comments_service') THEN
    CREATE POLICY board_comments_service ON public.board_comments TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. イベント: 「参加者にのみ表示」は作成者と参加者だけが読める
-- ---------------------------------------------------------------------------
-- events と event_participants の SELECT ポリシーが互いを参照すると無限再帰になる (004 参照) ため、
-- 判定は SECURITY DEFINER の関数にまとめる。auth.uid() は呼び出したユーザーのまま評価される。
CREATE OR REPLACE FUNCTION public.can_view_event(p_event_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.events e
    WHERE e.id = p_event_id
      -- 自団体のイベント、または自分の団体に共有されたイベント
      AND (
        public.is_org_member(e.organization_id)
        OR EXISTS (
          SELECT 1 FROM public.event_shared_organizations eso
          WHERE eso.event_id = e.id
            AND public.is_org_member(eso.shared_organization_id)
        )
      )
      -- 限定公開なら作成者か参加者だけ (SharedCalendar.tsx の canSee と同じ)
      AND (
        NOT e.participants_only
        OR e.created_by = auth.uid()
        OR EXISTS (
          SELECT 1 FROM public.event_participants p
          WHERE p.event_id = e.id
            AND p.user_id = auth.uid()
        )
      )
  );
$$;

ALTER FUNCTION public.can_view_event(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.can_view_event(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.can_view_event(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.can_view_event(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_view_event(uuid) TO service_role;

DROP POLICY IF EXISTS events_select ON public.events;
CREATE POLICY events_select ON public.events
  FOR SELECT TO authenticated
  USING (public.can_view_event(id));

DROP POLICY IF EXISTS event_participants_select ON public.event_participants;
CREATE POLICY event_participants_select ON public.event_participants
  FOR SELECT TO authenticated
  USING (public.can_view_event(event_id));

DROP POLICY IF EXISTS event_comments_select ON public.event_comments;
CREATE POLICY event_comments_select ON public.event_comments
  FOR SELECT TO authenticated
  USING (public.can_view_event(event_id));

-- ---------------------------------------------------------------------------
-- 2. 掲示板: 部門限定・個別宛の投稿は対象者 (と投稿者・管理者) だけが読める
--    判定は Board.tsx の visiblePosts と Edge Function のリアクション権限チェックに合わせる。
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS board_posts_select ON public.board_posts;
CREATE POLICY board_posts_select ON public.board_posts
  FOR SELECT TO authenticated
  USING (
    public.is_org_member(organization_id)
    AND (
      visibility = 'organization'
      OR created_by = (SELECT auth.uid())
      OR public.is_org_admin(organization_id)
      OR (visibility = 'members' AND (SELECT auth.uid()) = ANY (member_ids))
      OR (
        visibility = 'department'
        AND EXISTS (
          SELECT 1 FROM public.organization_member_departments d
          WHERE d.organization_id = board_posts.organization_id
            AND d.user_id = (SELECT auth.uid())
            AND (
              d.department = ANY (board_posts.departments)
              OR (cardinality(board_posts.departments) = 0 AND d.department = board_posts.department)
            )
        )
      )
    )
  );

COMMIT;
