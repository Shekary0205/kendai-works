-- 052: Gmail 機能の廃止 (2026-11-24 シェカリさん決定)
-- 画面 (PR 67) と Edge の Gmail API を外したあとに適用する。
-- 連携済みの団体の refresh_token は、この適用より前に Google 側で取り消し (revoke) 済みであること。
-- Google認証 (organization_totp_secrets / google_login_records) と Google Drive (サービスアカウント) は
-- これらの表を使っていない。
BEGIN;
DROP TABLE IF EXISTS public.gmail_draft_approval_grants;
DROP TABLE IF EXISTS public.gmail_draft_approvals;
DROP TABLE IF EXISTS public.gmail_unreplied_dismissed;
DROP TABLE IF EXISTS public.organization_gmail_tokens;
DROP TABLE IF EXISTS public.user_gmail_tokens;
COMMIT;
