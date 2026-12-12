-- Roles: Super Admin > Admin > Employee. The Manager role is retired: existing managers become admins and keep
-- their teams. The enum value stays only because old audit_logs rows record it; no user may have it any more.
UPDATE users SET role = 'ADMIN', updated_at = now() WHERE role = 'MANAGER';
ALTER TABLE users ADD CONSTRAINT users_role_not_manager CHECK (role <> 'MANAGER');

-- Groups an admin makes to organise their own employees (for example by team or project).
CREATE TABLE user_groups (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001'::uuid REFERENCES companies(id),
  owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        VARCHAR(80) NOT NULL,
  description VARCHAR(255),
  created_at  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT user_groups_owner_name_key UNIQUE (owner_id, name)
);
CREATE INDEX user_groups_company_id_idx ON user_groups(company_id);

ALTER TABLE users ADD COLUMN group_id UUID REFERENCES user_groups(id) ON DELETE SET NULL;
CREATE INDEX users_group_id_idx ON users(group_id);
