-- 議事録の下書きをアカウント（サーバー）に保存し、端末間で共有できるようにする。
-- 従来は端末の localStorage に保存していたが、PCで本文を書き・スマホで写真を添付する
-- といった使い方に対応するため、下書きをサーバーに保存してどの端末からでも再開できるようにする。
--
-- 1ユーザー・1団体につき1件の下書き（現行の localStorage モデルと同じ）。
-- payload: 本文テキスト（日時/場所/部門/タイトル/各セクション本文）を JSON で保持。
-- images:  下書きに添付した画像のメタ配列 [{ path, name, width, height }]。
--          画像実体は 'meeting-minutes' バケットの `<org>/drafts/<userId>/...` に保存する。

CREATE TABLE IF NOT EXISTS meeting_minute_drafts (
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  images jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

ALTER TABLE meeting_minute_drafts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_role_all_meeting_minute_drafts ON meeting_minute_drafts;
CREATE POLICY service_role_all_meeting_minute_drafts ON meeting_minute_drafts
  FOR ALL TO service_role USING (true) WITH CHECK (true);
