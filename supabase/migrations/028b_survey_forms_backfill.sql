-- 028b_survey_forms_backfill.sql
-- 適用済み: 2026-09-14 本番 (アンケート 8 件・回答 39 件を移行。public_token 5 件は値を維持)
-- 旧 KV（surveys:{org} / survey_responses:{id}）から survey_forms / survey_form_responses へ一度きりの移行。
-- 冪等（ON CONFLICT DO NOTHING）。適用前にバックアップ:
--   create table if not exists kv_store_04680042_survey_bak as
--     select * from kv_store_04680042 where key like 'surveys:%' or key like 'survey_responses:%' or key like 'survey_token:%';
-- 適用: npx supabase db query --linked -f supabase/migrations/028b_survey_forms_backfill.sql
--
-- 旧設問タイプの正規化は Edge/フロントの normalizeLegacySections() が読み取り時にも行うが、
-- ここでは schema を version 2 形式へ変換して保存する:
--   text → long_text / single → single / multiple → multiple（選択肢 id は 'legacy:<label>'）
--   type:'schedule' セクション → legacy_schedule 設問（rows = 候補ラベル、columns = ○△×）
--   回答: 日程調整の JSON 文字列 '{"<候補>":"○|△|×"}' → オブジェクト

CREATE OR REPLACE FUNCTION pg_temp.legacy_items(questions jsonb, sec_type text)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN sec_type = 'schedule' THEN
      jsonb_build_array(jsonb_build_object(
        'id', coalesce(questions->0->>'id', 'q_legacy_schedule'),
        'type', 'legacy_schedule',
        'title', coalesce(questions->0->>'question', '参加可能な日程'),
        'required', false,
        'rows', coalesce((SELECT jsonb_agg(jsonb_build_object('id', o, 'label', o)) FROM jsonb_array_elements_text(coalesce(questions->0->'options', '[]'::jsonb)) o), '[]'::jsonb),
        'columns', '[{"id":"○","label":"○"},{"id":"△","label":"△"},{"id":"×","label":"×"}]'::jsonb
      ))
    ELSE
      coalesce((
        SELECT jsonb_agg(
          jsonb_strip_nulls(jsonb_build_object(
            'id', q->>'id',
            'type', CASE q->>'type' WHEN 'single' THEN 'single' WHEN 'multiple' THEN 'multiple' ELSE 'long_text' END,
            'title', coalesce(q->>'question', ''),
            'required', coalesce((q->>'required')::boolean, false),
            'options', CASE WHEN q->>'type' IN ('single','multiple') THEN
              coalesce((SELECT jsonb_agg(jsonb_build_object('id', 'legacy:' || o, 'label', o)) FROM jsonb_array_elements_text(coalesce(q->'options', '[]'::jsonb)) o), '[]'::jsonb)
            ELSE NULL END
          ))
        ) FROM jsonb_array_elements(coalesce(questions, '[]'::jsonb)) q
      ), '[]'::jsonb)
  END
$$;

-- アンケート本体
INSERT INTO public.survey_forms (id, organization_id, title, description, source_type, schema, settings, status, closed_at, published_at,
                                 public_token, created_by, created_by_name, created_at, updated_at)
SELECT (s->>'id')::uuid,
       substr(k.key, length('surveys:') + 1),
       coalesce(s->>'title', ''), coalesce(s->>'description', ''),
       'native',
       jsonb_build_object(
         'version', 2,
         'sections', coalesce((
           SELECT jsonb_agg(jsonb_build_object(
             'id', sec->>'id',
             'title', coalesce(sec->>'title', ''),
             'items', pg_temp.legacy_items(sec->'questions', sec->>'type'),
             'next', 'next'
           ) ORDER BY ord)
           FROM jsonb_array_elements(coalesce(s->'sections', '[]'::jsonb)) WITH ORDINALITY AS t(sec, ord)
         ), '[]'::jsonb)
       ),
       jsonb_strip_nulls(jsonb_build_object(
         'accepting_responses', NOT ((s->>'is_active') = 'false'),
         'deadline', NULL,
         'allow_app_response', coalesce((s->>'allow_app_response')::boolean, false),
         'allow_public_response', true,
         'limit_one_response', true,
         'allow_edit_after_submit', false,
         'collect_email', false,
         'show_progress', true,
         'shuffle_questions', false,
         'confirmation_message', '回答を送信しました。ありがとうございました。',
         'target_type', CASE WHEN s->>'target_type' = 'members' THEN 'members' ELSE 'all' END,
         'target_members', coalesce(s->'target_members', '[]'::jsonb),
         'result_viewers', coalesce(s->'result_viewers', '[]'::jsonb),
         'anonymous_results', false,
         'show_summary_to_respondents', false,
         'notify_on_response', false
       )),
       CASE WHEN (s->>'is_active') = 'false' THEN 'closed' ELSE 'active' END,
       (s->>'closed_at')::timestamptz,
       (s->>'created_at')::timestamptz,
       coalesce((s->>'public_token')::uuid, gen_random_uuid()),
       u.id,                                    -- 退会済み作成者は NULL
       coalesce(s->>'created_by_name', ''),
       coalesce((s->>'created_at')::timestamptz, now()),
       now()
FROM public.kv_store_04680042 k
CROSS JOIN LATERAL jsonb_array_elements(k.value) s
LEFT JOIN auth.users u ON u.id::text = s->>'created_by'
WHERE k.key LIKE 'surveys:%'
  AND (s->>'id') ~ '^[0-9a-f-]{36}$'
ON CONFLICT (id) DO NOTHING;

-- 回答
INSERT INTO public.survey_form_responses (id, survey_id, organization_id, user_id, respondent_name,
        respondent_organization_id, respondent_organization_name, channel, dedupe_key, answers, submitted_at, updated_at)
SELECT (r->>'id')::uuid, sv.id, sv.organization_id,
       u.id,
       coalesce(nullif(r->>'user_name', ''), '（名前なし）'),
       r->>'organization_id', r->>'organization_name',
       CASE WHEN (r->>'external') = 'true' OR r->>'user_id' IS NULL THEN 'public' ELSE 'app' END,
       CASE WHEN r->>'user_id' IS NOT NULL THEN 'user:' || (r->>'user_id') ELSE 'id:' || (r->>'id') END,
       -- 日程調整の JSON 文字列回答をオブジェクトへ
       coalesce((
         SELECT jsonb_object_agg(
           e.key,
           CASE WHEN jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^\s*\{' THEN
             (CASE WHEN (e.value #>> '{}')::jsonb IS NOT NULL THEN (e.value #>> '{}')::jsonb ELSE e.value END)
           ELSE e.value END
         )
         FROM jsonb_each(coalesce(r->'answers', '{}'::jsonb)) e
       ), '{}'::jsonb),
       coalesce((r->>'submitted_at')::timestamptz, now()),
       coalesce((r->>'submitted_at')::timestamptz, now())
FROM public.kv_store_04680042 k
CROSS JOIN LATERAL jsonb_array_elements(k.value) r
JOIN public.survey_forms sv ON sv.id::text = substr(k.key, length('survey_responses:') + 1)
LEFT JOIN auth.users u ON u.id::text = r->>'user_id'
WHERE k.key LIKE 'survey_responses:%'
  AND (r->>'id') ~ '^[0-9a-f-]{36}$'
ON CONFLICT (id) DO NOTHING;

-- 突合用: 期待値は KV の配列長合計（親が存在する回答のみ）
-- select (select count(*) from survey_forms) forms, (select count(*) from survey_form_responses) responses;
