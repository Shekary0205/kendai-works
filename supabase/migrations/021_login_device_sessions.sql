-- ログイン端末管理 (auth.sessions ベース)
--
-- auth スキーマは PostgREST から直接読めないため、service_role 専用の
-- SECURITY DEFINER 関数を経由して Edge Function からのみ利用する。
-- セッション行を削除すると GoTrue は次回の getUser / トークン更新で 401 を
-- 返すため、その端末は即座に強制ログアウトされる (refresh_tokens は
-- session_id 経由で連動失効する)。
--
-- 適用方法 (移行履歴が不一致のため db push は使わない):
--   npx supabase db query --linked "$(cat supabase/migrations/021_login_device_sessions.sql)"

-- 自分のログインセッション (端末) 一覧
create or replace function public.list_user_sessions(p_user_id uuid)
returns table (
  id uuid,
  created_at timestamptz,
  last_active timestamptz,
  user_agent text,
  ip text
)
language sql
security definer
set search_path = ''
as $$
  select
    s.id,
    s.created_at,
    -- refreshed_at は timestamp without time zone (UTC) なので timestamptz に変換して比較
    greatest(s.updated_at, coalesce(s.refreshed_at at time zone 'utc', s.updated_at)) as last_active,
    s.user_agent,
    host(s.ip) as ip
  from auth.sessions s
  where s.user_id = p_user_id
  order by 3 desc;
$$;

revoke all on function public.list_user_sessions(uuid) from public;
revoke all on function public.list_user_sessions(uuid) from anon;
revoke all on function public.list_user_sessions(uuid) from authenticated;
grant execute on function public.list_user_sessions(uuid) to service_role;

-- 指定セッションを失効させる (本人所有のもののみ)。削除できたら true。
create or replace function public.revoke_user_session(p_user_id uuid, p_session_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count int;
begin
  delete from auth.sessions
  where id = p_session_id and user_id = p_user_id;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function public.revoke_user_session(uuid, uuid) from public;
revoke all on function public.revoke_user_session(uuid, uuid) from anon;
revoke all on function public.revoke_user_session(uuid, uuid) from authenticated;
grant execute on function public.revoke_user_session(uuid, uuid) to service_role;
