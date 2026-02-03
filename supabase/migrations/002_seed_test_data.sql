-- テストデータのセットアップ
-- Supabase Dashboard → SQL Editor で実行してください

-- 注意: このSQLはテーブル作成後に実行してください
-- 001_create_organization_members.sql を先に実行する必要があります

-- =====================================================
-- テストユーザーのセットアップ方法
-- =====================================================

-- 方法1: API経由でセットアップ（推奨）
-- Edge Functionsをデプロイ後、以下のエンドポイントをPOSTリクエストで呼び出す:
-- POST https://[PROJECT_ID].supabase.co/functions/v1/make-server-04680042/setup/test-account
--
-- これにより以下が自動的に行われます:
-- - メールアドレス: test@test
-- - パスワード: test2026
-- - 5つの団体に管理者として登録

-- 方法2: SQL + Dashboard で手動セットアップ
-- Step 1: Supabase Dashboard → Authentication → Users → Add User で作成
--   Email: test@test
--   Password: test2026
--   Auto Confirm User: ON
--
-- Step 2: 作成されたユーザーのIDをコピー（UUID形式）
--
-- Step 3: 以下のSQLの 'YOUR_USER_ID_HERE' を実際のIDに置き換えて実行

/*
-- テストユーザーのIDを置き換えてください
DO $$
DECLARE
  test_user_id UUID := 'YOUR_USER_ID_HERE'; -- ここを実際のユーザーIDに置き換え
BEGIN
  -- 既存のメンバーシップを削除（再実行時のため）
  DELETE FROM organization_members WHERE user_id = test_user_id;

  -- 5つの団体に管理者として追加
  INSERT INTO organization_members (user_id, organization_id, organization_name, role, joined_at)
  VALUES
    (test_user_id, 'org-001', '学友会執行部', 'admin', NOW()),
    (test_user_id, 'org-002', '藤龍祭実行委員会', 'admin', NOW()),
    (test_user_id, 'org-003', '体育祭実行委員会', 'admin', NOW()),
    (test_user_id, 'org-004', 'KPAL', 'admin', NOW()),
    (test_user_id, 'org-005', '部長会', 'admin', NOW())
  ON CONFLICT (user_id, organization_id) DO UPDATE SET role = 'admin';

  RAISE NOTICE 'テストユーザー % を5つの団体に管理者として追加しました', test_user_id;
END $$;
*/

-- =====================================================
-- テストアカウント情報
-- =====================================================
-- メールアドレス: test@test
-- パスワード: test2026
-- 役割: 全団体の管理者
--
-- 団体一覧:
-- 1. 学友会執行部 (org-001)
-- 2. 藤龍祭実行委員会 (org-002)
-- 3. 体育祭実行委員会 (org-003)
-- 4. KPAL (org-004)
-- 5. 部長会 (org-005)
