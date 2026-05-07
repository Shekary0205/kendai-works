-- Fix infinite recursion between events_select and event_shared_orgs_select.
--
-- Before:
--   events.events_select  ────EXISTS────►  event_shared_organizations
--   event_shared_organizations.event_shared_orgs_select ──EXISTS──► events
--   → 42P17: infinite recursion detected in policy for relation "events"
--
-- This was masked while the Edge Function used the service_role key to read
-- events. After Day3 migrated SharedCalendar to direct supabase.from('events')
-- with the user's JWT, every SELECT failed with the recursion error and the
-- calendar showed no events.
--
-- Fix:
--   1) Add a SECURITY DEFINER helper that returns events.organization_id for a
--      given event_id, bypassing RLS.
--   2) Rewrite event_shared_organizations policies to use the helper instead
--      of joining back to events.
--   3) Also fix a pre-existing bug in events_select where the predicate read
--      `eso.event_id = eso.id` (self-comparison) instead of joining to the
--      outer events row.

CREATE OR REPLACE FUNCTION public.event_organization_id(p_event_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT organization_id FROM public.events WHERE id = p_event_id;
$$;

GRANT EXECUTE ON FUNCTION public.event_organization_id(uuid) TO anon, authenticated, service_role;

DROP POLICY IF EXISTS events_select ON public.events;
CREATE POLICY events_select ON public.events
FOR SELECT
USING (
  is_org_member(organization_id)
  OR EXISTS (
    SELECT 1
    FROM public.event_shared_organizations eso
    WHERE eso.event_id = events.id
      AND is_org_member(eso.shared_organization_id)
  )
);

DROP POLICY IF EXISTS event_shared_orgs_select ON public.event_shared_organizations;
CREATE POLICY event_shared_orgs_select ON public.event_shared_organizations
FOR SELECT
USING (
  is_org_member(public.event_organization_id(event_id))
  OR is_org_member(shared_organization_id)
);

DROP POLICY IF EXISTS event_shared_orgs_insert ON public.event_shared_organizations;
CREATE POLICY event_shared_orgs_insert ON public.event_shared_organizations
FOR INSERT
WITH CHECK (
  is_org_member(public.event_organization_id(event_id))
);

DROP POLICY IF EXISTS event_shared_orgs_delete ON public.event_shared_organizations;
CREATE POLICY event_shared_orgs_delete ON public.event_shared_organizations
FOR DELETE
USING (
  is_org_member(public.event_organization_id(event_id))
);
