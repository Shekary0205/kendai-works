-- 「一般メンバー(出席管理)」権限 attendance_manager を追加する。
-- 基本は一般メンバーだが、出席・スケジュール管理に関する管理者権限を利用できる。
-- organization_members.role の CHECK 制約に attendance_manager を含める。
-- （accountant / secretary は過去に本番へ直接追加されていたため、ここで全5値を明示して整合させる）

ALTER TABLE organization_members DROP CONSTRAINT IF EXISTS organization_members_role_check;
ALTER TABLE organization_members ADD CONSTRAINT organization_members_role_check
  CHECK (role = ANY (ARRAY['admin'::text, 'member'::text, 'accountant'::text, 'secretary'::text, 'attendance_manager'::text]));
