import { getAll, getOne } from "./db.js";

export const ROLES = {
  ADMIN: "ADMIN",
  MANAGER: "MANAGER",
  SCIENTIST: "SCIENTIST",
  TECHNICIAN: "TECHNICIAN",
};

export const SOURCE_ACCESS_FILTER_ROLES = [ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN];

export function hasAnyRole(user, roles) {
  return user && roles.includes(user.role);
}

export function getUserTeamIds(userId) {
  const rows = getAll("SELECT team_id FROM team_memberships WHERE user_id = ?", userId);
  return rows.map((row) => row.team_id);
}

export function canUserAccessTeam(user, teamId) {
  if (!user || !teamId) {
    return false;
  }

  if (user.role === ROLES.ADMIN) {
    return true;
  }

  const membership = getOne(
    "SELECT id FROM team_memberships WHERE user_id = ? AND team_id = ?",
    user.id,
    teamId
  );

  return Boolean(membership);
}

export function canUserManageTeam(user, teamId) {
  if (!user || !teamId) {
    return false;
  }

  if (user.role === ROLES.ADMIN) {
    return true;
  }

  const membership = getOne(
    "SELECT membership_role FROM team_memberships WHERE user_id = ? AND team_id = ?",
    user.id,
    teamId
  );

  if (!membership) {
    return false;
  }

  if (membership.membership_role === "LEAD") {
    return true;
  }

  return user.role === ROLES.MANAGER;
}

export function getSourceAccess(user, sourceId) {
  if (!user) {
    return { allowed: false, canViewSensitive: false };
  }

  if (user.role === ROLES.ADMIN) {
    return { allowed: true, canViewSensitive: true };
  }

  const source = getOne("SELECT created_by FROM sources WHERE id = ?", sourceId);
  if (!source) {
    return { allowed: false, canViewSensitive: false };
  }

  const isCreator = source.created_by === user.id;
  if (isCreator) {
    return { allowed: true, canViewSensitive: true };
  }

  const exclusion = getOne(
    "SELECT id FROM source_acl_exclusions WHERE source_id = ? AND user_id = ?",
    sourceId,
    user.id
  );
  const excluded = Boolean(exclusion);
  if (excluded) {
    return { allowed: false, canViewSensitive: false };
  }

  const teamAccessRows = getAll(
    `SELECT tm.team_id, tm.membership_role
     FROM source_acl sa
     JOIN team_memberships tm
       ON sa.subject_type = 'TEAM' AND sa.subject_id = tm.team_id
     WHERE sa.source_id = ? AND tm.user_id = ?`,
    sourceId,
    user.id
  );

  const userAccess = getOne(
    `SELECT MAX(can_view_sensitive) AS can_view_sensitive
     FROM source_acl
     WHERE source_id = ? AND subject_type = 'USER' AND subject_id = ?`,
    sourceId,
    user.id
  );
  const explicitMemberAclCount = Number(
    getOne(
      `SELECT COUNT(*) AS count
       FROM source_acl
       WHERE source_id = ? AND subject_type = 'USER' AND subject_id <> ?`,
      sourceId,
      source.created_by
    )?.count || 0
  );
  const accessConfig = getOne(
    `SELECT member_acl_strict
     FROM source_access_config
     WHERE source_id = ?`,
    sourceId
  );

  const roleRows = getAll("SELECT role FROM source_role_acl WHERE source_id = ?", sourceId);
  const roleFilter = new Set(
    roleRows
      .map((row) => String(row.role || "").trim().toUpperCase())
      .filter((role) => SOURCE_ACCESS_FILTER_ROLES.includes(role))
  );
  const hasRoleFilter = roleFilter.size > 0;
  const roleAllowed = !hasRoleFilter || roleFilter.has(user.role);
  const hasGrantedTeam = teamAccessRows.length > 0;
  const teamLeadAccess = teamAccessRows.some(
    (row) => String(row.membership_role || "").toUpperCase() === "LEAD"
  );
  const explicitUserAccess = userAccess?.can_view_sensitive !== null && userAccess?.can_view_sensitive !== undefined;
  const hasExplicitMemberAcl = explicitMemberAclCount > 0 || Number(accessConfig?.member_acl_strict || 0) === 1;
  const viaTeamRule = hasGrantedTeam && (roleAllowed || teamLeadAccess);
  const allowed = hasExplicitMemberAcl ? explicitUserAccess : viaTeamRule || explicitUserAccess;
  const canViewSensitive =
    allowed &&
    (teamLeadAccess || Number(userAccess?.can_view_sensitive || 0) === 1);

  return { allowed, canViewSensitive };
}

export function getSubsampleAccess(user, subsampleId) {
  const subsample = getOne("SELECT id, source_id, team_id FROM subsamples WHERE id = ?", subsampleId);
  if (!subsample) {
    return { allowed: false, canViewSensitive: false, subsample: null };
  }

  if (user.role === ROLES.ADMIN) {
    return { allowed: true, canViewSensitive: true, subsample };
  }

  const teamMember = getOne(
    "SELECT id FROM team_memberships WHERE user_id = ? AND team_id = ?",
    user.id,
    subsample.team_id
  );

  const srcAccess = getSourceAccess(user, subsample.source_id);
  if (!srcAccess.allowed) {
    return { allowed: false, canViewSensitive: false, subsample };
  }

  if (teamMember) {
    return {
      allowed: true,
      canViewSensitive: srcAccess.canViewSensitive,
      subsample,
    };
  }

  if (srcAccess.allowed) {
    return {
      allowed: true,
      canViewSensitive: srcAccess.canViewSensitive,
      subsample,
    };
  }

  return { allowed: false, canViewSensitive: false, subsample };
}
