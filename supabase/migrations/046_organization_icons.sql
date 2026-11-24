-- =====================================================================
-- 046: 団体アイコン
-- =====================================================================
-- 管理者が設定する団体のアイコン画像を、団体ごとに 1 枚持つ。
--   * 画像は端末の中で正方形・192px 前後に縮めた小さなもの (1 枚 10〜30KB 程度) なので、
--     Storage ではなくこの表に data URL (data:image/...;base64,...) のまま入れる。
--     → 署名 URL の発行やダウンロードの往復が要らず、端末側に一度覚えれば次からは通信なしで出せる。
--   * updated_at を「版」として使う。団体一覧の応答に版だけを載せ、端末は版が変わったときだけ画像を取り直す。
--   * フロントはこの表を直接読まない (Edge = service_role 経由のみ)。anon / authenticated には何も付けない。
--   * 団体削除 (purgeOrganizationData) で消す。docs/data-deletion.md にも載せる。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない。再実行可):
--   npx supabase db query --linked --file supabase/migrations/046_organization_icons.sql
-- ⚠️ Edge Function のデプロイより前に適用する (新しい Edge は団体削除でこの表を消すため、表が無いと削除が止まる)。
--    表だけ先にあっても旧 Edge は触らないので影響はない。
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.organization_icons (
  organization_id text PRIMARY KEY,
  image_data text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  -- 縮めた画像だけを受け付ける (base64 で 200,000 文字 ≒ 150KB まで)
  CONSTRAINT organization_icons_image_format CHECK (image_data ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$'),
  CONSTRAINT organization_icons_image_size CHECK (length(image_data) <= 200000)
);

ALTER TABLE public.organization_icons ENABLE ROW LEVEL SECURITY;

-- 042 で既定の権限は外してあるが、念のため明示する (ポリシーは作らない = service_role 以外は読めない)
REVOKE ALL ON public.organization_icons FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.organization_icons TO service_role;
