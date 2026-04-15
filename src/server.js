import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generateApiToken, generateSessionToken, hashPassword, sha256, verifyPassword } from "./auth.js";
import { db, exec, getAll, getOne, logAudit, withTransaction } from "./db.js";
import {
  ADMIN_ONLY_ROLES,
  EXPERIMENT_EDITOR_ROLES,
  LAB_OPERATOR_ROLES,
  ROLES,
  SOURCE_MANAGER_ROLES,
  canUserAccessTeam,
  canUserManageTeam,
  getSourceAccess,
  getSubsampleAccess,
} from "./access.js";
import {
  compilePath,
  generateCode,
  normalizeList,
  nowIso,
  parseJsonBody,
  parseRawBody,
  pickSourceTypeId,
  plusHoursIso,
  sendJson,
  serveStaticFile,
} from "./utils.js";
import { createMosquitoTaxonomyDomain } from "./domains/mosquito-taxonomy.js";
import { createTeamDomain } from "./domains/teams.js";
import { createMailService } from "./mail.js";
import { registerAuthAdminRoutes } from "./routes/auth-admin.js";
import { registerBackupRoutes } from "./routes/backups.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const mailService = createMailService();

const PORT = Number(process.env.PORT || 3000);
const BIND_HOST = String(process.env.BIND_HOST || "127.0.0.1").trim() || "127.0.0.1";
const SESSION_HOURS = 12;
const API_TOKEN_DEFAULT_DAYS = 90;
const API_TOKEN_MAX_DAYS = 365;
const NODE_ENV = String(process.env.NODE_ENV || "").trim().toLowerCase();
const IS_PRODUCTION = NODE_ENV === "production";

// CORS: support comma-separated list of allowed origins and a wildcard for dev only.
// In production, refuse wildcard to prevent cross-origin credential theft (CR-01, HI-05).
const RAW_CORS_ORIGIN = String(process.env.CORS_ORIGIN || "").trim();
const CORS_WILDCARD = RAW_CORS_ORIGIN === "*" || (!RAW_CORS_ORIGIN && !IS_PRODUCTION);
const CORS_ORIGINS = new Set(
  RAW_CORS_ORIGIN && RAW_CORS_ORIGIN !== "*"
    ? RAW_CORS_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean)
    : []
);
if (IS_PRODUCTION && (CORS_WILDCARD || CORS_ORIGINS.size === 0)) {
  console.warn(
    "[SECURITY] CORS_ORIGIN is unset or set to '*' in production. " +
      "Set CORS_ORIGIN to your app's base URL (comma-separated list allowed) to prevent cross-origin credential theft."
  );
}

const TEAM_COLOR_KEY_MIN = 1;
const TEAM_COLOR_KEY_MAX = 10;

// Paths that remain accessible when a user has force_password_change = 1 (CR-02).
// Every other /api/ endpoint is blocked until they set a new password.
const FORCE_PASSWORD_CHANGE_ALLOWLIST = [
  "/api/auth/me",
  "/api/auth/change-password",
  "/api/auth/logout",
  "/api/auth/logout-all",
];

const SOURCE_TYPE_STRUCTURES = {
  PATIENT: {
    publicFields: [
      { key: "patient_code", label: "Patient Code", type: "text", required: true },
      {
        key: "sex",
        label: "Sex",
        type: "select",
        required: true,
        options: ["Female", "Male", "Other", "Unknown"],
      },
      { key: "age_years", label: "Age (years)", type: "number", required: true },
      { key: "ward", label: "Ward / Unit", type: "text", required: false },
      { key: "collection_date", label: "Collection Date", type: "date", required: true },
      { key: "symptom_onset_date", label: "Symptom Onset Date", type: "date", required: false },
    ],
    sensitiveFields: [
      { key: "full_name", label: "Full Name", type: "text", required: false },
      { key: "date_of_birth", label: "Date of Birth", type: "date", required: false },
      { key: "phone", label: "Phone", type: "text", required: false },
      { key: "address", label: "Address", type: "textarea", required: false },
    ],
  },
  MOSQ: {
    publicFields: [
      { key: "species", label: "Species", type: "text", required: true },
      { key: "subspecies", label: "Subspecies", type: "text", required: false },
      {
        key: "life_stage",
        label: "Life Stage",
        type: "select",
        required: true,
        options: ["Egg", "Larva", "Pupa", "Adult"],
      },
      { key: "male_count", label: "Num Males", type: "number", required: true, hiddenInTable: true },
      { key: "female_count", label: "Num Females", type: "number", required: true, hiddenInTable: true },
      {
        key: "total_ind",
        label: "Total Ind",
        type: "number",
        required: false,
        calculated: true,
        readonly: true,
        hiddenInTable: true,
      },
      {
        key: "identification_method",
        label: "Identification Method",
        type: "text",
        required: true,
        hiddenInTable: true,
      },
      { key: "collection_date", label: "Collection Date", type: "date", required: true },
    ],
    sensitiveFields: [{ key: "collector_name", label: "Collector Name", type: "text", required: false }],
  },
  MICRO: {
    publicFields: [
      {
        key: "organism_group",
        label: "Organism Group",
        type: "select",
        required: true,
        options: ["Bacteria", "Fungi", "Virus", "Parasite", "Other"],
      },
      { key: "organism_name", label: "Organism Name", type: "text", required: true },
      { key: "strain_or_isolate", label: "Strain / Isolate", type: "text", required: true },
      { key: "matrix_source_id", label: "Linked Source", type: "source", required: false },
      {
        key: "biosafety_level",
        label: "Biosafety Level",
        type: "select",
        required: true,
        options: ["BSL-1", "BSL-2", "BSL-3", "BSL-4"],
      },
      { key: "collection_date", label: "Collection Date", type: "date", required: true },
    ],
    sensitiveFields: [
      { key: "shipment_reference", label: "Shipment Reference", type: "text", required: false },
      { key: "submitter_notes", label: "Submitter Notes", type: "textarea", required: false },
    ],
  },
  ENV: {
    publicFields: [
      {
        key: "matrix_type",
        label: "Matrix Type",
        type: "select",
        required: true,
        options: ["Water", "Soil", "Air", "Surface", "Other"],
      },
      { key: "site_code", label: "Site Code", type: "text", required: true },
      { key: "collection_site", label: "Collection Site", type: "text", required: true },
      { key: "collection_date", label: "Collection Date", type: "date", required: true },
      { key: "temperature_c", label: "Temperature (C)", type: "number", required: false },
      { key: "ph", label: "pH", type: "number", required: false },
    ],
    sensitiveFields: [{ key: "site_access_notes", label: "Site Access Notes", type: "textarea", required: false }],
  },
  OTHER: {
    publicFields: [
      { key: "category", label: "Category", type: "text", required: true },
      { key: "origin", label: "Origin", type: "text", required: true },
      { key: "collection_date", label: "Collection Date", type: "date", required: true },
      { key: "extra_reference", label: "Extra Reference", type: "text", required: false },
    ],
    sensitiveFields: [{ key: "notes", label: "Notes", type: "textarea", required: false }],
  },
};

class ApiError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const routes = [];

function addRoute(method, routePath, options, handler) {
  const { regex, keys } = compilePath(routePath);
  routes.push({
    method,
    routePath,
    regex,
    keys,
    auth: options?.auth ?? true,
    roles: options?.roles ?? null,
    bodyType: options?.bodyType || "json",
    maxBodyBytes: options?.maxBodyBytes || 0,
    handler,
  });
}

// Unauthenticated health endpoint used by Fly.io's machine health checks and
// by any external uptime monitor. Runs a cheap `SELECT 1` so the endpoint
// fails when the SQLite database is unreadable (e.g. missing volume mount),
// not just when the HTTP server is up.
addRoute("GET", "/api/health", { auth: false }, async () => {
  getOne("SELECT 1 AS ok");
  return { ok: true, service: "ctma-lims" };
});

function getAuthToken(req) {
  const authHeader = String(req.headers.authorization || "").trim();
  if (authHeader) {
    // Standard format.
    if (/^Bearer\s+/i.test(authHeader)) {
      return authHeader.replace(/^Bearer\s+/i, "").trim();
    }

    // Convenience format: Authorization: <token>
    if (!authHeader.includes(" ")) {
      return authHeader;
    }
  }

  // Alternate header for external integrations.
  const apiTokenHeader = String(req.headers["x-api-token"] || "").trim();
  if (apiTokenHeader) {
    return apiTokenHeader;
  }

  return null;
}

function resolveEffectiveMethod(req, parsedUrl) {
  const baseMethod = String(req.method || "GET").toUpperCase();
  if (baseMethod !== "POST") {
    return baseMethod;
  }

  // LO-05: Only honour the header-based override. Query-based _method overrides are a
  // CSRF vector (an HTML form can POST cross-origin with arbitrary query strings) and
  // have been removed. Clients that previously used ?_method= must send the
  // X-HTTP-Method-Override header instead, which is not reachable from simple forms.
  const headerOverride = String(req.headers["x-http-method-override"] || "").trim().toUpperCase();

  if (["PATCH", "DELETE", "PUT"].includes(headerOverride)) {
    return headerOverride;
  }

  return baseMethod;
}

function resolveUserFromToken(token) {
  if (!token) {
    return null;
  }

  const tokenHash = sha256(token);
  const now = nowIso();

  const session = getOne(
    `SELECT s.id AS session_id, s.expires_at,
            u.id, u.username, u.full_name, u.email, u.role, u.status
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL`,
    tokenHash
  );

  if (session) {
    if (session.expires_at <= now) {
      exec("UPDATE sessions SET revoked_at = ? WHERE id = ?", now, session.session_id);
      return null;
    }

    if (session.status !== "ACTIVE") {
      return null;
    }

    return {
      id: session.id,
      username: session.username,
      fullName: session.full_name,
      email: session.email,
      role: session.role,
      status: session.status,
      sessionId: session.session_id,
      apiTokenId: null,
      authType: "SESSION",
      token,
    };
  }

  const apiToken = getOne(
    `SELECT at.id AS api_token_id, at.name AS token_name, at.expires_at,
            u.id, u.username, u.full_name, u.email, u.role, u.status
     FROM api_tokens at
     JOIN users u ON u.id = at.user_id
     WHERE at.token_hash = ? AND at.revoked_at IS NULL`,
    tokenHash
  );

  if (!apiToken) {
    return null;
  }

  if (apiToken.expires_at <= now) {
    exec("UPDATE api_tokens SET revoked_at = ? WHERE id = ?", now, apiToken.api_token_id);
    return null;
  }

  if (apiToken.status !== "ACTIVE") {
    return null;
  }

  exec("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", now, apiToken.api_token_id);

  return {
    id: apiToken.id,
    username: apiToken.username,
    fullName: apiToken.full_name,
    email: apiToken.email,
    role: apiToken.role,
    status: apiToken.status,
    sessionId: null,
    apiTokenId: apiToken.api_token_id,
    authType: "API_TOKEN",
    tokenName: apiToken.token_name,
    token,
  };
}

function ensureRole(user, allowedRoles) {
  if (!allowedRoles || allowedRoles.length === 0) {
    return;
  }

  if (!user || !allowedRoles.includes(user.role)) {
    throw new ApiError(403, "Insufficient role permissions");
  }
}

function sanitizeUser(userRow) {
  return {
    id: userRow.id,
    username: userRow.username,
    fullName: userRow.full_name,
    email: userRow.email,
    role: userRow.role,
    status: userRow.status,
    forcePasswordChange: Boolean(userRow.force_password_change),
    approvedAt: userRow.approved_at || null,
    createdAt: userRow.created_at,
  };
}

function validatePassword(password) {
  if (typeof password !== "string" || password.length < 8) {
    throw new ApiError(400, "Password must contain at least 8 characters");
  }
}

function validateUsername(username) {
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(String(username))) {
    throw new ApiError(
      400,
      "Username must be 3-40 characters and use only letters, numbers, dots, dashes or underscores"
    );
  }
}

function validateRole(role, allowAdmin = false) {
  const valid = allowAdmin
    ? LAB_OPERATOR_ROLES
    : [ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN];

  if (!valid.includes(role)) {
    throw new ApiError(400, `Invalid role. Allowed: ${valid.join(", ")}`);
  }
}

function parseApiTokenDays(value) {
  if (value === undefined || value === null || value === "") {
    return API_TOKEN_DEFAULT_DAYS;
  }

  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > API_TOKEN_MAX_DAYS) {
    throw new ApiError(400, `expiresInDays must be an integer between 1 and ${API_TOKEN_MAX_DAYS}`);
  }
  return days;
}

function plusDaysIso(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

function sanitizeApiTokenRow(row) {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    userId: row.user_id,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at || null,
    revokedAt: row.revoked_at || null,
    createdAt: row.created_at,
    isActive: !row.revoked_at && row.expires_at > nowIso(),
  };
}

function assertTokenManageAccess(user, tokenId) {
  const token = getOne("SELECT * FROM api_tokens WHERE id = ?", tokenId);
  if (!token) {
    throw new ApiError(404, "API token not found");
  }

  if (user.role !== ROLES.ADMIN && token.user_id !== user.id) {
    throw new ApiError(403, "You are not allowed to manage this token");
  }

  return token;
}

function getSourceStructure(code) {
  const structure = SOURCE_TYPE_STRUCTURES[String(code || "").toUpperCase()] || {
    publicFields: [],
    sensitiveFields: [],
  };
  const stripLegacyTrapField = (fields) =>
    (Array.isArray(fields) ? fields : []).filter(
      (field) => !/^trap[\s_]?id$/i.test(String(field?.key || ""))
    );
  return {
    publicFields: stripLegacyTrapField(structure.publicFields),
    sensitiveFields: stripLegacyTrapField(structure.sensitiveFields),
  };
}

function safeJsonParse(value, fallback = null) {
  if (!value) {
    return fallback;
  }

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function parseCsvIntegers(value) {
  return String(value || "")
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isInteger(item) && item > 0);
}

function parseCsvStrings(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeStructuredPayload(payload, fields, payloadName) {
  const fieldMap = new Map(fields.map((field) => [field.key, field]));
  const input = payload ?? {};

  if (typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, `${payloadName} must be an object`);
  }

  for (const key of Object.keys(input)) {
    if (!fieldMap.has(key)) {
      throw new ApiError(400, `${payloadName}.${key} is not allowed for this source type`);
    }
  }

  const normalized = {};
  for (const field of fields) {
    const raw = input[field.key];
    const isMissing = raw === undefined || raw === null || raw === "";

    if (field.required && isMissing) {
      throw new ApiError(400, `${payloadName}.${field.key} is required`);
    }

    if (isMissing) {
      continue;
    }

    if (field.type === "number") {
      const numberValue = Number(raw);
      if (Number.isNaN(numberValue)) {
        throw new ApiError(400, `${payloadName}.${field.key} must be a number`);
      }
      normalized[field.key] = numberValue;
      continue;
    }

    if (field.type === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) {
        throw new ApiError(400, `${payloadName}.${field.key} must be formatted as YYYY-MM-DD`);
      }
      normalized[field.key] = String(raw);
      continue;
    }

    if (field.type === "select") {
      const stringValue = String(raw);
      if (Array.isArray(field.options) && !field.options.includes(stringValue)) {
        throw new ApiError(
          400,
          `${payloadName}.${field.key} must be one of: ${field.options.join(", ")}`
        );
      }
      normalized[field.key] = stringValue;
      continue;
    }

    if (field.type === "source") {
      const sourceId = Number(raw);
      if (!Number.isInteger(sourceId) || sourceId <= 0) {
        throw new ApiError(400, `${payloadName}.${field.key} must be a positive integer`);
      }
      normalized[field.key] = sourceId;
      continue;
    }

    normalized[field.key] = String(raw);
  }

  return normalized;
}

function validateStructuredSourceReferences(user, payload, fields, payloadName, currentSourceId = null) {
  const sourceFields = (Array.isArray(fields) ? fields : []).filter((field) => field.type === "source");
  if (!sourceFields.length || !payload || typeof payload !== "object") {
    return payload;
  }

  for (const field of sourceFields) {
    const linkedSourceId = payload[field.key];
    if (linkedSourceId === undefined || linkedSourceId === null || linkedSourceId === "") {
      continue;
    }

    if (currentSourceId !== null && linkedSourceId === currentSourceId) {
      throw new ApiError(400, `${payloadName}.${field.key} cannot reference the same source`);
    }

    const source = getOne("SELECT id FROM sources WHERE id = ?", linkedSourceId);
    if (!source) {
      throw new ApiError(404, `${payloadName}.${field.key} references an unknown source`);
    }

    if (!getSourceAccess(user, linkedSourceId).allowed) {
      throw new ApiError(403, `${payloadName}.${field.key} references a source you cannot access`);
    }
  }

  return payload;
}

function buildLinkedSourceSummary(row) {
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    confidentialId: row.confidential_id,
    title: row.title,
    sourceTypeCode: row.source_type_code,
    sourceTypeName: row.source_type_name,
  };
}

function resolveStructuredSourceLinks(user, payload, fields) {
  const sourceFields = (Array.isArray(fields) ? fields : []).filter((field) => field.type === "source");
  if (!sourceFields.length || !payload || typeof payload !== "object") {
    return {};
  }

  const linkedSources = {};
  for (const field of sourceFields) {
    const linkedSourceId = Number(payload[field.key]);
    if (!Number.isInteger(linkedSourceId) || linkedSourceId <= 0) {
      continue;
    }

    if (user.role !== ROLES.ADMIN && !getSourceAccess(user, linkedSourceId).allowed) {
      continue;
    }

    const linkedSource = getOne(
      `SELECT s.id, s.confidential_id, s.title,
              st.code AS source_type_code, st.name AS source_type_name
       FROM sources s
       JOIN source_types st ON st.id = s.source_type_id
       WHERE s.id = ?`,
      linkedSourceId
    );

    if (linkedSource) {
      linkedSources[field.key] = buildLinkedSourceSummary(linkedSource);
    }
  }

  return linkedSources;
}

function getSafeSource(user, sourceId, canViewSensitive) {
  const source = getOne(
    `SELECT s.id, s.confidential_id, s.title, s.description, s.created_at,
            s.waypoint_id, w.name AS waypoint_name, w.team_id AS waypoint_team_id,
            st.id AS source_type_id, st.code AS source_type_code, st.name AS source_type_name,
            u.id AS created_by_id, u.username AS created_by_username,
            spd.payload AS public_payload
     FROM sources s
     LEFT JOIN waypoints w ON w.id = s.waypoint_id
     JOIN source_types st ON st.id = s.source_type_id
     JOIN users u ON u.id = s.created_by
     LEFT JOIN source_public_data spd ON spd.source_id = s.id
     WHERE s.id = ?`,
    sourceId
  );

  if (!source) {
    return null;
  }

  const structure = getSourceStructure(source.source_type_code);
  const publicData = stripLegacyMicroMatrixField(source.source_type_code, safeJsonParse(source.public_payload, {}));

  const result = {
    id: source.id,
    confidentialId: source.confidential_id,
    title: source.title,
    description: source.description,
    createdAt: source.created_at,
    sourceType: {
      id: source.source_type_id,
      code: source.source_type_code,
      name: source.source_type_name,
    },
    createdBy: {
      id: source.created_by_id,
      username: source.created_by_username,
    },
    waypoint: source.waypoint_id
      ? {
          id: source.waypoint_id,
          name: source.waypoint_name,
          teamId: source.waypoint_team_id,
        }
      : null,
    waypointId: source.waypoint_id || null,
    waypointName: source.waypoint_name || null,
    publicData,
    linkedSources: resolveStructuredSourceLinks(user, publicData, structure.publicFields),
    sensitiveData: null,
    structure,
  };

  if (canViewSensitive) {
    const sensitiveRow = getOne("SELECT payload FROM source_sensitive_data WHERE source_id = ?", sourceId);
    result.sensitiveData = sensitiveRow ? safeJsonParse(sensitiveRow.payload, null) : null;
  }

  return result;
}

function assertBodyField(body, fieldName) {
  if (body[fieldName] === undefined || body[fieldName] === null || body[fieldName] === "") {
    throw new ApiError(400, `${fieldName} is required`);
  }
}

function normalizeSourceTypeCode(value, fallback = null) {
  const base = value !== undefined && value !== null ? String(value).trim().toUpperCase() : fallback;
  const normalized = base === "ANIMAL" ? "MOSQ" : base;
  if (!normalized) {
    throw new ApiError(400, "sourceTypeCode is required");
  }
  if (!["PATIENT", "MOSQ", "MICRO", "ENV", "OTHER"].includes(normalized)) {
    throw new ApiError(400, "Invalid sourceTypeCode");
  }
  return normalized;
}

function stripLegacyMicroMatrixField(sourceTypeCode, payload) {
  const normalizedType = normalizeSourceTypeCode(sourceTypeCode);
  if (normalizedType !== "MICRO" || !payload || typeof payload !== "object") {
    return payload;
  }

  const { matrix, ...rest } = payload;
  return rest;
}

function resolveWaypointIdForSource(user, sourceTypeCode, rawWaypointId, currentWaypointId = null) {
  const normalizedSourceType = normalizeSourceTypeCode(sourceTypeCode);

  if (normalizedSourceType !== "MOSQ") {
    if (rawWaypointId !== undefined && rawWaypointId !== null && String(rawWaypointId).trim() !== "") {
      throw new ApiError(400, "waypointId is only allowed for MOSQ sources");
    }
    return null;
  }

  if (rawWaypointId === undefined) {
    return currentWaypointId || null;
  }

  if (rawWaypointId === null || String(rawWaypointId).trim() === "") {
    return null;
  }

  const waypointId = Number(rawWaypointId);
  if (!Number.isInteger(waypointId) || waypointId <= 0) {
    throw new ApiError(400, "waypointId must be a positive integer");
  }

  const waypoint = getOne("SELECT id, source_type_code, team_id FROM waypoints WHERE id = ?", waypointId);
  if (!waypoint) {
    throw new ApiError(404, "Waypoint not found");
  }
  if (waypoint.source_type_code !== "MOSQ") {
    throw new ApiError(400, "Selected waypoint must belong to MOSQ source type");
  }
  if (user.role !== ROLES.ADMIN && !canUserAccessTeam(user, waypoint.team_id)) {
    throw new ApiError(403, "No access to selected waypoint");
  }

  return waypoint.id;
}

function enforceMosqCollectorPolicy(user, sourceTypeCode, sensitiveData, fallbackUserId = null) {
  const normalizedType = normalizeSourceTypeCode(sourceTypeCode);
  const basePayload = sensitiveData && typeof sensitiveData === "object" ? { ...sensitiveData } : {};

  if (normalizedType !== "MOSQ") {
    return basePayload;
  }

  if (user.role !== ROLES.ADMIN) {
    basePayload.collector_name = String(user.id);
    return basePayload;
  }

  const rawCollectorId =
    basePayload.collector_name !== undefined && basePayload.collector_name !== null && String(basePayload.collector_name).trim() !== ""
      ? String(basePayload.collector_name).trim()
      : String(fallbackUserId || user.id);

  const collectorId = Number(rawCollectorId);
  if (!Number.isInteger(collectorId) || collectorId < 1) {
    throw new ApiError(400, "collector_name must be a valid active user ID");
  }

  const targetUser = getOne("SELECT id, status FROM users WHERE id = ?", collectorId);
  if (!targetUser || targetUser.status !== "ACTIVE") {
    throw new ApiError(400, "collector_name must reference an active user ID");
  }

  basePayload.collector_name = String(collectorId);
  return basePayload;
}

function parseId(value, fieldName) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) {
    throw new ApiError(400, `${fieldName} must be a positive integer`);
  }
  return id;
}

function getSourceUserAccessGrants(sourceId) {
  return getAll(
    `SELECT user_id, can_view_sensitive
     FROM source_user_access
     WHERE source_id = ?
     ORDER BY user_id ASC`,
    sourceId
  ).map((row) => ({
    subjectType: "USER",
    subjectId: Number(row.user_id),
    canViewSensitive: Boolean(row.can_view_sensitive),
  }));
}

function validateUsersAgainstGrantedTeams(teamIds, userIds, creatorUserId, errorLabel) {
  if (!userIds.length) {
    return;
  }

  const validTeamIds = Array.from(new Set(teamIds.filter((teamId) => Number.isInteger(teamId) && teamId > 0)));
  if (!validTeamIds.length) {
    throw new ApiError(400, `Cannot assign ${errorLabel} without at least one granted team`);
  }

  const teamIdPlaceholders = validTeamIds.map(() => "?").join(", ");
  for (const userId of userIds) {
    if (userId === creatorUserId) {
      if (errorLabel === "denied users") {
        throw new ApiError(400, "Source creator cannot be denied access");
      }
      continue;
    }

    const member = getOne(
      `SELECT tm.user_id
       FROM team_memberships tm
       WHERE tm.user_id = ? AND tm.team_id IN (${teamIdPlaceholders})
       LIMIT 1`,
      userId,
      ...validTeamIds
    );
    if (!member) {
      throw new ApiError(400, `User ${userId} must belong to a granted team for ${errorLabel}`);
    }
  }
}

function validateUserGrantsAgainstTeams(teamIds, userGrants, creatorUserId) {
  validateUsersAgainstGrantedTeams(
    teamIds,
    userGrants
      .map((grant) => Number(grant.userId))
      .filter((userId) => Number.isInteger(userId) && userId > 0),
    creatorUserId,
    "user grants"
  );
}

function validateDeniedUsersAgainstTeams(teamIds, deniedUserIds, creatorUserId) {
  validateUsersAgainstGrantedTeams(
    teamIds,
    deniedUserIds
      .map((userId) => Number(userId))
      .filter((userId) => Number.isInteger(userId) && userId > 0),
    creatorUserId,
    "denied users"
  );
}

function getSourceExcludedUserIds(sourceId) {
  return getAll(
    `SELECT user_id
     FROM source_acl_exclusions
     WHERE source_id = ?
     ORDER BY user_id ASC`,
    sourceId
  ).map((row) => Number(row.user_id));
}

function normalizeDeniedUserIds(rawList) {
  return Array.from(
    new Set(
      normalizeList(rawList)
        .map((entry) => {
          if (typeof entry === "number") {
            return Number(entry);
          }
          if (entry && typeof entry === "object" && entry.userId !== undefined) {
            return Number(entry.userId);
          }
          return Number.NaN;
        })
        .filter((userId) => Number.isInteger(userId) && userId > 0)
    )
  );
}

const mosquitoTaxonomyDomain = createMosquitoTaxonomyDomain({
  addRoute,
  ApiError,
  SOURCE_MANAGER_ROLES,
  getAll,
  getOne,
  exec,
  logAudit,
  nowIso,
  safeJsonParse,
  assertBodyField,
  parseId,
});
const { validateMosquitoPublicData } = mosquitoTaxonomyDomain;
mosquitoTaxonomyDomain.registerRoutes();

const teamDomain = createTeamDomain({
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
});
const {
  assertTeamExists,
  assertTeamAccess,
  assertTeamManageAccess,
  normalizeMembershipRole,
} = teamDomain;
teamDomain.registerRoutes();

registerAuthAdminRoutes({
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
  plusDaysIso,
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
  isValidEmail: (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim()),
  mailService,
});

registerBackupRoutes({
  addRoute,
  ApiError,
  ADMIN_ONLY_ROLES,
  logAudit,
});

function toWaypointDto(row) {
  return {
    id: row.id,
    sourceTypeCode: row.source_type_code,
    teamId: row.team_id,
    teamName: row.team_name,
    name: row.name,
    description: row.description,
    latitude: row.latitude,
    longitude: row.longitude,
    status: row.status,
    createdBy: row.created_by_username,
    updatedBy: row.updated_by_username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getWaypointRowById(waypointId) {
  return getOne(
    `SELECT w.id, w.source_type_code, w.team_id, t.name AS team_name,
            w.name, w.description, w.latitude, w.longitude, w.status,
            w.created_at, w.updated_at,
            created_user.username AS created_by_username,
            updated_user.username AS updated_by_username
     FROM waypoints w
     JOIN teams t ON t.id = w.team_id
     JOIN users created_user ON created_user.id = w.created_by
     LEFT JOIN users updated_user ON updated_user.id = w.updated_by
     WHERE w.id = ?`,
    waypointId
  );
}

function assertWaypointAccess(user, waypointId) {
  const waypoint = getWaypointRowById(waypointId);
  if (!waypoint) {
    throw new ApiError(404, "Waypoint not found");
  }

  if (user.role !== ROLES.ADMIN && !canUserAccessTeam(user, waypoint.team_id)) {
    throw new ApiError(403, "No access to this waypoint");
  }

  return waypoint;
}

function normalizeWaypointStatus(rawStatus, fallback = "ACTIVE") {
  const status = String(rawStatus || fallback).trim().toUpperCase();
  if (!["ACTIVE", "INACTIVE", "ARCHIVED"].includes(status)) {
    throw new ApiError(400, "status must be ACTIVE, INACTIVE or ARCHIVED");
  }
  return status;
}

function parseLatitude(value, fallback = null) {
  const latitude = value !== undefined ? Number(value) : fallback;
  if (typeof latitude !== "number" || Number.isNaN(latitude)) {
    throw new ApiError(400, "latitude must be a number");
  }
  if (latitude < -90 || latitude > 90) {
    throw new ApiError(400, "latitude must be between -90 and 90");
  }
  return latitude;
}

function parseLongitude(value, fallback = null) {
  const longitude = value !== undefined ? Number(value) : fallback;
  if (typeof longitude !== "number" || Number.isNaN(longitude)) {
    throw new ApiError(400, "longitude must be a number");
  }
  if (longitude < -180 || longitude > 180) {
    throw new ApiError(400, "longitude must be between -180 and 180");
  }
  return longitude;
}

addRoute("GET", "/api/waypoints", { auth: true }, async (ctx) => {
  const sourceTypeCode = ctx.query.sourceTypeCode
    ? normalizeSourceTypeCode(ctx.query.sourceTypeCode)
    : null;

  const rows =
    ctx.user.role === ROLES.ADMIN
      ? getAll(
          `SELECT w.id, w.source_type_code, w.team_id, t.name AS team_name,
                  w.name, w.description, w.latitude, w.longitude, w.status,
                  w.created_at, w.updated_at,
                  created_user.username AS created_by_username,
                  updated_user.username AS updated_by_username
           FROM waypoints w
           JOIN teams t ON t.id = w.team_id
           JOIN users created_user ON created_user.id = w.created_by
           LEFT JOIN users updated_user ON updated_user.id = w.updated_by
           WHERE (? IS NULL OR w.source_type_code = ?)
           ORDER BY w.updated_at DESC, w.id DESC`,
          sourceTypeCode,
          sourceTypeCode
        )
      : getAll(
          `SELECT DISTINCT w.id, w.source_type_code, w.team_id, t.name AS team_name,
                          w.name, w.description, w.latitude, w.longitude, w.status,
                          w.created_at, w.updated_at,
                          created_user.username AS created_by_username,
                          updated_user.username AS updated_by_username
           FROM waypoints w
           JOIN teams t ON t.id = w.team_id
           JOIN team_memberships tm ON tm.team_id = w.team_id
           JOIN users created_user ON created_user.id = w.created_by
           LEFT JOIN users updated_user ON updated_user.id = w.updated_by
           WHERE tm.user_id = ? AND (? IS NULL OR w.source_type_code = ?)
           ORDER BY w.updated_at DESC, w.id DESC`,
          ctx.user.id,
          sourceTypeCode,
          sourceTypeCode
        );

  return { waypoints: rows.map(toWaypointDto) };
});

addRoute(
  "POST",
  "/api/waypoints",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    assertBodyField(ctx.body, "name");
    assertBodyField(ctx.body, "latitude");
    assertBodyField(ctx.body, "longitude");
    assertBodyField(ctx.body, "teamId");

    const sourceTypeCode = normalizeSourceTypeCode(ctx.body.sourceTypeCode, "MOSQ");
    const teamId = parseId(ctx.body.teamId, "teamId");
    const name = String(ctx.body.name || "").trim();
    const description = ctx.body.description ? String(ctx.body.description).trim() : null;
    const latitude = parseLatitude(ctx.body.latitude);
    const longitude = parseLongitude(ctx.body.longitude);
    const status = normalizeWaypointStatus(ctx.body.status, "ACTIVE");

    if (!name) {
      throw new ApiError(400, "name is required");
    }

    const sourceType = getOne("SELECT id FROM source_types WHERE code = ?", sourceTypeCode);
    if (!sourceType) {
      throw new ApiError(404, "Unknown source type");
    }

    if (!canUserAccessTeam(ctx.user, teamId)) {
      throw new ApiError(403, "No access to this team");
    }

    const result = exec(
      `INSERT INTO waypoints (
         source_type_code, team_id, name, description,
         latitude, longitude, status, created_by, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sourceTypeCode,
      teamId,
      name,
      description,
      latitude,
      longitude,
      status,
      ctx.user.id,
      ctx.user.id,
      nowIso()
    );

    const waypointId = Number(result.lastInsertRowid);
    logAudit(ctx.user.id, "CREATE_WAYPOINT", "WAYPOINT", waypointId, { sourceTypeCode, teamId });
    return { waypoint: toWaypointDto(assertWaypointAccess(ctx.user, waypointId)) };
  }
);

addRoute(
  "PATCH",
  "/api/waypoints/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const waypointId = parseId(ctx.params.id, "waypointId");
    const existing = assertWaypointAccess(ctx.user, waypointId);

    const nextSourceTypeCode =
      ctx.body.sourceTypeCode !== undefined
        ? normalizeSourceTypeCode(ctx.body.sourceTypeCode)
        : existing.source_type_code;
    const nextTeamId = ctx.body.teamId !== undefined ? parseId(ctx.body.teamId, "teamId") : existing.team_id;
    const nextName = ctx.body.name !== undefined ? String(ctx.body.name || "").trim() : existing.name;
    const nextDescription =
      ctx.body.description !== undefined ? (ctx.body.description ? String(ctx.body.description).trim() : null) : existing.description;
    const nextLatitude = parseLatitude(ctx.body.latitude, existing.latitude);
    const nextLongitude = parseLongitude(ctx.body.longitude, existing.longitude);
    const nextStatus = normalizeWaypointStatus(ctx.body.status, existing.status);

    if (!nextName) {
      throw new ApiError(400, "name cannot be empty");
    }

    const sourceType = getOne("SELECT id FROM source_types WHERE code = ?", nextSourceTypeCode);
    if (!sourceType) {
      throw new ApiError(404, "Unknown source type");
    }

    if (!canUserAccessTeam(ctx.user, nextTeamId)) {
      throw new ApiError(403, "No access to this team");
    }

    exec(
      `UPDATE waypoints
       SET source_type_code = ?, team_id = ?, name = ?, description = ?,
           latitude = ?, longitude = ?, status = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`,
      nextSourceTypeCode,
      nextTeamId,
      nextName,
      nextDescription,
      nextLatitude,
      nextLongitude,
      nextStatus,
      ctx.user.id,
      nowIso(),
      waypointId
    );

    logAudit(ctx.user.id, "UPDATE_WAYPOINT", "WAYPOINT", waypointId, {
      sourceTypeCode: nextSourceTypeCode,
      teamId: nextTeamId,
    });
    return { waypoint: toWaypointDto(assertWaypointAccess(ctx.user, waypointId)) };
  }
);

addRoute(
  "DELETE",
  "/api/waypoints/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const waypointId = parseId(ctx.params.id, "waypointId");
    const waypoint = assertWaypointAccess(ctx.user, waypointId);

    exec("DELETE FROM waypoints WHERE id = ?", waypointId);
    logAudit(ctx.user.id, "DELETE_WAYPOINT", "WAYPOINT", waypointId, {
      sourceTypeCode: waypoint.source_type_code,
      teamId: waypoint.team_id,
    });

    return { message: "Waypoint deleted" };
  }
);

addRoute("GET", "/api/source-types", { auth: true }, async () => {
  const types = getAll(
    `SELECT *
     FROM source_types
     ORDER BY CASE code
       WHEN 'PATIENT' THEN 1
       WHEN 'MOSQ' THEN 2
       WHEN 'MICRO' THEN 3
       WHEN 'ENV' THEN 4
       WHEN 'OTHER' THEN 5
       ELSE 100
     END, name ASC`
  );
  return {
    sourceTypes: types.map((type) => ({
      id: type.id,
      code: type.code,
      name: type.name,
      description: type.description,
      isSensitive: Boolean(type.is_sensitive),
      structure: getSourceStructure(type.code),
    })),
  };
});

addRoute("POST", "/api/source-types", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
  assertBodyField(ctx.body, "code");
  assertBodyField(ctx.body, "name");

  const code = String(ctx.body.code).trim().toUpperCase();
  const name = String(ctx.body.name).trim();
  const description = ctx.body.description ? String(ctx.body.description) : null;
  const isSensitive = ctx.body.isSensitive ? 1 : 0;

  exec(
    `INSERT INTO source_types (code, name, description, is_sensitive)
     VALUES (?, ?, ?, ?)`,
    code,
    name,
    description,
    isSensitive
  );

  const created = getOne("SELECT * FROM source_types WHERE code = ?", code);
  logAudit(ctx.user.id, "CREATE_SOURCE_TYPE", "SOURCE_TYPE", created.id);

  return {
    sourceType: {
      id: created.id,
      code: created.code,
      name: created.name,
      description: created.description,
      isSensitive: Boolean(created.is_sensitive),
      structure: getSourceStructure(created.code),
    },
  };
});

addRoute("POST", "/api/sources", { auth: true, roles: SOURCE_MANAGER_ROLES }, async (ctx) => {
  const body = ctx.body;
  assertBodyField(body, "title");

  const typeLookup = pickSourceTypeId(body);
  if (!typeLookup) {
    throw new ApiError(400, "sourceTypeId or sourceTypeCode is required");
  }

  const sourceType =
    typeLookup.by === "id"
      ? getOne("SELECT * FROM source_types WHERE id = ?", typeLookup.value)
      : getOne("SELECT * FROM source_types WHERE code = ?", typeLookup.value);

  if (!sourceType) {
    throw new ApiError(404, "Unknown source type");
  }

  const structure = getSourceStructure(sourceType.code);
  let publicData = normalizeStructuredPayload(body.publicData, structure.publicFields, "publicData");
  publicData = stripLegacyMicroMatrixField(sourceType.code, publicData);
  publicData = validateStructuredSourceReferences(ctx.user, publicData, structure.publicFields, "publicData");
  if (sourceType.code === "MOSQ") {
    publicData = validateMosquitoPublicData(publicData);
  }
  const sensitiveData = enforceMosqCollectorPolicy(
    ctx.user,
    sourceType.code,
    normalizeStructuredPayload(
    body.sensitiveData || {},
    structure.sensitiveFields,
    "sensitiveData"
    ),
    ctx.user.id
  );

  const teamGrants = normalizeList(body.teamGrants);
  const userGrants = normalizeList(body.userGrants);
  const deniedUserIds = normalizeDeniedUserIds(body.deniedUserIds);
  const waypointId = resolveWaypointIdForSource(ctx.user, sourceType.code, body.waypointId, null);

  for (const grant of teamGrants) {
    if (!Number.isInteger(grant.teamId)) {
      throw new ApiError(400, "Each team grant needs integer teamId");
    }

    if (ctx.user.role === ROLES.MANAGER && !canUserManageTeam(ctx.user, grant.teamId)) {
      throw new ApiError(403, `Manager cannot grant access to team ${grant.teamId}`);
    }
  }

  validateUserGrantsAgainstTeams(
    teamGrants.map((grant) => grant.teamId),
    userGrants,
    ctx.user.id
  );
  validateDeniedUsersAgainstTeams(
    teamGrants.map((grant) => grant.teamId),
    deniedUserIds,
    ctx.user.id
  );

  // LO-07: validate caller-supplied confidentialId to prevent oversized/special-char values.
  let confidentialId;
  if (body.confidentialId) {
    confidentialId = String(body.confidentialId).trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(confidentialId)) {
      throw new ApiError(
        400,
        "confidentialId must be 1-64 characters and contain only letters, digits, dots, underscores or dashes"
      );
    }
  } else {
    confidentialId = generateCode("SRC");
  }

  const createdSource = withTransaction(() => {
    const result = exec(
      `INSERT INTO sources (confidential_id, source_type_id, waypoint_id, title, description, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      confidentialId,
      sourceType.id,
      waypointId,
      String(body.title).trim(),
      body.description ? String(body.description) : null,
      ctx.user.id
    );

    const sourceId = result.lastInsertRowid;

    exec(
      `INSERT INTO source_public_data (source_id, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      sourceId,
      JSON.stringify(publicData),
      nowIso()
    );

    if (Object.keys(sensitiveData).length > 0) {
      exec(
        `INSERT INTO source_sensitive_data (source_id, payload, updated_at)
         VALUES (?, ?, ?)`,
        sourceId,
        JSON.stringify(sensitiveData),
        nowIso()
      );
    }

    for (const grant of teamGrants) {
      const team = getOne("SELECT id FROM teams WHERE id = ?", grant.teamId);
      if (!team) {
        throw new ApiError(404, `Team ${grant.teamId} not found`);
      }

      exec(
        `INSERT OR IGNORE INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
         VALUES (?, 'TEAM', ?, ?)`,
        sourceId,
        grant.teamId,
        0
      );
    }

    for (const grant of userGrants) {
      if (!Number.isInteger(grant.userId)) {
        throw new ApiError(400, "Each user grant needs integer userId");
      }

      const target = getOne("SELECT id FROM users WHERE id = ?", grant.userId);
      if (!target) {
        throw new ApiError(404, `User ${grant.userId} not found`);
      }

      exec(
        `INSERT INTO source_user_access (source_id, user_id, can_view_sensitive, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, user_id) DO UPDATE SET
           can_view_sensitive = excluded.can_view_sensitive,
           updated_at = excluded.updated_at`,
        sourceId,
        grant.userId,
        grant.canViewSensitive ? 1 : 0,
        nowIso()
      );
    }

    exec("DELETE FROM source_acl_exclusions WHERE source_id = ?", sourceId);
    for (const userId of deniedUserIds) {
      exec(
        `INSERT INTO source_acl_exclusions (source_id, user_id)
         VALUES (?, ?)
         ON CONFLICT(source_id, user_id) DO NOTHING`,
        sourceId,
        userId
      );
    }
    exec("DELETE FROM source_role_acl WHERE source_id = ?", sourceId);
    exec("DELETE FROM source_access_config WHERE source_id = ?", sourceId);

    return getSafeSource(ctx.user, sourceId, true);
  });

  logAudit(ctx.user.id, "CREATE_SOURCE", "SOURCE", createdSource.id, {
    sourceTypeCode: sourceType.code,
    confidentialId,
    waypointId,
  });

  return { source: createdSource };
});

addRoute(
  "PATCH",
  "/api/sources/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
  // ME-04: use parseId so 0 / negative values are rejected.
  const sourceId = parseId(ctx.params.id, "sourceId");

  const source = getOne(
    `SELECT s.id, s.confidential_id, s.source_type_id, s.waypoint_id, s.title, s.description, s.created_by,
            st.code AS source_type_code,
            spd.payload AS public_payload,
            ssd.payload AS sensitive_payload
     FROM sources s
     JOIN source_types st ON st.id = s.source_type_id
     LEFT JOIN source_public_data spd ON spd.source_id = s.id
     LEFT JOIN source_sensitive_data ssd ON ssd.source_id = s.id
     WHERE s.id = ?`,
    sourceId
  );

  if (!source) {
    throw new ApiError(404, "Source not found");
  }

  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (ctx.user.role !== ROLES.ADMIN && !sourceAccess.allowed) {
    throw new ApiError(403, "No access to this source");
  }

  // CR-04: Write access must be stricter than read access. Only the creator,
  // a MANAGER, or an ADMIN can mutate a source's core fields. Previously any
  // TECHNICIAN with team read-access could edit sources they did not own.
  const canEditSource =
    ctx.user.role === ROLES.ADMIN ||
    SOURCE_MANAGER_ROLES.includes(ctx.user.role) ||
    source.created_by === ctx.user.id;
  if (!canEditSource) {
    throw new ApiError(403, "You are not allowed to edit this source");
  }

  const typeLookup = pickSourceTypeId(ctx.body);
  const nextType =
    typeLookup?.by === "id"
      ? getOne("SELECT * FROM source_types WHERE id = ?", typeLookup.value)
      : typeLookup?.by === "code"
        ? getOne("SELECT * FROM source_types WHERE code = ?", typeLookup.value)
        : getOne("SELECT * FROM source_types WHERE id = ?", source.source_type_id);

  if (!nextType) {
    throw new ApiError(404, "Unknown source type");
  }

  const structure = getSourceStructure(nextType.code);
  const typeChanged = nextType.id !== source.source_type_id;
  const existingPublicData = safeJsonParse(source.public_payload, {});
  const existingSensitiveData = safeJsonParse(source.sensitive_payload, {});

  if (typeChanged && ctx.body.publicData === undefined) {
    throw new ApiError(400, "publicData is required when source type changes");
  }

  let normalizedPublicData = normalizeStructuredPayload(
    ctx.body.publicData !== undefined ? ctx.body.publicData : existingPublicData,
    structure.publicFields,
    "publicData"
  );
  normalizedPublicData = stripLegacyMicroMatrixField(nextType.code, normalizedPublicData);
  normalizedPublicData = validateStructuredSourceReferences(
    ctx.user,
    normalizedPublicData,
    structure.publicFields,
    "publicData",
    sourceId
  );
  if (nextType.code === "MOSQ") {
    normalizedPublicData = validateMosquitoPublicData(normalizedPublicData);
  }

  let sensitiveUpdateMode = "keep";
  let normalizedSensitiveData = null;
  if (ctx.body.sensitiveData === null) {
    if (ctx.user.role !== ROLES.ADMIN && !sourceAccess.canViewSensitive) {
      throw new ApiError(403, "You cannot update sensitive data for this source");
    }
    sensitiveUpdateMode = "clear";
  } else if (ctx.body.sensitiveData !== undefined) {
    if (ctx.user.role !== ROLES.ADMIN && !sourceAccess.canViewSensitive) {
      throw new ApiError(403, "You cannot update sensitive data for this source");
    }
    normalizedSensitiveData = normalizeStructuredPayload(
      ctx.body.sensitiveData,
      structure.sensitiveFields,
      "sensitiveData"
    );
    sensitiveUpdateMode = "set";
  } else if (typeChanged) {
    sensitiveUpdateMode = "clear";
  }

  const nextConfidentialId =
    ctx.body.confidentialId !== undefined
      ? String(ctx.body.confidentialId || "").trim()
      : source.confidential_id;
  const nextTitle = ctx.body.title !== undefined ? String(ctx.body.title || "").trim() : source.title;
  const nextDescription =
    ctx.body.description !== undefined ? (ctx.body.description ? String(ctx.body.description) : null) : source.description;
  const nextWaypointId = resolveWaypointIdForSource(
    ctx.user,
    nextType.code,
    ctx.body.waypointId,
    source.waypoint_id
  );

  if (!nextConfidentialId) {
    throw new ApiError(400, "confidentialId cannot be empty");
  }
  // LO-07: restrict length and character set when confidentialId is modified.
  if (
    ctx.body.confidentialId !== undefined &&
    !/^[a-zA-Z0-9._-]{1,64}$/.test(nextConfidentialId)
  ) {
    throw new ApiError(
      400,
      "confidentialId must be 1-64 characters and contain only letters, digits, dots, underscores or dashes"
    );
  }
  if (!nextTitle) {
    throw new ApiError(400, "title cannot be empty");
  }

  const teamGrants = normalizeList(ctx.body.teamGrants);
  const userGrants = normalizeList(ctx.body.userGrants);
  const deniedUserIds = normalizeDeniedUserIds(ctx.body.deniedUserIds);
  const updateTeamGrants = ctx.body.teamGrants !== undefined;
  const updateUserGrants = ctx.body.userGrants !== undefined;
  const updateDeniedUsers = ctx.body.deniedUserIds !== undefined;
  const canManageGrants = SOURCE_MANAGER_ROLES.includes(ctx.user.role);

  if ((updateTeamGrants || updateUserGrants || updateDeniedUsers) && !canManageGrants) {
    throw new ApiError(403, "You cannot update source access grants");
  }

  if (updateTeamGrants) {
    for (const grant of teamGrants) {
      if (!Number.isInteger(grant.teamId)) {
        throw new ApiError(400, "Each team grant needs integer teamId");
      }
      if (ctx.user.role === ROLES.MANAGER && !canUserManageTeam(ctx.user, grant.teamId)) {
        throw new ApiError(403, `Manager cannot grant access to team ${grant.teamId}`);
      }
    }
  }

  if (updateUserGrants) {
    for (const grant of userGrants) {
      if (!Number.isInteger(grant.userId)) {
        throw new ApiError(400, "Each user grant needs integer userId");
      }
    }
  }

  const currentTeamGrantIds = getAll(
    `SELECT subject_id
     FROM source_acl
     WHERE source_id = ? AND subject_type = 'TEAM'`,
    sourceId
  ).map((row) => Number(row.subject_id));
  const effectiveTeamGrantIds = updateTeamGrants ? teamGrants.map((grant) => grant.teamId) : currentTeamGrantIds;
  if (updateUserGrants) {
    validateUserGrantsAgainstTeams(effectiveTeamGrantIds, userGrants, source.created_by);
  }
  if (updateDeniedUsers) {
    validateDeniedUsersAgainstTeams(effectiveTeamGrantIds, deniedUserIds, source.created_by);
  }

  let effectiveSensitiveUpdateMode = sensitiveUpdateMode;
  let effectiveSensitiveData = normalizedSensitiveData;

  if (nextType.code === "MOSQ") {
    const canAdjustCollector = ctx.user.role === ROLES.ADMIN || sourceAccess.canViewSensitive;
    if (canAdjustCollector || effectiveSensitiveUpdateMode !== "keep" || typeChanged) {
      const baseSensitiveData =
        effectiveSensitiveUpdateMode === "set"
          ? effectiveSensitiveData || {}
          : effectiveSensitiveUpdateMode === "keep"
            ? existingSensitiveData
            : {};

      effectiveSensitiveData = enforceMosqCollectorPolicy(
        ctx.user,
        nextType.code,
        baseSensitiveData,
        source.created_by
      );
      effectiveSensitiveUpdateMode = "set";
    }
  }

  withTransaction(() => {
    exec(
      `UPDATE sources
       SET confidential_id = ?, source_type_id = ?, waypoint_id = ?, title = ?, description = ?
       WHERE id = ?`,
      nextConfidentialId,
      nextType.id,
      nextWaypointId,
      nextTitle,
      nextDescription,
      sourceId
    );

    exec(
      `INSERT INTO source_public_data (source_id, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      sourceId,
      JSON.stringify(normalizedPublicData),
      nowIso()
    );

    if (effectiveSensitiveUpdateMode === "set" && effectiveSensitiveData && Object.keys(effectiveSensitiveData).length > 0) {
      exec(
        `INSERT INTO source_sensitive_data (source_id, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
        sourceId,
        JSON.stringify(effectiveSensitiveData),
        nowIso()
      );
    } else if (effectiveSensitiveUpdateMode === "set" || effectiveSensitiveUpdateMode === "clear") {
      exec("DELETE FROM source_sensitive_data WHERE source_id = ?", sourceId);
    }

    if (updateTeamGrants) {
      exec("DELETE FROM source_acl WHERE source_id = ? AND subject_type = 'TEAM'", sourceId);
      for (const grant of teamGrants) {
        const team = getOne("SELECT id FROM teams WHERE id = ?", grant.teamId);
        if (!team) {
          throw new ApiError(404, `Team ${grant.teamId} not found`);
        }
        exec(
          `INSERT INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
           VALUES (?, 'TEAM', ?, ?)`,
          sourceId,
          grant.teamId,
          0
        );
      }
    }

    if (updateUserGrants) {
      exec("DELETE FROM source_user_access WHERE source_id = ?", sourceId);
      for (const grant of userGrants) {
        const targetUser = getOne("SELECT id FROM users WHERE id = ?", grant.userId);
        if (!targetUser) {
          throw new ApiError(404, `User ${grant.userId} not found`);
        }
        exec(
          `INSERT INTO source_user_access (source_id, user_id, can_view_sensitive, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(source_id, user_id) DO UPDATE SET
             can_view_sensitive = excluded.can_view_sensitive,
             updated_at = excluded.updated_at`,
          sourceId,
          grant.userId,
          grant.canViewSensitive ? 1 : 0,
          nowIso()
        );
      }
    }

    if (updateDeniedUsers) {
      exec("DELETE FROM source_acl_exclusions WHERE source_id = ?", sourceId);
      for (const userId of deniedUserIds) {
        exec(
          `INSERT INTO source_acl_exclusions (source_id, user_id)
           VALUES (?, ?)
           ON CONFLICT(source_id, user_id) DO NOTHING`,
          sourceId,
          userId
        );
      }
    }

    if (updateTeamGrants || updateUserGrants || updateDeniedUsers) {
      exec("DELETE FROM source_acl WHERE source_id = ? AND subject_type = 'USER'", sourceId);
      exec("DELETE FROM source_role_acl WHERE source_id = ?", sourceId);
      exec("DELETE FROM source_access_config WHERE source_id = ?", sourceId);
    }
  });

  const updatedAccess = getSourceAccess(ctx.user, sourceId);
  const updated = getSafeSource(ctx.user, sourceId, updatedAccess.canViewSensitive || ctx.user.role === ROLES.ADMIN);
  const teamGrantsForSource = getAll(
    `SELECT subject_id, can_view_sensitive
     FROM source_acl WHERE source_id = ? AND subject_type = 'TEAM'`,
    sourceId
  ).map((grant) => ({
    subjectType: "TEAM",
    subjectId: grant.subject_id,
    canViewSensitive: Boolean(grant.can_view_sensitive),
  }));
  const grants = [...teamGrantsForSource, ...getSourceUserAccessGrants(sourceId)];

  logAudit(ctx.user.id, "UPDATE_SOURCE", "SOURCE", sourceId, {
    sourceTypeCode: nextType.code,
    confidentialId: nextConfidentialId,
    waypointId: nextWaypointId,
  });

  return {
    source: updated,
    grants,
  };
});

addRoute(
  "DELETE",
  "/api/sources/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const sourceId = parseId(ctx.params.id, "sourceId");
    const source = getOne(
      `SELECT s.id, s.confidential_id, s.created_by
       FROM sources s
       WHERE s.id = ?`,
      sourceId
    );

    if (!source) {
      throw new ApiError(404, "Source not found");
    }

    const sourceAccess = getSourceAccess(ctx.user, sourceId);
    if (!sourceAccess.allowed) {
      throw new ApiError(403, "No access to this source");
    }

    // CR-05: Deletion cascades to all subsamples and results, so it must be
    // restricted to the source creator, a MANAGER, or an ADMIN — read access is
    // not sufficient (previously any TECHNICIAN with team read access could
    // destroy data they did not own).
    const canDeleteSource =
      ctx.user.role === ROLES.ADMIN ||
      SOURCE_MANAGER_ROLES.includes(ctx.user.role) ||
      source.created_by === ctx.user.id;
    if (!canDeleteSource) {
      throw new ApiError(403, "You are not allowed to delete this source");
    }

    const linkedSampleCount = Number(
      getOne("SELECT COUNT(*) AS count FROM subsamples WHERE source_id = ?", sourceId)?.count || 0
    );

    withTransaction(() => {
      exec("DELETE FROM sources WHERE id = ?", sourceId);
    });

    logAudit(ctx.user.id, "DELETE_SOURCE", "SOURCE", sourceId, {
      confidentialId: source.confidential_id,
      deletedSampleCount: linkedSampleCount,
    });

    return { message: "Source deleted" };
  }
);

addRoute("POST", "/api/sources/:id/grants", { auth: true, roles: SOURCE_MANAGER_ROLES }, async (ctx) => {
  // ME-04: parseId validates >= 1.
  const sourceId = parseId(ctx.params.id, "sourceId");
  const source = getOne("SELECT id, created_by FROM sources WHERE id = ?", sourceId);
  if (!source) {
    throw new ApiError(404, "Source not found");
  }

  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (ctx.user.role !== ROLES.ADMIN && !sourceAccess.allowed) {
    throw new ApiError(403, "No access to this source");
  }

  // CR-04 companion: grant changes are writes to ACL and must be restricted
  // to the creator, a MANAGER, or an ADMIN. Route-level SOURCE_MANAGER_ROLES
  // blocks TECHNICIAN/SCIENTIST at the role layer but still permits MANAGERs
  // from unrelated teams — require ownership or ADMIN here.
  const canManageGrants =
    ctx.user.role === ROLES.ADMIN ||
    source.created_by === ctx.user.id ||
    ctx.user.role === ROLES.MANAGER;
  if (!canManageGrants) {
    throw new ApiError(403, "You are not allowed to manage grants for this source");
  }

  const teamGrants = normalizeList(ctx.body.teamGrants);
  const userGrants = normalizeList(ctx.body.userGrants);
  const deniedUserIds = normalizeDeniedUserIds(ctx.body.deniedUserIds);
  const existingTeamGrantIds = getAll(
    `SELECT subject_id
     FROM source_acl
     WHERE source_id = ? AND subject_type = 'TEAM'`,
    sourceId
  ).map((row) => Number(row.subject_id));
  const effectiveTeamGrantIds = Array.from(
    new Set([...existingTeamGrantIds, ...teamGrants.map((grant) => Number(grant.teamId)).filter((teamId) => Number.isInteger(teamId))])
  );
  validateUserGrantsAgainstTeams(
    effectiveTeamGrantIds,
    userGrants,
    source.created_by
  );
  validateDeniedUsersAgainstTeams(
    effectiveTeamGrantIds,
    deniedUserIds,
    source.created_by
  );

  withTransaction(() => {
    exec("DELETE FROM source_user_access WHERE source_id = ?", sourceId);

    for (const grant of teamGrants) {
      if (!Number.isInteger(grant.teamId)) {
        throw new ApiError(400, "Each team grant needs integer teamId");
      }

      if (ctx.user.role === ROLES.MANAGER && !canUserManageTeam(ctx.user, grant.teamId)) {
        throw new ApiError(403, `Manager cannot grant access to team ${grant.teamId}`);
      }

      const team = getOne("SELECT id FROM teams WHERE id = ?", grant.teamId);
      if (!team) {
        throw new ApiError(404, `Team ${grant.teamId} not found`);
      }

      exec(
        `INSERT INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
         VALUES (?, 'TEAM', ?, ?)
         ON CONFLICT(source_id, subject_type, subject_id)
         DO UPDATE SET can_view_sensitive = excluded.can_view_sensitive`,
        sourceId,
        grant.teamId,
        0
      );
    }

    for (const grant of userGrants) {
      if (!Number.isInteger(grant.userId)) {
        throw new ApiError(400, "Each user grant needs integer userId");
      }

      const user = getOne("SELECT id FROM users WHERE id = ?", grant.userId);
      if (!user) {
        throw new ApiError(404, `User ${grant.userId} not found`);
      }

      exec(
        `INSERT INTO source_user_access (source_id, user_id, can_view_sensitive, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, user_id)
         DO UPDATE SET can_view_sensitive = excluded.can_view_sensitive`,
        sourceId,
        grant.userId,
        grant.canViewSensitive ? 1 : 0,
        nowIso()
      );
    }

    exec("DELETE FROM source_acl_exclusions WHERE source_id = ?", sourceId);
    for (const userId of deniedUserIds) {
      exec(
        `INSERT INTO source_acl_exclusions (source_id, user_id)
         VALUES (?, ?)
         ON CONFLICT(source_id, user_id) DO NOTHING`,
        sourceId,
        userId
      );
    }

    exec("DELETE FROM source_acl WHERE source_id = ? AND subject_type = 'USER'", sourceId);
    exec("DELETE FROM source_role_acl WHERE source_id = ?", sourceId);
    exec("DELETE FROM source_access_config WHERE source_id = ?", sourceId);
  });

  logAudit(ctx.user.id, "UPDATE_SOURCE_GRANTS", "SOURCE", sourceId);
  return { message: "Source grants updated" };
});

addRoute("GET", "/api/sources", { auth: true }, async (ctx) => {
  const sourceTypeCode = ctx.query.sourceTypeCode ? normalizeSourceTypeCode(ctx.query.sourceTypeCode) : null;

  if (ctx.user.role === ROLES.ADMIN) {
    const rows = getAll(
      `SELECT s.id, s.confidential_id, s.title, s.description, s.created_at,
              s.waypoint_id, w.name AS waypoint_name,
              st.code AS source_type_code, st.name AS source_type_name,
              u.username AS created_by, spd.payload AS public_payload,
              (
                SELECT GROUP_CONCAT(sa.subject_id)
                FROM source_acl sa
                WHERE sa.source_id = s.id AND sa.subject_type = 'TEAM'
              ) AS source_team_ids,
              (
                SELECT GROUP_CONCAT(t.name)
                FROM source_acl sa
                JOIN teams t ON t.id = sa.subject_id
                WHERE sa.source_id = s.id AND sa.subject_type = 'TEAM'
              ) AS source_team_names
       FROM sources s
       LEFT JOIN waypoints w ON w.id = s.waypoint_id
       JOIN source_types st ON st.id = s.source_type_id
       JOIN users u ON u.id = s.created_by
       LEFT JOIN source_public_data spd ON spd.source_id = s.id
       WHERE (? IS NULL OR st.code = ?)
       ORDER BY s.created_at DESC`,
      sourceTypeCode,
      sourceTypeCode
    );

    return {
      sources: rows.map((row) => {
        const structure = getSourceStructure(row.source_type_code);
        const publicData = stripLegacyMicroMatrixField(row.source_type_code, safeJsonParse(row.public_payload, {}));
        return {
          id: row.id,
          confidentialId: row.confidential_id,
          title: row.title,
          description: row.description,
          sourceType: row.source_type_name,
          sourceTypeCode: row.source_type_code,
          waypointId: row.waypoint_id || null,
          waypointName: row.waypoint_name || null,
          teamIds: parseCsvIntegers(row.source_team_ids),
          teamNames: parseCsvStrings(row.source_team_names),
          publicData,
          linkedSources: resolveStructuredSourceLinks(ctx.user, publicData, structure.publicFields),
          structure,
          createdBy: row.created_by,
          createdAt: row.created_at,
        };
      }),
    };
  }

  const rows = getAll(
    `SELECT DISTINCT s.id, s.confidential_id, s.title, s.description, s.created_at,
            s.waypoint_id, w.name AS waypoint_name,
            st.code AS source_type_code, st.name AS source_type_name,
            u.username AS created_by, spd.payload AS public_payload,
            (
              SELECT GROUP_CONCAT(sa.subject_id)
              FROM source_acl sa
              WHERE sa.source_id = s.id AND sa.subject_type = 'TEAM'
            ) AS source_team_ids,
            (
              SELECT GROUP_CONCAT(t.name)
              FROM source_acl sa
              JOIN teams t ON t.id = sa.subject_id
              WHERE sa.source_id = s.id AND sa.subject_type = 'TEAM'
            ) AS source_team_names
     FROM sources s
     LEFT JOIN waypoints w ON w.id = s.waypoint_id
     JOIN source_types st ON st.id = s.source_type_id
     JOIN users u ON u.id = s.created_by
     LEFT JOIN source_public_data spd ON spd.source_id = s.id
     LEFT JOIN source_user_access sua
       ON sua.source_id = s.id AND sua.user_id = ?
     LEFT JOIN source_acl sat
       ON sat.source_id = s.id AND sat.subject_type = 'TEAM'
     LEFT JOIN team_memberships stm
       ON stm.team_id = sat.subject_id AND stm.user_id = ?
     WHERE (? IS NULL OR st.code = ?)
       AND (s.created_by = ? OR sua.id IS NOT NULL OR stm.id IS NOT NULL)
     ORDER BY s.created_at DESC`,
    ctx.user.id,
    ctx.user.id,
    sourceTypeCode,
    sourceTypeCode,
    ctx.user.id
  );

  const visibleRows = rows.filter((row) => getSourceAccess(ctx.user, row.id).allowed);
  return {
    sources: visibleRows.map((row) => {
      const structure = getSourceStructure(row.source_type_code);
      const publicData = stripLegacyMicroMatrixField(row.source_type_code, safeJsonParse(row.public_payload, {}));
      return {
        id: row.id,
        confidentialId: row.confidential_id,
        title: row.title,
        description: row.description,
        sourceType: row.source_type_name,
        sourceTypeCode: row.source_type_code,
        waypointId: row.waypoint_id || null,
        waypointName: row.waypoint_name || null,
        teamIds: parseCsvIntegers(row.source_team_ids),
        teamNames: parseCsvStrings(row.source_team_names),
        publicData,
        linkedSources: resolveStructuredSourceLinks(ctx.user, publicData, structure.publicFields),
        structure,
        createdBy: row.created_by,
        createdAt: row.created_at,
      };
    }),
  };
});

addRoute("GET", "/api/sources/:id", { auth: true }, async (ctx) => {
  // ME-04: parseId rejects 0 and negative values.
  const sourceId = parseId(ctx.params.id, "sourceId");
  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (!sourceAccess.allowed) {
    throw new ApiError(403, "You are not allowed to access this source");
  }

  const source = getSafeSource(ctx.user, sourceId, sourceAccess.canViewSensitive);
  if (!source) {
    throw new ApiError(404, "Source not found");
  }

  const teamGrants = getAll(
    `SELECT subject_id, can_view_sensitive
     FROM source_acl
     WHERE source_id = ? AND subject_type = 'TEAM'`,
    sourceId
  ).map((grant) => ({
    subjectType: "TEAM",
    subjectId: grant.subject_id,
    canViewSensitive: Boolean(grant.can_view_sensitive),
  }));
  const grants = [...teamGrants, ...getSourceUserAccessGrants(sourceId)];

  return {
    source,
    grants,
    excludedUserIds: getSourceExcludedUserIds(sourceId),
    canViewSensitive: sourceAccess.canViewSensitive || ctx.user.role === ROLES.ADMIN,
  };
});

addRoute("GET", "/api/sources/:id/experiments", { auth: true }, async (ctx) => {
  const sourceId = parseId(ctx.params.id, "sourceId");
  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (!sourceAccess.allowed) {
    throw new ApiError(403, "You are not allowed to access this source");
  }

  const source = getOne(
    `SELECT s.id, s.confidential_id, s.title, st.code AS source_type_code
     FROM sources s
     JOIN source_types st ON st.id = s.source_type_id
     WHERE s.id = ?`,
    sourceId
  );

  if (!source) {
    throw new ApiError(404, "Source not found");
  }

  const rows =
    ctx.user.role === ROLES.ADMIN
      ? getAll(
          `SELECT e.id, e.name, e.status, e.updated_at,
                  t.id AS team_id, t.name AS team_name,
                  et.id AS template_id, et.name AS template_name,
                  COUNT(DISTINCT se.id) AS assignment_count,
                  SUM(CASE WHEN se.status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_count
           FROM experiments e
           JOIN teams t ON t.id = e.team_id
           LEFT JOIN experiment_templates et ON et.id = e.template_id
           JOIN subsample_experiments se ON se.experiment_id = e.id
           JOIN subsamples ss ON ss.id = se.subsample_id
           WHERE ss.source_id = ?
           GROUP BY e.id, e.name, e.status, e.updated_at, t.id, t.name, et.id, et.name
           ORDER BY e.updated_at DESC, e.id DESC`,
          sourceId
        )
      : getAll(
          `SELECT e.id, e.name, e.status, e.updated_at,
                  t.id AS team_id, t.name AS team_name,
                  et.id AS template_id, et.name AS template_name,
                  COUNT(DISTINCT se.id) AS assignment_count,
                  SUM(CASE WHEN se.status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_count
           FROM experiments e
           JOIN teams t ON t.id = e.team_id
           LEFT JOIN experiment_templates et ON et.id = e.template_id
           JOIN subsample_experiments se ON se.experiment_id = e.id
           JOIN subsamples ss ON ss.id = se.subsample_id
           WHERE ss.source_id = ?
           GROUP BY e.id, e.name, e.status, e.updated_at, t.id, t.name, et.id, et.name
           ORDER BY e.updated_at DESC, e.id DESC`,
          sourceId
        );

  return {
    source: {
      id: source.id,
      confidentialId: source.confidential_id,
      title: source.title,
      sourceTypeCode: source.source_type_code,
    },
    experiments: rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      teamId: row.team_id,
      teamName: row.team_name,
      templateId: row.template_id || null,
      templateName: row.template_name || null,
      assignmentCount: Number(row.assignment_count || 0),
      completedCount: Number(row.completed_count || 0),
      updatedAt: row.updated_at,
    })),
  };
});

addRoute(
  "GET",
  "/api/subsamples",
  { auth: true },
  async (ctx) => {
    const samples = listSamples(ctx.user);
    return { subsamples: samples };
  }
);

function listSamples(user) {
  let rows;

  if (user.role === ROLES.ADMIN) {
    rows = getAll(
      `SELECT ss.id, ss.code, ss.status, ss.location, ss.created_at,
              ss.source_id, ss.team_id, t.name AS team_name,
              s.confidential_id, s.title AS source_title,
              st.code AS source_type_code, st.name AS source_type_name,
              spd.payload AS source_public_payload
       FROM subsamples ss
       JOIN teams t ON t.id = ss.team_id
       JOIN sources s ON s.id = ss.source_id
       JOIN source_types st ON st.id = s.source_type_id
       LEFT JOIN source_public_data spd ON spd.source_id = s.id
       ORDER BY ss.created_at DESC`
    );
  } else {
    rows = getAll(
      `SELECT DISTINCT ss.id, ss.code, ss.status, ss.location, ss.created_at,
              ss.source_id, ss.team_id, t.name AS team_name,
              s.confidential_id, s.title AS source_title,
              st.code AS source_type_code, st.name AS source_type_name,
              spd.payload AS source_public_payload
       FROM subsamples ss
       JOIN teams t ON t.id = ss.team_id
       JOIN sources s ON s.id = ss.source_id
       JOIN source_types st ON st.id = s.source_type_id
       LEFT JOIN source_public_data spd ON spd.source_id = s.id
       LEFT JOIN team_memberships tm
         ON tm.team_id = ss.team_id AND tm.user_id = ?
       LEFT JOIN source_user_access sua
         ON sua.source_id = s.id AND sua.user_id = ?
       LEFT JOIN source_acl sat
         ON sat.source_id = s.id AND sat.subject_type = 'TEAM'
       LEFT JOIN team_memberships stm
         ON stm.team_id = sat.subject_id AND stm.user_id = ?
       WHERE tm.id IS NOT NULL OR sua.id IS NOT NULL OR stm.id IS NOT NULL OR s.created_by = ?
       ORDER BY ss.created_at DESC`,
      user.id,
      user.id,
      user.id,
      user.id
    );
  }

  const visibleRows =
    user.role === ROLES.ADMIN
      ? rows
      : rows.filter((row) => getSourceAccess(user, row.source_id).allowed);

  return visibleRows.map((row) => ({
    id: row.id,
    code: row.code,
    status: row.status,
    location: row.location,
    sourceId: row.source_id,
    sourceConfidentialId: row.confidential_id,
    sourceTitle: row.source_title,
    sourceTypeCode: row.source_type_code,
    sourceTypeName: row.source_type_name,
    sourcePublicData: safeJsonParse(row.source_public_payload, {}),
    sourceStructure: getSourceStructure(row.source_type_code),
    teamId: row.team_id,
    teamName: row.team_name,
    createdAt: row.created_at,
  }));
}

function createSample(ctx, sourceId) {
  const sourceAccess = getSourceAccess(ctx.user, sourceId);

  if (!sourceAccess.allowed) {
    throw new ApiError(403, "Cannot create sample from inaccessible source");
  }

  const teamId = Number(ctx.body.teamId);
  if (!Number.isInteger(teamId)) {
    throw new ApiError(400, "teamId is required and must be an integer");
  }

  if (!canUserAccessTeam(ctx.user, teamId)) {
    throw new ApiError(403, "You are not a member of this team");
  }

  const code = ctx.body.code ? String(ctx.body.code).trim() : generateCode("SMP");
  const location = ctx.body.location ? String(ctx.body.location) : null;

  exec(
    `INSERT INTO subsamples (source_id, code, team_id, status, location, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    sourceId,
    code,
    teamId,
    ctx.body.status || "RECEIVED",
    location,
    ctx.user.id
  );

  const created = getOne("SELECT * FROM subsamples WHERE code = ?", code);
  logAudit(ctx.user.id, "CREATE_SAMPLE", "SAMPLE", created.id, { sourceId, teamId });

  return {
    sample: {
      id: created.id,
      sourceId: created.source_id,
      code: created.code,
      teamId: created.team_id,
      status: created.status,
      location: created.location,
      createdAt: created.created_at,
    },
    // Legacy alias for existing clients.
    subsample: {
      id: created.id,
      sourceId: created.source_id,
      code: created.code,
      teamId: created.team_id,
      status: created.status,
      location: created.location,
      createdAt: created.created_at,
    },
  };
}

function updateSample(ctx, sampleId) {
  if (!Number.isInteger(sampleId)) {
    throw new ApiError(400, "Invalid sample id");
  }

  const existing = getOne("SELECT * FROM subsamples WHERE id = ?", sampleId);
  if (!existing) {
    throw new ApiError(404, "Sample not found");
  }

  const sampleAccess = getSubsampleAccess(ctx.user, sampleId);
  if (!sampleAccess.allowed) {
    throw new ApiError(403, "No access to sample");
  }

  const nextSourceId = ctx.body.sourceId !== undefined ? Number(ctx.body.sourceId) : existing.source_id;
  const nextTeamId = ctx.body.teamId !== undefined ? Number(ctx.body.teamId) : existing.team_id;
  const nextCode = ctx.body.code !== undefined ? String(ctx.body.code || "").trim() : existing.code;
  const nextStatus = ctx.body.status !== undefined ? String(ctx.body.status || "").trim().toUpperCase() : existing.status;
  const nextLocation =
    ctx.body.location !== undefined ? (ctx.body.location ? String(ctx.body.location) : null) : existing.location;

  if (!Number.isInteger(nextSourceId)) {
    throw new ApiError(400, "sourceId must be an integer");
  }
  if (!Number.isInteger(nextTeamId)) {
    throw new ApiError(400, "teamId must be an integer");
  }
  if (!nextCode) {
    throw new ApiError(400, "code cannot be empty");
  }
  if (!["RECEIVED", "IN_PROGRESS", "COMPLETE", "ARCHIVED"].includes(nextStatus)) {
    throw new ApiError(400, "status must be RECEIVED, IN_PROGRESS, COMPLETE or ARCHIVED");
  }

  const newSourceAccess = getSourceAccess(ctx.user, nextSourceId);
  if (!newSourceAccess.allowed) {
    throw new ApiError(403, "Cannot attach sample to an inaccessible source");
  }

  if (!canUserAccessTeam(ctx.user, nextTeamId)) {
    throw new ApiError(403, "You are not a member of this team");
  }

  exec(
    `UPDATE subsamples
     SET source_id = ?, code = ?, team_id = ?, status = ?, location = ?
     WHERE id = ?`,
    nextSourceId,
    nextCode,
    nextTeamId,
    nextStatus,
    nextLocation,
    sampleId
  );

  const updated = getOne("SELECT * FROM subsamples WHERE id = ?", sampleId);
  logAudit(ctx.user.id, "UPDATE_SAMPLE", "SAMPLE", sampleId, {
    sourceId: nextSourceId,
    teamId: nextTeamId,
    status: nextStatus,
  });

  return {
    sample: {
      id: updated.id,
      sourceId: updated.source_id,
      code: updated.code,
      teamId: updated.team_id,
      status: updated.status,
      location: updated.location,
      createdAt: updated.created_at,
    },
  };
}

function deleteSample(ctx, sampleId) {
  if (!Number.isInteger(sampleId)) {
    throw new ApiError(400, "Invalid sample id");
  }

  const existing = getOne("SELECT * FROM subsamples WHERE id = ?", sampleId);
  if (!existing) {
    throw new ApiError(404, "Sample not found");
  }

  const sampleAccess = getSubsampleAccess(ctx.user, sampleId);
  if (!sampleAccess.allowed) {
    throw new ApiError(403, "No access to sample");
  }

  const assignmentCount = Number(
    getOne("SELECT COUNT(*) AS count FROM subsample_experiments WHERE subsample_id = ?", sampleId)?.count || 0
  );

  withTransaction(() => {
    exec("DELETE FROM subsamples WHERE id = ?", sampleId);
  });

  logAudit(ctx.user.id, "DELETE_SAMPLE", "SAMPLE", sampleId, {
    sourceId: existing.source_id,
    assignmentCount,
  });

  return { message: "Sample deleted" };
}

addRoute(
  "POST",
  "/api/sources/:id/subsamples",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => createSample(ctx, Number(ctx.params.id))
);

addRoute(
  "POST",
  "/api/sources/:id/samples",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => createSample(ctx, Number(ctx.params.id))
);

addRoute("GET", "/api/samples", { auth: true }, async (ctx) => {
  return { samples: listSamples(ctx.user) };
});

addRoute(
  "POST",
  "/api/samples",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const sourceId = Number(ctx.body.sourceId);
    if (!Number.isInteger(sourceId)) {
      throw new ApiError(400, "sourceId is required and must be an integer");
    }

    return createSample(ctx, sourceId);
  }
);

addRoute(
  "PATCH",
  "/api/samples/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => updateSample(ctx, Number(ctx.params.id))
);

addRoute(
  "DELETE",
  "/api/samples/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => deleteSample(ctx, parseId(ctx.params.id, "sampleId"))
);

addRoute(
  "PATCH",
  "/api/subsamples/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const patched = updateSample(ctx, Number(ctx.params.id));
    return {
      ...patched,
      subsample: patched.sample,
    };
  }
);

function normalizeMetricType(rawMetricType, fieldName = "metricType") {
  const metricType = String(rawMetricType || "TEXT").trim().toUpperCase();
  if (!["TEXT", "NUMBER", "BOOLEAN"].includes(metricType)) {
    throw new ApiError(400, `${fieldName} must be TEXT, NUMBER or BOOLEAN`);
  }
  return metricType;
}

function normalizeExperimentTemplateDefinition(rawDefinition) {
  const input =
    rawDefinition === undefined || rawDefinition === null || rawDefinition === ""
      ? { metrics: [] }
      : typeof rawDefinition === "string"
        ? safeJsonParse(rawDefinition, null)
        : rawDefinition;

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, "definition must be an object");
  }

  const metrics = Array.isArray(input.metrics) ? input.metrics : [];
  const normalizedMetrics = metrics.map((metric, index) => {
    if (!metric || typeof metric !== "object" || Array.isArray(metric)) {
      throw new ApiError(400, `definition.metrics[${index}] must be an object`);
    }

    const name = String(metric.name || "").trim();
    if (!name) {
      throw new ApiError(400, `definition.metrics[${index}].name is required`);
    }

    return {
      name,
      type: normalizeMetricType(metric.type || metric.metricType, `definition.metrics[${index}].type`),
      unit: metric.unit ? String(metric.unit).trim() : "",
      required: Boolean(metric.required),
    };
  });

  return {
    metrics: normalizedMetrics,
  };
}

function serializeTemplate(row) {
  return {
    id: row.id,
    sourceTypeCode: row.source_type_code,
    name: row.name,
    description: row.description,
    definition: normalizeExperimentTemplateDefinition(safeJsonParse(row.definition, { metrics: [] })),
    createdBy: row.created_by_username,
    updatedBy: row.updated_by_username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getTemplateRowById(templateId) {
  return getOne(
    `SELECT et.id, et.source_type_code, et.name, et.description, et.definition,
            et.created_at, et.updated_at,
            creator.username AS created_by_username,
            updater.username AS updated_by_username
     FROM experiment_templates et
     JOIN users creator ON creator.id = et.created_by
     LEFT JOIN users updater ON updater.id = et.updated_by
     WHERE et.id = ?`,
    templateId
  );
}

function getExperimentByIdForUser(user, experimentId) {
  const row = getOne(
    `SELECT e.id, e.source_type_code, e.team_id, e.template_id, e.name, e.protocol, e.status,
            e.created_at, e.updated_at,
            e.created_by,
            t.name AS team_name,
            et.name AS template_name,
            creator.username AS created_by_username,
            updater.username AS updated_by_username
     FROM experiments e
     JOIN teams t ON t.id = e.team_id
     LEFT JOIN experiment_templates et ON et.id = e.template_id
     JOIN users creator ON creator.id = e.created_by
     LEFT JOIN users updater ON updater.id = e.updated_by
     WHERE e.id = ?`,
    experimentId
  );

  if (!row) {
    throw new ApiError(404, "Experiment not found");
  }

  if (user.role === ROLES.ADMIN) {
    return row;
  }

  // ME-06: Previously, being the `created_by` on the experiment granted
  // automatic read access even if the user had later been removed from the
  // owning team AND had no access to any linked source. That leaked the
  // experiment's name, protocol, team, and status to users who should no
  // longer see it. The creator is still allowed, but ONLY if they can either
  // still access the owning team or see one of the linked sources.
  const sourceIds = getAll(
    `SELECT DISTINCT ss.source_id
     FROM subsample_experiments se
     JOIN subsamples ss ON ss.id = se.subsample_id
     WHERE se.experiment_id = ?`,
    experimentId
  ).map((item) => Number(item.source_id));

  if (sourceIds.length > 0) {
    const hasVisibleSource = sourceIds.some((sourceId) => getSourceAccess(user, sourceId).allowed);
    if (hasVisibleSource) {
      return row;
    }
  }

  if (canUserAccessTeam(user, row.team_id)) {
    return row;
  }

  throw new ApiError(403, "No access to experiment");
}

function serializeExperiment(row) {
  return {
    id: row.id,
    sourceTypeCode: row.source_type_code,
    teamId: row.team_id,
    teamName: row.team_name,
    templateId: row.template_id || null,
    templateName: row.template_name || null,
    name: row.name,
    protocol: row.protocol,
    status: row.status,
    createdBy: row.created_by_username,
    updatedBy: row.updated_by_username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    assignmentCount: Number(row.assignment_count || 0),
  };
}

function assertAssignmentAccess(user, assignmentId) {
  const assignment = getOne(
    `SELECT se.id, se.subsample_id, se.experiment_id, se.status, se.assigned_at,
            ss.team_id, ss.code AS sample_code, s.confidential_id AS source_confidential_id
     FROM subsample_experiments se
     JOIN subsamples ss ON ss.id = se.subsample_id
     JOIN sources s ON s.id = ss.source_id
     WHERE se.id = ?`,
    assignmentId
  );

  if (!assignment) {
    throw new ApiError(404, "Subsample experiment assignment not found");
  }

  const access = getSubsampleAccess(user, assignment.subsample_id);
  if (!access.allowed) {
    throw new ApiError(403, "No access to this assignment");
  }

  return assignment;
}

addRoute("GET", "/api/experiment-templates", { auth: true }, async (ctx) => {
  const sourceTypeCode = ctx.query.sourceTypeCode
    ? normalizeSourceTypeCode(ctx.query.sourceTypeCode)
    : null;

  const rows = getAll(
    `SELECT et.id, et.source_type_code, et.name, et.description, et.definition,
            et.created_at, et.updated_at,
            creator.username AS created_by_username,
            updater.username AS updated_by_username
     FROM experiment_templates et
     JOIN users creator ON creator.id = et.created_by
     LEFT JOIN users updater ON updater.id = et.updated_by
     WHERE (? IS NULL OR et.source_type_code = ?)
     ORDER BY et.source_type_code ASC, et.name ASC`,
    sourceTypeCode,
    sourceTypeCode
  );

  return { templates: rows.map(serializeTemplate) };
});

addRoute(
  "POST",
  "/api/experiment-templates",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => {
    assertBodyField(ctx.body, "name");
    const sourceTypeCode = normalizeSourceTypeCode(ctx.body.sourceTypeCode, "OTHER");
    const name = String(ctx.body.name || "").trim();
    const description = ctx.body.description ? String(ctx.body.description).trim() : null;
    const definition = normalizeExperimentTemplateDefinition(ctx.body.definition);

    exec(
      `INSERT INTO experiment_templates (
         source_type_code, name, description, definition, created_by, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      sourceTypeCode,
      name,
      description,
      JSON.stringify(definition),
      ctx.user.id,
      ctx.user.id,
      nowIso()
    );

    const created = getOne("SELECT id FROM experiment_templates WHERE rowid = last_insert_rowid()");
    logAudit(ctx.user.id, "CREATE_EXPERIMENT_TEMPLATE", "EXPERIMENT_TEMPLATE", created.id, { sourceTypeCode });
    return { template: serializeTemplate(getTemplateRowById(created.id)) };
  }
);

addRoute(
  "PATCH",
  "/api/experiment-templates/:id",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => {
    const templateId = parseId(ctx.params.id, "templateId");
    const existing = getTemplateRowById(templateId);
    if (!existing) {
      throw new ApiError(404, "Template not found");
    }

    const nextSourceTypeCode =
      ctx.body.sourceTypeCode !== undefined
        ? normalizeSourceTypeCode(ctx.body.sourceTypeCode)
        : existing.source_type_code;
    const nextName = ctx.body.name !== undefined ? String(ctx.body.name || "").trim() : existing.name;
    const nextDescription =
      ctx.body.description !== undefined ? (ctx.body.description ? String(ctx.body.description).trim() : null) : existing.description;
    const nextDefinition =
      ctx.body.definition !== undefined
        ? normalizeExperimentTemplateDefinition(ctx.body.definition)
        : normalizeExperimentTemplateDefinition(safeJsonParse(existing.definition, { metrics: [] }));

    if (!nextName) {
      throw new ApiError(400, "name cannot be empty");
    }

    exec(
      `UPDATE experiment_templates
       SET source_type_code = ?, name = ?, description = ?, definition = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`,
      nextSourceTypeCode,
      nextName,
      nextDescription,
      JSON.stringify(nextDefinition),
      ctx.user.id,
      nowIso(),
      templateId
    );

    logAudit(ctx.user.id, "UPDATE_EXPERIMENT_TEMPLATE", "EXPERIMENT_TEMPLATE", templateId, {
      sourceTypeCode: nextSourceTypeCode,
      name: nextName,
    });
    return { template: serializeTemplate(getTemplateRowById(templateId)) };
  }
);

addRoute(
  "DELETE",
  "/api/experiment-templates/:id",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => {
    const templateId = parseId(ctx.params.id, "templateId");
    const existing = getTemplateRowById(templateId);
    if (!existing) {
      throw new ApiError(404, "Template not found");
    }

    const usedByExperiments = getOne("SELECT COUNT(*) AS count FROM experiments WHERE template_id = ?", templateId).count;
    if (Number(usedByExperiments) > 0) {
      throw new ApiError(400, "Template is used by existing experiments and cannot be deleted");
    }

    exec("DELETE FROM experiment_templates WHERE id = ?", templateId);
    logAudit(ctx.user.id, "DELETE_EXPERIMENT_TEMPLATE", "EXPERIMENT_TEMPLATE", templateId);
    return { message: "Template deleted" };
  }
);

addRoute(
  "POST",
  "/api/experiments",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => {
    assertBodyField(ctx.body, "name");
    const teamId = parseId(ctx.body.teamId, "teamId");
    const name = String(ctx.body.name || "").trim();
    const protocol = ctx.body.protocol ? String(ctx.body.protocol) : null;
    const status = String(ctx.body.status || "ACTIVE").trim().toUpperCase();

    if (!["ACTIVE", "ARCHIVED"].includes(status)) {
      throw new ApiError(400, "status must be ACTIVE or ARCHIVED");
    }
    if (!name) {
      throw new ApiError(400, "name is required");
    }

    if (!canUserAccessTeam(ctx.user, teamId)) {
      throw new ApiError(403, "You cannot create experiments for this team");
    }

    const templateId = ctx.body.templateId !== undefined && ctx.body.templateId !== null
      ? parseId(ctx.body.templateId, "templateId")
      : null;
    const template = templateId ? getTemplateRowById(templateId) : null;
    if (templateId && !template) {
      throw new ApiError(404, "Template not found");
    }

    const sourceTypeCode = normalizeSourceTypeCode(
      ctx.body.sourceTypeCode,
      template?.source_type_code || "OTHER"
    );

    if (template && template.source_type_code !== sourceTypeCode) {
      throw new ApiError(400, "template source type must match experiment source type");
    }

    exec(
      `INSERT INTO experiments (
         source_type_code, team_id, template_id, name, protocol, status, created_by, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sourceTypeCode,
      teamId,
      templateId,
      name,
      protocol,
      status,
      ctx.user.id,
      ctx.user.id,
      nowIso()
    );

    const created = getOne("SELECT id FROM experiments WHERE rowid = last_insert_rowid()");
    logAudit(ctx.user.id, "CREATE_EXPERIMENT", "EXPERIMENT", created.id, {
      sourceTypeCode,
      teamId,
      templateId,
    });

    return {
      experiment: serializeExperiment({
        ...getExperimentByIdForUser(ctx.user, created.id),
        assignment_count: 0,
      }),
    };
  }
);

addRoute("PATCH", "/api/experiments/:id", { auth: true, roles: EXPERIMENT_EDITOR_ROLES }, async (ctx) => {
  const experimentId = parseId(ctx.params.id, "experimentId");
  const existing = getExperimentByIdForUser(ctx.user, experimentId);

  const nextTeamId = ctx.body.teamId !== undefined ? parseId(ctx.body.teamId, "teamId") : existing.team_id;
  const nextName = ctx.body.name !== undefined ? String(ctx.body.name || "").trim() : existing.name;
  const nextProtocol = ctx.body.protocol !== undefined ? (ctx.body.protocol ? String(ctx.body.protocol) : null) : existing.protocol;
  const nextStatus = String(ctx.body.status || existing.status).trim().toUpperCase();
  const nextTemplateId =
    ctx.body.templateId !== undefined
      ? (ctx.body.templateId === null ? null : parseId(ctx.body.templateId, "templateId"))
      : existing.template_id;
  const template = nextTemplateId ? getTemplateRowById(nextTemplateId) : null;
  if (nextTemplateId && !template) {
    throw new ApiError(404, "Template not found");
  }

  const nextSourceTypeCode =
    ctx.body.sourceTypeCode !== undefined
      ? normalizeSourceTypeCode(ctx.body.sourceTypeCode)
      : normalizeSourceTypeCode(existing.source_type_code, template?.source_type_code || existing.source_type_code);

  if (!["ACTIVE", "ARCHIVED"].includes(nextStatus)) {
    throw new ApiError(400, "status must be ACTIVE or ARCHIVED");
  }
  if (!nextName) {
    throw new ApiError(400, "name cannot be empty");
  }
  if (!canUserAccessTeam(ctx.user, nextTeamId)) {
    throw new ApiError(403, "No access to this team");
  }
  if (template && template.source_type_code !== nextSourceTypeCode) {
    throw new ApiError(400, "template source type must match experiment source type");
  }

  exec(
    `UPDATE experiments
     SET source_type_code = ?, team_id = ?, template_id = ?, name = ?, protocol = ?, status = ?, updated_by = ?, updated_at = ?
     WHERE id = ?`,
    nextSourceTypeCode,
    nextTeamId,
    nextTemplateId,
    nextName,
    nextProtocol,
    nextStatus,
    ctx.user.id,
    nowIso(),
    experimentId
  );

  logAudit(ctx.user.id, "UPDATE_EXPERIMENT", "EXPERIMENT", experimentId, {
    sourceTypeCode: nextSourceTypeCode,
    teamId: nextTeamId,
    templateId: nextTemplateId,
  });

  const updated = getOne(
    `SELECT e.id, e.source_type_code, e.team_id, e.template_id, e.name, e.protocol, e.status,
            e.created_at, e.updated_at,
            t.name AS team_name,
            et.name AS template_name,
            creator.username AS created_by_username,
            updater.username AS updated_by_username,
            COALESCE(ac.assignment_count, 0) AS assignment_count
     FROM experiments e
     JOIN teams t ON t.id = e.team_id
     LEFT JOIN experiment_templates et ON et.id = e.template_id
     JOIN users creator ON creator.id = e.created_by
     LEFT JOIN users updater ON updater.id = e.updated_by
     LEFT JOIN (
       SELECT experiment_id, COUNT(*) AS assignment_count
       FROM subsample_experiments
       GROUP BY experiment_id
     ) ac ON ac.experiment_id = e.id
     WHERE e.id = ?`,
    experimentId
  );

  return { experiment: serializeExperiment(updated) };
});

addRoute(
  "DELETE",
  "/api/experiments/:id",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => {
    const experimentId = parseId(ctx.params.id, "experimentId");
    const existing = getExperimentByIdForUser(ctx.user, experimentId);

    const assignmentIds = getAll(
      `SELECT id
       FROM subsample_experiments
       WHERE experiment_id = ?`,
      experimentId
    ).map((row) => Number(row.id));

    withTransaction(() => {
      if (assignmentIds.length) {
        const placeholders = assignmentIds.map(() => "?").join(", ");
        exec(
          `DELETE FROM results
           WHERE subsample_experiment_id IN (${placeholders})`,
          ...assignmentIds
        );
      }
      exec("DELETE FROM subsample_experiments WHERE experiment_id = ?", experimentId);
      exec("DELETE FROM experiments WHERE id = ?", experimentId);
    });

    logAudit(ctx.user.id, "DELETE_EXPERIMENT", "EXPERIMENT", experimentId, {
      name: existing.name,
      assignmentCount: assignmentIds.length,
    });

    return { message: "Experiment deleted" };
  }
);

addRoute("GET", "/api/experiments", { auth: true }, async (ctx) => {
  const sourceTypeCode = ctx.query.sourceTypeCode ? normalizeSourceTypeCode(ctx.query.sourceTypeCode) : null;

  const rows = getAll(
    `SELECT e.id, e.source_type_code, e.team_id, e.template_id, e.name, e.protocol, e.status,
            e.created_at, e.updated_at,
            e.created_by,
            t.name AS team_name,
            et.name AS template_name,
            creator.username AS created_by_username,
            updater.username AS updated_by_username,
            COALESCE(ac.assignment_count, 0) AS assignment_count
     FROM experiments e
     JOIN teams t ON t.id = e.team_id
     LEFT JOIN experiment_templates et ON et.id = e.template_id
     JOIN users creator ON creator.id = e.created_by
     LEFT JOIN users updater ON updater.id = e.updated_by
     LEFT JOIN (
       SELECT experiment_id, COUNT(*) AS assignment_count
       FROM subsample_experiments
       GROUP BY experiment_id
     ) ac ON ac.experiment_id = e.id
     WHERE (? IS NULL OR e.source_type_code = ?)
     ORDER BY e.updated_at DESC, e.id DESC`,
    sourceTypeCode,
    sourceTypeCode
  );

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

  return { experiments: visibleRows.map(serializeExperiment) };
});

addRoute("GET", "/api/experiments/:id/assignments", { auth: true }, async (ctx) => {
  const experimentId = parseId(ctx.params.id, "experimentId");
  const experiment = getExperimentByIdForUser(ctx.user, experimentId);

  const rows = getAll(
    `SELECT se.id, se.subsample_id, se.experiment_id, se.status, se.assigned_at,
            ss.code AS sample_code, ss.team_id, t.name AS team_name,
            s.id AS source_id, s.confidential_id AS source_confidential_id, s.title AS source_title,
            st.code AS source_type_code,
            COALESCE(rc.result_count, 0) AS result_count
     FROM subsample_experiments se
     JOIN subsamples ss ON ss.id = se.subsample_id
     JOIN teams t ON t.id = ss.team_id
     JOIN sources s ON s.id = ss.source_id
     JOIN source_types st ON st.id = s.source_type_id
     LEFT JOIN (
       SELECT subsample_experiment_id, COUNT(DISTINCT metric_name) AS result_count
       FROM results
       GROUP BY subsample_experiment_id
     ) rc ON rc.subsample_experiment_id = se.id
     WHERE se.experiment_id = ?
     ORDER BY se.assigned_at DESC`,
    experimentId
  );

  const visibleRows =
    ctx.user.role === ROLES.ADMIN
      ? rows
      : rows.filter((row) => getSourceAccess(ctx.user, row.source_id).allowed);

  return {
    experiment: serializeExperiment({ ...experiment, assignment_count: visibleRows.length }),
    assignments: visibleRows.map((row) => ({
      id: row.id,
      subsampleId: row.subsample_id,
      experimentId: row.experiment_id,
      status: row.status,
      assignedAt: row.assigned_at,
      sample: {
        id: row.subsample_id,
        code: row.sample_code,
        teamId: row.team_id,
        teamName: row.team_name,
        sourceId: row.source_id,
        sourceConfidentialId: row.source_confidential_id,
        sourceTitle: row.source_title,
        sourceTypeCode: row.source_type_code,
      },
      resultCount: Number(row.result_count || 0),
    })),
  };
});

function assignExperimentToSample(ctx, subsampleId) {
  const experimentId = parseId(ctx.body.experimentId, "experimentId");

  const subsampleAccess = getSubsampleAccess(ctx.user, subsampleId);
  if (!subsampleAccess.allowed) {
    throw new ApiError(403, "No access to sample");
  }

  const experiment = getExperimentByIdForUser(ctx.user, experimentId);
  const status = String(ctx.body.status || "PLANNED").trim().toUpperCase();
  if (!["PLANNED", "RUNNING", "COMPLETED"].includes(status)) {
    throw new ApiError(400, "status must be PLANNED, RUNNING or COMPLETED");
  }

  if (ctx.user.role !== ROLES.ADMIN && experiment.team_id !== subsampleAccess.subsample.team_id) {
    throw new ApiError(403, "Experiment and sample team must match");
  }

  const existingLinkedSample = getOne(
    `SELECT id, subsample_id
     FROM subsample_experiments
     WHERE experiment_id = ?
     LIMIT 1`,
    experimentId
  );

  if (existingLinkedSample && Number(existingLinkedSample.subsample_id) !== Number(subsampleId)) {
    throw new ApiError(400, "This experiment already has a linked sample. Only one sample is allowed.");
  }

  exec(
    `INSERT INTO subsample_experiments (subsample_id, experiment_id, status, assigned_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(subsample_id, experiment_id) DO UPDATE SET status = excluded.status`,
    subsampleId,
    experimentId,
    status,
    ctx.user.id
  );

  const created = getOne(
    "SELECT * FROM subsample_experiments WHERE subsample_id = ? AND experiment_id = ?",
    subsampleId,
    experimentId
  );

  logAudit(ctx.user.id, "ASSIGN_EXPERIMENT", "SUBSAMPLE_EXPERIMENT", created.id, {
    subsampleId,
    experimentId,
    status,
  });

  return {
    assignment: {
      id: created.id,
      subsampleId: created.subsample_id,
      experimentId: created.experiment_id,
      status: created.status,
      assignedAt: created.assigned_at,
    },
  };
}

addRoute(
  "POST",
  "/api/subsamples/:id/experiments",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => assignExperimentToSample(ctx, parseId(ctx.params.id, "sampleId"))
);

addRoute(
  "POST",
  "/api/samples/:id/experiments",
  { auth: true, roles: EXPERIMENT_EDITOR_ROLES },
  async (ctx) => assignExperimentToSample(ctx, parseId(ctx.params.id, "sampleId"))
);

addRoute(
  "PATCH",
  "/api/subsample-experiments/:id",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const assignmentId = parseId(ctx.params.id, "assignmentId");
    assertAssignmentAccess(ctx.user, assignmentId);

    const status = String(ctx.body.status || "").trim().toUpperCase();
    if (!["PLANNED", "RUNNING", "COMPLETED"].includes(status)) {
      throw new ApiError(400, "status must be PLANNED, RUNNING or COMPLETED");
    }

    exec("UPDATE subsample_experiments SET status = ? WHERE id = ?", status, assignmentId);
    logAudit(ctx.user.id, "UPDATE_SUBSAMPLE_EXPERIMENT", "SUBSAMPLE_EXPERIMENT", assignmentId, { status });
    return { message: "Assignment status updated" };
  }
);

addRoute(
  "POST",
  "/api/subsample-experiments/:id/results",
  { auth: true, roles: LAB_OPERATOR_ROLES },
  async (ctx) => {
    const assignmentId = parseId(ctx.params.id, "assignmentId");
    const assignment = assertAssignmentAccess(ctx.user, assignmentId);

    assertBodyField(ctx.body, "metricName");
    const metricType = normalizeMetricType(ctx.body.metricType);
    const metricName = String(ctx.body.metricName || "").trim();
    if (!metricName) {
      throw new ApiError(400, "metricName is required");
    }

    let valueText = null;
    let valueNumber = null;
    let valueBoolean = null;

    if (metricType === "TEXT") {
      valueText = String(ctx.body.value ?? "");
    } else if (metricType === "NUMBER") {
      valueNumber = Number(ctx.body.value);
      if (Number.isNaN(valueNumber)) {
        throw new ApiError(400, "For NUMBER metrics, value must be numeric");
      }
    } else {
      valueBoolean = ctx.body.value ? 1 : 0;
    }

    const existing = getOne(
      `SELECT id
       FROM results
       WHERE subsample_experiment_id = ? AND metric_name = ?`,
      assignmentId,
      metricName
    );

    withTransaction(() => {
      exec(
        `INSERT INTO results (
           subsample_experiment_id, metric_name, metric_type,
           value_text, value_number, value_boolean, unit, recorded_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subsample_experiment_id, metric_name) DO UPDATE SET
           metric_type = excluded.metric_type,
           value_text = excluded.value_text,
           value_number = excluded.value_number,
           value_boolean = excluded.value_boolean,
           unit = excluded.unit,
           recorded_by = excluded.recorded_by,
           recorded_at = CURRENT_TIMESTAMP`,
        assignmentId,
        metricName,
        metricType,
        valueText,
        valueNumber,
        valueBoolean,
        ctx.body.unit ? String(ctx.body.unit) : null,
        ctx.user.id
      );

      const nextStatus =
        ctx.body.markCompleted
          ? "COMPLETED"
          : assignment.status === "COMPLETED"
            ? "COMPLETED"
            : "RUNNING";
      exec("UPDATE subsample_experiments SET status = ? WHERE id = ?", nextStatus, assignmentId);
    });

    const saved = getOne(
      `SELECT *
       FROM results
       WHERE subsample_experiment_id = ? AND metric_name = ?`,
      assignmentId,
      metricName
    );
    logAudit(ctx.user.id, existing ? "UPDATE_RESULT" : "CREATE_RESULT", "RESULT", saved.id, {
      assignmentId,
      metricName: saved.metric_name,
    });

    return {
      result: {
        id: saved.id,
        subsampleExperimentId: saved.subsample_experiment_id,
        metricName: saved.metric_name,
        metricType: saved.metric_type,
        valueText: saved.value_text,
        valueNumber: saved.value_number,
        valueBoolean: saved.value_boolean,
        unit: saved.unit,
        recordedAt: saved.recorded_at,
      },
      assignment: {
        id: assignment.id,
        status:
          ctx.body.markCompleted
            ? "COMPLETED"
            : assignment.status === "COMPLETED"
              ? "COMPLETED"
              : "RUNNING",
        sampleCode: assignment.sample_code,
        sourceConfidentialId: assignment.source_confidential_id,
      },
    };
  }
);

addRoute("GET", "/api/subsample-experiments/:id/results", { auth: true }, async (ctx) => {
  const assignmentId = parseId(ctx.params.id, "assignmentId");
  assertAssignmentAccess(ctx.user, assignmentId);

  const rows = getAll(
    `SELECT r.id, r.metric_name, r.metric_type, r.value_text, r.value_number, r.value_boolean,
            r.unit, r.recorded_at, u.username AS recorded_by
     FROM results r
     JOIN users u ON u.id = r.recorded_by
     WHERE r.subsample_experiment_id = ?
     ORDER BY LOWER(r.metric_name) ASC, r.id ASC`,
    assignmentId
  );

  return {
    results: rows.map((row) => ({
      id: row.id,
      metricName: row.metric_name,
      metricType: row.metric_type,
      valueText: row.value_text,
      valueNumber: row.value_number,
      valueBoolean: row.value_boolean,
      unit: row.unit,
      recordedAt: row.recorded_at,
      recordedBy: row.recorded_by,
    })),
  };
});

registerDashboardRoutes({
  addRoute,
  ROLES,
  getAll,
  parseId,
  parseCsvIntegers,
  normalizeSourceTypeCode,
  assertTeamAccess,
  listSamples,
  getSourceAccess,
});

const server = http.createServer(async (req, res) => {
  // CR-01 + HI-05: Strict CORS handling.
  // - Wildcard only when explicitly opted in (dev mode) — never echoed if credentials expected.
  // - Otherwise only emit Access-Control-Allow-Origin when the request origin is in the allowlist.
  const requestOrigin = String(req.headers.origin || "");
  let allowOrigin = null;
  if (CORS_WILDCARD) {
    allowOrigin = "*";
  } else if (requestOrigin && CORS_ORIGINS.has(requestOrigin)) {
    allowOrigin = requestOrigin;
  }
  if (allowOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-API-Token, X-HTTP-Method-Override, X-Backup-Name, X-Backup-Label"
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // HI-02: Strict Content-Security-Policy. The app uses no inline scripts (all JS is in
  // separate files under /public/js) so 'self' is sufficient for script-src. Inline
  // styles remain allowed because several HTML files use small inline style attributes.
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join("; ")
  );

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    sendJson(res, 400, { error: "Bad Request" });
    return;
  }
  const pathname = parsedUrl.pathname;
  const effectiveMethod = resolveEffectiveMethod(req, parsedUrl);

  if (!pathname.startsWith("/api/")) {
    const candidatePath =
      pathname === "/"
        ? path.join(PUBLIC_DIR, "index.html")
        : path.join(PUBLIC_DIR, pathname.replace(/^\//, ""));

    const normalizedPath = path.resolve(candidatePath);
    if (!normalizedPath.startsWith(path.resolve(PUBLIC_DIR))) {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }

    await serveStaticFile(res, normalizedPath);
    return;
  }

  const route = routes.find((candidate) => {
    if (candidate.method !== effectiveMethod) {
      return false;
    }

    return candidate.regex.test(pathname);
  });

  if (!route) {
    sendJson(res, 404, { error: "Route not found" });
    return;
  }

  try {
    const match = pathname.match(route.regex);
    const params = {};
    route.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1]);
    });

    const token = getAuthToken(req);
    const user = resolveUserFromToken(token);

    if (route.auth && !user) {
      throw new ApiError(401, "Authentication required");
    }

    ensureRole(user, route.roles);

    // CR-02: Enforce force_password_change on EVERY authenticated request.
    // Previously the flag was only surfaced to the client for UI redirects; a
    // malicious client / stolen token could skip the redirect and call any API.
    if (user) {
      const dbUser = getOne("SELECT force_password_change FROM users WHERE id = ?", user.id);
      if (
        dbUser?.force_password_change &&
        !FORCE_PASSWORD_CHANGE_ALLOWLIST.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
      ) {
        throw new ApiError(403, "Password change required before continuing");
      }
    }

    let body = {};
    if (!["GET", "HEAD"].includes(effectiveMethod)) {
      if (route.bodyType === "raw") {
        body = await parseRawBody(req, { maxBytes: route.maxBodyBytes });
      } else {
        body = await parseJsonBody(req);
      }
    }

    const payload = await route.handler({
      req,
      res,
      db,
      user,
      token,
      params,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      body,
    });

    if (!res.writableEnded) {
      sendJson(res, 200, payload ?? { ok: true });
    }
  } catch (error) {
    if (error instanceof ApiError) {
      sendJson(res, error.statusCode, { error: error.message });
      return;
    }

    if (error?.code === "SQLITE_CONSTRAINT_UNIQUE") {
      sendJson(res, 409, { error: "Unique constraint violation" });
      return;
    }

    if (error?.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
      sendJson(res, 400, { error: "Invalid reference to related entity" });
      return;
    }

    if (String(error?.message || "").includes("Invalid JSON payload")) {
      sendJson(res, 400, { error: "Invalid JSON payload" });
      return;
    }

    if (String(error?.message || "").includes("Payload too large")) {
      sendJson(res, 413, { error: "Payload too large" });
      return;
    }

    console.error(error);
    sendJson(res, 500, { error: "Internal server error" });
  }
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`CTMA LIMS server running at http://${BIND_HOST}:${PORT}`);
});
