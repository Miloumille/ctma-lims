export function createTeamDomain(deps) {
  const {
    addRoute,
    ApiError,
    ADMIN_ONLY_ROLES,
    ROLES,
    TEAM_COLOR_KEY_MIN,
    TEAM_COLOR_KEY_MAX,
    normalizeList,
    getAll,
    getOne,
    exec,
    withTransaction,
    logAudit,
    parseId,
    canUserAccessTeam,
    canUserManageTeam,
  } = deps;

  function normalizeTeamName(rawValue) {
    const name = String(rawValue || "").trim();
    if (!name) {
      throw new ApiError(400, "name is required");
    }
    return name;
  }

  function normalizeTeamDescription(rawValue, fallback = null) {
    if (rawValue === undefined) {
      return fallback;
    }

    const description = String(rawValue || "").trim();
    return description || null;
  }

  function normalizeTeamColorKey(rawValue, fallback = null) {
    if (rawValue === undefined) {
      return fallback;
    }

    if (rawValue === null || String(rawValue).trim() === "") {
      return null;
    }

    const colorKey = Number(rawValue);
    if (!Number.isInteger(colorKey) || colorKey < TEAM_COLOR_KEY_MIN || colorKey > TEAM_COLOR_KEY_MAX) {
      throw new ApiError(
        400,
        `colorKey must be an integer between ${TEAM_COLOR_KEY_MIN} and ${TEAM_COLOR_KEY_MAX}`
      );
    }

    return colorKey;
  }

  function normalizeMembershipRole(rawValue, fallback = "MEMBER") {
    const role = String(rawValue || fallback).trim().toUpperCase();
    if (!["LEAD", "MEMBER"].includes(role)) {
      throw new ApiError(400, "membershipRole must be LEAD or MEMBER");
    }
    return role;
  }

  function assertTeamExists(teamId) {
    const team = getOne("SELECT * FROM teams WHERE id = ?", teamId);
    if (!team) {
      throw new ApiError(404, "Team not found");
    }
    return team;
  }

  function assertActiveUser(userId) {
    const user = getOne("SELECT id, username, full_name, email, role, status FROM users WHERE id = ?", userId);
    if (!user) {
      throw new ApiError(404, "User not found");
    }
    if (user.status !== "ACTIVE") {
      throw new ApiError(400, "User must be ACTIVE to join a team");
    }
    return user;
  }

  function teamLeadCount(teamId) {
    const row = getOne(
      `SELECT COUNT(*) AS count
       FROM team_memberships
       WHERE team_id = ? AND membership_role = 'LEAD'`,
      teamId
    );
    return Number(row?.count || 0);
  }

  function assertTeamAccess(user, teamId) {
    assertTeamExists(teamId);
    if (!canUserAccessTeam(user, teamId)) {
      throw new ApiError(403, "You are not allowed to access this team");
    }
  }

  function assertTeamManageAccess(user, teamId) {
    assertTeamExists(teamId);
    if (!canUserManageTeam(user, teamId)) {
      throw new ApiError(403, "You are not allowed to manage this team");
    }
  }

  function getTeamLinkedStats(teamId) {
    return {
      waypoints: Number(getOne("SELECT COUNT(*) AS count FROM waypoints WHERE team_id = ?", teamId)?.count || 0),
      samples: Number(getOne("SELECT COUNT(*) AS count FROM subsamples WHERE team_id = ?", teamId)?.count || 0),
      experiments: Number(getOne("SELECT COUNT(*) AS count FROM experiments WHERE team_id = ?", teamId)?.count || 0),
    };
  }

  function parseTransferTeamId(ctx) {
    const raw = ctx.body.transferTeamId ?? ctx.query.transferTeamId;
    if (raw === undefined || raw === null || String(raw).trim() === "") {
      return null;
    }
    return parseId(raw, "transferTeamId");
  }

  function getAutoTransferTeam(user, teamId) {
    if (user.role === ROLES.ADMIN) {
      return (
        getOne(
          `SELECT id, name
           FROM teams
           WHERE id <> ?
           ORDER BY LOWER(name) ASC, id ASC
           LIMIT 1`,
          teamId
        ) || null
      );
    }

    return (
      getOne(
        `SELECT t.id, t.name
         FROM teams t
         JOIN team_memberships tm ON tm.team_id = t.id
         WHERE tm.user_id = ?
           AND t.id <> ?
         ORDER BY CASE tm.membership_role WHEN 'LEAD' THEN 0 ELSE 1 END, LOWER(t.name) ASC, t.id ASC
         LIMIT 1`,
        user.id,
        teamId
      ) || null
    );
  }

  function buildAutoTransferTeamName() {
    const baseName = "Transferred Records Team";
    let candidate = baseName;
    let suffix = 2;
    while (getOne("SELECT id FROM teams WHERE LOWER(name) = LOWER(?)", candidate)) {
      candidate = `${baseName} ${suffix}`;
      suffix += 1;
    }
    return candidate;
  }

  function createAutoTransferTeam(user) {
    const name = buildAutoTransferTeamName();
    const description = "Auto-created fallback team for records transferred during team deletion.";
    const result = exec(
      "INSERT INTO teams (name, description, created_by) VALUES (?, ?, ?)",
      name,
      description,
      user.id
    );
    const teamId = Number(result.lastInsertRowid);
    exec(
      `INSERT OR IGNORE INTO team_memberships (user_id, team_id, membership_role)
       VALUES (?, ?, 'LEAD')`,
      user.id,
      teamId
    );
    return assertTeamExists(teamId);
  }

  function getTeamMembers(teamId) {
    const rows = getAll(
      `SELECT tm.user_id, tm.team_id, tm.membership_role, tm.created_at,
              u.username, u.full_name, u.email, u.role, u.status
       FROM team_memberships tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = ?
       ORDER BY CASE tm.membership_role WHEN 'LEAD' THEN 0 ELSE 1 END, LOWER(u.full_name), LOWER(u.username)`,
      teamId
    );

    return rows.map((row) => ({
      userId: row.user_id,
      teamId: row.team_id,
      membershipRole: row.membership_role,
      joinedAt: row.created_at,
      user: {
        id: row.user_id,
        username: row.username,
        fullName: row.full_name,
        email: row.email,
        role: row.role,
        status: row.status,
      },
    }));
  }

  function listTeamsForUser(user) {
    const whereClause = user.role === ROLES.ADMIN ? "" : "WHERE mytm.user_id IS NOT NULL";
    const rows = getAll(
      `SELECT t.id, t.name, t.description, t.color_key, t.created_at,
              creator.username AS created_by,
              mytm.membership_role AS my_membership_role,
              COALESCE(stats.member_count, 0) AS member_count,
              COALESCE(stats.lead_count, 0) AS lead_count
       FROM teams t
       JOIN users creator ON creator.id = t.created_by
       LEFT JOIN team_memberships mytm
         ON mytm.team_id = t.id AND mytm.user_id = ?
       LEFT JOIN (
         SELECT team_id,
                COUNT(*) AS member_count,
                SUM(CASE WHEN membership_role = 'LEAD' THEN 1 ELSE 0 END) AS lead_count
         FROM team_memberships
         GROUP BY team_id
       ) stats ON stats.team_id = t.id
       ${whereClause}
       ORDER BY t.name ASC`,
      user.id
    );

    return rows.map((team) => ({
      id: team.id,
      name: team.name,
      description: team.description,
      colorKey: team.color_key === null || team.color_key === undefined ? null : Number(team.color_key),
      createdBy: team.created_by,
      createdAt: team.created_at,
      membershipRole: team.my_membership_role || null,
      memberCount: Number(team.member_count || 0),
      leadCount: Number(team.lead_count || 0),
      canManage:
        user.role === ROLES.ADMIN ||
        Boolean(team.my_membership_role) &&
          (team.my_membership_role === "LEAD" || user.role === ROLES.MANAGER),
      canDelete:
        user.role === ROLES.ADMIN ||
        Boolean(team.my_membership_role) &&
          (team.my_membership_role === "LEAD" || user.role === ROLES.MANAGER),
    }));
  }

  function getTeamDetailsForUser(user, teamId) {
    const rows = getAll(
      `SELECT t.id, t.name, t.description, t.color_key, t.created_at,
              creator.username AS created_by,
              mytm.membership_role AS my_membership_role,
              COALESCE(stats.member_count, 0) AS member_count,
              COALESCE(stats.lead_count, 0) AS lead_count
       FROM teams t
       JOIN users creator ON creator.id = t.created_by
       LEFT JOIN team_memberships mytm
         ON mytm.team_id = t.id AND mytm.user_id = ?
       LEFT JOIN (
         SELECT team_id,
                COUNT(*) AS member_count,
                SUM(CASE WHEN membership_role = 'LEAD' THEN 1 ELSE 0 END) AS lead_count
         FROM team_memberships
         GROUP BY team_id
       ) stats ON stats.team_id = t.id
       WHERE t.id = ?`,
      user.id,
      teamId
    );

    const row = rows[0];
    if (!row) {
      throw new ApiError(404, "Team not found");
    }

    const members = getTeamMembers(teamId);
    const canManage = canUserManageTeam(user, teamId);
    const canDelete = canManage;

    return {
      id: row.id,
      name: row.name,
      description: row.description,
      colorKey: row.color_key === null || row.color_key === undefined ? null : Number(row.color_key),
      createdBy: row.created_by,
      createdAt: row.created_at,
      membershipRole: row.my_membership_role || null,
      memberCount: Number(row.member_count || 0),
      leadCount: Number(row.lead_count || 0),
      canManage,
      canDelete,
      members,
    };
  }

  function parseLeadUserIds(body) {
    const ids = new Set();

    if (Array.isArray(body.leadUserIds)) {
      for (const value of body.leadUserIds) {
        if (Number.isInteger(value) && value > 0) {
          ids.add(value);
        }
      }
    }

    if (Number.isInteger(body.leadUserId) && body.leadUserId > 0) {
      ids.add(body.leadUserId);
    }

    return Array.from(ids.values());
  }

  function updateTeam(ctx, teamId) {
    assertTeamManageAccess(ctx.user, teamId);

    const existing = getOne("SELECT * FROM teams WHERE id = ?", teamId);
    const nextName =
      ctx.body.name !== undefined ? normalizeTeamName(ctx.body.name) : existing.name;
    const existingByName = getOne(
      "SELECT id FROM teams WHERE LOWER(name) = LOWER(?) AND id <> ?",
      nextName,
      teamId
    );
    if (existingByName) {
      throw new ApiError(409, "Team name already exists");
    }
    const nextDescription = normalizeTeamDescription(ctx.body.description, existing.description);
    const requestedColorUpdate = Object.prototype.hasOwnProperty.call(ctx.body, "colorKey");
    const nextColorKey = requestedColorUpdate
      ? normalizeTeamColorKey(ctx.body.colorKey, existing.color_key)
      : existing.color_key;

    exec(
      "UPDATE teams SET name = ?, description = ?, color_key = ? WHERE id = ?",
      nextName,
      nextDescription,
      nextColorKey,
      teamId
    );
    logAudit(ctx.user.id, "UPDATE_TEAM", "TEAM", teamId, { name: nextName, colorKey: nextColorKey });

    return { team: getTeamDetailsForUser(ctx.user, teamId) };
  }

  function deleteTeam(ctx, teamId) {
    assertTeamExists(teamId);

    if (!canUserManageTeam(ctx.user, teamId)) {
      throw new ApiError(403, "You are not allowed to delete this team");
    }

    const linked = getTeamLinkedStats(teamId);
    const hasLinkedData = linked.waypoints > 0 || linked.samples > 0 || linked.experiments > 0;

    let transferTeam = null;
    let autoCreatedTransferTeam = null;
    if (hasLinkedData) {
      const requestedTransferTeamId = parseTransferTeamId(ctx);
      const transferTeamId = requestedTransferTeamId ?? getAutoTransferTeam(ctx.user, teamId)?.id ?? null;

      if (!transferTeamId) {
        autoCreatedTransferTeam = createAutoTransferTeam(ctx.user);
        transferTeam = autoCreatedTransferTeam;
      }

      if (!transferTeam) {
        if (transferTeamId === teamId) {
          throw new ApiError(400, "transferTeamId must be different from teamId");
        }

        transferTeam = assertTeamExists(transferTeamId);
        if (ctx.user.role !== ROLES.ADMIN && !canUserManageTeam(ctx.user, transferTeam.id)) {
          throw new ApiError(403, "You are not allowed to transfer records to this team");
        }
      }
    }

    withTransaction(() => {
      if (transferTeam) {
        exec("UPDATE waypoints SET team_id = ? WHERE team_id = ?", transferTeam.id, teamId);
        exec("UPDATE subsamples SET team_id = ? WHERE team_id = ?", transferTeam.id, teamId);
        exec("UPDATE experiments SET team_id = ? WHERE team_id = ?", transferTeam.id, teamId);

        exec(
          `INSERT INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
           SELECT source_id, 'TEAM', ?, can_view_sensitive
           FROM source_acl
           WHERE subject_type = 'TEAM' AND subject_id = ?
           ON CONFLICT(source_id, subject_type, subject_id) DO UPDATE SET
             can_view_sensitive = MAX(source_acl.can_view_sensitive, excluded.can_view_sensitive)`,
          transferTeam.id,
          teamId
        );

        exec(
          `INSERT INTO team_memberships (user_id, team_id, membership_role)
           SELECT user_id, ?, membership_role
           FROM team_memberships
           WHERE team_id = ?
           ON CONFLICT(user_id, team_id) DO UPDATE SET
             membership_role = CASE
               WHEN team_memberships.membership_role = 'LEAD' OR excluded.membership_role = 'LEAD' THEN 'LEAD'
               ELSE 'MEMBER'
             END`,
          transferTeam.id,
          teamId
        );
      }

      exec("DELETE FROM team_memberships WHERE team_id = ?", teamId);
      exec("DELETE FROM source_acl WHERE subject_type = 'TEAM' AND subject_id = ?", teamId);
      exec("DELETE FROM teams WHERE id = ?", teamId);
    });

    logAudit(ctx.user.id, "DELETE_TEAM", "TEAM", teamId, {
      transferTeamId: transferTeam?.id || null,
      autoCreatedTransferTeamId: autoCreatedTransferTeam?.id || null,
      linked,
    });

    if (transferTeam) {
      return {
        message: autoCreatedTransferTeam
          ? `Team deleted. Linked records were moved to auto-created team ${transferTeam.name}.`
          : `Team deleted. Linked records were moved to ${transferTeam.name}.`,
        transferTeamId: transferTeam.id,
        autoCreatedTransferTeam: autoCreatedTransferTeam
          ? {
              id: autoCreatedTransferTeam.id,
              name: autoCreatedTransferTeam.name,
            }
          : null,
      };
    }

    return { message: "Team deleted" };
  }

  function updateTeamMemberRole(ctx, teamId, userId) {
    const membershipRole = normalizeMembershipRole(ctx.body.membershipRole, null);

    assertTeamManageAccess(ctx.user, teamId);

    const existing = getOne(
      "SELECT membership_role FROM team_memberships WHERE team_id = ? AND user_id = ?",
      teamId,
      userId
    );
    if (!existing) {
      throw new ApiError(404, "Team member not found");
    }

    if (existing.membership_role === "LEAD" && membershipRole === "MEMBER" && teamLeadCount(teamId) <= 1) {
      throw new ApiError(400, "A team must keep at least one leader");
    }

    exec(
      "UPDATE team_memberships SET membership_role = ? WHERE team_id = ? AND user_id = ?",
      membershipRole,
      teamId,
      userId
    );

    logAudit(ctx.user.id, "UPDATE_TEAM_MEMBER_ROLE", "TEAM", teamId, { userId, membershipRole });
    return { team: getTeamDetailsForUser(ctx.user, teamId) };
  }

  function registerRoutes() {
    addRoute("POST", "/api/teams", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
      const name = normalizeTeamName(ctx.body.name);
      const description = normalizeTeamDescription(ctx.body.description, null);
      const colorKey = normalizeTeamColorKey(ctx.body.colorKey, null);
      const leadUserIds = parseLeadUserIds(ctx.body).filter((userId) => userId !== ctx.user.id);
      const existingByName = getOne(
        "SELECT id FROM teams WHERE LOWER(name) = LOWER(?)",
        name
      );
      if (existingByName) {
        throw new ApiError(409, "Team name already exists");
      }

      for (const leadUserId of leadUserIds) {
        assertActiveUser(leadUserId);
      }

      const created = withTransaction(() => {
        const result = exec(
          "INSERT INTO teams (name, description, color_key, created_by) VALUES (?, ?, ?, ?)",
          name,
          description,
          colorKey,
          ctx.user.id
        );

        const teamId = result.lastInsertRowid;

        exec(
          `INSERT OR IGNORE INTO team_memberships (user_id, team_id, membership_role)
           VALUES (?, ?, 'LEAD')`,
          ctx.user.id,
          teamId
        );

        for (const leadUserId of leadUserIds) {
          exec(
            `INSERT OR IGNORE INTO team_memberships (user_id, team_id, membership_role)
             VALUES (?, ?, 'LEAD')`,
            leadUserId,
            teamId
          );
        }

        return getOne("SELECT * FROM teams WHERE id = ?", teamId);
      });

      logAudit(ctx.user.id, "CREATE_TEAM", "TEAM", created.id, { leadUserIds, colorKey });
      return {
        team: getTeamDetailsForUser(ctx.user, created.id),
      };
    });

    addRoute("GET", "/api/teams", { auth: true }, async (ctx) => {
      return { teams: listTeamsForUser(ctx.user) };
    });

    addRoute("GET", "/api/teams/:id", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      assertTeamAccess(ctx.user, teamId);
      return { team: getTeamDetailsForUser(ctx.user, teamId) };
    });

    addRoute("PATCH", "/api/teams/:id", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      return updateTeam(ctx, teamId);
    });

    addRoute("POST", "/api/teams/:id", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      return updateTeam(ctx, teamId);
    });

    addRoute("DELETE", "/api/teams/:id", { auth: true }, async (ctx) => {
      return deleteTeam(ctx, parseId(ctx.params.id, "teamId"));
    });

    addRoute("POST", "/api/teams/:id/delete", { auth: true }, async (ctx) => {
      return deleteTeam(ctx, parseId(ctx.params.id, "teamId"));
    });

    addRoute("GET", "/api/users/search", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
      const q = String(ctx.query.q || "").trim().toLowerCase();
      const like = `%${q}%`;
      const limit = Math.max(1, Math.min(Number(ctx.query.limit || 12), 25));

      const users = getAll(
        `SELECT id, username, full_name, email, role
         FROM users
         WHERE status = 'ACTIVE'
           AND id <> ?
           AND (
             ? = ''
             OR LOWER(username) LIKE ?
             OR LOWER(full_name) LIKE ?
             OR LOWER(COALESCE(email, '')) LIKE ?
           )
         ORDER BY LOWER(full_name), LOWER(username)
         LIMIT ?`,
        ctx.user.id,
        q,
        like,
        like,
        like,
        limit
      );

      return {
        users: users.map((user) => ({
          id: user.id,
          username: user.username,
          fullName: user.full_name,
          email: user.email,
          role: user.role,
        })),
      };
    });

    addRoute("GET", "/api/teams/:id/member-candidates", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      assertTeamManageAccess(ctx.user, teamId);

      const q = String(ctx.query.q || "").trim().toLowerCase();
      const like = `%${q}%`;
      const limit = Math.max(1, Math.min(Number(ctx.query.limit || 12), 25));

      const rows = getAll(
        `SELECT u.id, u.username, u.full_name, u.email, u.role,
                tm.id AS membership_id, tm.membership_role
         FROM users u
         LEFT JOIN team_memberships tm
           ON tm.user_id = u.id AND tm.team_id = ?
         WHERE u.status = 'ACTIVE'
           AND u.id <> ?
           AND (
             ? = ''
             OR LOWER(u.username) LIKE ?
             OR LOWER(u.full_name) LIKE ?
             OR LOWER(COALESCE(u.email, '')) LIKE ?
           )
         ORDER BY CASE WHEN tm.id IS NULL THEN 0 ELSE 1 END, LOWER(u.full_name), LOWER(u.username)
         LIMIT ?`,
        teamId,
        ctx.user.id,
        q,
        like,
        like,
        like,
        limit
      );

      return {
        users: rows.map((row) => ({
          id: row.id,
          username: row.username,
          fullName: row.full_name,
          email: row.email,
          role: row.role,
          isMember: Boolean(row.membership_id),
          membershipRole: row.membership_role || null,
        })),
      };
    });

    addRoute("POST", "/api/teams/:id/members", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      const userId = parseId(ctx.body.userId, "userId");
      const membershipRole = normalizeMembershipRole(ctx.body.membershipRole, "MEMBER");

      assertTeamManageAccess(ctx.user, teamId);
      assertActiveUser(userId);

      exec(
        `INSERT INTO team_memberships (user_id, team_id, membership_role)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, team_id) DO UPDATE SET membership_role = excluded.membership_role`,
        userId,
        teamId,
        membershipRole
      );

      logAudit(ctx.user.id, "UPSERT_TEAM_MEMBER", "TEAM", teamId, { userId, membershipRole });

      const member = getOne(
        `SELECT tm.user_id, tm.membership_role, tm.created_at,
                u.username, u.full_name, u.email, u.role, u.status
         FROM team_memberships tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.team_id = ? AND tm.user_id = ?`,
        teamId,
        userId
      );

      return {
        member: {
          userId: member.user_id,
          membershipRole: member.membership_role,
          joinedAt: member.created_at,
          user: {
            id: member.user_id,
            username: member.username,
            fullName: member.full_name,
            email: member.email,
            role: member.role,
            status: member.status,
          },
        },
        team: getTeamDetailsForUser(ctx.user, teamId),
      };
    });

    addRoute("PATCH", "/api/teams/:id/members/:userId", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      const userId = parseId(ctx.params.userId, "userId");
      return updateTeamMemberRole(ctx, teamId, userId);
    });

    addRoute("POST", "/api/teams/:id/members/:userId", { auth: true }, async (ctx) => {
      const teamId = parseId(ctx.params.id, "teamId");
      const userId = parseId(ctx.params.userId, "userId");
      return updateTeamMemberRole(ctx, teamId, userId);
    });

    addRoute(
      "DELETE",
      "/api/teams/:id/members/:userId",
      { auth: true },
      async (ctx) => {
        const teamId = parseId(ctx.params.id, "teamId");
        const userId = parseId(ctx.params.userId, "userId");

        assertTeamManageAccess(ctx.user, teamId);

        const membership = getOne(
          "SELECT membership_role FROM team_memberships WHERE team_id = ? AND user_id = ?",
          teamId,
          userId
        );
        if (!membership) {
          throw new ApiError(404, "Team member not found");
        }

        if (membership.membership_role === "LEAD" && teamLeadCount(teamId) <= 1) {
          throw new ApiError(400, "A team must keep at least one leader");
        }

        exec("DELETE FROM team_memberships WHERE team_id = ? AND user_id = ?", teamId, userId);
        logAudit(ctx.user.id, "REMOVE_TEAM_MEMBER", "TEAM", teamId, { userId });
        return { team: getTeamDetailsForUser(ctx.user, teamId), message: "Team member removed" };
      }
    );
  }

  return {
    assertTeamExists,
    assertTeamAccess,
    assertTeamManageAccess,
    normalizeMembershipRole,
    getTeamDetailsForUser,
    listTeamsForUser,
    registerRoutes,
  };
}
