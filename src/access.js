import { getAll, getOne } from "./db.js";

export const ROLES = {
  ADMIN: "ADMIN",
  MANAGER: "MANAGER",
  SCIENTIST: "SCIENTIST",
  TECHNICIAN: "TECHNICIAN",
};

export const ADMIN_ONLY_ROLES = [ROLES.ADMIN];
export const SOURCE_MANAGER_ROLES = [ROLES.ADMIN, ROLES.MANAGER];
export const LAB_OPERATOR_ROLES = [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN];
export const EXPERIMENT_EDITOR_ROLES = [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST];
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

// ME-05: IMPORTANT — `source_role_acl` and `source_access_config.member_acl_strict`
// exist in the schema but are NOT consulted here. They are schema-reserved for a
// future access feature and must NOT be populated by application code: any rows
// inserted will have no effect on access decisions. The single source of truth for
// source access decisions is this function and the two tables it queries:
//   - source_acl            (TEAM grants)
//   - source_user_access    (USER grants with canViewSensitive)
//   - source_acl_exclusions (explicit per-user denylist)
// When the unused feature is implemented, update this comment and wire it in.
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

  const explicitExclusion = getOne(
    `SELECT id
     FROM source_acl_exclusions
     WHERE source_id = ? AND user_id = ?`,
    sourceId,
    user.id
  );
  if (explicitExclusion) {
    return { allowed: false, canViewSensitive: false };
  }

  const explicitUserAccess = getOne(
    `SELECT can_view_sensitive
     FROM source_user_access
     WHERE source_id = ? AND user_id = ?`,
    sourceId,
    user.id
  );

  if (!explicitUserAccess) {
    const teamAccess = getOne(
      `SELECT sa.subject_id
       FROM source_acl sa
       JOIN team_memberships tm
         ON tm.team_id = sa.subject_id
        AND tm.user_id = ?
       WHERE sa.source_id = ?
         AND sa.subject_type = 'TEAM'
       LIMIT 1`,
      user.id,
      sourceId
    );

    if (teamAccess) {
      return { allowed: true, canViewSensitive: false };
    }

    return { allowed: false, canViewSensitive: false };
  }

  return {
    allowed: true,
    canViewSensitive: Number(explicitUserAccess.can_view_sensitive || 0) === 1,
  };
}

export function getSubsampleAccess(user, subsampleId) {
  // HI-03: guard against null/undefined user — without this, the `user.role`
  // access below throws TypeError and bubbles up as a 500 leaking a stack trace.
  if (!user) {
    return { allowed: false, canViewSensitive: false, subsample: null };
  }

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
