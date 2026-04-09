// HI-04: Simple in-memory rate limiter for authentication endpoints.
// Keyed by `${action}:${identifier}` where identifier is typically IP + username.
// Not distributed (single-instance only) — acceptable for a LIMS that runs a
// single Node process. If the app ever scales horizontally, swap this for Redis.
const RATE_LIMIT_STATE = new Map();

function rateLimit(action, identifier, { max, windowMs }) {
  const key = `${action}:${identifier}`;
  const now = Date.now();
  const entry = RATE_LIMIT_STATE.get(key);

  if (!entry || entry.resetAt <= now) {
    RATE_LIMIT_STATE.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: max - 1, retryAfter: 0 };
  }

  entry.count += 1;
  if (entry.count > max) {
    return {
      allowed: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  return { allowed: true, remaining: Math.max(0, max - entry.count), retryAfter: 0 };
}

function resetRateLimit(action, identifier) {
  RATE_LIMIT_STATE.delete(`${action}:${identifier}`);
}

function getClientIp(req) {
  const forwarded = String(req?.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req?.socket?.remoteAddress || "unknown";
}

// Periodically purge expired rate-limit buckets so the Map does not grow unbounded.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of RATE_LIMIT_STATE.entries()) {
    if (entry.resetAt <= now) {
      RATE_LIMIT_STATE.delete(key);
    }
  }
}, 60_000).unref?.();

export function registerAuthAdminRoutes(deps) {
  const {
    addRoute,
    ApiError,
    ADMIN_ONLY_ROLES,
    ROLES,
    SESSION_HOURS,
    normalizeList,
    getAll,
    getOne,
    exec,
    withTransaction,
    logAudit,
    nowIso,
    plusHoursIso,
    hashPassword,
    verifyPassword,
    generateApiToken,
    generateSessionToken,
    sha256,
    sanitizeUser,
    sanitizeApiTokenRow,
    validatePassword,
    validateUsername,
    validateRole,
    parseApiTokenDays,
    assertTokenManageAccess,
    assertTeamExists,
    normalizeMembershipRole,
    parseId,
    isValidEmail,
    mailService,
  } = deps;

  function normalizeAdminUserStatus(rawValue, fallback = "ACTIVE") {
    const status = String(rawValue || fallback).trim().toUpperCase();
    if (!["PENDING", "ACTIVE", "REJECTED"].includes(status)) {
      throw new ApiError(400, "status must be PENDING, ACTIVE or REJECTED");
    }
    return status;
  }

  function normalizeAdminManagedEmail(rawValue, fallback = null) {
    if (rawValue === undefined) {
      return fallback;
    }
    const email = String(rawValue || "").trim();
    if (email && !isValidEmail(email)) {
      throw new ApiError(400, "Invalid email address");
    }
    return email || null;
  }

  function getAdminUserTeamMemberships(userId) {
    const rows = getAll(
      `SELECT tm.team_id, tm.membership_role, tm.created_at,
              t.name AS team_name, t.color_key
       FROM team_memberships tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = ?
       ORDER BY LOWER(t.name) ASC, tm.team_id ASC`,
      userId
    );

    return rows.map((row) => ({
      teamId: row.team_id,
      teamName: row.team_name,
      colorKey: row.color_key === null || row.color_key === undefined ? null : Number(row.color_key),
      membershipRole: row.membership_role,
      joinedAt: row.created_at,
    }));
  }

  function listAdminUsers() {
    const rows = getAll(
      `SELECT u.id, u.username, u.full_name, u.email, u.role, u.status, u.force_password_change,
              u.approved_at, u.created_at,
              approver.username AS approved_by_username
       FROM users u
       LEFT JOIN users approver ON approver.id = u.approved_by
       ORDER BY
         CASE u.status WHEN 'PENDING' THEN 0 WHEN 'ACTIVE' THEN 1 ELSE 2 END,
         LOWER(u.full_name), LOWER(u.username)`
    );

    return rows.map((row) => {
      const teams = getAdminUserTeamMemberships(row.id);
      return {
        id: row.id,
        username: row.username,
        fullName: row.full_name,
        email: row.email,
        role: row.role,
        status: row.status,
        forcePasswordChange: Boolean(row.force_password_change),
        approvedAt: row.approved_at || null,
        approvedBy: row.approved_by_username || null,
        createdAt: row.created_at,
        teamCount: teams.length,
        teams,
      };
    });
  }

  function getAdminUserDetails(userId) {
    const row = getOne(
      `SELECT u.id, u.username, u.full_name, u.email, u.role, u.status, u.force_password_change,
              u.approved_at, u.created_at,
              approver.username AS approved_by_username
       FROM users u
       LEFT JOIN users approver ON approver.id = u.approved_by
       WHERE u.id = ?`,
      userId
    );

    if (!row) {
      throw new ApiError(404, "User not found");
    }

    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      email: row.email,
      role: row.role,
      status: row.status,
      forcePasswordChange: Boolean(row.force_password_change),
      approvedAt: row.approved_at || null,
      approvedBy: row.approved_by_username || null,
      createdAt: row.created_at,
      teams: getAdminUserTeamMemberships(row.id),
    };
  }

  function getTeamsNeedingLeadHandover(userId) {
    const leadTeams = getAll(
      `SELECT t.id, t.name
       FROM team_memberships tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = ? AND tm.membership_role = 'LEAD'
       ORDER BY LOWER(t.name) ASC, t.id ASC`,
      userId
    );

    const teamsNeedingHandover = [];
    for (const team of leadTeams) {
      const otherLeadCount = Number(
        getOne(
          `SELECT COUNT(*) AS count
           FROM team_memberships
           WHERE team_id = ? AND membership_role = 'LEAD' AND user_id <> ?`,
          team.id,
          userId
        )?.count || 0
      );

      if (otherLeadCount <= 0) {
        teamsNeedingHandover.push({
          teamId: team.id,
          teamName: team.name,
        });
      }
    }

    return teamsNeedingHandover;
  }

  function validateAdminManagedMemberships(userId, teamMemberships) {
    const memberships = [];
    const seenTeamIds = new Set();

    for (const rawMembership of normalizeList(teamMemberships)) {
      const teamId = parseId(rawMembership?.teamId, "teamId");
      if (seenTeamIds.has(teamId)) {
        throw new ApiError(400, `Duplicate team membership for team ${teamId}`);
      }
      seenTeamIds.add(teamId);
      assertTeamExists(teamId);
      memberships.push({
        teamId,
        membershipRole: normalizeMembershipRole(rawMembership?.membershipRole, "MEMBER"),
      });
    }

    const currentTeamIds = getAll(
      `SELECT team_id
       FROM team_memberships
       WHERE user_id = ?`,
      userId
    ).map((row) => Number(row.team_id));

    const nextMembershipMap = new Map(memberships.map((membership) => [membership.teamId, membership.membershipRole]));
    const affectedTeamIds = Array.from(new Set([...currentTeamIds, ...memberships.map((membership) => membership.teamId)]));

    for (const teamId of affectedTeamIds) {
      const otherLeadCount = Number(
        getOne(
          `SELECT COUNT(*) AS count
           FROM team_memberships
           WHERE team_id = ? AND membership_role = 'LEAD' AND user_id <> ?`,
          teamId,
          userId
        )?.count || 0
      );
      const nextRole = nextMembershipMap.get(teamId) || null;
      const nextLeadCount = otherLeadCount + (nextRole === "LEAD" ? 1 : 0);
      if (nextLeadCount <= 0) {
        throw new ApiError(400, `Team ${teamId} must keep at least one leader`);
      }
    }

    return memberships;
  }

  function validateAdminCreatedMemberships(teamMemberships) {
    const memberships = [];
    const seenTeamIds = new Set();

    for (const rawMembership of normalizeList(teamMemberships)) {
      const teamId = parseId(rawMembership?.teamId, "teamId");
      if (seenTeamIds.has(teamId)) {
        throw new ApiError(400, `Duplicate team membership for team ${teamId}`);
      }
      seenTeamIds.add(teamId);
      assertTeamExists(teamId);
      memberships.push({
        teamId,
        membershipRole: normalizeMembershipRole(rawMembership?.membershipRole, "MEMBER"),
      });
    }

    return memberships;
  }

  function generateTemporaryPassword() {
    const randomPart = generateSessionToken().replace(/[^a-zA-Z0-9]/g, "").slice(0, 10);
    return `Ctma!${randomPart}9A`;
  }

  function listApiTokensForUser(userId, includeRevoked = false) {
    const rows = includeRevoked
      ? getAll(
          `SELECT id, token_prefix, user_id, name, expires_at, last_used_at, revoked_at, created_at
           FROM api_tokens
           WHERE user_id = ?
           ORDER BY created_at DESC`,
          userId
        )
      : getAll(
          `SELECT id, token_prefix, user_id, name, expires_at, last_used_at, revoked_at, created_at
           FROM api_tokens
           WHERE user_id = ? AND revoked_at IS NULL
           ORDER BY created_at DESC`,
          userId
        );

    return rows.map(sanitizeApiTokenRow);
  }

  function createApiTokenForUser({ actorUserId, userId, name, expiresInDays }) {
    const token = generateApiToken();
    const expiresAt = deps.plusDaysIso(expiresInDays);

    exec(
      `INSERT INTO api_tokens (token_hash, token_prefix, user_id, name, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      sha256(token),
      token.slice(0, 16),
      userId,
      name,
      expiresAt
    );

    const created = getOne("SELECT * FROM api_tokens WHERE rowid = last_insert_rowid()");
    logAudit(actorUserId, "CREATE_API_TOKEN", "API_TOKEN", created.id, {
      name,
      expiresAt,
      userId,
    });

    return {
      token,
      tokenInfo: sanitizeApiTokenRow(created),
    };
  }

  addRoute("GET", "/api/health", { auth: false }, async () => {
    return {
      status: "ok",
      service: "ctma-lims-server",
      now: new Date().toISOString(),
    };
  });

  addRoute("POST", "/api/auth/register", { auth: false }, async (ctx) => {
    const body = ctx.body;
    validateUsername(body.username);
    validatePassword(body.password);
    if (!String(body.fullName || "").trim()) {
      throw new ApiError(400, "fullName is required");
    }

    const existing = getOne("SELECT id FROM users WHERE username = ?", body.username.trim());
    if (existing) {
      throw new ApiError(409, "Username already exists");
    }

    if (body.email) {
      const email = String(body.email).trim();
      if (!isValidEmail(email)) {
        throw new ApiError(400, "Invalid email address");
      }
      const existingEmail = getOne("SELECT id FROM users WHERE email = ?", email);
      if (existingEmail) {
        throw new ApiError(409, "Email already exists");
      }
    }

    const userRoleRequest = [ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN].includes(body.requestedRole)
      ? body.requestedRole
      : ROLES.TECHNICIAN;

    exec(
      `INSERT INTO users (username, full_name, email, password_hash, role, status)
       VALUES (?, ?, ?, ?, ?, 'PENDING')`,
      body.username.trim(),
      String(body.fullName).trim(),
      body.email ? String(body.email).trim() : null,
      hashPassword(body.password),
      userRoleRequest
    );

    const created = getOne("SELECT * FROM users WHERE username = ?", body.username.trim());
    logAudit(null, "REGISTER", "USER", created.id, { requestedRole: userRoleRequest });
    try {
      await mailService?.sendRegistrationPending({
        to: created.email,
        fullName: created.full_name,
        username: created.username,
      });
    } catch {
      // Registration should not fail if SMTP delivery fails.
    }

    return {
      message: "Account created. An admin must approve it before login.",
      user: sanitizeUser(created),
    };
  });

  addRoute("POST", "/api/auth/login", { auth: false }, async (ctx) => {
    const body = ctx.body;
    const username = String(body.username || "").trim();
    if (!username || !String(body.password || "")) {
      throw new ApiError(400, "username and password are required");
    }

    // HI-04: Rate-limit brute-force attempts by IP+username. 10 failures per 15 minutes.
    const clientIp = getClientIp(ctx.req);
    const limiterKey = `${clientIp}|${username.toLowerCase()}`;
    const limit = rateLimit("login", limiterKey, { max: 10, windowMs: 15 * 60 * 1000 });
    if (!limit.allowed) {
      const err = new ApiError(
        429,
        `Too many login attempts. Try again in ${limit.retryAfter} second(s).`
      );
      throw err;
    }

    const user = getOne("SELECT * FROM users WHERE username = ?", username);
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      throw new ApiError(401, "Invalid username or password");
    }

    if (user.status === "PENDING") {
      throw new ApiError(403, "Account pending approval");
    }

    if (user.status === "REJECTED") {
      throw new ApiError(403, "Account was rejected by admin");
    }

    // Successful login clears the rate-limit bucket for this IP+username pair.
    resetRateLimit("login", limiterKey);

    const token = generateSessionToken();
    exec(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES (?, ?, ?)`,
      sha256(token),
      user.id,
      plusHoursIso(SESSION_HOURS)
    );

    logAudit(user.id, "LOGIN", "USER", user.id);

    return {
      token,
      user: sanitizeUser(user),
    };
  });

  addRoute("GET", "/api/auth/tokens", { auth: true }, async (ctx) => {
    const includeRevokedRaw = String(ctx.query.includeRevoked || "").trim().toLowerCase();
    const includeRevoked = ["1", "true", "yes"].includes(includeRevokedRaw);

    let targetUserId = ctx.user.id;
    if (ctx.query.userId !== undefined) {
      if (ctx.user.role !== ROLES.ADMIN) {
        throw new ApiError(403, "Only ADMIN can query tokens for another user");
      }
      targetUserId = parseId(ctx.query.userId, "userId");
    }

    return {
      tokens: listApiTokensForUser(targetUserId, includeRevoked),
    };
  });

  addRoute("POST", "/api/auth/tokens", { auth: true }, async (ctx) => {
    if (ctx.user.authType !== "SESSION") {
      throw new ApiError(403, "API token creation requires session authentication");
    }

    if (!String(ctx.body.name || "").trim() || !String(ctx.body.currentPassword || "")) {
      throw new ApiError(400, "name and currentPassword are required");
    }

    const user = getOne("SELECT * FROM users WHERE id = ?", ctx.user.id);
    if (!user || user.status !== "ACTIVE") {
      throw new ApiError(403, "User account is not active");
    }
    if (!verifyPassword(String(ctx.body.currentPassword), user.password_hash)) {
      throw new ApiError(401, "currentPassword is incorrect");
    }

    const name = String(ctx.body.name || "").trim();
    if (name.length < 3 || name.length > 64) {
      throw new ApiError(400, "name must be between 3 and 64 characters");
    }

    const expiresInDays = parseApiTokenDays(ctx.body.expiresInDays);
    const created = createApiTokenForUser({
      actorUserId: ctx.user.id,
      userId: ctx.user.id,
      name,
      expiresInDays,
    });

    return {
      message: "API token created. Save it now, it will not be shown again.",
      token: created.token,
      tokenInfo: created.tokenInfo,
    };
  });

  addRoute("DELETE", "/api/auth/tokens/:id", { auth: true }, async (ctx) => {
    const tokenId = parseId(ctx.params.id, "id");
    const token = assertTokenManageAccess(ctx.user, tokenId);
    if (!token.revoked_at) {
      exec("UPDATE api_tokens SET revoked_at = ? WHERE id = ?", nowIso(), tokenId);
      logAudit(ctx.user.id, "REVOKE_API_TOKEN", "API_TOKEN", tokenId, { name: token.name });
    }

    return { message: "API token revoked" };
  });

  addRoute("POST", "/api/auth/tokens/:id/revoke", { auth: true }, async (ctx) => {
    const tokenId = parseId(ctx.params.id, "id");
    const token = assertTokenManageAccess(ctx.user, tokenId);
    if (!token.revoked_at) {
      exec("UPDATE api_tokens SET revoked_at = ? WHERE id = ?", nowIso(), tokenId);
      logAudit(ctx.user.id, "REVOKE_API_TOKEN", "API_TOKEN", tokenId, { name: token.name });
    }

    return { message: "API token revoked" };
  });

  addRoute("POST", "/api/auth/logout", { auth: true }, async (ctx) => {
    if (ctx.user.authType === "API_TOKEN" && ctx.user.apiTokenId) {
      exec("UPDATE api_tokens SET revoked_at = ? WHERE id = ?", nowIso(), ctx.user.apiTokenId);
      logAudit(ctx.user.id, "REVOKE_API_TOKEN", "API_TOKEN", ctx.user.apiTokenId, {
        selfRevoke: true,
      });
      return { message: "API token revoked" };
    }

    exec("UPDATE sessions SET revoked_at = ? WHERE id = ?", nowIso(), ctx.user.sessionId);
    logAudit(ctx.user.id, "LOGOUT", "USER", ctx.user.id);
    return { message: "Logged out" };
  });

  addRoute("POST", "/api/auth/forgot-password", { auth: false }, async (ctx) => {
    const rawIdentifier = String(ctx.body.email || ctx.body.username || ctx.body.identifier || "").trim();
    if (!rawIdentifier) {
      throw new ApiError(400, "email or username is required");
    }

    // HI-04: Rate-limit reset requests per IP+identifier. 5 per hour is generous
    // for legitimate users and still bounds how many tokens a single attacker can
    // create for one account.
    const clientIp = getClientIp(ctx.req);
    const limit = rateLimit(
      "forgot-password",
      `${clientIp}|${rawIdentifier.toLowerCase()}`,
      { max: 5, windowMs: 60 * 60 * 1000 }
    );
    if (!limit.allowed) {
      throw new ApiError(
        429,
        `Too many reset requests. Try again in ${limit.retryAfter} second(s).`
      );
    }

    const user = isValidEmail(rawIdentifier)
      ? getOne("SELECT * FROM users WHERE LOWER(email) = LOWER(?)", rawIdentifier)
      : getOne("SELECT * FROM users WHERE LOWER(username) = LOWER(?)", rawIdentifier);

    if (!user || user.status !== "ACTIVE" || !user.email) {
      return {
        message: "If the account exists, a password reset email has been sent.",
      };
    }

    // ME-02: Delete (don't just mark used) any pending reset tokens for this
    // user so the table cannot grow unbounded if SMTP is misconfigured.
    exec("DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL", user.id);
    const token = generateApiToken();
    exec(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES (?, ?, ?)`,
      user.id,
      sha256(token),
      plusHoursIso(mailService?.resetTtlHours || 2)
    );

    try {
      await mailService?.sendPasswordReset({
        to: user.email,
        fullName: user.full_name,
        username: user.username,
        token,
      });
    } catch {
      // Keep generic reset response even if SMTP delivery fails.
    }

    logAudit(user.id, "REQUEST_PASSWORD_RESET", "USER", user.id, {});
    return {
      message: "If the account exists, a password reset email has been sent.",
    };
  });

  addRoute("POST", "/api/auth/reset-password", { auth: false }, async (ctx) => {
    // HI-04: rate-limit reset-password submissions per IP to make token
    // guessing infeasible (tokens are 256 bits, but throttle anyway).
    const clientIp = getClientIp(ctx.req);
    const limit = rateLimit("reset-password", clientIp, {
      max: 20,
      windowMs: 15 * 60 * 1000,
    });
    if (!limit.allowed) {
      throw new ApiError(
        429,
        `Too many reset attempts. Try again in ${limit.retryAfter} second(s).`
      );
    }

    const token = String(ctx.body.token || "").trim();
    const newPassword = String(ctx.body.newPassword || "");
    if (!token || !newPassword) {
      throw new ApiError(400, "token and newPassword are required");
    }

    validatePassword(newPassword);

    const resetRow = getOne(
      `SELECT prt.id, prt.user_id, prt.expires_at, prt.used_at,
              u.username, u.full_name, u.email, u.status
       FROM password_reset_tokens prt
       JOIN users u ON u.id = prt.user_id
       WHERE prt.token_hash = ?`,
      sha256(token)
    );

    if (!resetRow || resetRow.used_at || String(resetRow.expires_at) <= nowIso() || resetRow.status !== "ACTIVE") {
      throw new ApiError(400, "Reset token is invalid or expired");
    }

    withTransaction(() => {
    exec(
      "UPDATE users SET password_hash = ?, force_password_change = 0 WHERE id = ?",
      hashPassword(newPassword),
      resetRow.user_id
    );
      exec("UPDATE password_reset_tokens SET used_at = ? WHERE id = ?", nowIso(), resetRow.id);
      exec("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), resetRow.user_id);
      exec("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), resetRow.user_id);
    });

    try {
      await mailService?.sendPasswordChanged({
        to: resetRow.email,
        fullName: resetRow.full_name,
        username: resetRow.username,
      });
    } catch {
      // Password reset should still succeed if SMTP delivery fails.
    }

    logAudit(resetRow.user_id, "RESET_PASSWORD", "USER", resetRow.user_id, {});
    return { message: "Password updated" };
  });

  addRoute("GET", "/api/auth/me", { auth: true }, async (ctx) => {
    const user = getOne("SELECT * FROM users WHERE id = ?", ctx.user.id);
    const teams = getAll(
      `SELECT t.id, t.name, t.description, t.color_key, tm.membership_role
       FROM teams t
       JOIN team_memberships tm ON tm.team_id = t.id
       WHERE tm.user_id = ?
       ORDER BY t.name ASC`,
      ctx.user.id
    );

    return {
      user: sanitizeUser(user),
      auth: {
        type: ctx.user.authType || "SESSION",
        tokenName: ctx.user.authType === "API_TOKEN" ? ctx.user.tokenName || null : null,
      },
      teams: teams.map((team) => ({
        id: team.id,
        name: team.name,
        description: team.description,
        colorKey: team.color_key === null || team.color_key === undefined ? null : Number(team.color_key),
        membershipRole: team.membership_role,
      })),
    };
  });

  addRoute("PATCH", "/api/auth/me", { auth: true }, async (ctx) => {
    const body = ctx.body;
    const user = getOne("SELECT * FROM users WHERE id = ?", ctx.user.id);
    if (!user) {
      throw new ApiError(404, "User not found");
    }

    const nextFullName = body.fullName !== undefined ? String(body.fullName).trim() : user.full_name;
    const nextEmail = body.email !== undefined ? String(body.email).trim() || null : user.email;

    if (!nextFullName) {
      throw new ApiError(400, "fullName cannot be empty");
    }

    if (nextEmail) {
      if (!isValidEmail(nextEmail)) {
        throw new ApiError(400, "Invalid email address");
      }
      const emailOwner = getOne("SELECT id FROM users WHERE email = ? AND id <> ?", nextEmail, ctx.user.id);
      if (emailOwner) {
        throw new ApiError(409, "Email already used by another account");
      }
    }

    exec("UPDATE users SET full_name = ?, email = ? WHERE id = ?", nextFullName, nextEmail, ctx.user.id);
    logAudit(ctx.user.id, "UPDATE_PROFILE", "USER", ctx.user.id, { fullName: nextFullName, email: nextEmail });

    const updated = getOne("SELECT * FROM users WHERE id = ?", ctx.user.id);
    return { user: sanitizeUser(updated) };
  });

  addRoute("POST", "/api/auth/change-password", { auth: true }, async (ctx) => {
    const currentPassword = String(ctx.body.currentPassword || "");
    const newPassword = String(ctx.body.newPassword || "");

    if (!currentPassword || !newPassword) {
      throw new ApiError(400, "currentPassword and newPassword are required");
    }

    validatePassword(newPassword);

    const user = getOne("SELECT * FROM users WHERE id = ?", ctx.user.id);
    if (!user) {
      throw new ApiError(404, "User not found");
    }

    if (!verifyPassword(currentPassword, user.password_hash)) {
      throw new ApiError(401, "Current password is incorrect");
    }

    exec(
      "UPDATE users SET password_hash = ?, force_password_change = 0 WHERE id = ?",
      hashPassword(newPassword),
      ctx.user.id
    );
    logAudit(ctx.user.id, "CHANGE_PASSWORD", "USER", ctx.user.id);
    try {
      await mailService?.sendPasswordChanged({
        to: user.email,
        fullName: user.full_name,
        username: user.username,
      });
    } catch {
      // Password change should still succeed if SMTP delivery fails.
    }

    return { message: "Password updated" };
  });

  addRoute("POST", "/api/auth/logout-all", { auth: true }, async (ctx) => {
    const includeApiTokens = Boolean(ctx.body.includeApiTokens);
    exec("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), ctx.user.id);
    if (includeApiTokens) {
      exec("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), ctx.user.id);
    }
    logAudit(ctx.user.id, "LOGOUT_ALL", "USER", ctx.user.id);
    return {
      message: includeApiTokens ? "All sessions and API tokens revoked" : "All sessions revoked",
    };
  });

  addRoute("GET", "/api/admin/users/pending", { auth: true, roles: ADMIN_ONLY_ROLES }, async () => {
    // LO-04: Select only the columns sanitizeUser needs. Avoids pulling
    // password_hash into memory as defense-in-depth if sanitizeUser is ever refactored.
    const users = getAll(
      `SELECT id, username, full_name, email, role, status, force_password_change,
              approved_at, approved_by, created_at
       FROM users
       WHERE status = 'PENDING'
       ORDER BY created_at ASC`
    ).map(sanitizeUser);
    return { users };
  });

  addRoute("GET", "/api/admin/users/active", { auth: true, roles: ADMIN_ONLY_ROLES }, async () => {
    const users = getAll(
      `SELECT id, username, full_name, email, role
       FROM users
       WHERE status = 'ACTIVE'
       ORDER BY LOWER(full_name), LOWER(username)`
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

  addRoute("GET", "/api/admin/users", { auth: true, roles: ADMIN_ONLY_ROLES }, async () => {
    return { users: listAdminUsers() };
  });

  addRoute("POST", "/api/admin/users", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const username = String(ctx.body.username || "").trim();
    const fullName = String(ctx.body.fullName || "").trim();
    const email = normalizeAdminManagedEmail(ctx.body.email, null);
    const role = String(ctx.body.role || ROLES.TECHNICIAN).trim().toUpperCase();
    const teamMemberships = validateAdminCreatedMemberships(ctx.body.teamMemberships);

    validateUsername(username);
    if (!fullName) {
      throw new ApiError(400, "fullName is required");
    }
    if (!email) {
      throw new ApiError(400, "email is required");
    }
    validateRole(role, true);

    const conflictingUsername = getOne("SELECT id FROM users WHERE LOWER(username) = LOWER(?)", username);
    if (conflictingUsername) {
      throw new ApiError(409, "Username already exists");
    }
    const conflictingEmail = getOne("SELECT id FROM users WHERE LOWER(email) = LOWER(?)", email);
    if (conflictingEmail) {
      throw new ApiError(409, "Email already exists");
    }

    const temporaryPassword = generateTemporaryPassword();

    withTransaction(() => {
      exec(
        `INSERT INTO users (
           username, full_name, email, password_hash, role, status, force_password_change, approved_by, approved_at
         ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
        username,
        fullName,
        email,
        hashPassword(temporaryPassword),
        role,
        ctx.user.id,
        nowIso()
      );

      const created = getOne("SELECT id FROM users WHERE username = ?", username);
      for (const membership of teamMemberships) {
        exec(
          `INSERT INTO team_memberships (user_id, team_id, membership_role)
           VALUES (?, ?, ?)`,
          created.id,
          membership.teamId,
          membership.membershipRole
        );
      }
    });

    const createdUser = getOne("SELECT * FROM users WHERE username = ?", username);
    logAudit(ctx.user.id, "ADMIN_CREATE_USER", "USER", createdUser.id, {
      role,
      invited: true,
      teamMemberships: teamMemberships.length,
    });

    let emailSent = false;
    let emailError = null;
    try {
      const mailResult = await mailService?.sendAdminCreatedAccountInvite({
        to: createdUser.email,
        fullName: createdUser.full_name,
        username: createdUser.username,
        role: createdUser.role,
        temporaryPassword,
      });
      emailSent = Boolean(mailResult?.sent);
    } catch (error) {
      emailError = error?.message || "Invite email delivery failed";
    }

    // HI-01: Only return the temporary password in the response body when the
    // invitation email could not be delivered. Otherwise the plaintext password
    // would end up in proxy logs, devtools network tabs, and any client-side
    // audit trail that captures response bodies.
    return {
      message: emailSent
        ? "Account created and invite email sent"
        : "Account created, but invite email could not be sent",
      user: getAdminUserDetails(createdUser.id),
      temporaryPassword: emailSent ? null : temporaryPassword,
      emailSent,
      emailError,
    };
  });

  addRoute("GET", "/api/admin/api-tokens", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const includeRevokedRaw = String(ctx.query.includeRevoked || "").trim().toLowerCase();
    const includeRevoked = ["1", "true", "yes"].includes(includeRevokedRaw);
    const requestedUserId = ctx.query.userId !== undefined ? parseId(ctx.query.userId, "userId") : null;

    const rows = includeRevoked
      ? getAll(
          `SELECT at.id, at.token_prefix, at.user_id, at.name, at.expires_at, at.last_used_at, at.revoked_at, at.created_at,
                  u.username, u.full_name
           FROM api_tokens at
           JOIN users u ON u.id = at.user_id
           WHERE (? IS NULL OR at.user_id = ?)
           ORDER BY at.created_at DESC, at.id DESC`,
          requestedUserId,
          requestedUserId
        )
      : getAll(
          `SELECT at.id, at.token_prefix, at.user_id, at.name, at.expires_at, at.last_used_at, at.revoked_at, at.created_at,
                  u.username, u.full_name
           FROM api_tokens at
           JOIN users u ON u.id = at.user_id
           WHERE (? IS NULL OR at.user_id = ?) AND at.revoked_at IS NULL
           ORDER BY at.created_at DESC, at.id DESC`,
          requestedUserId,
          requestedUserId
        );

    return {
      tokens: rows.map((row) => ({
        ...sanitizeApiTokenRow(row),
        userId: row.user_id,
        username: row.username,
        fullName: row.full_name,
      })),
    };
  });

  addRoute("GET", "/api/admin/users/:id", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const userId = parseId(ctx.params.id, "userId");
    return { user: getAdminUserDetails(userId) };
  });

  addRoute("POST", "/api/admin/users/:id/tokens", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    if (ctx.user.authType !== "SESSION") {
      throw new ApiError(403, "Admin API token creation requires session authentication");
    }

    const userId = parseId(ctx.params.id, "userId");
    const user = getOne("SELECT id, status FROM users WHERE id = ?", userId);
    if (!user) {
      throw new ApiError(404, "User not found");
    }
    if (user.status !== "ACTIVE") {
      throw new ApiError(400, "User account is not active");
    }

    const name = String(ctx.body.name || "").trim();
    if (name.length < 3 || name.length > 64) {
      throw new ApiError(400, "name must be between 3 and 64 characters");
    }
    const expiresInDays = parseApiTokenDays(ctx.body.expiresInDays);
    const created = createApiTokenForUser({
      actorUserId: ctx.user.id,
      userId,
      name,
      expiresInDays,
    });

    return {
      message: "API token created for user. Save it now, it will not be shown again.",
      token: created.token,
      tokenInfo: created.tokenInfo,
      tokens: listApiTokensForUser(userId, true),
    };
  });

  addRoute("POST", "/api/admin/users/:id/tokens/revoke-all", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const userId = parseId(ctx.params.id, "userId");
    const user = getOne("SELECT id FROM users WHERE id = ?", userId);
    if (!user) {
      throw new ApiError(404, "User not found");
    }

    exec("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), userId);
    logAudit(ctx.user.id, "REVOKE_ALL_API_TOKENS", "USER", userId, {});
    return {
      message: "All API tokens revoked",
      tokens: listApiTokensForUser(userId, true),
    };
  });

  addRoute("DELETE", "/api/admin/users/:id", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const userId = parseId(ctx.params.id, "userId");
    const user = getOne("SELECT * FROM users WHERE id = ?", userId);
    if (!user) {
      throw new ApiError(404, "User not found");
    }

    if (user.id === ctx.user.id) {
      throw new ApiError(400, "You cannot delete your own account");
    }

    if (user.role === ROLES.ADMIN) {
      const remainingActiveAdminCount = Number(
        getOne(
          "SELECT COUNT(*) AS count FROM users WHERE role = ? AND status = 'ACTIVE' AND id <> ?",
          ROLES.ADMIN,
          userId
        )?.count || 0
      );

      if (remainingActiveAdminCount <= 0) {
        throw new ApiError(400, "Cannot delete the last active admin account");
      }
    }

    const teamsNeedingHandover = getTeamsNeedingLeadHandover(userId);

    withTransaction(() => {
      exec("UPDATE users SET approved_by = NULL WHERE approved_by = ?", userId);
      // LO-06: Ensure every audit log row tied to this user has an
      // actor_username_snapshot before we null the FK, so historical
      // attribution is preserved for compliance/forensics.
      exec(
        `UPDATE audit_logs
           SET actor_username_snapshot = COALESCE(actor_username_snapshot, ?)
         WHERE actor_user_id = ?`,
        user.username,
        userId
      );
      exec("UPDATE audit_logs SET actor_user_id = NULL WHERE actor_user_id = ?", userId);

      exec("UPDATE teams SET created_by = ? WHERE created_by = ?", ctx.user.id, userId);
      exec("UPDATE sources SET created_by = ? WHERE created_by = ?", ctx.user.id, userId);
      exec("UPDATE subsamples SET created_by = ? WHERE created_by = ?", ctx.user.id, userId);
      exec("UPDATE experiments SET created_by = ? WHERE created_by = ?", ctx.user.id, userId);
      exec("UPDATE experiments SET updated_by = NULL WHERE updated_by = ?", userId);
      exec("UPDATE experiment_templates SET created_by = ? WHERE created_by = ?", ctx.user.id, userId);
      exec("UPDATE experiment_templates SET updated_by = NULL WHERE updated_by = ?", userId);
      exec("UPDATE subsample_experiments SET assigned_by = ? WHERE assigned_by = ?", ctx.user.id, userId);
      exec("UPDATE results SET recorded_by = ? WHERE recorded_by = ?", ctx.user.id, userId);
      exec("UPDATE waypoints SET created_by = ? WHERE created_by = ?", ctx.user.id, userId);
      exec("UPDATE waypoints SET updated_by = NULL WHERE updated_by = ?", userId);

      exec("UPDATE mosquito_species SET created_by = NULL WHERE created_by = ?", userId);
      exec("UPDATE mosquito_species SET updated_by = NULL WHERE updated_by = ?", userId);
      exec("UPDATE mosquito_subspecies SET created_by = NULL WHERE created_by = ?", userId);
      exec("UPDATE mosquito_subspecies SET updated_by = NULL WHERE updated_by = ?", userId);
      exec("UPDATE mosquito_identification_methods SET created_by = NULL WHERE created_by = ?", userId);
      exec("UPDATE mosquito_identification_methods SET updated_by = NULL WHERE updated_by = ?", userId);

      for (const team of teamsNeedingHandover) {
        exec(
          `INSERT INTO team_memberships (user_id, team_id, membership_role)
           VALUES (?, ?, 'LEAD')
           ON CONFLICT(user_id, team_id) DO UPDATE SET membership_role = 'LEAD'`,
          ctx.user.id,
          team.teamId
        );
      }

      exec("DELETE FROM source_acl WHERE subject_type = 'USER' AND subject_id = ?", userId);
      exec("DELETE FROM users WHERE id = ?", userId);
    });

    logAudit(ctx.user.id, "ADMIN_DELETE_USER", "USER", userId, {
      deletedUsername: user.username,
      deletedRole: user.role,
      deletedStatus: user.status,
      handedOverTeamLeads: teamsNeedingHandover.map((team) => ({
        teamId: team.teamId,
        teamName: team.teamName,
      })),
    });

    return {
      message: "User deleted",
      deletedUser: {
        id: user.id,
        username: user.username,
      },
    };
  });

  addRoute("PATCH", "/api/admin/users/:id", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const userId = parseId(ctx.params.id, "userId");
    const existing = getOne("SELECT * FROM users WHERE id = ?", userId);
    if (!existing) {
      throw new ApiError(404, "User not found");
    }

    const nextUsername =
      ctx.body.username !== undefined ? String(ctx.body.username || "").trim() : existing.username;
    validateUsername(nextUsername);

    const nextFullName =
      ctx.body.fullName !== undefined ? String(ctx.body.fullName || "").trim() : existing.full_name;
    if (!nextFullName) {
      throw new ApiError(400, "fullName is required");
    }

    const nextEmail = normalizeAdminManagedEmail(ctx.body.email, existing.email);
    const nextRole =
      ctx.body.role !== undefined ? String(ctx.body.role || "").trim().toUpperCase() : existing.role;
    validateRole(nextRole, true);

    const nextStatus =
      ctx.body.status !== undefined ? normalizeAdminUserStatus(ctx.body.status, existing.status) : existing.status;

    // ME-03: PENDING is an initial state only. Once a user is ACTIVE or
    // REJECTED they should not be "reset" to PENDING without explicit
    // intent — doing so would corrupt the approval history. Admins who
    // want to re-evaluate a rejected user should set them back to ACTIVE
    // (and update role) or delete + recreate the account.
    if (
      nextStatus === "PENDING" &&
      existing.status !== "PENDING"
    ) {
      throw new ApiError(
        400,
        `Cannot transition user from ${existing.status} back to PENDING. Set status to ACTIVE or delete the account instead.`
      );
    }

    const newPassword = ctx.body.newPassword !== undefined ? String(ctx.body.newPassword || "") : "";
    if (newPassword) {
      validatePassword(newPassword);
    }

    const updateMemberships = ctx.body.teamMemberships !== undefined;
    const nextMemberships = updateMemberships
      ? validateAdminManagedMemberships(userId, ctx.body.teamMemberships)
      : null;

    const conflictingUsername = getOne(
      "SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id <> ?",
      nextUsername,
      userId
    );
    if (conflictingUsername) {
      throw new ApiError(409, "Username already exists");
    }

    if (nextEmail) {
      const conflictingEmail = getOne(
        "SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id <> ?",
        nextEmail,
        userId
      );
      if (conflictingEmail) {
        throw new ApiError(409, "Email already exists");
      }
    }

    const approvedBy =
      nextStatus === "ACTIVE" || nextStatus === "REJECTED"
        ? ctx.user.id
        : null;
    const approvedAt =
      nextStatus === "ACTIVE" || nextStatus === "REJECTED"
        ? nowIso()
        : null;

    withTransaction(() => {
      exec(
        `UPDATE users
         SET username = ?, full_name = ?, email = ?, role = ?, status = ?, approved_by = ?, approved_at = ?
         WHERE id = ?`,
        nextUsername,
        nextFullName,
        nextEmail,
        nextRole,
        nextStatus,
        approvedBy,
        approvedAt,
        userId
      );

      if (newPassword) {
        exec(
          "UPDATE users SET password_hash = ?, force_password_change = 1 WHERE id = ?",
          hashPassword(newPassword),
          userId
        );
        exec("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), userId);
        exec("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), userId);
      }

      if (updateMemberships) {
        exec("DELETE FROM team_memberships WHERE user_id = ?", userId);
        for (const membership of nextMemberships) {
          exec(
            `INSERT INTO team_memberships (user_id, team_id, membership_role)
             VALUES (?, ?, ?)`,
            userId,
            membership.teamId,
            membership.membershipRole
          );
        }
      }
    });

    logAudit(ctx.user.id, "ADMIN_UPDATE_USER", "USER", userId, {
      role: nextRole,
      status: nextStatus,
      resetPassword: Boolean(newPassword),
      teamMembershipsUpdated: updateMemberships,
    });

    const updatedUser = getAdminUserDetails(userId);
    if (newPassword) {
      try {
        await mailService?.sendAdminPasswordResetNotice({
          to: updatedUser.email,
          fullName: updatedUser.fullName,
          username: updatedUser.username,
          temporaryPassword: newPassword,
        });
      } catch {
        // Do not fail the admin password update if SMTP delivery fails.
      }
    }

    return { user: updatedUser };
  });

  addRoute("PATCH", "/api/admin/users/:id/approve", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const userId = parseId(ctx.params.id, "userId");
    const requestedRole = String(ctx.body.role || ROLES.TECHNICIAN).toUpperCase();
    validateRole(requestedRole, true);

    const user = getOne("SELECT * FROM users WHERE id = ?", userId);
    if (!user) {
      throw new ApiError(404, "User not found");
    }

    if (user.status !== "PENDING") {
      throw new ApiError(400, "User is not pending approval");
    }

    exec(
      `UPDATE users
       SET status = 'ACTIVE', role = ?, approved_by = ?, approved_at = ?
       WHERE id = ?`,
      requestedRole,
      ctx.user.id,
      nowIso(),
      userId
    );

    logAudit(ctx.user.id, "APPROVE_USER", "USER", userId, { role: requestedRole });
    try {
      await mailService?.sendAccountApproved({
        to: user.email,
        fullName: user.full_name,
        username: user.username,
        role: requestedRole,
      });
    } catch {
      // Approval should still succeed if SMTP delivery fails.
    }
    return { message: "User approved" };
  });

  addRoute("PATCH", "/api/admin/users/:id/reject", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const userId = parseId(ctx.params.id, "userId");
    const user = getOne("SELECT * FROM users WHERE id = ?", userId);
    if (!user) {
      throw new ApiError(404, "User not found");
    }

    if (user.status !== "PENDING") {
      throw new ApiError(400, "User is not pending approval");
    }

    exec("UPDATE users SET status = 'REJECTED', approved_by = ?, approved_at = ? WHERE id = ?", ctx.user.id, nowIso(), userId);
    logAudit(ctx.user.id, "REJECT_USER", "USER", userId);
    try {
      await mailService?.sendAccountRejected({
        to: user.email,
        fullName: user.full_name,
        username: user.username,
      });
    } catch {
      // Rejection should still succeed if SMTP delivery fails.
    }
    return { message: "User rejected" };
  });
}
