


SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


CREATE SCHEMA IF NOT EXISTS "public";


ALTER SCHEMA "public" OWNER TO "pg_database_owner";


COMMENT ON SCHEMA "public" IS 'standard public schema';



CREATE OR REPLACE FUNCTION "public"."announcement_reaction_counts"("p_announcement_ids" "uuid"[]) RETURNS TABLE("announcement_id" "uuid", "emoji" "text", "cnt" bigint)
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT r.announcement_id, r.emoji, count(*)::bigint
  FROM public.announcement_reactions r
  WHERE r.announcement_id = ANY(p_announcement_ids)
    AND EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.user_id = (SELECT auth.uid())
        AND m.organization_id = r.organization_id
    )
  GROUP BY r.announcement_id, r.emoji;
$$;


ALTER FUNCTION "public"."announcement_reaction_counts"("p_announcement_ids" "uuid"[]) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."board_reaction_counts"("p_post_ids" "uuid"[]) RETURNS TABLE("post_id" "uuid", "emoji" "text", "cnt" bigint)
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT r.post_id, r.emoji, count(*)::bigint
  FROM public.board_reactions r
  WHERE r.post_id = ANY(p_post_ids)
    AND EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.user_id = (SELECT auth.uid())
        AND m.organization_id = r.organization_id
    )
  GROUP BY r.post_id, r.emoji;
$$;


ALTER FUNCTION "public"."board_reaction_counts"("p_post_ids" "uuid"[]) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."change_festival_password"("p_id" "text", "p_old" "text", "p_new" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'extensions'
    AS $$
declare
  v_ok boolean;
begin
  if p_new is null or length(p_new) < 8 then
    raise exception 'password too short';
  end if;

  select (password_hash = crypt(p_old, password_hash))
    into v_ok
    from public.festival_secrets
   where id = p_id;

  if v_ok is not true then
    raise exception 'invalid password' using errcode = '28000';
  end if;

  update public.festival_secrets
     set password_hash = crypt(p_new, gen_salt('bf', 10))
   where id = p_id;

  return jsonb_build_object('ok', true);
end;
$$;


ALTER FUNCTION "public"."change_festival_password"("p_id" "text", "p_old" "text", "p_new" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."create_organization_with_defaults"("p_name" "text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_org_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  insert into public.organizations (name, invite_code, created_by)
  values (p_name, public.generate_invite_code(10), auth.uid())
  returning id into v_org_id;

  insert into public.members (org_id, user_id, role, title)
  values (v_org_id, auth.uid(), 'admin', null);

  insert into public.chat_rooms (org_id, name, created_by)
  values (v_org_id, 'general', auth.uid())
  on conflict (org_id, name) do nothing;

  return v_org_id;
end;
$$;


ALTER FUNCTION "public"."create_organization_with_defaults"("p_name" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."delete_member_departments_on_member_delete"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  DELETE FROM public.organization_member_departments
  WHERE organization_id = OLD.organization_id
    AND user_id = OLD.user_id;
  RETURN OLD;
END;
$$;


ALTER FUNCTION "public"."delete_member_departments_on_member_delete"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."event_organization_id"("p_event_id" "uuid") RETURNS "text"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT organization_id FROM public.events WHERE id = p_event_id;
$$;


ALTER FUNCTION "public"."event_organization_id"("p_event_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."generate_invite_code"("len" integer DEFAULT 10) RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
declare
  chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  out text := '';
  i int;
begin
  if len < 6 then len := 6; end if;
  for i in 1..len loop
    out := out || substr(chars, 1 + floor(random() * length(chars))::int, 1);
  end loop;
  return out;
end;
$$;


ALTER FUNCTION "public"."generate_invite_code"("len" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."handle_new_user"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  insert into public.profiles (user_id, user_name, created_at, updated_at)
  values (new.id, coalesce(new.raw_user_meta_data->>'user_name', 'no-name'), now(), now())
  on conflict (user_id) do nothing;

  return new;
end;
$$;


ALTER FUNCTION "public"."handle_new_user"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_admin"("p_org_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.members m
    where m.org_id = p_org_id
      and m.user_id = auth.uid()
      and m.role = 'admin'
  );
$$;


ALTER FUNCTION "public"."is_admin"("p_org_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_member"("p_org_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.members m
    where m.org_id = p_org_id
      and m.user_id = auth.uid()
  );
$$;


ALTER FUNCTION "public"."is_member"("p_org_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_org_admin"("p_org_id" "text") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.organization_members m
    where m.organization_id = p_org_id
      and m.user_id = auth.uid()
      and m.role = 'admin'
  );
$$;


ALTER FUNCTION "public"."is_org_admin"("p_org_id" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_org_member"("p_org_id" "text") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.organization_members m
    where m.organization_id = p_org_id
      and m.user_id = auth.uid()
  );
$$;


ALTER FUNCTION "public"."is_org_member"("p_org_id" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."join_organization"("p_invite_code" "text", "p_title" "text" DEFAULT NULL::"text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_org_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  select o.id into v_org_id
  from public.organizations o
  where o.invite_code = p_invite_code;

  if v_org_id is null then
    raise exception 'Invalid invite code';
  end if;

  insert into public.members (org_id, user_id, role, title)
  values (v_org_id, auth.uid(), 'member', p_title)
  on conflict (org_id, user_id) do nothing;

  return v_org_id;
end;
$$;


ALTER FUNCTION "public"."join_organization"("p_invite_code" "text", "p_title" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."publish_festival"("p_id" "text", "p_password" "text", "p_title" "text", "p_data" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'extensions'
    AS $$
declare
  v_ok boolean;
  v_now timestamptz := now();
begin
  select (password_hash = crypt(p_password, password_hash))
    into v_ok
    from public.festival_secrets
   where id = p_id;

  if v_ok is not true then
    raise exception 'invalid password' using errcode = '28000';
  end if;

  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'invalid data';
  end if;

  insert into public.festival_projects (id, title, data, updated_at)
  values (p_id, p_title, p_data, v_now)
  on conflict (id) do update
    set title = excluded.title,
        data = excluded.data,
        updated_at = v_now;

  return jsonb_build_object('ok', true, 'updated_at', v_now);
end;
$$;


ALTER FUNCTION "public"."publish_festival"("p_id" "text", "p_password" "text", "p_title" "text", "p_data" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."set_updated_at"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;


ALTER FUNCTION "public"."set_updated_at"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."survey_form_responses_count_sync"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.survey_forms SET response_count = response_count + 1, updated_at = now() WHERE id = NEW.survey_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.survey_forms SET response_count = GREATEST(response_count - 1, 0), updated_at = now() WHERE id = OLD.survey_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;


ALTER FUNCTION "public"."survey_form_responses_count_sync"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."toryusai_save_allow"("p_actor" "text", "p_action" "text") RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
declare
  current_bucket timestamptz := date_trunc('minute', now());
  current_hits integer;
begin
  insert into toryusai_private.save_limits as limits (actor, action, bucket, hits)
  values (p_actor, p_action, current_bucket, 1)
  on conflict (actor, action) do update
  set bucket = excluded.bucket,
      hits = case when limits.bucket = excluded.bucket then limits.hits + 1 else 1 end
  returning hits into current_hits;
  return current_hits <= case when p_action = 'create' then 60 else 120 end;
end;
$$;


ALTER FUNCTION "public"."toryusai_save_allow"("p_actor" "text", "p_action" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."toryusai_save_create"("p_code" "text", "p_backup" "text") RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
begin
  insert into toryusai_private.saves (code, backup) values (p_code, p_backup)
  on conflict (code) do nothing;
  return found;
end;
$$;


ALTER FUNCTION "public"."toryusai_save_create"("p_code" "text", "p_backup" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."toryusai_save_read"("p_code" "text") RETURNS "text"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  select backup from toryusai_private.saves where code = p_code;
$$;


ALTER FUNCTION "public"."toryusai_save_read"("p_code" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."verify_participant"("p_id" "text", "p_name" "text") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public', 'extensions'
    AS $$
  select exists (
    select 1 from public.accounts
     where student_id = p_id
       and name = p_name
  );
$$;


ALTER FUNCTION "public"."verify_participant"("p_id" "text", "p_name" "text") OWNER TO "postgres";

SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."accounts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "student_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "user_agent" "text"
);


ALTER TABLE "public"."accounts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."announcement_reactions" (
    "announcement_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "emoji" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."announcement_reactions" REPLICA IDENTITY FULL;


ALTER TABLE "public"."announcement_reactions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."announcement_reads" (
    "announcement_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "user_name" "text",
    "read_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."announcement_reads" REPLICA IDENTITY FULL;


ALTER TABLE "public"."announcement_reads" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."board_comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "board_post_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."board_comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."board_posts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" NOT NULL,
    "content" "text" DEFAULT ''::"text" NOT NULL,
    "visibility" "text" DEFAULT 'organization'::"text" NOT NULL,
    "department" "text",
    "image_paths" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "departments" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "member_ids" "uuid"[] DEFAULT '{}'::"uuid"[] NOT NULL,
    "pinned" boolean DEFAULT false NOT NULL,
    "pinned_at" timestamp with time zone,
    CONSTRAINT "board_posts_visibility_check" CHECK (("visibility" = ANY (ARRAY['organization'::"text", 'department'::"text", 'members'::"text"])))
);


ALTER TABLE "public"."board_posts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."board_reactions" (
    "post_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "emoji" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."board_reactions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."budget_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "description" "text",
    "budget_amount" numeric(12,0) DEFAULT 0 NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_by_name" "text",
    "approved_by" "uuid",
    "approved_by_name" "text",
    "approved_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "delete_requested_by" "uuid",
    "delete_requested_by_name" "text",
    "delete_requested_at" timestamp with time zone,
    "previous_status" "text",
    CONSTRAINT "budget_items_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'approved'::"text", 'rejected'::"text", 'delete_requested'::"text"])))
);


ALTER TABLE "public"."budget_items" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_group_members" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "group_id" "uuid" NOT NULL,
    "user_id" "text" NOT NULL,
    "joined_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."chat_group_members" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_group_message_reactions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "message_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "emoji" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."chat_group_message_reactions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_group_message_reads" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "message_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "read_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."chat_group_message_reads" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_group_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "group_id" "uuid" NOT NULL,
    "sender_id" "text" NOT NULL,
    "message_type" character varying(20) DEFAULT 'text'::character varying NOT NULL,
    "content" "text",
    "file_path" "text",
    "file_name" character varying(255),
    "file_url" "text",
    "file_size" integer,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "mentions" "jsonb",
    "reply_to_id" "uuid",
    "stamp_url" "text",
    "reply_to_content" "text",
    "reply_to_sender_name" "text",
    CONSTRAINT "chat_group_messages_message_type_check" CHECK ((("message_type")::"text" = ANY (ARRAY['text'::"text", 'file'::"text", 'image'::"text", 'video'::"text", 'deleted'::"text", 'stamp'::"text", 'survey_share'::"text", 'note_share'::"text", 'task_share'::"text"])))
);


ALTER TABLE "public"."chat_group_messages" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_groups" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" character varying(100) NOT NULL,
    "icon_path" "text",
    "icon_url" "text",
    "created_by" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."chat_groups" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_message_reactions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "message_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "emoji" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."chat_message_reactions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "sender_id" "uuid" NOT NULL,
    "receiver_id" "uuid" NOT NULL,
    "message_type" "text" NOT NULL,
    "content" "text",
    "file_path" "text",
    "file_name" "text",
    "file_url" "text",
    "file_size" bigint,
    "task_id" "uuid",
    "task_title" "text",
    "task_description" "text",
    "task_assignee" "text",
    "task_due_date" "date",
    "task_location" "text",
    "is_read" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "mentions" "jsonb",
    "reply_to_id" "uuid",
    "stamp_url" "text",
    "reply_to_content" "text",
    "reply_to_sender_name" "text",
    CONSTRAINT "chat_messages_message_type_check" CHECK (("message_type" = ANY (ARRAY['text'::"text", 'file'::"text", 'image'::"text", 'video'::"text", 'task'::"text", 'deleted'::"text", 'stamp'::"text", 'survey_share'::"text", 'note_share'::"text", 'task_share'::"text"])))
);


ALTER TABLE "public"."chat_messages" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_rooms" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "org_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."chat_rooms" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."cleared_departments" (
    "student_id" "text" NOT NULL,
    "department_id" "text" NOT NULL,
    "cleared_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."cleared_departments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."drive_access_log" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "drive_file_id" "text" NOT NULL,
    "file_name" "text",
    "mime_type" "text",
    "via" "text",
    "accessed_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."drive_access_log" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."equipment" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" character varying(255) NOT NULL,
    "category" character varying(100),
    "quantity" integer DEFAULT 1 NOT NULL,
    "unit" character varying(50) DEFAULT '個'::character varying,
    "location" character varying(255),
    "status" character varying(50) DEFAULT 'available'::character varying,
    "lending_to" character varying(255),
    "purchase_date" "date",
    "purchase_price" integer,
    "notes" "text",
    "created_by" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "image_url" "text"
);


ALTER TABLE "public"."equipment" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."equipment_categories" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."equipment_categories" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."equipment_history" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "equipment_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "changed_by" "uuid" NOT NULL,
    "changed_by_name" "text" NOT NULL,
    "change_type" "text" NOT NULL,
    "changes" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "equipment_history_change_type_check" CHECK (("change_type" = ANY (ARRAY['create'::"text", 'update'::"text", 'delete'::"text"])))
);


ALTER TABLE "public"."equipment_history" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."event_attendance" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "attended_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."event_attendance" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."event_comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."event_comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."event_hopefuls" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."event_hopefuls" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."event_minute_links" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "uuid" NOT NULL,
    "minute_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."event_minute_links" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."event_participants" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."event_participants" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."event_shared_organizations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "uuid" NOT NULL,
    "shared_organization_id" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."event_shared_organizations" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."events" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "event_date" "date" NOT NULL,
    "start_time" time without time zone NOT NULL,
    "end_time" time without time zone NOT NULL,
    "color" "text" DEFAULT 'bg-blue-500'::"text",
    "location" "text",
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "participating_organizations" "text",
    "participants_only" boolean DEFAULT false NOT NULL
);


ALTER TABLE "public"."events" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."expense_categories" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "color" "text" DEFAULT '#3B82F6'::"text" NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "created_by" "uuid",
    "created_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "expense_categories_color_format" CHECK (("color" ~ '^#[0-9A-Fa-f]{6}$'::"text")),
    CONSTRAINT "expense_categories_name_length" CHECK ((("char_length"("name") >= 1) AND ("char_length"("name") <= 30)))
);


ALTER TABLE "public"."expense_categories" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."expense_purchases" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "expense_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "amount" numeric DEFAULT 0 NOT NULL,
    "note" "text",
    "created_by" "uuid",
    "created_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "memo" "text"
);


ALTER TABLE "public"."expense_purchases" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."expense_receipts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "expense_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "file_name" "text" NOT NULL,
    "file_path" "text" NOT NULL,
    "file_size" integer,
    "uploaded_by" "uuid" NOT NULL,
    "uploaded_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "purchase_id" "uuid"
);


ALTER TABLE "public"."expense_receipts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."expense_requests" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "budget_item_id" "uuid" NOT NULL,
    "title" "text" NOT NULL,
    "items" "text" NOT NULL,
    "amount" numeric(12,0) NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_by_name" "text",
    "approved_by" "uuid",
    "approved_by_name" "text",
    "approved_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "change_amount" numeric(12,0) DEFAULT 0,
    "settled_amount" numeric(12,0),
    "settled_by" "uuid",
    "settled_by_name" "text",
    "settled_at" timestamp with time zone,
    "payment_method" "text",
    "delete_requested_by" "uuid",
    "delete_requested_by_name" "text",
    "delete_requested_at" timestamp with time zone,
    "previous_status" "text",
    "settlement_approved_by" "uuid",
    "settlement_approved_by_name" "text",
    "settlement_approved_at" timestamp with time zone,
    "workflow_stage" "text",
    "workflow_updated_at" timestamp with time zone,
    "workflow_updated_by_name" "text",
    "category_id" "uuid",
    "resubmitted_at" timestamp with time zone,
    "resubmitted_by_name" "text",
    "revision" integer DEFAULT 0 NOT NULL,
    CONSTRAINT "expense_requests_payment_method_check" CHECK ((("payment_method" IS NULL) OR ("payment_method" = ANY (ARRAY['cash'::"text", 'transfer'::"text", 'remittance'::"text"])))),
    CONSTRAINT "expense_requests_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'approved'::"text", 'rejected'::"text", 'delete_requested'::"text", 'settlement_pending'::"text", 'settlement_review'::"text", 'settled'::"text"])))
);


ALTER TABLE "public"."expense_requests" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."festival_projects" (
    "id" "text" NOT NULL,
    "title" "text",
    "data" "jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."festival_projects" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."festival_secrets" (
    "id" "text" NOT NULL,
    "password_hash" "text" NOT NULL
);


ALTER TABLE "public"."festival_secrets" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."fully_cleared_users" (
    "student_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "cleared_count" integer DEFAULT 0 NOT NULL,
    "fully_cleared_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."fully_cleared_users" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."gmail_draft_approval_grants" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "approval_id" "uuid" NOT NULL,
    "approver_user_id" "uuid" NOT NULL,
    "approved_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."gmail_draft_approval_grants" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."gmail_draft_approvals" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "draft_id" "text" NOT NULL,
    "draft_owner_user_id" "uuid" NOT NULL,
    "subject" "text",
    "to_recipients" "text",
    "body_preview" "text",
    "message_id" "text",
    "sent_at" timestamp with time zone,
    "shared_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."gmail_draft_approvals" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."gmail_unreplied_dismissed" (
    "organization_id" "text" NOT NULL,
    "thread_id" "text" NOT NULL,
    "dismissed_by_user_id" "uuid",
    "dismissed_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."gmail_unreplied_dismissed" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."google_login_records" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "user_name" "text",
    "ip" "text",
    "user_agent" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "ended_at" timestamp with time zone,
    "last_code_at" timestamp with time zone,
    "login_device" "text",
    "login_device_detail" "jsonb"
);


ALTER TABLE "public"."google_login_records" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."income_receipt_settings" (
    "organization_id" "text" NOT NULL,
    "fiscal_year" integer NOT NULL,
    "next_seq" integer DEFAULT 1 NOT NULL,
    "updated_by_name" "text",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "income_receipt_settings_next_seq_range" CHECK ((("next_seq" >= 1) AND ("next_seq" <= 999999)))
);


ALTER TABLE "public"."income_receipt_settings" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."income_receipts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "income_id" "uuid",
    "item_id" "text" NOT NULL,
    "fiscal_year" integer NOT NULL,
    "seq" integer NOT NULL,
    "receipt_number" "text" NOT NULL,
    "recipient" "text" NOT NULL,
    "honorific" "text" DEFAULT '御中'::"text" NOT NULL,
    "amount" bigint NOT NULL,
    "received_date" "date" NOT NULL,
    "method" "text" NOT NULL,
    "issued_date" "date" NOT NULL,
    "issued_by" "uuid",
    "issued_by_name" "text",
    "voided_at" timestamp with time zone,
    "voided_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "income_receipts_amount_positive" CHECK (("amount" > 0)),
    CONSTRAINT "income_receipts_honorific_check" CHECK (("honorific" = ANY (ARRAY['御中'::"text", '様'::"text"]))),
    CONSTRAINT "income_receipts_recipient_length" CHECK ((("char_length"("recipient") >= 1) AND ("char_length"("recipient") <= 60))),
    CONSTRAINT "income_receipts_seq_positive" CHECK (("seq" > 0))
);


ALTER TABLE "public"."income_receipts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."income_reports" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "department" "text",
    "report_date" "date" NOT NULL,
    "items" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "total_amount" bigint DEFAULT 0 NOT NULL,
    "attachments" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "attachment_other" "text",
    "remarks" "text",
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "confirmed_by" "uuid",
    "confirmed_by_name" "text",
    "confirmed_at" timestamp with time zone,
    "revision" integer DEFAULT 0 NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_by_name" "text",
    "updated_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "title" "text",
    CONSTRAINT "income_reports_department_length" CHECK ((("department" IS NULL) OR (("char_length"("department") >= 1) AND ("char_length"("department") <= 50)))),
    CONSTRAINT "income_reports_items_is_array" CHECK (("jsonb_typeof"("items") = 'array'::"text")),
    CONSTRAINT "income_reports_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'confirmed'::"text"]))),
    CONSTRAINT "income_reports_title_length" CHECK ((("title" IS NULL) OR (("char_length"("title") >= 1) AND ("char_length"("title") <= 100)))),
    CONSTRAINT "income_reports_total_nonnegative" CHECK (("total_amount" >= 0))
);


ALTER TABLE "public"."income_reports" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."kv_store_04680042" (
    "key" "text" NOT NULL,
    "value" "jsonb" NOT NULL
);


ALTER TABLE "public"."kv_store_04680042" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."kv_store_04680042_survey_bak" (
    "key" "text",
    "value" "jsonb"
);


ALTER TABLE "public"."kv_store_04680042_survey_bak" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."manual_categories" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "color" "text" DEFAULT '#3B82F6'::"text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."manual_categories" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."manual_shared_members" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "manual_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."manual_shared_members" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."manuals" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "category" "text" NOT NULL,
    "share_type" "text" NOT NULL,
    "file_path" "text" NOT NULL,
    "file_name" "text" NOT NULL,
    "file_size" bigint,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "manuals_share_type_check" CHECK (("share_type" = ANY (ARRAY['all'::"text", 'admin'::"text", 'specific'::"text"])))
);


ALTER TABLE "public"."manuals" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."meeting_minute_categories" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."meeting_minute_categories" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."meeting_minute_drafts" (
    "organization_id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "payload" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "images" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."meeting_minute_drafts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."meeting_minutes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "department" "text" NOT NULL,
    "meeting_date" timestamp with time zone NOT NULL,
    "location" "text" NOT NULL,
    "title" "text" NOT NULL,
    "today_content" "text" NOT NULL,
    "completed_work" "text",
    "in_progress_work" "text",
    "next_actions" "text",
    "announcements" "text",
    "questions_ideas" "text",
    "free_text" "text",
    "pdf_path" "text",
    "created_by" "uuid" NOT NULL,
    "created_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "image_paths" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "external_url" "text",
    "is_external" boolean DEFAULT false
);


ALTER TABLE "public"."meeting_minutes" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."members" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "org_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "text" NOT NULL,
    "title" "text",
    "joined_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "members_role_check" CHECK (("role" = ANY (ARRAY['admin'::"text", 'member'::"text"])))
);


ALTER TABLE "public"."members" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."notification_recipients" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "org_id" "uuid" NOT NULL,
    "notification_id" "uuid" NOT NULL,
    "recipient_user_id" "uuid" NOT NULL,
    "read_at" timestamp with time zone
);


ALTER TABLE "public"."notification_recipients" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."notifications" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "organization_id" "text" NOT NULL,
    "type" character varying(50) NOT NULL,
    "title" character varying(255) NOT NULL,
    "message" "text",
    "link" "text",
    "is_read" boolean DEFAULT false,
    "sender_id" "text",
    "sender_name" character varying(100),
    "related_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."notifications" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_announcements" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" character varying(255) NOT NULL,
    "description" "text",
    "color" character varying(50) DEFAULT 'blue'::character varying NOT NULL,
    "created_by" "text" NOT NULL,
    "created_by_name" character varying(100),
    "is_approved" boolean DEFAULT false,
    "approved_by" "text",
    "approved_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."organization_announcements" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_departments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."organization_departments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_drive_pins" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "drive_file_id" "text" NOT NULL,
    "name" "text",
    "mime_type" "text",
    "web_view_link" "text",
    "icon_link" "text",
    "pinned_by" "uuid",
    "pinned_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."organization_drive_pins" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_drive_settings" (
    "organization_id" "text" NOT NULL,
    "root_folder_id" "text" NOT NULL,
    "root_folder_name" "text",
    "root_folder_url" "text",
    "configured_by" "uuid",
    "configured_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."organization_drive_settings" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_gmail_tokens" (
    "organization_id" "text" NOT NULL,
    "email" "text" NOT NULL,
    "refresh_token" "text" NOT NULL,
    "access_token" "text",
    "token_expires_at" timestamp with time zone,
    "scope" "text",
    "connected_by" "uuid",
    "connected_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."organization_gmail_tokens" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_member_departments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "department" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."organization_member_departments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_members" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "organization_name" "text" NOT NULL,
    "role" "text" DEFAULT 'member'::"text" NOT NULL,
    "joined_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "invited_by" "uuid",
    "position" "text",
    CONSTRAINT "organization_members_role_check" CHECK (("role" = ANY (ARRAY['admin'::"text", 'member'::"text", 'accountant'::"text", 'secretary'::"text", 'attendance_manager'::"text"])))
);


ALTER TABLE "public"."organization_members" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organization_totp_secrets" (
    "organization_id" "text" NOT NULL,
    "secret" "text" NOT NULL,
    "label" "text",
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."organization_totp_secrets" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."organizations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "invite_code" "text" DEFAULT "public"."generate_invite_code"(10) NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."organizations" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."profiles" (
    "user_id" "uuid" NOT NULL,
    "user_name" "text" NOT NULL,
    "icon_url" "text",
    "busy_level" smallint,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "profiles_busy_level_check" CHECK ((("busy_level" IS NULL) OR (("busy_level" >= 0) AND ("busy_level" <= 100))))
);


ALTER TABLE "public"."profiles" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."project_assignees" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."project_assignees" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."project_comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."project_comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."project_note_comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "note_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."project_note_comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."project_notes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "title" "text" NOT NULL,
    "content" "text",
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."project_notes" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."project_tasks" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "project_id" "uuid" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text" DEFAULT ''::"text",
    "completed" boolean DEFAULT false,
    "due_date" "date",
    "location" "text" DEFAULT ''::"text",
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "todo_id" "uuid"
);


ALTER TABLE "public"."project_tasks" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."projects" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text" DEFAULT ''::"text",
    "status" "text" DEFAULT 'planning'::"text",
    "priority" "text" DEFAULT 'medium'::"text",
    "start_date" "date",
    "due_date" "date",
    "progress" integer DEFAULT 0,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "drive_folder_id" "text",
    "drive_folder_url" "text",
    "drive_folder_name" "text",
    "department" "text",
    "departments" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    CONSTRAINT "projects_priority_check" CHECK (("priority" = ANY (ARRAY['low'::"text", 'medium'::"text", 'high'::"text"]))),
    CONSTRAINT "projects_status_check" CHECK (("status" = ANY (ARRAY['planning'::"text", 'in-progress'::"text", 'on-hold'::"text", 'completed'::"text"])))
);


ALTER TABLE "public"."projects" OWNER TO "postgres";


CREATE OR REPLACE VIEW "public"."public_user_profiles" AS
 SELECT "id",
    COALESCE("email", ''::character varying) AS "email",
    COALESCE(("raw_user_meta_data" ->> 'name'::"text"), ''::"text") AS "name",
    COALESCE(("raw_user_meta_data" ->> 'profile_image_url'::"text"), ("raw_user_meta_data" ->> 'profileImageUrl'::"text"), ''::"text") AS "profile_image_url",
    COALESCE(("raw_user_meta_data" ->> 'faculty'::"text"), ''::"text") AS "faculty",
    COALESCE(("raw_user_meta_data" ->> 'department'::"text"), ''::"text") AS "department",
    COALESCE(("raw_user_meta_data" ->> 'course'::"text"), ''::"text") AS "course",
    COALESCE(("raw_user_meta_data" ->> 'grade'::"text"), ''::"text") AS "grade",
    COALESCE((("raw_user_meta_data" ->> 'busynessLevel'::"text"))::integer, 3) AS "busyness_level",
    COALESCE(("raw_user_meta_data" ->> 'livingSituation'::"text"), ''::"text") AS "living_situation"
   FROM "auth"."users" "u";


ALTER VIEW "public"."public_user_profiles" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."push_subscriptions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "text" NOT NULL,
    "organization_id" "text" NOT NULL,
    "endpoint" "text" NOT NULL,
    "p256dh" "text" NOT NULL,
    "auth" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."push_subscriptions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."schedule_poll_responses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "poll_id" "uuid" NOT NULL,
    "user_id" "uuid",
    "respondent_name" "text" NOT NULL,
    "comment" "text",
    "marks" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "edit_token" "uuid" DEFAULT "gen_random_uuid"() NOT NULL
);


ALTER TABLE "public"."schedule_poll_responses" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."schedule_polls" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "candidates" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "public_token" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_by_name" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "deadline" timestamp with time zone,
    "target_user_ids" "uuid"[] DEFAULT '{}'::"uuid"[] NOT NULL,
    "reminded_at" timestamp with time zone,
    CONSTRAINT "schedule_polls_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'closed'::"text"])))
);


ALTER TABLE "public"."schedule_polls" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."shared_surveys" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "survey_id" "text" NOT NULL,
    "source_organization_id" "text" NOT NULL,
    "source_organization_name" "text" NOT NULL,
    "target_organization_id" "text" NOT NULL,
    "target_organization_name" "text" NOT NULL,
    "shared_by" "uuid" NOT NULL,
    "shared_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."shared_surveys" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."subtasks" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "todo_id" "uuid" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text",
    "completed" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."subtasks" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."survey_form_responses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "survey_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "user_id" "uuid",
    "respondent_name" "text" DEFAULT ''::"text" NOT NULL,
    "respondent_email" "text",
    "respondent_organization_id" "text",
    "respondent_organization_name" "text",
    "channel" "text" DEFAULT 'app'::"text" NOT NULL,
    "dedupe_key" "text" NOT NULL,
    "edit_token" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "external_response_id" "text",
    "answers" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "submitted_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "survey_form_responses_channel_check" CHECK (("channel" = ANY (ARRAY['app'::"text", 'public'::"text", 'google_form'::"text"])))
);


ALTER TABLE "public"."survey_form_responses" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."survey_forms" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" DEFAULT ''::"text" NOT NULL,
    "description" "text" DEFAULT ''::"text" NOT NULL,
    "source_type" "text" DEFAULT 'native'::"text" NOT NULL,
    "schema" "jsonb" DEFAULT '{"version": 2, "sections": []}'::"jsonb" NOT NULL,
    "settings" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "google_form" "jsonb",
    "status" "text" DEFAULT 'draft'::"text" NOT NULL,
    "closed_at" timestamp with time zone,
    "published_at" timestamp with time zone,
    "public_token" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "response_count" integer DEFAULT 0 NOT NULL,
    "created_by" "uuid",
    "created_by_name" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "survey_forms_source_type_check" CHECK (("source_type" = ANY (ARRAY['native'::"text", 'google_form'::"text"]))),
    CONSTRAINT "survey_forms_status_check" CHECK (("status" = ANY (ARRAY['draft'::"text", 'active'::"text", 'closed'::"text"])))
);


ALTER TABLE "public"."survey_forms" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."survey_responses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "student_id" "text",
    "name" "text",
    "department_id" "text" NOT NULL,
    "enjoyment" "text",
    "length_feedback" "text",
    "replay" "text",
    "comment" "text",
    "user_agent" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."survey_responses" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."task_assignees" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "task_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."task_assignees" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."task_comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "task_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."task_comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."todo_assignees" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "todo_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."todo_assignees" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."todo_categories" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "color" "text" DEFAULT '#3B82F6'::"text" NOT NULL,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."todo_categories" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."todo_comments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "todo_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."todo_comments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."todos" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "organization_id" "text" NOT NULL,
    "title" "text" NOT NULL,
    "description" "text" DEFAULT ''::"text",
    "due_date" timestamp with time zone,
    "location" "text" DEFAULT ''::"text",
    "project_id" "uuid",
    "category_id" "uuid",
    "completed" boolean DEFAULT false,
    "created_by" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."todos" OWNER TO "postgres";


CREATE OR REPLACE VIEW "public"."user_clear_progress" WITH ("security_invoker"='true') AS
 SELECT "a"."student_id",
    "a"."name",
    COALESCE("c"."cleared_count", (0)::bigint) AS "cleared_count",
    "c"."cleared_departments",
    "c"."last_cleared_at",
    ("f"."student_id" IS NOT NULL) AS "fully_cleared",
    "f"."fully_cleared_at",
    "a"."created_at" AS "account_created_at"
   FROM (("public"."accounts" "a"
     LEFT JOIN ( SELECT "cleared_departments"."student_id",
            "count"(*) AS "cleared_count",
            "array_agg"("cleared_departments"."department_id" ORDER BY "cleared_departments"."cleared_at") AS "cleared_departments",
            "max"("cleared_departments"."cleared_at") AS "last_cleared_at"
           FROM "public"."cleared_departments"
          GROUP BY "cleared_departments"."student_id") "c" ON (("a"."student_id" = "c"."student_id")))
     LEFT JOIN "public"."fully_cleared_users" "f" ON (("a"."student_id" = "f"."student_id")));


ALTER VIEW "public"."user_clear_progress" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."user_gmail_tokens" (
    "user_id" "uuid" NOT NULL,
    "email" "text" NOT NULL,
    "refresh_token" "text" NOT NULL,
    "access_token" "text",
    "token_expires_at" timestamp with time zone,
    "scope" "text",
    "connected_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."user_gmail_tokens" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."user_stamps" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "organization_id" "text" NOT NULL,
    "name" "text",
    "image_url" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "file_path" "text",
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."user_stamps" OWNER TO "postgres";


ALTER TABLE ONLY "public"."accounts"
    ADD CONSTRAINT "accounts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."accounts"
    ADD CONSTRAINT "accounts_student_id_key" UNIQUE ("student_id");



ALTER TABLE ONLY "public"."announcement_reactions"
    ADD CONSTRAINT "announcement_reactions_pkey" PRIMARY KEY ("announcement_id", "user_id", "emoji");



ALTER TABLE ONLY "public"."announcement_reads"
    ADD CONSTRAINT "announcement_reads_pkey" PRIMARY KEY ("announcement_id", "user_id");



ALTER TABLE ONLY "public"."board_comments"
    ADD CONSTRAINT "board_comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."board_posts"
    ADD CONSTRAINT "board_posts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."board_reactions"
    ADD CONSTRAINT "board_reactions_pkey" PRIMARY KEY ("post_id", "user_id", "emoji");



ALTER TABLE ONLY "public"."budget_items"
    ADD CONSTRAINT "budget_items_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_group_members"
    ADD CONSTRAINT "chat_group_members_group_id_user_id_key" UNIQUE ("group_id", "user_id");



ALTER TABLE ONLY "public"."chat_group_members"
    ADD CONSTRAINT "chat_group_members_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_group_message_reactions"
    ADD CONSTRAINT "chat_group_message_reactions_message_id_user_id_key" UNIQUE ("message_id", "user_id");



ALTER TABLE ONLY "public"."chat_group_message_reactions"
    ADD CONSTRAINT "chat_group_message_reactions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_group_message_reads"
    ADD CONSTRAINT "chat_group_message_reads_message_id_user_id_key" UNIQUE ("message_id", "user_id");



ALTER TABLE ONLY "public"."chat_group_message_reads"
    ADD CONSTRAINT "chat_group_message_reads_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_group_messages"
    ADD CONSTRAINT "chat_group_messages_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_groups"
    ADD CONSTRAINT "chat_groups_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_message_reactions"
    ADD CONSTRAINT "chat_message_reactions_message_id_user_id_key" UNIQUE ("message_id", "user_id");



ALTER TABLE ONLY "public"."chat_message_reactions"
    ADD CONSTRAINT "chat_message_reactions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_messages"
    ADD CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_rooms"
    ADD CONSTRAINT "chat_rooms_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."cleared_departments"
    ADD CONSTRAINT "cleared_departments_pkey" PRIMARY KEY ("student_id", "department_id");



ALTER TABLE ONLY "public"."drive_access_log"
    ADD CONSTRAINT "drive_access_log_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."equipment_categories"
    ADD CONSTRAINT "equipment_categories_organization_id_name_key" UNIQUE ("organization_id", "name");



ALTER TABLE ONLY "public"."equipment_categories"
    ADD CONSTRAINT "equipment_categories_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."equipment_history"
    ADD CONSTRAINT "equipment_history_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."equipment"
    ADD CONSTRAINT "equipment_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."event_attendance"
    ADD CONSTRAINT "event_attendance_event_id_user_id_key" UNIQUE ("event_id", "user_id");



ALTER TABLE ONLY "public"."event_attendance"
    ADD CONSTRAINT "event_attendance_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."event_comments"
    ADD CONSTRAINT "event_comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."event_hopefuls"
    ADD CONSTRAINT "event_hopefuls_event_id_user_id_key" UNIQUE ("event_id", "user_id");



ALTER TABLE ONLY "public"."event_hopefuls"
    ADD CONSTRAINT "event_hopefuls_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."event_minute_links"
    ADD CONSTRAINT "event_minute_links_event_id_minute_id_key" UNIQUE ("event_id", "minute_id");



ALTER TABLE ONLY "public"."event_minute_links"
    ADD CONSTRAINT "event_minute_links_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."event_participants"
    ADD CONSTRAINT "event_participants_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."event_shared_organizations"
    ADD CONSTRAINT "event_shared_organizations_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."events"
    ADD CONSTRAINT "events_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."expense_categories"
    ADD CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."expense_purchases"
    ADD CONSTRAINT "expense_purchases_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."expense_receipts"
    ADD CONSTRAINT "expense_receipts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."festival_projects"
    ADD CONSTRAINT "festival_projects_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."festival_secrets"
    ADD CONSTRAINT "festival_secrets_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."fully_cleared_users"
    ADD CONSTRAINT "fully_cleared_users_pkey" PRIMARY KEY ("student_id");



ALTER TABLE ONLY "public"."gmail_draft_approval_grants"
    ADD CONSTRAINT "gmail_draft_approval_grants_approval_id_approver_user_id_key" UNIQUE ("approval_id", "approver_user_id");



ALTER TABLE ONLY "public"."gmail_draft_approval_grants"
    ADD CONSTRAINT "gmail_draft_approval_grants_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."gmail_draft_approvals"
    ADD CONSTRAINT "gmail_draft_approvals_organization_id_draft_id_key" UNIQUE ("organization_id", "draft_id");



ALTER TABLE ONLY "public"."gmail_draft_approvals"
    ADD CONSTRAINT "gmail_draft_approvals_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."gmail_unreplied_dismissed"
    ADD CONSTRAINT "gmail_unreplied_dismissed_pkey" PRIMARY KEY ("organization_id", "thread_id");



ALTER TABLE ONLY "public"."google_login_records"
    ADD CONSTRAINT "google_login_records_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."income_receipt_settings"
    ADD CONSTRAINT "income_receipt_settings_pkey" PRIMARY KEY ("organization_id", "fiscal_year");



ALTER TABLE ONLY "public"."income_receipts"
    ADD CONSTRAINT "income_receipts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."income_reports"
    ADD CONSTRAINT "income_reports_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."kv_store_04680042"
    ADD CONSTRAINT "kv_store_04680042_pkey" PRIMARY KEY ("key");



ALTER TABLE ONLY "public"."manual_categories"
    ADD CONSTRAINT "manual_categories_org_name_unique" UNIQUE ("organization_id", "name");



ALTER TABLE ONLY "public"."manual_categories"
    ADD CONSTRAINT "manual_categories_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."manual_shared_members"
    ADD CONSTRAINT "manual_shared_members_manual_id_user_id_key" UNIQUE ("manual_id", "user_id");



ALTER TABLE ONLY "public"."manual_shared_members"
    ADD CONSTRAINT "manual_shared_members_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."manuals"
    ADD CONSTRAINT "manuals_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."meeting_minute_categories"
    ADD CONSTRAINT "meeting_minute_categories_organization_id_name_key" UNIQUE ("organization_id", "name");



ALTER TABLE ONLY "public"."meeting_minute_categories"
    ADD CONSTRAINT "meeting_minute_categories_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."meeting_minute_drafts"
    ADD CONSTRAINT "meeting_minute_drafts_pkey" PRIMARY KEY ("organization_id", "user_id");



ALTER TABLE ONLY "public"."meeting_minutes"
    ADD CONSTRAINT "meeting_minutes_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."members"
    ADD CONSTRAINT "members_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."notification_recipients"
    ADD CONSTRAINT "notification_recipients_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."notifications"
    ADD CONSTRAINT "notifications_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."organization_announcements"
    ADD CONSTRAINT "organization_announcements_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."organization_departments"
    ADD CONSTRAINT "organization_departments_organization_id_name_key" UNIQUE ("organization_id", "name");



ALTER TABLE ONLY "public"."organization_departments"
    ADD CONSTRAINT "organization_departments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."organization_drive_pins"
    ADD CONSTRAINT "organization_drive_pins_organization_id_drive_file_id_key" UNIQUE ("organization_id", "drive_file_id");



ALTER TABLE ONLY "public"."organization_drive_pins"
    ADD CONSTRAINT "organization_drive_pins_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."organization_drive_settings"
    ADD CONSTRAINT "organization_drive_settings_pkey" PRIMARY KEY ("organization_id");



ALTER TABLE ONLY "public"."organization_gmail_tokens"
    ADD CONSTRAINT "organization_gmail_tokens_pkey" PRIMARY KEY ("organization_id");



ALTER TABLE ONLY "public"."organization_member_departments"
    ADD CONSTRAINT "organization_member_departmen_organization_id_user_id_depar_key" UNIQUE ("organization_id", "user_id", "department");



ALTER TABLE ONLY "public"."organization_member_departments"
    ADD CONSTRAINT "organization_member_departments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_user_id_organization_id_key" UNIQUE ("user_id", "organization_id");



ALTER TABLE ONLY "public"."organization_totp_secrets"
    ADD CONSTRAINT "organization_totp_secrets_pkey" PRIMARY KEY ("organization_id");



ALTER TABLE ONLY "public"."organizations"
    ADD CONSTRAINT "organizations_invite_code_key" UNIQUE ("invite_code");



ALTER TABLE ONLY "public"."organizations"
    ADD CONSTRAINT "organizations_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_pkey" PRIMARY KEY ("user_id");



ALTER TABLE ONLY "public"."project_assignees"
    ADD CONSTRAINT "project_assignees_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."project_assignees"
    ADD CONSTRAINT "project_assignees_project_id_user_id_key" UNIQUE ("project_id", "user_id");



ALTER TABLE ONLY "public"."project_comments"
    ADD CONSTRAINT "project_comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."project_note_comments"
    ADD CONSTRAINT "project_note_comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."project_notes"
    ADD CONSTRAINT "project_notes_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."project_tasks"
    ADD CONSTRAINT "project_tasks_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."projects"
    ADD CONSTRAINT "projects_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."push_subscriptions"
    ADD CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."push_subscriptions"
    ADD CONSTRAINT "push_subscriptions_user_id_organization_id_key" UNIQUE ("user_id", "organization_id");



ALTER TABLE ONLY "public"."schedule_poll_responses"
    ADD CONSTRAINT "schedule_poll_responses_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."schedule_polls"
    ADD CONSTRAINT "schedule_polls_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."schedule_polls"
    ADD CONSTRAINT "schedule_polls_public_token_key" UNIQUE ("public_token");



ALTER TABLE ONLY "public"."shared_surveys"
    ADD CONSTRAINT "shared_surveys_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."subtasks"
    ADD CONSTRAINT "subtasks_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."survey_form_responses"
    ADD CONSTRAINT "survey_form_responses_edit_token_key" UNIQUE ("edit_token");



ALTER TABLE ONLY "public"."survey_form_responses"
    ADD CONSTRAINT "survey_form_responses_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."survey_form_responses"
    ADD CONSTRAINT "survey_form_responses_survey_id_dedupe_key_key" UNIQUE ("survey_id", "dedupe_key");



ALTER TABLE ONLY "public"."survey_forms"
    ADD CONSTRAINT "survey_forms_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."survey_forms"
    ADD CONSTRAINT "survey_forms_public_token_key" UNIQUE ("public_token");



ALTER TABLE ONLY "public"."survey_responses"
    ADD CONSTRAINT "survey_responses_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."task_assignees"
    ADD CONSTRAINT "task_assignees_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."task_assignees"
    ADD CONSTRAINT "task_assignees_task_id_user_id_key" UNIQUE ("task_id", "user_id");



ALTER TABLE ONLY "public"."task_comments"
    ADD CONSTRAINT "task_comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."todo_assignees"
    ADD CONSTRAINT "todo_assignees_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."todo_assignees"
    ADD CONSTRAINT "todo_assignees_todo_id_user_id_key" UNIQUE ("todo_id", "user_id");



ALTER TABLE ONLY "public"."todo_categories"
    ADD CONSTRAINT "todo_categories_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."todo_comments"
    ADD CONSTRAINT "todo_comments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."todos"
    ADD CONSTRAINT "todos_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_rooms"
    ADD CONSTRAINT "uq_chat_rooms" UNIQUE ("org_id", "name");



ALTER TABLE ONLY "public"."chat_rooms"
    ADD CONSTRAINT "uq_chat_rooms_id_org" UNIQUE ("id", "org_id");



ALTER TABLE ONLY "public"."event_participants"
    ADD CONSTRAINT "uq_event_participants" UNIQUE ("event_id", "user_id");



ALTER TABLE ONLY "public"."event_shared_organizations"
    ADD CONSTRAINT "uq_event_shared_orgs" UNIQUE ("event_id", "shared_organization_id");



ALTER TABLE ONLY "public"."members"
    ADD CONSTRAINT "uq_members_org_user" UNIQUE ("org_id", "user_id");



ALTER TABLE ONLY "public"."notification_recipients"
    ADD CONSTRAINT "uq_notification_recipient" UNIQUE ("notification_id", "recipient_user_id");



ALTER TABLE ONLY "public"."user_gmail_tokens"
    ADD CONSTRAINT "user_gmail_tokens_pkey" PRIMARY KEY ("user_id");



ALTER TABLE ONLY "public"."user_stamps"
    ADD CONSTRAINT "user_stamps_pkey" PRIMARY KEY ("id");



CREATE INDEX "accounts_created_at_idx" ON "public"."accounts" USING "btree" ("created_at" DESC);



CREATE INDEX "fully_cleared_users_cleared_at_idx" ON "public"."fully_cleared_users" USING "btree" ("fully_cleared_at" DESC);



CREATE INDEX "idx_announcement_reactions_ann" ON "public"."announcement_reactions" USING "btree" ("announcement_id");



CREATE INDEX "idx_announcement_reactions_org" ON "public"."announcement_reactions" USING "btree" ("organization_id", "announcement_id");



CREATE INDEX "idx_announcement_reads_org" ON "public"."announcement_reads" USING "btree" ("organization_id", "announcement_id");



CREATE INDEX "idx_announcement_reads_user" ON "public"."announcement_reads" USING "btree" ("user_id", "organization_id");



CREATE INDEX "idx_announcements_created_at" ON "public"."organization_announcements" USING "btree" ("created_at" DESC);



CREATE INDEX "idx_announcements_is_approved" ON "public"."organization_announcements" USING "btree" ("is_approved");



CREATE INDEX "idx_announcements_organization_id" ON "public"."organization_announcements" USING "btree" ("organization_id");



CREATE INDEX "idx_board_comments_post_created" ON "public"."board_comments" USING "btree" ("board_post_id", "created_at");



CREATE INDEX "idx_board_comments_post_id" ON "public"."board_comments" USING "btree" ("board_post_id");



CREATE INDEX "idx_board_comments_user_id" ON "public"."board_comments" USING "btree" ("user_id");



CREATE INDEX "idx_board_posts_created_by" ON "public"."board_posts" USING "btree" ("created_by");



CREATE INDEX "idx_board_posts_departments" ON "public"."board_posts" USING "gin" ("departments");



CREATE INDEX "idx_board_posts_member_ids" ON "public"."board_posts" USING "gin" ("member_ids");



CREATE INDEX "idx_board_posts_org_created" ON "public"."board_posts" USING "btree" ("organization_id", "created_at" DESC);



CREATE INDEX "idx_board_posts_org_dept" ON "public"."board_posts" USING "btree" ("organization_id", "department") WHERE ("department" IS NOT NULL);



CREATE INDEX "idx_board_posts_org_id" ON "public"."board_posts" USING "btree" ("organization_id");



CREATE INDEX "idx_board_posts_pinned" ON "public"."board_posts" USING "btree" ("organization_id", "pinned", "pinned_at" DESC);



CREATE INDEX "idx_board_reactions_post" ON "public"."board_reactions" USING "btree" ("post_id");



CREATE INDEX "idx_budget_items_org" ON "public"."budget_items" USING "btree" ("organization_id");



CREATE INDEX "idx_chat_group_members_user_id" ON "public"."chat_group_members" USING "btree" ("user_id");



CREATE INDEX "idx_chat_group_message_reactions_message_id" ON "public"."chat_group_message_reactions" USING "btree" ("message_id");



CREATE INDEX "idx_chat_group_message_reactions_user_id" ON "public"."chat_group_message_reactions" USING "btree" ("user_id");



CREATE INDEX "idx_chat_group_message_reads_message_id" ON "public"."chat_group_message_reads" USING "btree" ("message_id");



CREATE INDEX "idx_chat_group_message_reads_user_id" ON "public"."chat_group_message_reads" USING "btree" ("user_id");



CREATE INDEX "idx_chat_group_messages_group_id" ON "public"."chat_group_messages" USING "btree" ("group_id");



CREATE INDEX "idx_chat_groups_organization_id" ON "public"."chat_groups" USING "btree" ("organization_id");



CREATE INDEX "idx_chat_message_reactions_message_id" ON "public"."chat_message_reactions" USING "btree" ("message_id");



CREATE INDEX "idx_chat_message_reactions_user_id" ON "public"."chat_message_reactions" USING "btree" ("user_id");



CREATE INDEX "idx_chat_messages_conversation" ON "public"."chat_messages" USING "btree" ("organization_id", "sender_id", "receiver_id");



CREATE INDEX "idx_chat_messages_created" ON "public"."chat_messages" USING "btree" ("created_at" DESC);



CREATE INDEX "idx_chat_messages_org" ON "public"."chat_messages" USING "btree" ("organization_id");



CREATE INDEX "idx_chat_messages_receiver" ON "public"."chat_messages" USING "btree" ("receiver_id");



CREATE INDEX "idx_chat_messages_sender" ON "public"."chat_messages" USING "btree" ("sender_id");



CREATE INDEX "idx_chat_rooms_org" ON "public"."chat_rooms" USING "btree" ("org_id");



CREATE INDEX "idx_cleared_departments_department_id" ON "public"."cleared_departments" USING "btree" ("department_id");



CREATE INDEX "idx_cleared_departments_student_id" ON "public"."cleared_departments" USING "btree" ("student_id");



CREATE INDEX "idx_drive_access_log_org_time" ON "public"."drive_access_log" USING "btree" ("organization_id", "accessed_at" DESC);



CREATE INDEX "idx_drive_pins_org" ON "public"."organization_drive_pins" USING "btree" ("organization_id", "pinned_at" DESC);



CREATE INDEX "idx_equipment_category" ON "public"."equipment" USING "btree" ("category");



CREATE INDEX "idx_equipment_history_created_at" ON "public"."equipment_history" USING "btree" ("created_at" DESC);



CREATE INDEX "idx_equipment_history_equipment_id" ON "public"."equipment_history" USING "btree" ("equipment_id");



CREATE INDEX "idx_equipment_history_organization_id" ON "public"."equipment_history" USING "btree" ("organization_id");



CREATE INDEX "idx_equipment_organization" ON "public"."equipment" USING "btree" ("organization_id");



CREATE INDEX "idx_equipment_status" ON "public"."equipment" USING "btree" ("status");



CREATE INDEX "idx_event_attendance_event_id" ON "public"."event_attendance" USING "btree" ("event_id");



CREATE INDEX "idx_event_attendance_user_id" ON "public"."event_attendance" USING "btree" ("user_id");



CREATE INDEX "idx_event_comments_event" ON "public"."event_comments" USING "btree" ("event_id", "created_at");



CREATE INDEX "idx_event_comments_user" ON "public"."event_comments" USING "btree" ("user_id");



CREATE INDEX "idx_event_hopefuls_event_id" ON "public"."event_hopefuls" USING "btree" ("event_id");



CREATE INDEX "idx_event_hopefuls_user_id" ON "public"."event_hopefuls" USING "btree" ("user_id");



CREATE INDEX "idx_event_participants_event" ON "public"."event_participants" USING "btree" ("event_id");



CREATE INDEX "idx_event_participants_user" ON "public"."event_participants" USING "btree" ("user_id");



CREATE INDEX "idx_event_shared_orgs_event" ON "public"."event_shared_organizations" USING "btree" ("event_id");



CREATE INDEX "idx_event_shared_orgs_org" ON "public"."event_shared_organizations" USING "btree" ("shared_organization_id");



CREATE INDEX "idx_events_created_by" ON "public"."events" USING "btree" ("created_by");



CREATE INDEX "idx_events_org_date" ON "public"."events" USING "btree" ("organization_id", "event_date");



CREATE INDEX "idx_expense_categories_org" ON "public"."expense_categories" USING "btree" ("organization_id");



CREATE INDEX "idx_expense_purchases_expense_id" ON "public"."expense_purchases" USING "btree" ("expense_id");



CREATE INDEX "idx_expense_receipts_expense" ON "public"."expense_receipts" USING "btree" ("expense_id");



CREATE INDEX "idx_expense_requests_budget" ON "public"."expense_requests" USING "btree" ("budget_item_id");



CREATE INDEX "idx_expense_requests_category_id" ON "public"."expense_requests" USING "btree" ("category_id");



CREATE INDEX "idx_expense_requests_org" ON "public"."expense_requests" USING "btree" ("organization_id");



CREATE INDEX "idx_gmail_grants_approval" ON "public"."gmail_draft_approval_grants" USING "btree" ("approval_id");



CREATE INDEX "idx_gmail_unreplied_dismissed_org" ON "public"."gmail_unreplied_dismissed" USING "btree" ("organization_id");



CREATE INDEX "idx_google_login_records_org_created" ON "public"."google_login_records" USING "btree" ("organization_id", "created_at" DESC);



CREATE INDEX "idx_google_login_records_org_user" ON "public"."google_login_records" USING "btree" ("organization_id", "user_id", "created_at" DESC);



CREATE INDEX "idx_income_receipts_org" ON "public"."income_receipts" USING "btree" ("organization_id", "created_at");



CREATE INDEX "idx_income_reports_org_date" ON "public"."income_reports" USING "btree" ("organization_id", "report_date" DESC, "created_at" DESC);



CREATE INDEX "idx_manual_shared_members_manual_id" ON "public"."manual_shared_members" USING "btree" ("manual_id");



CREATE INDEX "idx_manual_shared_members_user_id" ON "public"."manual_shared_members" USING "btree" ("user_id");



CREATE INDEX "idx_manuals_category" ON "public"."manuals" USING "btree" ("category");



CREATE INDEX "idx_manuals_organization_id" ON "public"."manuals" USING "btree" ("organization_id");



CREATE INDEX "idx_manuals_share_type" ON "public"."manuals" USING "btree" ("share_type");



CREATE INDEX "idx_meeting_minute_categories_org" ON "public"."meeting_minute_categories" USING "btree" ("organization_id");



CREATE INDEX "idx_meeting_minutes_org_date" ON "public"."meeting_minutes" USING "btree" ("organization_id", "meeting_date" DESC);



CREATE INDEX "idx_meeting_minutes_org_dept" ON "public"."meeting_minutes" USING "btree" ("organization_id", "department", "meeting_date" DESC);



CREATE INDEX "idx_members_org" ON "public"."members" USING "btree" ("org_id");



CREATE INDEX "idx_members_user" ON "public"."members" USING "btree" ("user_id");



CREATE INDEX "idx_notification_recipients_user_unread" ON "public"."notification_recipients" USING "btree" ("recipient_user_id", "read_at");



CREATE INDEX "idx_notifications_created_at" ON "public"."notifications" USING "btree" ("created_at" DESC);



CREATE INDEX "idx_notifications_is_read" ON "public"."notifications" USING "btree" ("is_read");



CREATE INDEX "idx_notifications_org_unread" ON "public"."notifications" USING "btree" ("organization_id") WHERE ("is_read" = false);



CREATE INDEX "idx_notifications_organization_id" ON "public"."notifications" USING "btree" ("organization_id");



CREATE INDEX "idx_notifications_user_id" ON "public"."notifications" USING "btree" ("user_id");



CREATE INDEX "idx_notifications_user_unread" ON "public"."notifications" USING "btree" ("user_id") WHERE ("is_read" = false);



CREATE INDEX "idx_org_departments_org" ON "public"."organization_departments" USING "btree" ("organization_id");



CREATE INDEX "idx_org_member_dept_dept" ON "public"."organization_member_departments" USING "btree" ("department");



CREATE INDEX "idx_org_member_dept_org" ON "public"."organization_member_departments" USING "btree" ("organization_id");



CREATE INDEX "idx_org_member_dept_user" ON "public"."organization_member_departments" USING "btree" ("user_id");



CREATE INDEX "idx_org_members_org_id" ON "public"."organization_members" USING "btree" ("organization_id");



CREATE INDEX "idx_org_members_user_id" ON "public"."organization_members" USING "btree" ("user_id");



CREATE INDEX "idx_project_assignees_project_id" ON "public"."project_assignees" USING "btree" ("project_id");



CREATE INDEX "idx_project_assignees_user_id" ON "public"."project_assignees" USING "btree" ("user_id");



CREATE INDEX "idx_project_comments_project_id" ON "public"."project_comments" USING "btree" ("project_id");



CREATE INDEX "idx_project_comments_user_id" ON "public"."project_comments" USING "btree" ("user_id");



CREATE INDEX "idx_project_note_comments_note_id" ON "public"."project_note_comments" USING "btree" ("note_id");



CREATE INDEX "idx_project_notes_project_id" ON "public"."project_notes" USING "btree" ("project_id");



CREATE INDEX "idx_project_tasks_project_id" ON "public"."project_tasks" USING "btree" ("project_id");



CREATE INDEX "idx_project_tasks_todo_id" ON "public"."project_tasks" USING "btree" ("todo_id");



CREATE INDEX "idx_projects_organization_id" ON "public"."projects" USING "btree" ("organization_id");



CREATE INDEX "idx_projects_status" ON "public"."projects" USING "btree" ("status");



CREATE INDEX "idx_push_subscriptions_org" ON "public"."push_subscriptions" USING "btree" ("organization_id");



CREATE INDEX "idx_push_subscriptions_user" ON "public"."push_subscriptions" USING "btree" ("user_id");



CREATE INDEX "idx_schedule_polls_org" ON "public"."schedule_polls" USING "btree" ("organization_id", "created_at" DESC);



CREATE INDEX "idx_schedule_polls_token" ON "public"."schedule_polls" USING "btree" ("public_token");



CREATE INDEX "idx_schedule_responses_poll" ON "public"."schedule_poll_responses" USING "btree" ("poll_id", "created_at");



CREATE UNIQUE INDEX "uq_schedule_responses_poll_user" ON "public"."schedule_poll_responses" USING "btree" ("poll_id", "user_id") WHERE ("user_id" IS NOT NULL);



CREATE INDEX "idx_shared_surveys_source" ON "public"."shared_surveys" USING "btree" ("source_organization_id");



CREATE INDEX "idx_shared_surveys_survey_id" ON "public"."shared_surveys" USING "btree" ("survey_id");



CREATE INDEX "idx_shared_surveys_target" ON "public"."shared_surveys" USING "btree" ("target_organization_id");



CREATE UNIQUE INDEX "idx_shared_surveys_unique" ON "public"."shared_surveys" USING "btree" ("survey_id", "target_organization_id");



CREATE INDEX "idx_subtasks_todo_id" ON "public"."subtasks" USING "btree" ("todo_id");



CREATE INDEX "idx_survey_form_responses_survey_submitted" ON "public"."survey_form_responses" USING "btree" ("survey_id", "submitted_at");



CREATE INDEX "idx_survey_form_responses_user" ON "public"."survey_form_responses" USING "btree" ("user_id", "survey_id") WHERE ("user_id" IS NOT NULL);



CREATE INDEX "idx_survey_forms_org_created" ON "public"."survey_forms" USING "btree" ("organization_id", "created_at" DESC);



CREATE INDEX "idx_survey_forms_settings_gin" ON "public"."survey_forms" USING "gin" ("settings" "jsonb_path_ops");



CREATE INDEX "idx_task_assignees_task_id" ON "public"."task_assignees" USING "btree" ("task_id");



CREATE INDEX "idx_task_assignees_user_id" ON "public"."task_assignees" USING "btree" ("user_id");



CREATE INDEX "idx_task_comments_created_at" ON "public"."task_comments" USING "btree" ("created_at");



CREATE INDEX "idx_task_comments_task_id" ON "public"."task_comments" USING "btree" ("task_id");



CREATE INDEX "idx_task_comments_user_id" ON "public"."task_comments" USING "btree" ("user_id");



CREATE INDEX "idx_todo_assignees_todo_id" ON "public"."todo_assignees" USING "btree" ("todo_id");



CREATE INDEX "idx_todo_assignees_user_id" ON "public"."todo_assignees" USING "btree" ("user_id");



CREATE INDEX "idx_todo_categories_organization_id" ON "public"."todo_categories" USING "btree" ("organization_id");



CREATE INDEX "idx_todo_comments_todo_id" ON "public"."todo_comments" USING "btree" ("todo_id");



CREATE INDEX "idx_todos_category_id" ON "public"."todos" USING "btree" ("category_id");



CREATE INDEX "idx_todos_organization_id" ON "public"."todos" USING "btree" ("organization_id");



CREATE INDEX "idx_todos_project_id" ON "public"."todos" USING "btree" ("project_id");



CREATE INDEX "idx_user_stamps_organization_id" ON "public"."user_stamps" USING "btree" ("organization_id");



CREATE INDEX "idx_user_stamps_user_id" ON "public"."user_stamps" USING "btree" ("user_id");



CREATE INDEX "kv_store_04680042_key_idx" ON "public"."kv_store_04680042" USING "btree" ("key" "text_pattern_ops");



CREATE INDEX "survey_responses_created_at_idx" ON "public"."survey_responses" USING "btree" ("created_at" DESC);



CREATE INDEX "survey_responses_dept_idx" ON "public"."survey_responses" USING "btree" ("department_id");



CREATE UNIQUE INDEX "uq_expense_categories_org_name" ON "public"."expense_categories" USING "btree" ("organization_id", "name");



CREATE UNIQUE INDEX "uq_income_receipts_active_item" ON "public"."income_receipts" USING "btree" ("income_id", "item_id") WHERE ("voided_at" IS NULL);



CREATE UNIQUE INDEX "uq_income_receipts_number" ON "public"."income_receipts" USING "btree" ("organization_id", "fiscal_year", "seq");



CREATE UNIQUE INDEX "uq_survey_form_responses_external" ON "public"."survey_form_responses" USING "btree" ("survey_id", "external_response_id") WHERE ("external_response_id" IS NOT NULL);



CREATE OR REPLACE TRIGGER "trg_delete_member_departments_on_member_delete" AFTER DELETE ON "public"."organization_members" FOR EACH ROW EXECUTE FUNCTION "public"."delete_member_departments_on_member_delete"();



CREATE OR REPLACE TRIGGER "trg_event_comments_updated_at" BEFORE UPDATE ON "public"."event_comments" FOR EACH ROW EXECUTE FUNCTION "public"."set_updated_at"();



CREATE OR REPLACE TRIGGER "trg_events_updated_at" BEFORE UPDATE ON "public"."events" FOR EACH ROW EXECUTE FUNCTION "public"."set_updated_at"();



CREATE OR REPLACE TRIGGER "trg_profiles_updated_at" BEFORE UPDATE ON "public"."profiles" FOR EACH ROW EXECUTE FUNCTION "public"."set_updated_at"();



CREATE OR REPLACE TRIGGER "trg_survey_form_responses_count" AFTER INSERT OR DELETE ON "public"."survey_form_responses" FOR EACH ROW EXECUTE FUNCTION "public"."survey_form_responses_count_sync"();



ALTER TABLE ONLY "public"."announcement_reactions"
    ADD CONSTRAINT "announcement_reactions_announcement_id_fkey" FOREIGN KEY ("announcement_id") REFERENCES "public"."organization_announcements"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."announcement_reads"
    ADD CONSTRAINT "announcement_reads_announcement_id_fkey" FOREIGN KEY ("announcement_id") REFERENCES "public"."organization_announcements"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."board_comments"
    ADD CONSTRAINT "board_comments_board_post_id_fkey" FOREIGN KEY ("board_post_id") REFERENCES "public"."board_posts"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."board_comments"
    ADD CONSTRAINT "board_comments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."board_posts"
    ADD CONSTRAINT "board_posts_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."board_reactions"
    ADD CONSTRAINT "board_reactions_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "public"."board_posts"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."budget_items"
    ADD CONSTRAINT "budget_items_approved_by_fkey" FOREIGN KEY ("approved_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."budget_items"
    ADD CONSTRAINT "budget_items_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."budget_items"
    ADD CONSTRAINT "budget_items_delete_requested_by_fkey" FOREIGN KEY ("delete_requested_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."chat_group_members"
    ADD CONSTRAINT "chat_group_members_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "public"."chat_groups"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_group_message_reactions"
    ADD CONSTRAINT "chat_group_message_reactions_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "public"."chat_group_messages"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_group_message_reads"
    ADD CONSTRAINT "chat_group_message_reads_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "public"."chat_group_messages"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_group_messages"
    ADD CONSTRAINT "chat_group_messages_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "public"."chat_groups"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_group_messages"
    ADD CONSTRAINT "chat_group_messages_reply_to_id_fkey" FOREIGN KEY ("reply_to_id") REFERENCES "public"."chat_group_messages"("id");



ALTER TABLE ONLY "public"."chat_message_reactions"
    ADD CONSTRAINT "chat_message_reactions_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "public"."chat_messages"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_messages"
    ADD CONSTRAINT "chat_messages_receiver_id_fkey" FOREIGN KEY ("receiver_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_messages"
    ADD CONSTRAINT "chat_messages_reply_to_id_fkey" FOREIGN KEY ("reply_to_id") REFERENCES "public"."chat_messages"("id");



ALTER TABLE ONLY "public"."chat_messages"
    ADD CONSTRAINT "chat_messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_rooms"
    ADD CONSTRAINT "chat_rooms_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE RESTRICT;



ALTER TABLE ONLY "public"."chat_rooms"
    ADD CONSTRAINT "chat_rooms_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."equipment_history"
    ADD CONSTRAINT "equipment_history_changed_by_fkey" FOREIGN KEY ("changed_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."equipment_history"
    ADD CONSTRAINT "equipment_history_equipment_id_fkey" FOREIGN KEY ("equipment_id") REFERENCES "public"."equipment"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_attendance"
    ADD CONSTRAINT "event_attendance_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_comments"
    ADD CONSTRAINT "event_comments_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_comments"
    ADD CONSTRAINT "event_comments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_hopefuls"
    ADD CONSTRAINT "event_hopefuls_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_hopefuls"
    ADD CONSTRAINT "event_hopefuls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_minute_links"
    ADD CONSTRAINT "event_minute_links_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_minute_links"
    ADD CONSTRAINT "event_minute_links_minute_id_fkey" FOREIGN KEY ("minute_id") REFERENCES "public"."meeting_minutes"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_participants"
    ADD CONSTRAINT "event_participants_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_participants"
    ADD CONSTRAINT "event_participants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."event_shared_organizations"
    ADD CONSTRAINT "event_shared_organizations_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."events"
    ADD CONSTRAINT "events_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE RESTRICT;



ALTER TABLE ONLY "public"."expense_receipts"
    ADD CONSTRAINT "expense_receipts_expense_id_fkey" FOREIGN KEY ("expense_id") REFERENCES "public"."expense_requests"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."expense_receipts"
    ADD CONSTRAINT "expense_receipts_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_approved_by_fkey" FOREIGN KEY ("approved_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_budget_item_id_fkey" FOREIGN KEY ("budget_item_id") REFERENCES "public"."budget_items"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "public"."expense_categories"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_delete_requested_by_fkey" FOREIGN KEY ("delete_requested_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."expense_requests"
    ADD CONSTRAINT "expense_requests_settled_by_fkey" FOREIGN KEY ("settled_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."fully_cleared_users"
    ADD CONSTRAINT "fully_cleared_users_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "public"."accounts"("student_id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."gmail_draft_approval_grants"
    ADD CONSTRAINT "gmail_draft_approval_grants_approval_id_fkey" FOREIGN KEY ("approval_id") REFERENCES "public"."gmail_draft_approvals"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."income_receipts"
    ADD CONSTRAINT "income_receipts_income_id_fkey" FOREIGN KEY ("income_id") REFERENCES "public"."income_reports"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."manual_categories"
    ADD CONSTRAINT "manual_categories_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."manual_shared_members"
    ADD CONSTRAINT "manual_shared_members_manual_id_fkey" FOREIGN KEY ("manual_id") REFERENCES "public"."manuals"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."members"
    ADD CONSTRAINT "members_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."members"
    ADD CONSTRAINT "members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."notification_recipients"
    ADD CONSTRAINT "notification_recipients_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."notification_recipients"
    ADD CONSTRAINT "notification_recipients_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_invited_by_fkey" FOREIGN KEY ("invited_by") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."organization_members"
    ADD CONSTRAINT "organization_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."organizations"
    ADD CONSTRAINT "organizations_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE RESTRICT;



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."project_assignees"
    ADD CONSTRAINT "project_assignees_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."project_comments"
    ADD CONSTRAINT "project_comments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."project_note_comments"
    ADD CONSTRAINT "project_note_comments_note_id_fkey" FOREIGN KEY ("note_id") REFERENCES "public"."project_notes"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."project_notes"
    ADD CONSTRAINT "project_notes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."project_tasks"
    ADD CONSTRAINT "project_tasks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."schedule_poll_responses"
    ADD CONSTRAINT "schedule_poll_responses_poll_id_fkey" FOREIGN KEY ("poll_id") REFERENCES "public"."schedule_polls"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."schedule_poll_responses"
    ADD CONSTRAINT "schedule_poll_responses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."schedule_polls"
    ADD CONSTRAINT "schedule_polls_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."subtasks"
    ADD CONSTRAINT "subtasks_todo_id_fkey" FOREIGN KEY ("todo_id") REFERENCES "public"."todos"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."survey_form_responses"
    ADD CONSTRAINT "survey_form_responses_survey_id_fkey" FOREIGN KEY ("survey_id") REFERENCES "public"."survey_forms"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."survey_form_responses"
    ADD CONSTRAINT "survey_form_responses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."survey_forms"
    ADD CONSTRAINT "survey_forms_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."task_assignees"
    ADD CONSTRAINT "task_assignees_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "public"."project_tasks"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."task_comments"
    ADD CONSTRAINT "task_comments_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "public"."project_tasks"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."todo_assignees"
    ADD CONSTRAINT "todo_assignees_todo_id_fkey" FOREIGN KEY ("todo_id") REFERENCES "public"."todos"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."todo_comments"
    ADD CONSTRAINT "todo_comments_todo_id_fkey" FOREIGN KEY ("todo_id") REFERENCES "public"."todos"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."todos"
    ADD CONSTRAINT "todos_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "public"."todo_categories"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."todos"
    ADD CONSTRAINT "todos_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE SET NULL;



CREATE POLICY "Members can view budget items of their org" ON "public"."budget_items" FOR SELECT USING (("organization_id" IN ( SELECT "om"."organization_id"
   FROM "public"."organization_members" "om"
  WHERE ("om"."user_id" = ( SELECT "auth"."uid"() AS "uid")))));



CREATE POLICY "Members can view expense requests of their org" ON "public"."expense_requests" FOR SELECT USING (("organization_id" IN ( SELECT "om"."organization_id"
   FROM "public"."organization_members" "om"
  WHERE ("om"."user_id" = ( SELECT "auth"."uid"() AS "uid")))));



CREATE POLICY "Members can view receipts of their org" ON "public"."expense_receipts" FOR SELECT USING (("organization_id" IN ( SELECT "om"."organization_id"
   FROM "public"."organization_members" "om"
  WHERE ("om"."user_id" = ( SELECT "auth"."uid"() AS "uid")))));



CREATE POLICY "Service role can do anything on event_hopefuls" ON "public"."event_hopefuls" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Service role can do anything on schedule_poll_responses" ON "public"."schedule_poll_responses" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Service role can do anything on schedule_polls" ON "public"."schedule_polls" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Service role can do everything" ON "public"."profiles" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Service role can manage budget items" ON "public"."budget_items" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Service role can manage expense requests" ON "public"."expense_requests" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Service role can manage receipts" ON "public"."expense_receipts" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "Users can insert their own messages" ON "public"."chat_messages" FOR INSERT WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "sender_id"));



CREATE POLICY "Users can update their own received messages" ON "public"."chat_messages" FOR UPDATE USING ((( SELECT "auth"."uid"() AS "uid") = "receiver_id"));



CREATE POLICY "Users can view their own messages" ON "public"."chat_messages" FOR SELECT USING (((( SELECT "auth"."uid"() AS "uid") = "sender_id") OR (( SELECT "auth"."uid"() AS "uid") = "receiver_id")));



ALTER TABLE "public"."accounts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."announcement_reactions" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "announcement_reactions_select" ON "public"."announcement_reactions" FOR SELECT TO "authenticated" USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



CREATE POLICY "announcement_reactions_service" ON "public"."announcement_reactions" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."announcement_reads" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "announcement_reads_select" ON "public"."announcement_reads" FOR SELECT TO "authenticated" USING ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) OR (EXISTS ( SELECT 1
   FROM "public"."organization_members" "m"
  WHERE (("m"."user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ("m"."organization_id" = "announcement_reads"."organization_id") AND ("m"."role" = 'admin'::"text"))))));



CREATE POLICY "announcement_reads_service" ON "public"."announcement_reads" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_all" ON "public"."chat_group_members" TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_all" ON "public"."chat_groups" TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_all" ON "public"."equipment" TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_all" ON "public"."manual_shared_members" TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_all" ON "public"."manuals" TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_all" ON "public"."subtasks" TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "authenticated_delete" ON "public"."chat_group_message_reactions" FOR DELETE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_delete" ON "public"."chat_message_reactions" FOR DELETE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_delete" ON "public"."project_comments" FOR DELETE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_delete" ON "public"."project_note_comments" FOR DELETE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_delete" ON "public"."project_notes" FOR DELETE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "created_by"));



CREATE POLICY "authenticated_delete" ON "public"."push_subscriptions" FOR DELETE TO "authenticated" USING (true);



CREATE POLICY "authenticated_delete" ON "public"."user_stamps" FOR DELETE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_insert" ON "public"."chat_group_message_reactions" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_insert" ON "public"."chat_group_message_reads" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_insert" ON "public"."chat_group_messages" FOR INSERT TO "authenticated" WITH CHECK (true);



CREATE POLICY "authenticated_insert" ON "public"."chat_message_reactions" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_insert" ON "public"."equipment_history" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "changed_by"));



CREATE POLICY "authenticated_insert" ON "public"."project_comments" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_insert" ON "public"."project_note_comments" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_insert" ON "public"."project_notes" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "created_by"));



CREATE POLICY "authenticated_insert" ON "public"."push_subscriptions" FOR INSERT TO "authenticated" WITH CHECK (true);



CREATE POLICY "authenticated_insert" ON "public"."user_stamps" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



CREATE POLICY "authenticated_select" ON "public"."chat_group_message_reactions" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."chat_group_message_reads" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."chat_group_messages" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."chat_message_reactions" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."equipment_history" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."organization_members" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."project_comments" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."project_note_comments" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."project_notes" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."push_subscriptions" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_select" ON "public"."user_stamps" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "authenticated_update" ON "public"."project_notes" FOR UPDATE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "created_by"));



CREATE POLICY "authenticated_update" ON "public"."user_stamps" FOR UPDATE TO "authenticated" USING ((( SELECT "auth"."uid"() AS "uid") = "user_id"));



ALTER TABLE "public"."board_comments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "board_comments_service" ON "public"."board_comments" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."board_posts" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "board_posts_select" ON "public"."board_posts" FOR SELECT TO "authenticated" USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "board_posts_service" ON "public"."board_posts" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."board_reactions" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "board_reactions_select_own" ON "public"."board_reactions" FOR SELECT TO "authenticated" USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



CREATE POLICY "board_reactions_service" ON "public"."board_reactions" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."budget_items" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_group_members" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_group_message_reactions" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_group_message_reads" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_group_messages" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_groups" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_message_reactions" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_messages" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_rooms" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "chat_rooms_delete_admin" ON "public"."chat_rooms" FOR DELETE USING ("public"."is_admin"("org_id"));



CREATE POLICY "chat_rooms_insert_admin" ON "public"."chat_rooms" FOR INSERT WITH CHECK ("public"."is_admin"("org_id"));



CREATE POLICY "chat_rooms_select_member" ON "public"."chat_rooms" FOR SELECT USING ("public"."is_member"("org_id"));



CREATE POLICY "chat_rooms_update_admin" ON "public"."chat_rooms" FOR UPDATE USING ("public"."is_admin"("org_id")) WITH CHECK ("public"."is_admin"("org_id"));



ALTER TABLE "public"."cleared_departments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "deny_all" ON "public"."kv_store_04680042" TO "authenticated" USING (false) WITH CHECK (false);



ALTER TABLE "public"."drive_access_log" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "drive_access_log_admin_select" ON "public"."drive_access_log" FOR SELECT USING ("public"."is_org_admin"("organization_id"));



CREATE POLICY "drive_access_log_member_insert" ON "public"."drive_access_log" FOR INSERT WITH CHECK (("public"."is_org_member"("organization_id") AND ("user_id" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "drive_pins_select" ON "public"."organization_drive_pins" FOR SELECT USING ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."equipment" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."equipment_categories" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."equipment_history" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."event_attendance" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "event_attendance_select_scoped" ON "public"."event_attendance" FOR SELECT TO "authenticated" USING ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) OR "public"."is_org_member"("public"."event_organization_id"("event_id"))));



CREATE POLICY "event_attendance_service_role" ON "public"."event_attendance" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."event_comments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "event_comments_delete" ON "public"."event_comments" FOR DELETE USING ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) OR (EXISTS ( SELECT 1
   FROM "public"."events" "e"
  WHERE (("e"."id" = "event_comments"."event_id") AND "public"."is_org_admin"("e"."organization_id"))))));



CREATE POLICY "event_comments_insert" ON "public"."event_comments" FOR INSERT WITH CHECK ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND (EXISTS ( SELECT 1
   FROM "public"."events" "e"
  WHERE (("e"."id" = "event_comments"."event_id") AND ("public"."is_org_member"("e"."organization_id") OR (EXISTS ( SELECT 1
           FROM "public"."event_shared_organizations" "eso"
          WHERE (("eso"."event_id" = "e"."id") AND "public"."is_org_member"("eso"."shared_organization_id"))))))))));



CREATE POLICY "event_comments_select" ON "public"."event_comments" FOR SELECT USING ((EXISTS ( SELECT 1
   FROM "public"."events" "e"
  WHERE (("e"."id" = "event_comments"."event_id") AND ("public"."is_org_member"("e"."organization_id") OR (EXISTS ( SELECT 1
           FROM "public"."event_shared_organizations" "eso"
          WHERE (("eso"."event_id" = "e"."id") AND "public"."is_org_member"("eso"."shared_organization_id")))))))));



CREATE POLICY "event_comments_update" ON "public"."event_comments" FOR UPDATE USING (("user_id" = ( SELECT "auth"."uid"() AS "uid"))) WITH CHECK (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



ALTER TABLE "public"."event_hopefuls" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."event_minute_links" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."event_participants" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "event_participants_delete" ON "public"."event_participants" FOR DELETE USING ((EXISTS ( SELECT 1
   FROM "public"."events" "e"
  WHERE (("e"."id" = "event_participants"."event_id") AND (("e"."created_by" = ( SELECT "auth"."uid"() AS "uid")) OR "public"."is_org_admin"("e"."organization_id"))))));



CREATE POLICY "event_participants_insert" ON "public"."event_participants" FOR INSERT WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."events" "e"
  WHERE (("e"."id" = "event_participants"."event_id") AND "public"."is_org_member"("e"."organization_id")))));



CREATE POLICY "event_participants_select" ON "public"."event_participants" FOR SELECT USING ((EXISTS ( SELECT 1
   FROM "public"."events" "e"
  WHERE (("e"."id" = "event_participants"."event_id") AND ("public"."is_org_member"("e"."organization_id") OR (EXISTS ( SELECT 1
           FROM "public"."event_shared_organizations" "eso"
          WHERE (("eso"."event_id" = "e"."id") AND "public"."is_org_member"("eso"."shared_organization_id")))))))));



ALTER TABLE "public"."event_shared_organizations" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "event_shared_orgs_delete" ON "public"."event_shared_organizations" FOR DELETE USING ("public"."is_org_member"("public"."event_organization_id"("event_id")));



CREATE POLICY "event_shared_orgs_insert" ON "public"."event_shared_organizations" FOR INSERT WITH CHECK ("public"."is_org_member"("public"."event_organization_id"("event_id")));



CREATE POLICY "event_shared_orgs_select" ON "public"."event_shared_organizations" FOR SELECT USING (("public"."is_org_member"("public"."event_organization_id"("event_id")) OR "public"."is_org_member"("shared_organization_id")));



ALTER TABLE "public"."events" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "events_delete" ON "public"."events" FOR DELETE USING (("public"."is_org_member"("organization_id") AND (("created_by" = ( SELECT "auth"."uid"() AS "uid")) OR "public"."is_org_admin"("organization_id"))));



CREATE POLICY "events_insert" ON "public"."events" FOR INSERT WITH CHECK (("public"."is_org_member"("organization_id") AND ("created_by" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "events_select" ON "public"."events" FOR SELECT USING (("public"."is_org_member"("organization_id") OR (EXISTS ( SELECT 1
   FROM "public"."event_shared_organizations" "eso"
  WHERE (("eso"."event_id" = "events"."id") AND "public"."is_org_member"("eso"."shared_organization_id"))))));



CREATE POLICY "events_update" ON "public"."events" FOR UPDATE USING (("public"."is_org_member"("organization_id") AND (("created_by" = ( SELECT "auth"."uid"() AS "uid")) OR "public"."is_org_admin"("organization_id")))) WITH CHECK ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."expense_categories" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."expense_purchases" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."expense_receipts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."expense_requests" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."festival_projects" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "festival_projects_public_read" ON "public"."festival_projects" FOR SELECT TO "anon", "authenticated" USING (true);



ALTER TABLE "public"."festival_secrets" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."fully_cleared_users" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."gmail_draft_approval_grants" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."gmail_draft_approvals" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "gmail_draft_approvals_member_select" ON "public"."gmail_draft_approvals" FOR SELECT USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "gmail_grants_member_select" ON "public"."gmail_draft_approval_grants" FOR SELECT USING ((EXISTS ( SELECT 1
   FROM "public"."gmail_draft_approvals" "a"
  WHERE (("a"."id" = "gmail_draft_approval_grants"."approval_id") AND "public"."is_org_member"("a"."organization_id")))));



ALTER TABLE "public"."gmail_unreplied_dismissed" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "gmail_unreplied_dismissed_member" ON "public"."gmail_unreplied_dismissed" USING ("public"."is_org_member"("organization_id")) WITH CHECK ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."google_login_records" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."income_receipt_settings" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."income_receipts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."income_reports" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."kv_store_04680042" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."kv_store_04680042_survey_bak" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."manual_categories" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "manual_categories_delete" ON "public"."manual_categories" FOR DELETE TO "authenticated" USING (true);



CREATE POLICY "manual_categories_insert" ON "public"."manual_categories" FOR INSERT TO "authenticated" WITH CHECK (true);



CREATE POLICY "manual_categories_select" ON "public"."manual_categories" FOR SELECT TO "authenticated" USING (true);



ALTER TABLE "public"."manual_shared_members" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."manuals" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."meeting_minute_categories" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."meeting_minute_drafts" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."meeting_minutes" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "meeting_minutes_select" ON "public"."meeting_minutes" FOR SELECT TO "authenticated" USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "meeting_minutes_service_role" ON "public"."meeting_minutes" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."members" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "members_delete_admin" ON "public"."members" FOR DELETE USING ("public"."is_admin"("org_id"));



CREATE POLICY "members_insert_admin" ON "public"."members" FOR INSERT WITH CHECK ("public"."is_admin"("org_id"));



CREATE POLICY "members_select_member" ON "public"."members" FOR SELECT USING ("public"."is_member"("org_id"));



CREATE POLICY "members_update_admin" ON "public"."members" FOR UPDATE USING ("public"."is_admin"("org_id")) WITH CHECK ("public"."is_admin"("org_id"));



CREATE POLICY "mmc_select" ON "public"."meeting_minute_categories" FOR SELECT TO "authenticated" USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "mmc_service_role" ON "public"."meeting_minute_categories" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "notif_rcpt_select_recipient" ON "public"."notification_recipients" FOR SELECT USING (("public"."is_member"("org_id") AND ("recipient_user_id" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "notif_rcpt_update_read_self" ON "public"."notification_recipients" FOR UPDATE USING (("public"."is_member"("org_id") AND ("recipient_user_id" = ( SELECT "auth"."uid"() AS "uid")))) WITH CHECK (("public"."is_member"("org_id") AND ("recipient_user_id" = ( SELECT "auth"."uid"() AS "uid"))));



ALTER TABLE "public"."notification_recipients" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."notifications" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "notifications_select_own" ON "public"."notifications" FOR SELECT TO "authenticated" USING (("user_id" = (( SELECT "auth"."uid"() AS "uid"))::"text"));



CREATE POLICY "od_select" ON "public"."organization_departments" FOR SELECT TO "authenticated" USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "od_service_role" ON "public"."organization_departments" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "omd_select" ON "public"."organization_member_departments" FOR SELECT TO "authenticated" USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "omd_service_role" ON "public"."organization_member_departments" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "org_announcements_select_member" ON "public"."organization_announcements" FOR SELECT TO "authenticated" USING (("public"."is_org_member"("organization_id") AND (("is_approved" IS DISTINCT FROM false) OR "public"."is_org_admin"("organization_id"))));



CREATE POLICY "org_drive_settings_select" ON "public"."organization_drive_settings" FOR SELECT USING ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."organization_announcements" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_departments" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_drive_pins" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_drive_settings" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_gmail_tokens" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_member_departments" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_members" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organization_totp_secrets" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."organizations" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "orgs_delete_admin" ON "public"."organizations" FOR DELETE USING ("public"."is_admin"("id"));



CREATE POLICY "orgs_insert_auth" ON "public"."organizations" FOR INSERT WITH CHECK ((( SELECT "auth"."uid"() AS "uid") IS NOT NULL));



CREATE POLICY "orgs_select_member" ON "public"."organizations" FOR SELECT USING ("public"."is_member"("id"));



CREATE POLICY "orgs_update_admin" ON "public"."organizations" FOR UPDATE USING ("public"."is_admin"("id")) WITH CHECK ("public"."is_admin"("id"));



ALTER TABLE "public"."profiles" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "profiles_insert_own" ON "public"."profiles" FOR INSERT WITH CHECK (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



CREATE POLICY "profiles_select_own" ON "public"."profiles" FOR SELECT USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



CREATE POLICY "profiles_update_own" ON "public"."profiles" FOR UPDATE USING (("user_id" = ( SELECT "auth"."uid"() AS "uid"))) WITH CHECK (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



ALTER TABLE "public"."project_assignees" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."project_comments" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."project_note_comments" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."project_notes" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."project_tasks" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."projects" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "projects_delete" ON "public"."projects" FOR DELETE USING (("public"."is_org_member"("organization_id") AND ("created_by" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "projects_insert" ON "public"."projects" FOR INSERT WITH CHECK ("public"."is_org_member"("organization_id"));



CREATE POLICY "projects_select" ON "public"."projects" FOR SELECT USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "projects_update" ON "public"."projects" FOR UPDATE USING ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."push_subscriptions" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."schedule_poll_responses" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."schedule_polls" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "service_role_all_expense_categories" ON "public"."expense_categories" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_expense_purchases" ON "public"."expense_purchases" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_income_receipt_settings" ON "public"."income_receipt_settings" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_income_receipts" ON "public"."income_receipts" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_income_reports" ON "public"."income_reports" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_meeting_minute_drafts" ON "public"."meeting_minute_drafts" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_survey_form_responses" ON "public"."survey_form_responses" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_all_survey_forms" ON "public"."survey_forms" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_drive_access_log" ON "public"."drive_access_log" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_drive_pins" ON "public"."organization_drive_pins" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_drive_settings" ON "public"."organization_drive_settings" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_event_comments" ON "public"."event_comments" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_event_participants" ON "public"."event_participants" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_event_shared_orgs" ON "public"."event_shared_organizations" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_events" ON "public"."events" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_gmail_draft_approvals" ON "public"."gmail_draft_approvals" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_gmail_grants" ON "public"."gmail_draft_approval_grants" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_gmail_unreplied_dismissed" ON "public"."gmail_unreplied_dismissed" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_org_gmail_tokens" ON "public"."organization_gmail_tokens" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_project_assignees" ON "public"."project_assignees" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_project_tasks" ON "public"."project_tasks" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_projects" ON "public"."projects" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_shared_surveys" ON "public"."shared_surveys" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_task_assignees" ON "public"."task_assignees" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_task_comments" ON "public"."task_comments" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_todo_assignees" ON "public"."todo_assignees" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_todo_categories" ON "public"."todo_categories" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_todo_comments" ON "public"."todo_comments" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_todos" ON "public"."todos" TO "service_role" USING (true) WITH CHECK (true);



CREATE POLICY "service_role_user_gmail_tokens" ON "public"."user_gmail_tokens" TO "service_role" USING (true) WITH CHECK (true);



ALTER TABLE "public"."shared_surveys" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "shared_surveys_delete" ON "public"."shared_surveys" FOR DELETE USING ("public"."is_org_member"("source_organization_id"));



CREATE POLICY "shared_surveys_insert" ON "public"."shared_surveys" FOR INSERT WITH CHECK ("public"."is_org_member"("source_organization_id"));



CREATE POLICY "shared_surveys_select" ON "public"."shared_surveys" FOR SELECT USING (("public"."is_org_member"("source_organization_id") OR "public"."is_org_member"("target_organization_id")));



ALTER TABLE "public"."subtasks" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."survey_form_responses" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."survey_forms" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "survey_forms_member_select" ON "public"."survey_forms" FOR SELECT TO "authenticated" USING ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."survey_responses" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."task_assignees" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."task_comments" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."todo_assignees" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."todo_categories" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "todo_categories_delete" ON "public"."todo_categories" FOR DELETE USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "todo_categories_insert" ON "public"."todo_categories" FOR INSERT WITH CHECK ("public"."is_org_member"("organization_id"));



CREATE POLICY "todo_categories_select" ON "public"."todo_categories" FOR SELECT USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "todo_categories_update" ON "public"."todo_categories" FOR UPDATE USING ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."todo_comments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "todo_comments_delete" ON "public"."todo_comments" FOR DELETE USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



CREATE POLICY "todo_comments_insert" ON "public"."todo_comments" FOR INSERT WITH CHECK ("public"."is_org_member"("organization_id"));



CREATE POLICY "todo_comments_select" ON "public"."todo_comments" FOR SELECT USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "todo_comments_update" ON "public"."todo_comments" FOR UPDATE USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



ALTER TABLE "public"."todos" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "todos_delete" ON "public"."todos" FOR DELETE USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "todos_insert" ON "public"."todos" FOR INSERT WITH CHECK ("public"."is_org_member"("organization_id"));



CREATE POLICY "todos_select" ON "public"."todos" FOR SELECT USING ("public"."is_org_member"("organization_id"));



CREATE POLICY "todos_update" ON "public"."todos" FOR UPDATE USING ("public"."is_org_member"("organization_id"));



ALTER TABLE "public"."user_gmail_tokens" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "user_gmail_tokens_self_select" ON "public"."user_gmail_tokens" FOR SELECT USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));



ALTER TABLE "public"."user_stamps" ENABLE ROW LEVEL SECURITY;


GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";



REVOKE ALL ON FUNCTION "public"."announcement_reaction_counts"("p_announcement_ids" "uuid"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."announcement_reaction_counts"("p_announcement_ids" "uuid"[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."announcement_reaction_counts"("p_announcement_ids" "uuid"[]) TO "service_role";



REVOKE ALL ON FUNCTION "public"."board_reaction_counts"("p_post_ids" "uuid"[]) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."board_reaction_counts"("p_post_ids" "uuid"[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."board_reaction_counts"("p_post_ids" "uuid"[]) TO "service_role";



REVOKE ALL ON FUNCTION "public"."change_festival_password"("p_id" "text", "p_old" "text", "p_new" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."change_festival_password"("p_id" "text", "p_old" "text", "p_new" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."create_organization_with_defaults"("p_name" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."create_organization_with_defaults"("p_name" "text") TO "service_role";



GRANT ALL ON FUNCTION "public"."delete_member_departments_on_member_delete"() TO "anon";
GRANT ALL ON FUNCTION "public"."delete_member_departments_on_member_delete"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."delete_member_departments_on_member_delete"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."event_organization_id"("p_event_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."event_organization_id"("p_event_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."event_organization_id"("p_event_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."generate_invite_code"("len" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."generate_invite_code"("len" integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "anon";
GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."is_admin"("p_org_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."is_admin"("p_org_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."is_admin"("p_org_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."is_member"("p_org_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."is_member"("p_org_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."is_member"("p_org_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."is_org_admin"("p_org_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."is_org_admin"("p_org_id" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."is_org_admin"("p_org_id" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."is_org_member"("p_org_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."is_org_member"("p_org_id" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."is_org_member"("p_org_id" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."join_organization"("p_invite_code" "text", "p_title" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."join_organization"("p_invite_code" "text", "p_title" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."publish_festival"("p_id" "text", "p_password" "text", "p_title" "text", "p_data" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."publish_festival"("p_id" "text", "p_password" "text", "p_title" "text", "p_data" "jsonb") TO "service_role";



GRANT ALL ON FUNCTION "public"."set_updated_at"() TO "anon";
GRANT ALL ON FUNCTION "public"."set_updated_at"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."set_updated_at"() TO "service_role";



GRANT ALL ON FUNCTION "public"."survey_form_responses_count_sync"() TO "anon";
GRANT ALL ON FUNCTION "public"."survey_form_responses_count_sync"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."survey_form_responses_count_sync"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."toryusai_save_allow"("p_actor" "text", "p_action" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."toryusai_save_allow"("p_actor" "text", "p_action" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."toryusai_save_create"("p_code" "text", "p_backup" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."toryusai_save_create"("p_code" "text", "p_backup" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."toryusai_save_read"("p_code" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."toryusai_save_read"("p_code" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."verify_participant"("p_id" "text", "p_name" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."verify_participant"("p_id" "text", "p_name" "text") TO "service_role";



GRANT ALL ON TABLE "public"."accounts" TO "service_role";



GRANT ALL ON TABLE "public"."announcement_reactions" TO "service_role";
GRANT SELECT ON TABLE "public"."announcement_reactions" TO "authenticated";



GRANT ALL ON TABLE "public"."announcement_reads" TO "service_role";
GRANT SELECT ON TABLE "public"."announcement_reads" TO "authenticated";



GRANT ALL ON TABLE "public"."board_comments" TO "service_role";



GRANT ALL ON TABLE "public"."board_posts" TO "service_role";
GRANT SELECT ON TABLE "public"."board_posts" TO "authenticated";



GRANT ALL ON TABLE "public"."board_reactions" TO "service_role";
GRANT SELECT ON TABLE "public"."board_reactions" TO "authenticated";



GRANT ALL ON TABLE "public"."budget_items" TO "service_role";



GRANT ALL ON TABLE "public"."chat_group_members" TO "service_role";



GRANT ALL ON TABLE "public"."chat_group_message_reactions" TO "service_role";



GRANT ALL ON TABLE "public"."chat_group_message_reads" TO "service_role";



GRANT ALL ON TABLE "public"."chat_group_messages" TO "service_role";



GRANT ALL ON TABLE "public"."chat_groups" TO "service_role";



GRANT ALL ON TABLE "public"."chat_message_reactions" TO "service_role";



GRANT ALL ON TABLE "public"."chat_messages" TO "service_role";



GRANT ALL ON TABLE "public"."chat_rooms" TO "service_role";



GRANT ALL ON TABLE "public"."cleared_departments" TO "service_role";



GRANT ALL ON TABLE "public"."drive_access_log" TO "service_role";



GRANT ALL ON TABLE "public"."equipment" TO "service_role";



GRANT ALL ON TABLE "public"."equipment_categories" TO "service_role";



GRANT ALL ON TABLE "public"."equipment_history" TO "service_role";



GRANT ALL ON TABLE "public"."event_attendance" TO "service_role";
GRANT SELECT ON TABLE "public"."event_attendance" TO "authenticated";



GRANT ALL ON TABLE "public"."event_comments" TO "service_role";



GRANT ALL ON TABLE "public"."event_hopefuls" TO "service_role";



GRANT ALL ON TABLE "public"."event_minute_links" TO "service_role";



GRANT ALL ON TABLE "public"."event_participants" TO "service_role";
GRANT SELECT ON TABLE "public"."event_participants" TO "authenticated";



GRANT ALL ON TABLE "public"."event_shared_organizations" TO "service_role";
GRANT SELECT ON TABLE "public"."event_shared_organizations" TO "authenticated";



GRANT ALL ON TABLE "public"."events" TO "service_role";
GRANT SELECT ON TABLE "public"."events" TO "authenticated";



GRANT ALL ON TABLE "public"."expense_categories" TO "service_role";



GRANT ALL ON TABLE "public"."expense_purchases" TO "service_role";



GRANT ALL ON TABLE "public"."expense_receipts" TO "service_role";



GRANT ALL ON TABLE "public"."expense_requests" TO "service_role";



GRANT ALL ON TABLE "public"."festival_projects" TO "service_role";
GRANT SELECT ON TABLE "public"."festival_projects" TO "anon";
GRANT SELECT ON TABLE "public"."festival_projects" TO "authenticated";



GRANT ALL ON TABLE "public"."festival_secrets" TO "service_role";



GRANT ALL ON TABLE "public"."fully_cleared_users" TO "service_role";



GRANT ALL ON TABLE "public"."gmail_draft_approval_grants" TO "service_role";



GRANT ALL ON TABLE "public"."gmail_draft_approvals" TO "service_role";



GRANT ALL ON TABLE "public"."gmail_unreplied_dismissed" TO "service_role";



GRANT ALL ON TABLE "public"."google_login_records" TO "service_role";



GRANT ALL ON TABLE "public"."income_receipt_settings" TO "service_role";



GRANT ALL ON TABLE "public"."income_receipts" TO "service_role";



GRANT ALL ON TABLE "public"."income_reports" TO "service_role";



GRANT ALL ON TABLE "public"."kv_store_04680042" TO "service_role";



GRANT ALL ON TABLE "public"."kv_store_04680042_survey_bak" TO "service_role";



GRANT ALL ON TABLE "public"."manual_categories" TO "service_role";



GRANT ALL ON TABLE "public"."manual_shared_members" TO "service_role";



GRANT ALL ON TABLE "public"."manuals" TO "service_role";



GRANT ALL ON TABLE "public"."meeting_minute_categories" TO "service_role";
GRANT SELECT ON TABLE "public"."meeting_minute_categories" TO "authenticated";



GRANT ALL ON TABLE "public"."meeting_minute_drafts" TO "service_role";



GRANT ALL ON TABLE "public"."meeting_minutes" TO "service_role";
GRANT SELECT ON TABLE "public"."meeting_minutes" TO "authenticated";



GRANT ALL ON TABLE "public"."members" TO "service_role";



GRANT ALL ON TABLE "public"."notification_recipients" TO "service_role";



GRANT ALL ON TABLE "public"."notifications" TO "service_role";
GRANT SELECT ON TABLE "public"."notifications" TO "authenticated";



GRANT ALL ON TABLE "public"."organization_announcements" TO "service_role";
GRANT SELECT ON TABLE "public"."organization_announcements" TO "authenticated";



GRANT ALL ON TABLE "public"."organization_departments" TO "service_role";
GRANT SELECT ON TABLE "public"."organization_departments" TO "authenticated";



GRANT ALL ON TABLE "public"."organization_drive_pins" TO "service_role";



GRANT ALL ON TABLE "public"."organization_drive_settings" TO "service_role";



GRANT ALL ON TABLE "public"."organization_gmail_tokens" TO "service_role";



GRANT ALL ON TABLE "public"."organization_member_departments" TO "service_role";
GRANT SELECT ON TABLE "public"."organization_member_departments" TO "authenticated";



GRANT ALL ON TABLE "public"."organization_members" TO "service_role";
GRANT SELECT ON TABLE "public"."organization_members" TO "authenticated";



GRANT ALL ON TABLE "public"."organization_totp_secrets" TO "service_role";



GRANT ALL ON TABLE "public"."organizations" TO "service_role";



GRANT ALL ON TABLE "public"."profiles" TO "service_role";



GRANT ALL ON TABLE "public"."project_assignees" TO "service_role";



GRANT ALL ON TABLE "public"."project_comments" TO "service_role";



GRANT ALL ON TABLE "public"."project_note_comments" TO "service_role";



GRANT ALL ON TABLE "public"."project_notes" TO "service_role";



GRANT ALL ON TABLE "public"."project_tasks" TO "service_role";



GRANT ALL ON TABLE "public"."projects" TO "service_role";



GRANT ALL ON TABLE "public"."public_user_profiles" TO "service_role";



GRANT SELECT("id") ON TABLE "public"."public_user_profiles" TO "authenticated";



GRANT SELECT("email") ON TABLE "public"."public_user_profiles" TO "authenticated";



GRANT SELECT("name") ON TABLE "public"."public_user_profiles" TO "authenticated";



GRANT SELECT("profile_image_url") ON TABLE "public"."public_user_profiles" TO "authenticated";



GRANT SELECT("busyness_level") ON TABLE "public"."public_user_profiles" TO "authenticated";



GRANT ALL ON TABLE "public"."push_subscriptions" TO "service_role";



GRANT ALL ON TABLE "public"."schedule_poll_responses" TO "service_role";



GRANT ALL ON TABLE "public"."schedule_polls" TO "service_role";



GRANT ALL ON TABLE "public"."shared_surveys" TO "service_role";



GRANT ALL ON TABLE "public"."subtasks" TO "service_role";



GRANT ALL ON TABLE "public"."survey_form_responses" TO "service_role";



GRANT ALL ON TABLE "public"."survey_forms" TO "service_role";



GRANT ALL ON TABLE "public"."survey_responses" TO "service_role";



GRANT ALL ON TABLE "public"."task_assignees" TO "service_role";



GRANT ALL ON TABLE "public"."task_comments" TO "service_role";



GRANT ALL ON TABLE "public"."todo_assignees" TO "service_role";



GRANT ALL ON TABLE "public"."todo_categories" TO "service_role";



GRANT ALL ON TABLE "public"."todo_comments" TO "service_role";



GRANT ALL ON TABLE "public"."todos" TO "service_role";



GRANT ALL ON TABLE "public"."user_clear_progress" TO "service_role";



GRANT ALL ON TABLE "public"."user_gmail_tokens" TO "service_role";



GRANT ALL ON TABLE "public"."user_stamps" TO "service_role";



ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";







