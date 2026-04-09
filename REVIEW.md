# CTMA LIMS — Security & Logic Review

**Date:** 2026-04-09
**Reviewer:** Claude (gsd-code-reviewer, claude-sonnet-4-6)
**Scope:** Full security and logic review — auth, SQL, access control, session handling, business logic, information disclosure, client-side XSS

---

## Summary

The application is a well-structured Node.js/Express LIMS with a SQLite backend. The server is entirely hand-rolled (no Express framework; raw `http.createServer`). Overall quality is high: all database queries use parameterized statements via `db.prepare(...).get/all/run`, HTML output in server-sent emails is escaped, and the role hierarchy is clearly modelled.

However, there are several real security and correctness issues across five severity levels. The most critical ones are:

1. A wildcard CORS default that allows any origin to make authenticated cross-origin requests.
2. No `Content-Security-Policy` header, leaving every HTML page vulnerable to XSS from any stored value that escapes the `escapeHtml` guard.
3. The `force_password_change` flag is surfaced to the client but **never enforced on the server** — any endpoint remains accessible regardless of whether the flag is set.
4. A SQL injection vector in `tableHasColumn` via an unsanitized table-name interpolation in a `PRAGMA` statement.
5. The `PATCH /api/sources/:id` and `DELETE /api/sources/:id` endpoints allow any user with `LAB_OPERATOR_ROLES` who has read access to mutate or delete a source they did not create and do not manage.
6. The temporary password is returned in plaintext in every admin-create-user API response, even when the email delivery succeeded.

---

## CRITICAL

### CR-01: Wildcard CORS default exposes authenticated API to every origin

**File:** `src/server.js:47` and `src/server.js:3193`

**Issue:**
```js
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
```
When `CORS_ORIGIN` is not set (the default on a fresh deployment), every origin receives `Access-Control-Allow-Origin: *`. Because the API authenticates via the `Authorization` header (which browsers include in credentialed cross-origin requests), a malicious page on any domain can issue requests on behalf of a logged-in user. This is a classic CSRF-via-CORS attack vector. The `Vary: Origin` header is present, but that only helps caching — it does not restrict origins.

**Fix:**
Require the operator to explicitly set `CORS_ORIGIN` to their deployment's base URL, or refuse to start with a warning when it is left as `*` in production:
```js
const CORS_ORIGIN = process.env.CORS_ORIGIN || (IS_PRODUCTION ? "" : "*");
if (IS_PRODUCTION && (!CORS_ORIGIN || CORS_ORIGIN === "*")) {
  console.warn("[SECURITY] CORS_ORIGIN is unset or wildcard in production. Set it to your app's base URL.");
}
```

---

### CR-02: `force_password_change` flag never enforced server-side

**File:** `src/server.js:315-327` (sanitizeUser), `src/routes/auth-admin.js` (login, approve, token flows)

**Issue:**
The `force_password_change` column is set to `1` on bootstrap admin creation, admin-managed user creation, and admin password resets. The client is told about it (`forcePasswordChange: true` in login/me responses) and redirected to the profile page, but **no server-side middleware blocks other API endpoints** when this flag is set. A user (or attacker with a stolen token) can ignore the client redirect and call any API freely — read all sources, create samples, export data — without ever changing the password.

**Fix:**
Add a check in the request handler loop, after `resolveUserFromToken`, that rejects all authenticated calls except `PATCH /api/auth/me` and `POST /api/auth/change-password` when the db user row has `force_password_change = 1`:
```js
const dbUser = getOne("SELECT force_password_change FROM users WHERE id = ?", user.id);
const ALLOWED_WHILE_FORCE_CHANGE = ["/api/auth/change-password", "/api/auth/me", "/api/auth/logout"];
if (dbUser?.force_password_change && !ALLOWED_WHILE_FORCE_CHANGE.some(p => pathname.startsWith(p))) {
  throw new ApiError(403, "Password change required before continuing");
}
```

---

### CR-03: SQL injection via `PRAGMA table_info(${tableName})` in `tableHasColumn`

**File:** `src/db.js:111`

**Issue:**
```js
function tableHasColumn(database, tableName, columnName) {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all();
  // ...
}
```
The `tableName` argument is interpolated directly into the SQL string without quoting or validation. `PRAGMA` statements cannot use bound parameters in SQLite, but the caller controls the table name. All call sites in the same file pass string literals, so this is not currently exploitable through user input. However, if a future call site passes a user-supplied or database-derived value, injection becomes possible. The pattern is dangerous.

**Fix:**
Allowlist the accepted table names:
```js
const KNOWN_TABLES = new Set(["experiments", "sources", "teams", "users", "waypoints"]);
function tableHasColumn(database, tableName, columnName) {
  if (!KNOWN_TABLES.has(tableName)) {
    throw new Error(`tableHasColumn: unknown table name '${tableName}'`);
  }
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.some((row) => row.name === columnName);
}
```

---

### CR-04: `PATCH /api/sources/:id` allows any read-access user to modify a source they do not manage

**File:** `src/server.js:1401-1410`, `src/server.js:1428-1431`

**Issue:**
```js
addRoute("PATCH", "/api/sources/:id", { auth: true, roles: LAB_OPERATOR_ROLES }, async (ctx) => {
  // ...
  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (ctx.user.role !== ROLES.ADMIN && !sourceAccess.allowed) {
    throw new ApiError(403, "No access to this source");
  }
```
The check only verifies that the user can *read* the source (`sourceAccess.allowed`). Any `TECHNICIAN` who has been granted team read access to a source can rename it, change its type, update public data, and change its waypoint — without being the creator or having `SOURCE_MANAGER_ROLES`. The analogous `POST /api/sources/:id/grants` route (line 1738–1746) has the same issue: read access is sufficient to update ACLs.

**Fix:**
Write access to a source's core fields should be limited to its creator or a `SOURCE_MANAGER_ROLES` user:
```js
const canEdit = ctx.user.role === ROLES.ADMIN
  || SOURCE_MANAGER_ROLES.includes(ctx.user.role)
  || source.created_by === ctx.user.id;
if (!canEdit) {
  throw new ApiError(403, "You cannot edit this source");
}
```

---

### CR-05: `DELETE /api/sources/:id` allows any read-access user to delete a source

**File:** `src/server.js:1699-1736`

**Issue:**
The deletion handler is registered with `LAB_OPERATOR_ROLES` and only checks `sourceAccess.allowed`. A `TECHNICIAN` with read-only team access can delete any source accessible to that team, permanently destroying all subsamples and experimental data.

**Fix:**
Add the same ownership/manager guard as CR-04 above before the `DELETE` executes.

---

## HIGH

### HI-01: Temporary password returned in plaintext in every create-user API response

**File:** `src/routes/auth-admin.js:780-787`

**Issue:**
```js
return {
  message: emailSent ? "Account created and invite email sent" : "Account created, but invite email could not be sent",
  user: getAdminUserDetails(createdUser.id),
  temporaryPassword,   // <-- always present
  emailSent,
  emailError,
};
```
The temporary password is always included in the JSON response, even when `emailSent === true`. This means the password is recorded in every HTTP proxy log, browser devtools network tab, and server-side audit trail that captures response bodies. The password should only be returned when delivery failed (so the admin can relay it manually).

**Fix:**
```js
return {
  message: ...,
  user: getAdminUserDetails(createdUser.id),
  temporaryPassword: emailSent ? undefined : temporaryPassword,
  emailSent,
  emailError,
};
```

---

### HI-02: No Content-Security-Policy header — stored XSS risk on innerHTML surfaces

**File:** `src/server.js:3194-3205`

**Issue:**
The server sets several security headers (`X-Frame-Options`, `X-Content-Type-Options`, etc.) but omits `Content-Security-Policy`. There are dozens of `element.innerHTML = ...` assignments across the client JS files (admin.js, sources.js, dashboard.js, geodata.js, teams.js, experiments.js, samples.js, etc.). Most data is passed through a local `escapeHtml` function, but:

1. Not every file imports the same `escapeHtml` — some files define their own, others import from `shell.js`. If any field is rendered without the function (even once), a stored XSS from a malicious source title, team name, or metric name would execute in every user's browser.
2. Without a CSP, even a single missed escape is a full script-injection exploit with no mitigation.

**Fix:**
Add a restrictive default policy. Since the app uses no inline scripts (all JS is in separate files), a strict policy is achievable:
```js
res.setHeader("Content-Security-Policy",
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none';"
);
```

---

### HI-03: `getSubsampleAccess` crashes with `TypeError` when `user` is null

**File:** `src/access.js:140`

**Issue:**
```js
export function getSubsampleAccess(user, subsampleId) {
  const subsample = getOne("SELECT id, source_id, team_id FROM subsamples WHERE id = ?", subsampleId);
  if (!subsample) {
    return { allowed: false, canViewSensitive: false, subsample: null };
  }

  if (user.role === ROLES.ADMIN) {   // <-- throws if user is null
```
Unlike `getSourceAccess`, which has an early `if (!user) return { allowed: false, ... }` guard on line 70, `getSubsampleAccess` does not. If it is ever called before the auth middleware runs (or from a code path that passes null), it throws an unhandled `TypeError` which leaks a 500 stack trace. Route handlers currently always check auth first, but the missing guard is a latent correctness defect.

**Fix:**
Add the null guard at the top of the function:
```js
export function getSubsampleAccess(user, subsampleId) {
  if (!user) {
    return { allowed: false, canViewSensitive: false, subsample: null };
  }
  // ...
}
```

---

### HI-04: No rate limiting on authentication endpoints — brute-force trivially possible

**File:** `src/routes/auth-admin.js` (`POST /api/auth/login`, `POST /api/auth/reset-password`)

**Issue:**
There is no per-IP or per-username request rate limiting. An attacker can make unlimited login attempts or exhaust password-reset tokens without any throttle. The password minimum length of 8 characters (line 330 of server.js) makes this viable for online attacks against weak passwords.

**Fix:**
Add an in-memory (or Redis-backed) rate limiter for auth endpoints. At minimum, lock out a username after N consecutive failures:
```js
// Track failed attempts per username; after 10 failures in 15 min, return 429
```

---

### HI-05: `CORS_ORIGIN` config supports only a single allowed origin — no multi-origin support

**File:** `src/server.js:3193`

**Issue:**
```js
const allowOrigin = CORS_ORIGIN === "*" ? "*" : requestOrigin === CORS_ORIGIN ? requestOrigin : CORS_ORIGIN;
```
When `requestOrigin` does not match the configured single origin, the server still responds with the configured origin value (not `null` or an error). This means a cross-origin preflight from an unknown origin receives back a wrong `Access-Control-Allow-Origin`, potentially confusing some browser CORS implementations. Additionally, operators with both a `www.` and apex domain cannot configure both allowed origins.

**Fix:**
Return `null` (no header) for unmatched origins, and support a comma-separated list:
```js
const CORS_ORIGINS = new Set((process.env.CORS_ORIGIN || "").split(",").map(s => s.trim()).filter(Boolean));
const allowOrigin = CORS_ORIGIN === "*" ? "*"
  : CORS_ORIGINS.has(requestOrigin) ? requestOrigin
  : null;
if (allowOrigin) res.setHeader("Access-Control-Allow-Origin", allowOrigin);
```

---

## MEDIUM

### ME-01: `createDatabaseSnapshot` uses a custom SQL-string quote function instead of a parameterized path

**File:** `src/db.js:50-58`

**Issue:**
```js
function quoteSqlString(value) {
  return String(value).replaceAll("'", "''");
}
// ...
db.exec(`VACUUM INTO '${quoteSqlString(targetPath)}';`);
```
`VACUUM INTO` cannot use bound parameters in SQLite, so the path must be interpolated. The custom `quoteSqlString` function only escapes single-quotes but does not handle null bytes or other path-manipulation characters. The call sites pass `targetPath` derived from `process.env.DB_PATH` and a datestamp, so the current risk is low. However, if `DB_PATH` is set to a path containing a single-quote (e.g., `/home/alice's-server/lims.db`), the snapshot would silently fail with a parse error.

**Fix:**
Validate that `targetPath` contains only safe filesystem characters before using it, or reject paths with characters outside `[a-zA-Z0-9._/\-]`.

---

### ME-02: Password reset tokens are not rate-limited and can be enumerated by timing

**File:** `src/routes/auth-admin.js:477-518`

**Issue:**
The `forgot-password` endpoint correctly returns a generic response regardless of whether the user exists. However, the token is generated with `generateApiToken()` (which uses `randomBytes`), marked as used on reuse, and stored hashed — this part is fine. The issue is that there is no limit on how many pending reset tokens a user can have. An attacker who knows a valid email can flood the system with reset tokens, filling the `password_reset_tokens` table, while the code on line 493 only invalidates tokens with `used_at IS NULL` (not all unexpired ones). If SMTP is not configured, no tokens are ever consumed, and the table grows unboundedly.

This is a low-severity DoS rather than an account-takeover risk, but worth addressing.

**Fix:**
Before inserting a new reset token, delete (not just mark used) all prior unexpired tokens for the same user:
```js
exec("DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL AND expires_at > ?", user.id, nowIso());
```

---

### ME-03: `PATCH /api/admin/users/:id` sets `approved_by`/`approved_at` even when status is set back to PENDING

**File:** `src/routes/auth-admin.js:1018-1025`

**Issue:**
```js
const approvedBy =
  nextStatus === "ACTIVE" || nextStatus === "REJECTED"
    ? ctx.user.id
    : null;
const approvedAt =
  nextStatus === "ACTIVE" || nextStatus === "REJECTED"
    ? nowIso()
    : null;
```
When an admin sets a previously-approved user's status back to `"PENDING"`, `approved_by` and `approved_at` are set to `null` — this is intentional and correct. However, the code also allows setting an already-rejected user's status back to `PENDING` without clearing their history. While not a direct security issue, it can produce misleading audit records where a rejected user appears to have been re-evaluated without a new approval action.

**Fix:** Minor — this is a data integrity concern. Add a comment or log entry clarifying the intent, or block re-setting to PENDING from REJECTED.

---

### ME-04: `sourceId` parsed with `Number()` instead of `parseId()` in several routes — accepts `0` and negative values

**File:** `src/server.js:1406-1407`, `src/server.js:1739`, `src/server.js:1963`

**Issue:**
```js
// PATCH /api/sources/:id
const sourceId = Number(ctx.params.id);
if (!Number.isInteger(sourceId)) {
  throw new ApiError(400, "Invalid source id");
}
```
The check `!Number.isInteger(sourceId)` is `false` for `0` and negative integers. `Number(0)` is an integer, so `sourceId = 0` passes validation and is used in queries like `WHERE s.id = 0`, which return no rows and then either produce a 404 or — in the grants endpoint — silently succeed with no effect. This is a logic inconsistency rather than an exploitable vulnerability.

**Fix:**
Use `parseId()` consistently, which already validates `id >= 1`:
```js
const sourceId = parseId(ctx.params.id, "sourceId");
```

---

### ME-05: `getSourceAccess` does not consider `source_role_acl` table — schema feature is unimplemented

**File:** `src/access.js:69-132`, `sql/schema.sql:84-90`

**Issue:**
The schema defines `source_role_acl` (grants access to all users of a given role) and `source_access_config.member_acl_strict` (restricts team-member access to explicit grants only). These tables are created and have indexes, but `getSourceAccess` in `access.js` never queries them. This means:
- Records inserted into `source_role_acl` have no effect on access decisions.
- The `member_acl_strict` flag is schema-only dead code.

Any admin or script that populates these tables expecting them to enforce access will get no effect, which is a latent authorization bypass if the feature is ever partially wired.

**Fix:**
Either remove the unused tables from the schema (if the feature is intentionally deferred), or add a comment documenting that `source_role_acl` and `source_access_config` are schema-reserved but not yet enforced. Do not remove them silently — the ACL logic in `getSourceAccess` should be the single source of truth.

---

### ME-06: Experiment visibility leaks experiment metadata to users with no source access

**File:** `src/server.js:2876-2888`

**Issue:**
```js
const visibleRows =
  ctx.user.role === ROLES.ADMIN
    ? rows
    : rows.filter((row) => {
        try {
          getExperimentByIdForUser(ctx.user, row.id);
          return true;
        } catch {
          return false;
        }
      });
```
`getExperimentByIdForUser` (line 2443) grants access if the user is the experiment's creator, even if the experiment has no sample assignments and the user has no source access. This means a `SCIENTIST` who created an experiment can see it listed even after being removed from all relevant teams, including seeing the experiment `name`, `protocol`, `status`, `teamId`, and `teamName`. This is a minor information leak of soft-deleted context.

---

## LOW

### LO-01: `SMTP_HOST` is hardcoded to `ssl0.ovh.net` — information disclosure

**File:** `src/mail.js:3`

**Issue:**
```js
const SMTP_HOST = process.env.MAIL_SMTP_HOST || "ssl0.ovh.net";
```
The default reveals that the hosting provider is OVH, which is irrelevant for functionality and mildly useful for reconnaissance. This is a trivially low risk, but default fallbacks for infrastructure configuration should be empty strings, not real endpoints.

**Fix:**
```js
const SMTP_HOST = process.env.MAIL_SMTP_HOST || "";
```
And disable the mail service if `SMTP_HOST` is not set.

---

### LO-02: `FROM_ADDRESS` and `FROM_NAME` defaults leak internal organization details

**File:** `src/mail.js:8-9`

```js
const FROM_ADDRESS = process.env.MAIL_FROM_ADDRESS || "noreply@gbl-blife.com";
const FROM_NAME = process.env.MAIL_FROM_NAME || "GBL B-Life Support";
```
Same issue as LO-01 — these defaults are real values that could appear in deployed emails if the environment variables are not set.

---

### LO-03: `getAdminUserDetails` makes N+1 queries (one per user) in `listAdminUsers`

**File:** `src/routes/auth-admin.js:74-103`

**Issue:**
```js
function listAdminUsers() {
  const rows = getAll(/* all users */);
  return rows.map((row) => {
    const teams = getAdminUserTeamMemberships(row.id); // N extra queries
    return { ..., teams };
  });
}
```
For an admin panel with 100 users this is 101 queries. This is a code quality concern (performance), not in scope for v1, but flagged here because it was explicitly asked.

---

### LO-04: `GET /api/admin/users/pending` uses `SELECT *` — returns password_hash

**File:** `src/routes/auth-admin.js:675-679`

**Issue:**
```js
const users = getAll(
  `SELECT * FROM users WHERE status = 'PENDING' ORDER BY created_at ASC`
).map(sanitizeUser);
```
`sanitizeUser` correctly strips `password_hash` before returning. However, the `SELECT *` pattern means the hash is fetched from the database, held in memory, and passed through the map function. This is a defense-in-depth concern: if `sanitizeUser` were ever bypassed or refactored, the hash would be exposed.

**Fix:**
Select only the columns needed:
```sql
SELECT id, username, full_name, email, role, status, force_password_change,
       approved_at, approved_by, created_at FROM users WHERE status = 'PENDING'
```

---

### LO-05: `X-HTTP-Method-Override` header accepted without CSRF protection

**File:** `src/server.js:208-223`

**Issue:**
```js
function resolveEffectiveMethod(req, parsedUrl) {
  const baseMethod = String(req.method || "GET").toUpperCase();
  if (baseMethod !== "POST") {
    return baseMethod;
  }
  const headerOverride = String(req.headers["x-http-method-override"] || "").trim().toUpperCase();
  const queryOverride = String(parsedUrl.searchParams.get("_method") || "").trim().toUpperCase();
```
A `POST` can be rewritten to `PATCH` or `DELETE` via the `_method` query parameter. HTML forms can make cross-origin `POST` requests with arbitrary query strings (CORS does not block simple form submissions). Combined with CR-01 (wildcard CORS default), a malicious page could use a form with `action="/api/sources/123?_method=DELETE"` to delete a source on behalf of a logged-in user, since cookie-free token auth does not provide CSRF protection in this specific scenario.

The risk is partially mitigated because the app uses `Authorization` header tokens (not cookies), and the `_method` override only triggers on `POST`. However, if a browser extension or misconfigured proxy injects an auth header, this is exploitable.

**Fix:**
Restrict the `_method` query override to admin-only routes, or remove it entirely in favor of the header-only override, or add a CSRF token check for state-mutating operations from non-API clients.

---

### LO-06: Audit log `actor_user_id` is set to `NULL` when user is deleted, silently losing attribution

**File:** `src/routes/auth-admin.js:909`

```js
exec("UPDATE audit_logs SET actor_user_id = NULL WHERE actor_user_id = ?", userId);
```
Deleting a user NULLs all their past audit log entries. This makes it impossible to determine who performed historical actions, which is a compliance and forensics concern for a healthcare/lab data management system. In a LIMS context managing patient data, immutable audit trails are typically a regulatory requirement.

**Fix:**
Consider preserving the username as a string in the audit log rather than as a foreign key, or add a `deleted_actor_username TEXT` column that is populated before nulling the FK.

---

### LO-07: `confidentialId` can be set by the caller during source creation — no uniqueness check beyond DB constraint

**File:** `src/server.js:1303`

```js
const confidentialId = body.confidentialId ? String(body.confidentialId).trim() : generateCode("SRC");
```
A `SOURCE_MANAGER_ROLES` user can supply an arbitrary `confidentialId`, including one that matches an existing source's ID from another context. The database has a `UNIQUE` constraint that will return a 409, but no server-side length or format validation is applied to caller-supplied IDs. A user could set `confidentialId` to a very long string or one containing special characters to cause UI rendering issues.

**Fix:**
Validate format and maximum length when `confidentialId` is supplied by the caller:
```js
if (body.confidentialId && !/^[a-zA-Z0-9._-]{1,64}$/.test(body.confidentialId.trim())) {
  throw new ApiError(400, "confidentialId must be 1-64 alphanumeric characters");
}
```

---

## Overall Recommendations

1. **Highest priority:** Address CR-01 (CORS wildcard), CR-02 (force_password_change bypass), CR-04/CR-05 (source mutation by readers), and HI-02 (no CSP) before going live.
2. **Before first production deployment:** Also address CR-03 (PRAGMA injection pattern), HI-01 (temporary password in response), and HI-04 (no auth rate limiting).
3. **Medium term:** Implement ME-05 (document or remove unused ACL tables) to avoid confusion for future developers, and address ME-01 (VACUUM path validation) to harden the backup path.
4. **Consider regulatory requirements:** LO-06 (audit log nulling on user delete) may be a compliance requirement given the healthcare/vector-surveillance nature of the data.

---

_Reviewed: 2026-04-09_
_Reviewer: Claude (gsd-code-reviewer, claude-sonnet-4-6)_
_Depth: deep (full cross-file analysis)_
