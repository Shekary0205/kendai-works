-- =====================================================================
-- 031: セキュリティ強化（anon / authenticated の過剰な権限を剥奪）
-- =====================================================================
-- 背景 (2026-09-26 の本番監査):
--   * public_user_profiles ビュー (auth.users 上・所有者 postgres・security_invoker なし) に
--     anon の SELECT/INSERT/UPDATE/DELETE が付いており、公開 anon キーだけで全ユーザーの
--     氏名・メール等を読め、auth.users の書き換え/削除まで通り得た。
--   * 「Service role can ...」という名前のポリシーが実際には TO public (= anon 含む) で
--     USING true になっており、会計 (expense_requests / expense_receipts / budget_items)・
--     日程調整 (schedule_polls / schedule_poll_responses)・event_hopefuls が未ログインで読み書き可能。
--   * RLS 無効のテーブル (equipment_categories / event_minute_links / kv_store_04680042_survey_bak)。
--   * organization_gmail_tokens を団体メンバー全員が SELECT でき、団体 Gmail の refresh_token が読めた。
--   * notifications / organization_announcements / chat / manuals / equipment / push_subscriptions 等が
--     authenticated に USING true で、ログインさえすれば他団体のデータを読み書き・削除できた。
--   * ストレージ: receipts バケットが TO public の ALL、equipment / manuals バケットの書き込みが
--     実質誰でも可能だった。
--
-- 方針:
--   * フロントはテーブルへ一切書き込まない (書き込みはすべて Edge = service_role 経由。
--     service_role は BYPASSRLS なので本 migration の影響を受けない)。
--     → anon / authenticated から INSERT/UPDATE/DELETE/TRUNCATE を全面的に剥奪する。
--   * ブラウザから直接 SELECT しているのは下記 (A) の 16 テーブル/ビューのみ
--     (コードの .from() 全件と edge_logs の referer=kendai-works.vercel.app で照合済み)。
--     → (A) は authenticated の SELECT を残し、USING true のものは必要な範囲に絞る。
--     → それ以外のアプリ用テーブル (B) は anon / authenticated から全権限を剥奪する。
--   * 同じプロジェクトに同居する別アプリ (謎解き企画) のテーブルには触れない:
--     accounts / cleared_departments / fully_cleared_users / festival_projects /
--     festival_secrets / survey_responses / user_clear_progress
--   * organization_members と public_user_profiles の「他団体も読める」状態 (行の範囲) は、
--     SharedCalendar が共有イベントで他団体の団体名・参加者名を読むため今回は据え置く (要別対応)。
--     ただし public_user_profiles はフロントが使う列 (id, email, name, profile_image_url,
--     busyness_level) だけを列単位で許可し、学部・学科・コース・学年・住居形態は読めなくする。
-- =====================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------
-- (A) ブラウザから直接 SELECT するもの: anon は全剥奪、authenticated は SELECT のみ
--     (REVOKE ALL → GRANT SELECT。同一トランザクションなので権限が抜ける瞬間は無い)
-- ---------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.announcement_reactions,
  public.announcement_reads,
  public.board_posts,
  public.board_reactions,
  public.event_attendance,
  public.event_participants,
  public.event_shared_organizations,
  public.events,
  public.meeting_minute_categories,
  public.meeting_minutes,
  public.notifications,
  public.organization_announcements,
  public.organization_departments,
  public.organization_member_departments,
  public.organization_members,
  public.public_user_profiles
FROM anon, authenticated, PUBLIC;

GRANT SELECT ON TABLE
  public.announcement_reactions,
  public.announcement_reads,
  public.board_posts,
  public.board_reactions,
  public.event_attendance,
  public.event_participants,
  public.event_shared_organizations,
  public.events,
  public.meeting_minute_categories,
  public.meeting_minutes,
  public.notifications,
  public.organization_announcements,
  public.organization_departments,
  public.organization_member_departments,
  public.organization_members
TO authenticated;

-- public_user_profiles: フロントが使う列だけ (MemberManagement: id,email,name,profile_image_url,
-- busyness_level / SharedCalendar: id,name)。Edge は service_role なので全列のまま。
GRANT SELECT (id, email, name, profile_image_url, busyness_level)
  ON public.public_user_profiles TO authenticated;

-- notifications: 自分宛てだけ読める (user_id は text)。UPDATE ポリシーは廃止 (既読化は Edge 経由)
DROP POLICY IF EXISTS authenticated_select ON public.notifications;
DROP POLICY IF EXISTS authenticated_update ON public.notifications;
DROP POLICY IF EXISTS notifications_select_own ON public.notifications;
CREATE POLICY notifications_select_own ON public.notifications
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid())::text);

-- organization_announcements: 所属団体のもののみ。承認待ちは団体管理者だけ
-- (一般メンバーの画面は元々承認済みのみ表示: Dashboard.tsx fetchAnnouncements)
DROP POLICY IF EXISTS authenticated_all ON public.organization_announcements;
DROP POLICY IF EXISTS org_announcements_select_member ON public.organization_announcements;
CREATE POLICY org_announcements_select_member ON public.organization_announcements
  FOR SELECT TO authenticated
  USING (
    public.is_org_member(organization_id)
    AND (is_approved IS DISTINCT FROM false OR public.is_org_admin(organization_id))
  );

-- event_attendance: 自分の出席 + 所属団体のイベントの出席のみ (他団体の出席記録は不可)
DROP POLICY IF EXISTS event_attendance_select ON public.event_attendance;
DROP POLICY IF EXISTS event_attendance_select_scoped ON public.event_attendance;
CREATE POLICY event_attendance_select_scoped ON public.event_attendance
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR public.is_org_member(public.event_organization_id(event_id))
  );

-- ---------------------------------------------------------------------
-- (B) ブラウザから直接使わないアプリ用テーブル: anon / authenticated から全剥奪
--     (Edge の service_role からのアクセスのみ)
-- ---------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.board_comments,
  public.budget_items,
  public.chat_group_members,
  public.chat_group_message_reactions,
  public.chat_group_message_reads,
  public.chat_group_messages,
  public.chat_groups,
  public.chat_message_reactions,
  public.chat_messages,
  public.chat_rooms,
  public.drive_access_log,
  public.equipment,
  public.equipment_categories,
  public.equipment_history,
  public.event_comments,
  public.event_hopefuls,
  public.event_minute_links,
  public.expense_purchases,
  public.expense_receipts,
  public.expense_requests,
  public.gmail_draft_approval_grants,
  public.gmail_draft_approvals,
  public.gmail_unreplied_dismissed,
  public.kv_store_04680042,
  public.kv_store_04680042_survey_bak,
  public.manual_categories,
  public.manual_shared_members,
  public.manuals,
  public.meeting_minute_drafts,
  public.members,
  public.notification_recipients,
  public.organization_drive_pins,
  public.organization_drive_settings,
  public.organization_gmail_tokens,
  public.organizations,
  public.profiles,
  public.project_assignees,
  public.project_comments,
  public.project_note_comments,
  public.project_notes,
  public.project_tasks,
  public.projects,
  public.push_subscriptions,
  public.schedule_poll_responses,
  public.schedule_polls,
  public.shared_surveys,
  public.subtasks,
  public.survey_form_responses,
  public.survey_forms,
  public.task_assignees,
  public.task_comments,
  public.todo_assignees,
  public.todo_categories,
  public.todo_comments,
  public.todos,
  public.user_gmail_tokens,
  public.user_stamps
FROM anon, authenticated, PUBLIC;

-- RLS 無効だったテーブルを有効化 (ポリシー無し = service_role 以外は不可)
ALTER TABLE public.equipment_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_minute_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kv_store_04680042_survey_bak ENABLE ROW LEVEL SECURITY;

-- 団体 Gmail のトークンを団体メンバーが読めるポリシーを廃止
DROP POLICY IF EXISTS org_gmail_tokens_member_select ON public.organization_gmail_tokens;

-- 「Service role ...」なのに TO public になっていたポリシーを本来の service_role に限定
ALTER POLICY "Service role can manage budget items" ON public.budget_items TO service_role;
ALTER POLICY "Service role can do anything on event_hopefuls" ON public.event_hopefuls TO service_role;
ALTER POLICY "Service role can manage receipts" ON public.expense_receipts TO service_role;
ALTER POLICY "Service role can manage expense requests" ON public.expense_requests TO service_role;
ALTER POLICY "Service role can do anything on schedule_poll_responses" ON public.schedule_poll_responses TO service_role;
ALTER POLICY "Service role can do anything on schedule_polls" ON public.schedule_polls TO service_role;

-- 旧スキーマ (organizations/members) 用の RPC はアプリから使われていない
REVOKE EXECUTE ON FUNCTION public.create_organization_with_defaults(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.join_organization(text, text) FROM PUBLIC, anon, authenticated;

-- SECURITY DEFINER の RPC: フロントはログイン後 (authenticated) にしか呼ばない
-- board_reaction_counts は所属チェックが無く任意の投稿の集計を返していた → 自団体の投稿に限定
-- (戻り値の型・列名は既存と同一。Board.tsx は r.emoji / r.cnt を読む)
CREATE OR REPLACE FUNCTION public.board_reaction_counts(p_post_ids uuid[])
 RETURNS TABLE(post_id uuid, emoji text, cnt bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT r.post_id, r.emoji, count(*)::bigint
  FROM public.board_reactions r
  WHERE r.post_id = ANY(p_post_ids)
    AND EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.user_id = (SELECT auth.uid())
        AND m.organization_id = r.organization_id
    )
  GROUP BY r.post_id, r.emoji;
$function$;
REVOKE EXECUTE ON FUNCTION public.board_reaction_counts(uuid[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.announcement_reaction_counts(uuid[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.event_organization_id(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.board_reaction_counts(uuid[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.announcement_reaction_counts(uuid[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.event_organization_id(uuid) TO authenticated, service_role;

-- Realtime: どの画面も購読していないテーブルを配信対象から外す (変更内容の漏えい防止 + WAL 処理の削減)
-- 購読中: organization_announcements / announcement_reads / events / event_participants / event_attendance
-- (再実行しても失敗しないよう、publication に残っているものだけ外す)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['announcement_reactions', 'chat_group_messages', 'chat_messages'] LOOP
    IF EXISTS (SELECT 1 FROM pg_publication_tables
               WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- (C) ストレージ: ブラウザが直接使うのは meeting-minutes の署名 URL 発行のみ
-- ---------------------------------------------------------------------
-- receipts (非公開・領収書): TO public の ALL → service_role のみ
ALTER POLICY "Service role full access on receipts" ON storage.objects TO service_role;
-- equipment (公開バケット): 画像の閲覧は公開 URL (/object/public/...) でポリシー不要のまま。
-- ファイル一覧の取得と書き込みは service_role のみ
ALTER POLICY "Equipment images are publicly accessible" ON storage.objects TO service_role;
ALTER POLICY "Authenticated users can upload equipment images" ON storage.objects TO service_role;
ALTER POLICY "Authenticated users can update equipment images" ON storage.objects TO service_role;
ALTER POLICY "Authenticated users can delete equipment images" ON storage.objects TO service_role;
-- manuals (非公開): 他団体のマニュアルも読み書き削除できた → service_role のみ (表示は Edge の署名 URL)
ALTER POLICY "Authenticated users can upload manuals" ON storage.objects TO service_role;
ALTER POLICY "Authenticated users can read manuals" ON storage.objects TO service_role;
ALTER POLICY "Authenticated users can delete their manuals" ON storage.objects TO service_role;

COMMIT;
