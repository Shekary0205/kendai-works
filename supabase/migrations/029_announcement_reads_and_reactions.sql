-- 全体通知（organization_announcements）の既読トラッキングと絵文字リアクション
--
-- announcement_reads:
--   誰がどの全体通知を読んだか。詳細モーダルを開いた時点で Edge 経由で記録する。
--   RLS: 自分の行は常に閲覧可（未読ドット用）。加えて同一団体の admin は全行閲覧可
--        （管理者が「既読したメンバー」を確認するため）。書き込みは service_role のみ。
--
-- announcement_reactions:
--   全体通知への絵文字リアクション（記名。ボードの board_reactions は匿名だが、
--   全体通知は既読管理と同じく誰が反応したか分かる方が運用上有用なため記名とする）。
--   RLS: 同一団体のメンバーは全行閲覧可。書き込みは service_role のみ（Edge の /react 経由）。

-- ===== 既読 =====
CREATE TABLE IF NOT EXISTS public.announcement_reads (
  announcement_id uuid NOT NULL REFERENCES public.organization_announcements(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  organization_id text NOT NULL,
  user_name text,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (announcement_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_announcement_reads_org ON public.announcement_reads (organization_id, announcement_id);
CREATE INDEX IF NOT EXISTS idx_announcement_reads_user ON public.announcement_reads (user_id, organization_id);

ALTER TABLE public.announcement_reads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS announcement_reads_select ON public.announcement_reads;
CREATE POLICY announcement_reads_select ON public.announcement_reads
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.user_id = (SELECT auth.uid())
        AND m.organization_id = announcement_reads.organization_id
        AND m.role = 'admin'
    )
  );

DROP POLICY IF EXISTS announcement_reads_service ON public.announcement_reads;
CREATE POLICY announcement_reads_service ON public.announcement_reads
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ===== リアクション =====
CREATE TABLE IF NOT EXISTS public.announcement_reactions (
  announcement_id uuid NOT NULL REFERENCES public.organization_announcements(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  organization_id text NOT NULL,
  user_name text,
  emoji text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (announcement_id, user_id, emoji)
);

CREATE INDEX IF NOT EXISTS idx_announcement_reactions_ann ON public.announcement_reactions (announcement_id);
CREATE INDEX IF NOT EXISTS idx_announcement_reactions_org ON public.announcement_reactions (organization_id, announcement_id);

ALTER TABLE public.announcement_reactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS announcement_reactions_select ON public.announcement_reactions;
CREATE POLICY announcement_reactions_select ON public.announcement_reactions
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.user_id = (SELECT auth.uid())
        AND m.organization_id = announcement_reactions.organization_id
    )
  );

DROP POLICY IF EXISTS announcement_reactions_service ON public.announcement_reactions;
CREATE POLICY announcement_reactions_service ON public.announcement_reactions
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ===== Realtime =====
-- 他メンバーのリアクション/既読を即時反映するため publication に追加する。
-- RLS は Realtime にも適用されるので、既読行は「自分の行」または「adminが見る団体の行」だけが配信される。
-- REPLICA IDENTITY FULL: DELETE のペイロードに主キー以外（organization_id）も載せるため。
-- これがないとリアクション解除の DELETE が organization_id フィルタに一致せず配信されない。
ALTER TABLE public.announcement_reactions REPLICA IDENTITY FULL;
ALTER TABLE public.announcement_reads REPLICA IDENTITY FULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'announcement_reactions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.announcement_reactions;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'announcement_reads'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.announcement_reads;
  END IF;
END $$;
