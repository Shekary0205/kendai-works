-- Appleでサインイン (iOS アプリだけ)
--
--  - apple_links : アプリのユーザーと Apple ID (Apple の利用者番号 sub) の対応 (1 人 1 件)。
--                  設定の「Appleと連携」で作り、ログイン画面の「Appleでサインイン」はここに登録された人だけが使える。
--                  Apple から新しいアカウントを作ることはしない。
--
-- ブラウザからは触らず、Edge Function (service_role) だけが読み書きする (RLS 有効・ポリシー無し・権限取り消し)。
-- アカウントを削除すると、この行も消える (ON DELETE CASCADE)。
--
-- 反映の順番: この SQL → Edge Function → 画面 (マージ)。Edge の新しい版はこの表が無いと連携・ログインで 500 を返す。
--
-- 戻すとき: DROP TABLE public.apple_links;
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked --yes --file supabase/migrations/062_apple_links.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.apple_links (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  apple_sub text NOT NULL UNIQUE CHECK (char_length(apple_sub) BETWEEN 1 AND 255),
  -- 連携したときに Apple が教えてくれたメール (「メールを非公開」のときは Apple の転送用アドレス)。表示用
  apple_email text,
  linked_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.apple_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.apple_links FROM anon, authenticated;

COMMIT;
