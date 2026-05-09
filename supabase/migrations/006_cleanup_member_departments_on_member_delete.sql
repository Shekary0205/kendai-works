-- Cascade delete department memberships when a user leaves an organization.
--
-- organization_member_departments has no FK to organization_members, so
-- removing a member previously left orphan rows that kept the user
-- visible in the department-management screen even after deletion.
--
-- Fix:
--   1. Purge any existing orphan rows
--   2. Add an AFTER DELETE trigger on organization_members that removes
--      matching department-membership rows for the deleted (org_id, user_id)

-- 1) Purge orphans
DELETE FROM public.organization_member_departments omd
WHERE NOT EXISTS (
  SELECT 1 FROM public.organization_members om
  WHERE om.organization_id = omd.organization_id
    AND om.user_id = omd.user_id
);

-- 2) Trigger function
CREATE OR REPLACE FUNCTION public.delete_member_departments_on_member_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.organization_member_departments
  WHERE organization_id = OLD.organization_id
    AND user_id = OLD.user_id;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_delete_member_departments_on_member_delete
  ON public.organization_members;

CREATE TRIGGER trg_delete_member_departments_on_member_delete
AFTER DELETE ON public.organization_members
FOR EACH ROW
EXECUTE FUNCTION public.delete_member_departments_on_member_delete();
