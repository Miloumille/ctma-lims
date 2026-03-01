import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generateApiToken, generateSessionToken, hashPassword, sha256, verifyPassword } from "./auth.js";
import { db, exec, getAll, getOne, logAudit, withTransaction } from "./db.js";
import {
  ROLES,
  SOURCE_ACCESS_FILTER_ROLES,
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
  pickSourceTypeId,
  plusHoursIso,
  sendJson,
  serveStaticFile,
} from "./utils.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "..", "public");

const PORT = Number(process.env.PORT || 3000);
const SESSION_HOURS = 12;
const API_TOKEN_DEFAULT_DAYS = 90;
const API_TOKEN_MAX_DAYS = 365;
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
const TEAM_COLOR_KEY_MIN = 1;
const TEAM_COLOR_KEY_MAX = 10;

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
      { key: "pool_size", label: "Pool Size", type: "number", required: true },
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
      { key: "matrix", label: "Matrix", type: "text", required: true },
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
    handler,
  });
}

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

  const headerOverride = String(req.headers["x-http-method-override"] || "").trim().toUpperCase();
  const queryOverride = String(parsedUrl.searchParams.get("_method") || "").trim().toUpperCase();
  const override = headerOverride || queryOverride;

  if (["PATCH", "DELETE", "PUT"].includes(override)) {
    return override;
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
    ? [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN]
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

    normalized[field.key] = String(raw);
  }

  return normalized;
}

function getSafeSource(sourceId, canViewSensitive) {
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
    publicData: safeJsonParse(source.public_payload, {}),
    sensitiveData: null,
    structure: getSourceStructure(source.source_type_code),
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

function normalizeMosquitoTaxonomyName(rawValue, label) {
  const name = String(rawValue || "")
    .trim()
    .replace(/\s+/g, " ");
  if (!name) {
    throw new ApiError(400, `${label} is required`);
  }
  if (name.length > 80) {
    throw new ApiError(400, `${label} must be 80 characters or fewer`);
  }
  return name;
}

function findMosquitoSpeciesByName(name) {
  return getOne("SELECT * FROM mosquito_species WHERE LOWER(name) = LOWER(?)", name);
}

function findMosquitoSubspeciesByName(speciesId, name) {
  return getOne(
    "SELECT * FROM mosquito_subspecies WHERE species_id = ? AND LOWER(name) = LOWER(?)",
    speciesId,
    name
  );
}

function listMosquitoTaxonomy() {
  const speciesRows = getAll(
    `SELECT id, name, created_at, updated_at
     FROM mosquito_species
     ORDER BY LOWER(name) ASC, id ASC`
  );
  const subspeciesRows = getAll(
    `SELECT id, species_id, name, created_at, updated_at
     FROM mosquito_subspecies
     ORDER BY species_id ASC, LOWER(name) ASC, id ASC`
  );
  const subspeciesBySpecies = new Map();
  for (const row of subspeciesRows) {
    if (!subspeciesBySpecies.has(row.species_id)) {
      subspeciesBySpecies.set(row.species_id, []);
    }
    subspeciesBySpecies.get(row.species_id).push({
      id: row.id,
      speciesId: row.species_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  return speciesRows.map((species) => ({
    id: species.id,
    name: species.name,
    createdAt: species.created_at,
    updatedAt: species.updated_at,
    subspecies: subspeciesBySpecies.get(species.id) || [],
  }));
}

function getMosquitoSpeciesById(speciesId) {
  return getOne(
    `SELECT id, name, created_at, updated_at
     FROM mosquito_species
     WHERE id = ?`,
    speciesId
  );
}

function getMosquitoSubspeciesById(subspeciesId) {
  return getOne(
    `SELECT id, species_id, name, created_at, updated_at
     FROM mosquito_subspecies
     WHERE id = ?`,
    subspeciesId
  );
}

function listMosquitoSourcePayloads() {
  const rows = getAll(
    `SELECT spd.payload
     FROM source_public_data spd
     JOIN sources s ON s.id = spd.source_id
     JOIN source_types st ON st.id = s.source_type_id
     WHERE st.code = 'MOSQ'`
  );
  return rows.map((row) => safeJsonParse(row.payload, {}));
}

function rewriteMosquitoSourcePayloads(rewriter) {
  const rows = getAll(
    `SELECT spd.source_id, spd.payload
     FROM source_public_data spd
     JOIN sources s ON s.id = spd.source_id
     JOIN source_types st ON st.id = s.source_type_id
     WHERE st.code = 'MOSQ'`
  );

  for (const row of rows) {
    const payload = safeJsonParse(row.payload, {});
    const nextPayload = rewriter(payload);
    if (!nextPayload || JSON.stringify(nextPayload) === JSON.stringify(payload)) {
      continue;
    }
    exec(
      `UPDATE source_public_data
       SET payload = ?, updated_at = ?
       WHERE source_id = ?`,
      JSON.stringify(nextPayload),
      nowIso(),
      row.source_id
    );
  }
}

function countMosquitoSpeciesUsage(speciesName) {
  const normalized = String(speciesName || "").trim().toLowerCase();
  if (!normalized) {
    return 0;
  }
  return listMosquitoSourcePayloads().filter(
    (payload) => String(payload?.species || "").trim().toLowerCase() === normalized
  ).length;
}

function countMosquitoSubspeciesUsage(speciesName, subspeciesName) {
  const normalizedSpecies = String(speciesName || "").trim().toLowerCase();
  const normalizedSubspecies = String(subspeciesName || "").trim().toLowerCase();
  if (!normalizedSpecies || !normalizedSubspecies) {
    return 0;
  }
  return listMosquitoSourcePayloads().filter((payload) => {
    return (
      String(payload?.species || "").trim().toLowerCase() === normalizedSpecies &&
      String(payload?.subspecies || "").trim().toLowerCase() === normalizedSubspecies
    );
  }).length;
}

function validateMosquitoPublicData(publicData) {
  const speciesName = String(publicData?.species || "").trim();
  const subspeciesName = String(publicData?.subspecies || "").trim();

  if (!speciesName) {
    throw new ApiError(400, "publicData.species is required for mosquito sources");
  }

  const species = findMosquitoSpeciesByName(speciesName);
  if (!species) {
    throw new ApiError(400, `Unknown mosquito species: ${speciesName}`);
  }

  if (!subspeciesName) {
    return {
      ...publicData,
      species: species.name,
      subspecies: "",
    };
  }

  const subspecies = findMosquitoSubspeciesByName(species.id, subspeciesName);
  if (!subspecies) {
    throw new ApiError(400, `Unknown mosquito subspecies "${subspeciesName}" for species "${species.name}"`);
  }

  return {
    ...publicData,
    species: species.name,
    subspecies: subspecies.name,
  };
}

addRoute("GET", "/api/mosquito-taxonomy", { auth: true }, async () => {
  return { species: listMosquitoTaxonomy() };
});

addRoute(
  "POST",
  "/api/mosquito-taxonomy/species",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] },
  async (ctx) => {
    assertBodyField(ctx.body, "name");
    const name = normalizeMosquitoTaxonomyName(ctx.body.name, "species");
    const existing = findMosquitoSpeciesByName(name);
    if (existing) {
      throw new ApiError(409, `Species "${existing.name}" already exists`);
    }

    const result = exec(
      `INSERT INTO mosquito_species (name, created_by, updated_by, updated_at)
       VALUES (?, ?, ?, ?)`,
      name,
      ctx.user.id,
      ctx.user.id,
      nowIso()
    );
    const speciesId = Number(result.lastInsertRowid);
    logAudit(ctx.user.id, "CREATE_MOSQUITO_SPECIES", "MOSQUITO_SPECIES", speciesId, { name });
    return { species: getMosquitoSpeciesById(speciesId), taxonomy: listMosquitoTaxonomy() };
  }
);

addRoute(
  "PATCH",
  "/api/mosquito-taxonomy/species/:id",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] },
  async (ctx) => {
    const speciesId = parseId(ctx.params.id, "speciesId");
    const existing = getMosquitoSpeciesById(speciesId);
    if (!existing) {
      throw new ApiError(404, "Species not found");
    }

    assertBodyField(ctx.body, "name");
    const name = normalizeMosquitoTaxonomyName(ctx.body.name, "species");
    const duplicate = findMosquitoSpeciesByName(name);
    if (duplicate && Number(duplicate.id) !== speciesId) {
      throw new ApiError(409, `Species "${duplicate.name}" already exists`);
    }

    exec(
      `UPDATE mosquito_species
       SET name = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`,
      name,
      ctx.user.id,
      nowIso(),
      speciesId
    );

    rewriteMosquitoSourcePayloads((payload) => {
      if (String(payload?.species || "").trim().toLowerCase() !== String(existing.name).trim().toLowerCase()) {
        return payload;
      }
      return {
        ...payload,
        species: name,
      };
    });

    logAudit(ctx.user.id, "UPDATE_MOSQUITO_SPECIES", "MOSQUITO_SPECIES", speciesId, {
      previousName: existing.name,
      name,
    });
    return { species: getMosquitoSpeciesById(speciesId), taxonomy: listMosquitoTaxonomy() };
  }
);

addRoute(
  "DELETE",
  "/api/mosquito-taxonomy/species/:id",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] },
  async (ctx) => {
    const speciesId = parseId(ctx.params.id, "speciesId");
    const existing = getMosquitoSpeciesById(speciesId);
    if (!existing) {
      throw new ApiError(404, "Species not found");
    }

    const usageCount = countMosquitoSpeciesUsage(existing.name);
    if (usageCount > 0) {
      throw new ApiError(400, `Species "${existing.name}" is used by ${usageCount} mosquito source(s)`);
    }

    exec("DELETE FROM mosquito_species WHERE id = ?", speciesId);
    logAudit(ctx.user.id, "DELETE_MOSQUITO_SPECIES", "MOSQUITO_SPECIES", speciesId, { name: existing.name });
    return { message: "Species deleted", taxonomy: listMosquitoTaxonomy() };
  }
);

addRoute(
  "POST",
  "/api/mosquito-taxonomy/species/:id/subspecies",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] },
  async (ctx) => {
    const speciesId = parseId(ctx.params.id, "speciesId");
    const species = getMosquitoSpeciesById(speciesId);
    if (!species) {
      throw new ApiError(404, "Species not found");
    }

    assertBodyField(ctx.body, "name");
    const name = normalizeMosquitoTaxonomyName(ctx.body.name, "subspecies");
    const existing = findMosquitoSubspeciesByName(speciesId, name);
    if (existing) {
      throw new ApiError(409, `Subspecies "${existing.name}" already exists for "${species.name}"`);
    }

    const result = exec(
      `INSERT INTO mosquito_subspecies (species_id, name, created_by, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      speciesId,
      name,
      ctx.user.id,
      ctx.user.id,
      nowIso()
    );
    const subspeciesId = Number(result.lastInsertRowid);
    logAudit(ctx.user.id, "CREATE_MOSQUITO_SUBSPECIES", "MOSQUITO_SUBSPECIES", subspeciesId, {
      speciesId,
      speciesName: species.name,
      name,
    });
    return { subspecies: getMosquitoSubspeciesById(subspeciesId), taxonomy: listMosquitoTaxonomy() };
  }
);

addRoute(
  "PATCH",
  "/api/mosquito-taxonomy/subspecies/:id",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] },
  async (ctx) => {
    const subspeciesId = parseId(ctx.params.id, "subspeciesId");
    const existing = getMosquitoSubspeciesById(subspeciesId);
    if (!existing) {
      throw new ApiError(404, "Subspecies not found");
    }

    const species = getMosquitoSpeciesById(existing.species_id);
    if (!species) {
      throw new ApiError(404, "Species not found");
    }

    assertBodyField(ctx.body, "name");
    const name = normalizeMosquitoTaxonomyName(ctx.body.name, "subspecies");
    const duplicate = findMosquitoSubspeciesByName(existing.species_id, name);
    if (duplicate && Number(duplicate.id) !== subspeciesId) {
      throw new ApiError(409, `Subspecies "${duplicate.name}" already exists for "${species.name}"`);
    }

    exec(
      `UPDATE mosquito_subspecies
       SET name = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`,
      name,
      ctx.user.id,
      nowIso(),
      subspeciesId
    );

    rewriteMosquitoSourcePayloads((payload) => {
      const speciesMatches =
        String(payload?.species || "").trim().toLowerCase() === String(species.name).trim().toLowerCase();
      const subspeciesMatches =
        String(payload?.subspecies || "").trim().toLowerCase() === String(existing.name).trim().toLowerCase();
      if (!speciesMatches || !subspeciesMatches) {
        return payload;
      }
      return {
        ...payload,
        subspecies: name,
      };
    });

    logAudit(ctx.user.id, "UPDATE_MOSQUITO_SUBSPECIES", "MOSQUITO_SUBSPECIES", subspeciesId, {
      speciesId: existing.species_id,
      previousName: existing.name,
      name,
    });
    return { subspecies: getMosquitoSubspeciesById(subspeciesId), taxonomy: listMosquitoTaxonomy() };
  }
);

addRoute(
  "DELETE",
  "/api/mosquito-taxonomy/subspecies/:id",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] },
  async (ctx) => {
    const subspeciesId = parseId(ctx.params.id, "subspeciesId");
    const existing = getMosquitoSubspeciesById(subspeciesId);
    if (!existing) {
      throw new ApiError(404, "Subspecies not found");
    }

    const species = getMosquitoSpeciesById(existing.species_id);
    if (!species) {
      throw new ApiError(404, "Species not found");
    }

    const usageCount = countMosquitoSubspeciesUsage(species.name, existing.name);
    if (usageCount > 0) {
      throw new ApiError(
        400,
        `Subspecies "${existing.name}" is used by ${usageCount} mosquito source(s)`
      );
    }

    exec("DELETE FROM mosquito_subspecies WHERE id = ?", subspeciesId);
    logAudit(ctx.user.id, "DELETE_MOSQUITO_SUBSPECIES", "MOSQUITO_SUBSPECIES", subspeciesId, {
      speciesId: existing.species_id,
      name: existing.name,
    });
    return { message: "Subspecies deleted", taxonomy: listMosquitoTaxonomy() };
  }
);

addRoute("GET", "/api/health", { auth: false }, async (ctx) => {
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
  assertBodyField(body, "fullName");

  const existing = getOne("SELECT id FROM users WHERE username = ?", body.username.trim());
  if (existing) {
    throw new ApiError(409, "Username already exists");
  }

  if (body.email) {
    const existingEmail = getOne("SELECT id FROM users WHERE email = ?", String(body.email).trim());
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

  return {
    message: "Account created. An admin must approve it before login.",
    user: sanitizeUser(created),
  };
});

addRoute("POST", "/api/auth/login", { auth: false }, async (ctx) => {
  const body = ctx.body;
  assertBodyField(body, "username");
  assertBodyField(body, "password");

  const user = getOne("SELECT * FROM users WHERE username = ?", String(body.username).trim());
  if (!user || !verifyPassword(body.password, user.password_hash)) {
    throw new ApiError(401, "Invalid username or password");
  }

  if (user.status === "PENDING") {
    throw new ApiError(403, "Account pending approval");
  }

  if (user.status === "REJECTED") {
    throw new ApiError(403, "Account was rejected by admin");
  }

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
    const parsedUserId = Number(ctx.query.userId);
    if (!Number.isInteger(parsedUserId) || parsedUserId < 1) {
      throw new ApiError(400, "userId must be a positive integer");
    }
    targetUserId = parsedUserId;
  }

  const rows = includeRevoked
    ? getAll(
        `SELECT id, token_prefix, user_id, name, expires_at, last_used_at, revoked_at, created_at
         FROM api_tokens
         WHERE user_id = ?
         ORDER BY created_at DESC`,
        targetUserId
      )
    : getAll(
        `SELECT id, token_prefix, user_id, name, expires_at, last_used_at, revoked_at, created_at
         FROM api_tokens
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY created_at DESC`,
        targetUserId
      );

  return {
    tokens: rows.map(sanitizeApiTokenRow),
  };
});

addRoute("POST", "/api/auth/tokens", { auth: true }, async (ctx) => {
  if (ctx.user.authType !== "SESSION") {
    throw new ApiError(403, "API token creation requires session authentication");
  }

  assertBodyField(ctx.body, "name");
  assertBodyField(ctx.body, "currentPassword");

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
  const token = generateApiToken();
  const expiresAt = plusDaysIso(expiresInDays);

  exec(
    `INSERT INTO api_tokens (token_hash, token_prefix, user_id, name, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    sha256(token),
    token.slice(0, 16),
    ctx.user.id,
    name,
    expiresAt
  );

  const created = getOne("SELECT * FROM api_tokens WHERE rowid = last_insert_rowid()");
  logAudit(ctx.user.id, "CREATE_API_TOKEN", "API_TOKEN", created.id, {
    name,
    expiresAt,
  });

  return {
    message: "API token created. Save it now, it will not be shown again.",
    token,
    tokenInfo: sanitizeApiTokenRow(created),
  };
});

addRoute("DELETE", "/api/auth/tokens/:id", { auth: true }, async (ctx) => {
  const tokenId = Number(ctx.params.id);
  if (!Number.isInteger(tokenId) || tokenId < 1) {
    throw new ApiError(400, "id must be a positive integer");
  }

  const token = assertTokenManageAccess(ctx.user, tokenId);
  if (!token.revoked_at) {
    exec("UPDATE api_tokens SET revoked_at = ? WHERE id = ?", nowIso(), tokenId);
    logAudit(ctx.user.id, "REVOKE_API_TOKEN", "API_TOKEN", tokenId, { name: token.name });
  }

  return { message: "API token revoked" };
});

addRoute("POST", "/api/auth/tokens/:id/revoke", { auth: true }, async (ctx) => {
  // Compatibility route for clients that prefer POST for destructive actions.
  const tokenId = Number(ctx.params.id);
  if (!Number.isInteger(tokenId) || tokenId < 1) {
    throw new ApiError(400, "id must be a positive integer");
  }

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

  exec("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(newPassword), ctx.user.id);
  logAudit(ctx.user.id, "CHANGE_PASSWORD", "USER", ctx.user.id);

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

addRoute("GET", "/api/admin/users/pending", { auth: true, roles: [ROLES.ADMIN] }, async () => {
  const users = getAll(
    `SELECT * FROM users WHERE status = 'PENDING' ORDER BY created_at ASC`
  ).map(sanitizeUser);
  return { users };
});

addRoute("GET", "/api/admin/users/active", { auth: true, roles: [ROLES.ADMIN] }, async () => {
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
    `SELECT u.id, u.username, u.full_name, u.email, u.role, u.status,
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
    `SELECT u.id, u.username, u.full_name, u.email, u.role, u.status,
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
    approvedAt: row.approved_at || null,
    approvedBy: row.approved_by_username || null,
    createdAt: row.created_at,
    teams: getAdminUserTeamMemberships(row.id),
  };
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

addRoute("GET", "/api/admin/users", { auth: true, roles: [ROLES.ADMIN] }, async () => {
  return { users: listAdminUsers() };
});

addRoute("GET", "/api/admin/users/:id", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
  const userId = parseId(ctx.params.id, "userId");
  return { user: getAdminUserDetails(userId) };
});

addRoute("PATCH", "/api/admin/users/:id", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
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
      exec("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(newPassword), userId);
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

  return { user: getAdminUserDetails(userId) };
});

addRoute("PATCH", "/api/admin/users/:id/approve", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
  const userId = Number(ctx.params.id);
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
  return { message: "User approved" };
});

addRoute("PATCH", "/api/admin/users/:id/reject", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
  const userId = Number(ctx.params.id);
  const user = getOne("SELECT * FROM users WHERE id = ?", userId);
  if (!user) {
    throw new ApiError(404, "User not found");
  }

  if (user.status !== "PENDING") {
    throw new ApiError(400, "User is not pending approval");
  }

  exec("UPDATE users SET status = 'REJECTED', approved_by = ?, approved_at = ? WHERE id = ?", ctx.user.id, nowIso(), userId);
  logAudit(ctx.user.id, "REJECT_USER", "USER", userId);
  return { message: "User rejected" };
});

function parseId(value, fieldName) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) {
    throw new ApiError(400, `${fieldName} must be a positive integer`);
  }
  return id;
}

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

function normalizeDeniedUserIds(value) {
  const ids = new Set();
  for (const raw of normalizeList(value)) {
    if (!Number.isInteger(raw) || raw <= 0) {
      throw new ApiError(400, "Each deniedUserId must be a positive integer");
    }
    ids.add(raw);
  }
  return Array.from(ids.values());
}

function normalizeSourceRoleGrants(value, fallbackToAll = false) {
  const requestedRoles = normalizeList(value);
  if (!requestedRoles.length && fallbackToAll) {
    return [...SOURCE_ACCESS_FILTER_ROLES];
  }

  const roles = new Set();
  for (const raw of requestedRoles) {
    const role = String(raw || "").trim().toUpperCase();
    if (!SOURCE_ACCESS_FILTER_ROLES.includes(role)) {
      throw new ApiError(400, `Invalid source role filter: ${role || "(empty)"}`);
    }
    roles.add(role);
  }
  return Array.from(roles.values());
}

function getSourceRoleGrantCodes(sourceId) {
  return getAll(
    `SELECT role
     FROM source_role_acl
     WHERE source_id = ?
     ORDER BY CASE role
       WHEN 'MANAGER' THEN 1
       WHEN 'SCIENTIST' THEN 2
       WHEN 'TECHNICIAN' THEN 3
       ELSE 100
     END`,
    sourceId
  ).map((row) => String(row.role || "").trim().toUpperCase());
}

function getSourceMemberAclStrict(sourceId) {
  return Number(
    getOne(
      `SELECT member_acl_strict
       FROM source_access_config
       WHERE source_id = ?`,
      sourceId
    )?.member_acl_strict || 0
  ) === 1;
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

function validateDeniedUsersAgainstTeams(teamIds, deniedUserIds, creatorUserId) {
  validateUsersAgainstGrantedTeams(teamIds, deniedUserIds, creatorUserId, "denied users");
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

addRoute("POST", "/api/teams", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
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

addRoute("PATCH", "/api/teams/:id", { auth: true }, async (ctx) => {
  const teamId = parseId(ctx.params.id, "teamId");
  return updateTeam(ctx, teamId);
});

addRoute("POST", "/api/teams/:id", { auth: true }, async (ctx) => {
  // Compatibility route for clients that submit "save" via POST.
  const teamId = parseId(ctx.params.id, "teamId");
  return updateTeam(ctx, teamId);
});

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

addRoute("DELETE", "/api/teams/:id", { auth: true }, async (ctx) => {
  return deleteTeam(ctx, parseId(ctx.params.id, "teamId"));
});

addRoute("POST", "/api/teams/:id/delete", { auth: true }, async (ctx) => {
  // Compatibility route for clients that cannot send DELETE reliably.
  return deleteTeam(ctx, parseId(ctx.params.id, "teamId"));
});

addRoute("GET", "/api/users/search", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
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

addRoute("PATCH", "/api/teams/:id/members/:userId", { auth: true }, async (ctx) => {
  const teamId = parseId(ctx.params.id, "teamId");
  const userId = parseId(ctx.params.userId, "userId");
  return updateTeamMemberRole(ctx, teamId, userId);
});

addRoute("POST", "/api/teams/:id/members/:userId", { auth: true }, async (ctx) => {
  // Compatibility route for clients that save role changes via POST.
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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

addRoute("POST", "/api/source-types", { auth: true, roles: [ROLES.ADMIN] }, async (ctx) => {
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

addRoute("POST", "/api/sources", { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] }, async (ctx) => {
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
  const roleGrants = normalizeSourceRoleGrants(body.roleGrants, true);
  const waypointId = resolveWaypointIdForSource(ctx.user, sourceType.code, body.waypointId, null);

  for (const grant of teamGrants) {
    if (!Number.isInteger(grant.teamId)) {
      throw new ApiError(400, "Each team grant needs integer teamId");
    }

    if (ctx.user.role === ROLES.MANAGER && !canUserManageTeam(ctx.user, grant.teamId)) {
      throw new ApiError(403, `Manager cannot grant access to team ${grant.teamId}`);
    }
  }

  validateDeniedUsersAgainstTeams(
    teamGrants.map((grant) => grant.teamId),
    deniedUserIds,
    ctx.user.id
  );
  validateUserGrantsAgainstTeams(
    teamGrants.map((grant) => grant.teamId),
    userGrants,
    ctx.user.id
  );

  const confidentialId = body.confidentialId ? String(body.confidentialId).trim() : generateCode("SRC");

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

    exec(
      `INSERT OR IGNORE INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
       VALUES (?, 'USER', ?, 1)`,
      sourceId,
      ctx.user.id
    );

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
        `INSERT OR IGNORE INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
         VALUES (?, 'USER', ?, ?)`,
        sourceId,
        grant.userId,
        grant.canViewSensitive ? 1 : 0
      );
    }

    for (const userId of deniedUserIds) {
      exec(
        `INSERT OR IGNORE INTO source_acl_exclusions (source_id, user_id)
         VALUES (?, ?)`,
        sourceId,
        userId
      );
    }

    for (const role of roleGrants) {
      exec(
        `INSERT OR IGNORE INTO source_role_acl (source_id, role)
         VALUES (?, ?)`,
        sourceId,
        role
      );
    }

    exec(
      `INSERT INTO source_access_config (source_id, member_acl_strict, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET member_acl_strict = excluded.member_acl_strict, updated_at = excluded.updated_at`,
      sourceId,
      1,
      nowIso()
    );

    return getSafeSource(sourceId, true);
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
  async (ctx) => {
  const sourceId = Number(ctx.params.id);
  if (!Number.isInteger(sourceId)) {
    throw new ApiError(400, "Invalid source id");
  }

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
  if (!nextTitle) {
    throw new ApiError(400, "title cannot be empty");
  }

  const teamGrants = normalizeList(ctx.body.teamGrants);
  const userGrants = normalizeList(ctx.body.userGrants);
  const deniedUserIds = normalizeDeniedUserIds(ctx.body.deniedUserIds);
  const roleGrants = ctx.body.roleGrants !== undefined ? normalizeSourceRoleGrants(ctx.body.roleGrants, false) : [];
  const updateTeamGrants = ctx.body.teamGrants !== undefined;
  const updateUserGrants = ctx.body.userGrants !== undefined;
  const updateDeniedUserIds = ctx.body.deniedUserIds !== undefined;
  const updateRoleGrants = ctx.body.roleGrants !== undefined;
  const canManageGrants = [ROLES.ADMIN, ROLES.MANAGER].includes(ctx.user.role);

  if ((updateTeamGrants || updateUserGrants || updateDeniedUserIds || updateRoleGrants) && !canManageGrants) {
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
  if (updateDeniedUserIds) {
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

    exec(
      `INSERT INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
       VALUES (?, 'USER', ?, 1)
       ON CONFLICT(source_id, subject_type, subject_id)
       DO UPDATE SET can_view_sensitive = 1`,
      sourceId,
      source.created_by
    );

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
      exec(
        `DELETE FROM source_acl
         WHERE source_id = ? AND subject_type = 'USER' AND subject_id <> ?`,
        sourceId,
        source.created_by
      );
      for (const grant of userGrants) {
        const targetUser = getOne("SELECT id FROM users WHERE id = ?", grant.userId);
        if (!targetUser) {
          throw new ApiError(404, `User ${grant.userId} not found`);
        }
        exec(
          `INSERT INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
           VALUES (?, 'USER', ?, ?)`,
          sourceId,
          grant.userId,
          grant.canViewSensitive ? 1 : 0
        );
      }
    }

    if (updateTeamGrants || updateDeniedUserIds) {
      exec("DELETE FROM source_acl_exclusions WHERE source_id = ?", sourceId);
      for (const userId of deniedUserIds) {
        exec(
          `INSERT INTO source_acl_exclusions (source_id, user_id)
           VALUES (?, ?)`,
          sourceId,
          userId
        );
      }
    }

    if (updateRoleGrants) {
      exec("DELETE FROM source_role_acl WHERE source_id = ?", sourceId);
      for (const role of roleGrants) {
        exec(
          `INSERT INTO source_role_acl (source_id, role)
           VALUES (?, ?)`,
          sourceId,
          role
        );
      }
    }

    if (updateTeamGrants || updateUserGrants || updateDeniedUserIds) {
      exec(
        `INSERT INTO source_access_config (source_id, member_acl_strict, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET member_acl_strict = excluded.member_acl_strict, updated_at = excluded.updated_at`,
        sourceId,
        1,
        nowIso()
      );
    }
  });

  const updatedAccess = getSourceAccess(ctx.user, sourceId);
  const updated = getSafeSource(sourceId, updatedAccess.canViewSensitive || ctx.user.role === ROLES.ADMIN);
  const grants = getAll(
    `SELECT subject_type, subject_id, can_view_sensitive
     FROM source_acl WHERE source_id = ?`,
    sourceId
  );
  const deniedUserIdsForSource = getAll(
    `SELECT user_id
     FROM source_acl_exclusions
     WHERE source_id = ?`,
    sourceId
  ).map((row) => Number(row.user_id));
  const roleGrantsForSource = getSourceRoleGrantCodes(sourceId);
  const memberAclStrict = getSourceMemberAclStrict(sourceId);

  logAudit(ctx.user.id, "UPDATE_SOURCE", "SOURCE", sourceId, {
    sourceTypeCode: nextType.code,
    confidentialId: nextConfidentialId,
    waypointId: nextWaypointId,
  });

  return {
    source: updated,
    grants: grants.map((grant) => ({
      subjectType: grant.subject_type,
      subjectId: grant.subject_id,
      canViewSensitive: Boolean(grant.can_view_sensitive),
    })),
    deniedUserIds: deniedUserIdsForSource,
    roleGrants: roleGrantsForSource,
    memberAclStrict,
  };
});

addRoute("POST", "/api/sources/:id/grants", { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER] }, async (ctx) => {
  const sourceId = Number(ctx.params.id);
  const source = getOne("SELECT id, created_by FROM sources WHERE id = ?", sourceId);
  if (!source) {
    throw new ApiError(404, "Source not found");
  }

  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (ctx.user.role !== ROLES.ADMIN && !sourceAccess.allowed) {
    throw new ApiError(403, "No access to this source");
  }

  const teamGrants = normalizeList(ctx.body.teamGrants);
  const userGrants = normalizeList(ctx.body.userGrants);
  const deniedUserIds = normalizeDeniedUserIds(ctx.body.deniedUserIds);
  const roleGrants = ctx.body.roleGrants !== undefined ? normalizeSourceRoleGrants(ctx.body.roleGrants, false) : [];
  const existingTeamGrantIds = getAll(
    `SELECT subject_id
     FROM source_acl
     WHERE source_id = ? AND subject_type = 'TEAM'`,
    sourceId
  ).map((row) => Number(row.subject_id));
  const effectiveTeamGrantIds = Array.from(
    new Set([...existingTeamGrantIds, ...teamGrants.map((grant) => Number(grant.teamId)).filter((teamId) => Number.isInteger(teamId))])
  );
  validateDeniedUsersAgainstTeams(
    effectiveTeamGrantIds,
    deniedUserIds,
    source.created_by
  );
  validateUserGrantsAgainstTeams(
    effectiveTeamGrantIds,
    userGrants,
    source.created_by
  );

  withTransaction(() => {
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
        `INSERT INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
         VALUES (?, 'USER', ?, ?)
         ON CONFLICT(source_id, subject_type, subject_id)
         DO UPDATE SET can_view_sensitive = excluded.can_view_sensitive`,
        sourceId,
        grant.userId,
        grant.canViewSensitive ? 1 : 0
      );
    }

    exec("DELETE FROM source_acl_exclusions WHERE source_id = ?", sourceId);
    for (const userId of deniedUserIds) {
      exec(
        `INSERT INTO source_acl_exclusions (source_id, user_id)
         VALUES (?, ?)`,
        sourceId,
        userId
      );
    }

    if (ctx.body.roleGrants !== undefined) {
      exec("DELETE FROM source_role_acl WHERE source_id = ?", sourceId);
      for (const role of roleGrants) {
        exec(
          `INSERT INTO source_role_acl (source_id, role)
           VALUES (?, ?)`,
          sourceId,
          role
        );
      }
    }

    exec(
      `INSERT INTO source_access_config (source_id, member_acl_strict, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET member_acl_strict = excluded.member_acl_strict, updated_at = excluded.updated_at`,
      sourceId,
      1,
      nowIso()
    );
  });

  logAudit(ctx.user.id, "UPDATE_SOURCE_GRANTS", "SOURCE", sourceId);
  return { message: "Source grants updated" };
});

addRoute("GET", "/api/sources", { auth: true }, async (ctx) => {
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
       ORDER BY s.created_at DESC`
    );

    return {
      sources: rows.map((row) => ({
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
        publicData: safeJsonParse(row.public_payload, {}),
        structure: getSourceStructure(row.source_type_code),
        createdBy: row.created_by,
        createdAt: row.created_at,
      })),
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
     LEFT JOIN source_acl uacl
       ON uacl.source_id = s.id AND uacl.subject_type = 'USER' AND uacl.subject_id = ?
     LEFT JOIN source_acl tacl
       ON tacl.source_id = s.id AND tacl.subject_type = 'TEAM'
     LEFT JOIN team_memberships tm
       ON tm.team_id = tacl.subject_id AND tm.user_id = ?
     WHERE s.created_by = ? OR uacl.id IS NOT NULL OR tm.id IS NOT NULL
     ORDER BY s.created_at DESC`,
    ctx.user.id,
    ctx.user.id,
    ctx.user.id
  );

  const visibleRows = rows.filter((row) => getSourceAccess(ctx.user, row.id).allowed);
  return {
    sources: visibleRows.map((row) => ({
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
      publicData: safeJsonParse(row.public_payload, {}),
      structure: getSourceStructure(row.source_type_code),
      createdBy: row.created_by,
      createdAt: row.created_at,
    })),
  };
});

addRoute("GET", "/api/sources/:id", { auth: true }, async (ctx) => {
  const sourceId = Number(ctx.params.id);
  const sourceAccess = getSourceAccess(ctx.user, sourceId);
  if (!sourceAccess.allowed) {
    throw new ApiError(403, "You are not allowed to access this source");
  }

  const source = getSafeSource(sourceId, sourceAccess.canViewSensitive);
  if (!source) {
    throw new ApiError(404, "Source not found");
  }

  const grants = getAll(
    `SELECT subject_type, subject_id, can_view_sensitive
     FROM source_acl WHERE source_id = ?`,
    sourceId
  );
  const deniedUserIds = getAll(
    `SELECT user_id
     FROM source_acl_exclusions
     WHERE source_id = ?`,
    sourceId
  ).map((row) => Number(row.user_id));

  return {
    source,
    grants: grants.map((grant) => ({
      subjectType: grant.subject_type,
      subjectId: grant.subject_id,
      canViewSensitive: Boolean(grant.can_view_sensitive),
    })),
    deniedUserIds,
    roleGrants: getSourceRoleGrantCodes(sourceId),
    memberAclStrict: getSourceMemberAclStrict(sourceId),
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
           JOIN team_memberships tm ON tm.team_id = e.team_id AND tm.user_id = ?
           LEFT JOIN experiment_templates et ON et.id = e.template_id
           JOIN subsample_experiments se ON se.experiment_id = e.id
           JOIN subsamples ss ON ss.id = se.subsample_id
           WHERE ss.source_id = ?
           GROUP BY e.id, e.name, e.status, e.updated_at, t.id, t.name, et.id, et.name
           ORDER BY e.updated_at DESC, e.id DESC`,
          ctx.user.id,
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
       LEFT JOIN source_acl uacl
         ON uacl.source_id = s.id AND uacl.subject_type = 'USER' AND uacl.subject_id = ?
       LEFT JOIN source_acl tacl
         ON tacl.source_id = s.id AND tacl.subject_type = 'TEAM'
       LEFT JOIN team_memberships tm_acl
         ON tm_acl.team_id = tacl.subject_id AND tm_acl.user_id = ?
       WHERE tm.id IS NOT NULL OR uacl.id IS NOT NULL OR tm_acl.id IS NOT NULL OR s.created_by = ?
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

addRoute(
  "POST",
  "/api/sources/:id/subsamples",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
  async (ctx) => createSample(ctx, Number(ctx.params.id))
);

addRoute(
  "POST",
  "/api/sources/:id/samples",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
  async (ctx) => createSample(ctx, Number(ctx.params.id))
);

addRoute("GET", "/api/samples", { auth: true }, async (ctx) => {
  return { samples: listSamples(ctx.user) };
});

addRoute(
  "POST",
  "/api/samples",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
  async (ctx) => updateSample(ctx, Number(ctx.params.id))
);

addRoute(
  "PATCH",
  "/api/subsamples/:id",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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

  if (user.role !== ROLES.ADMIN && !canUserAccessTeam(user, row.team_id)) {
    throw new ApiError(403, "No access to experiment");
  }

  return row;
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] },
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

addRoute("PATCH", "/api/experiments/:id", { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] }, async (ctx) => {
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

addRoute("GET", "/api/experiments", { auth: true }, async (ctx) => {
  const sourceTypeCode = ctx.query.sourceTypeCode ? normalizeSourceTypeCode(ctx.query.sourceTypeCode) : null;

  const rows =
    ctx.user.role === ROLES.ADMIN
      ? getAll(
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
           WHERE (? IS NULL OR e.source_type_code = ?)
           ORDER BY e.updated_at DESC, e.id DESC`,
          sourceTypeCode,
          sourceTypeCode
        )
      : getAll(
          `SELECT e.id, e.source_type_code, e.team_id, e.template_id, e.name, e.protocol, e.status,
                  e.created_at, e.updated_at,
                  t.name AS team_name,
                  et.name AS template_name,
                  creator.username AS created_by_username,
                  updater.username AS updated_by_username,
                  COALESCE(ac.assignment_count, 0) AS assignment_count
           FROM experiments e
           JOIN teams t ON t.id = e.team_id
           JOIN team_memberships tm ON tm.team_id = e.team_id AND tm.user_id = ?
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
          ctx.user.id,
          sourceTypeCode,
          sourceTypeCode
        );

  return { experiments: rows.map(serializeExperiment) };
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

  return {
    experiment: serializeExperiment({ ...experiment, assignment_count: rows.length }),
    assignments: rows.map((row) => ({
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] },
  async (ctx) => assignExperimentToSample(ctx, parseId(ctx.params.id, "sampleId"))
);

addRoute(
  "POST",
  "/api/samples/:id/experiments",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST] },
  async (ctx) => assignExperimentToSample(ctx, parseId(ctx.params.id, "sampleId"))
);

addRoute(
  "PATCH",
  "/api/subsample-experiments/:id",
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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
  { auth: true, roles: [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN] },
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

function buildDailySeries(rows, dateField, trailingDays = 30) {
  const days = Math.max(7, Math.min(Number(trailingDays) || 30, 90));
  const buckets = new Map();
  const dates = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  for (let index = days - 1; index >= 0; index -= 1) {
    const current = new Date(today);
    current.setDate(today.getDate() - index);
    const key = current.toISOString().slice(0, 10);
    buckets.set(key, 0);
    dates.push(key);
  }

  for (const row of rows) {
    const raw = row?.[dateField];
    const key = typeof raw === "string" ? raw.slice(0, 10) : null;
    if (!key || !buckets.has(key)) {
      continue;
    }
    buckets.set(key, Number(buckets.get(key) || 0) + 1);
  }

  return dates.map((date) => ({
    date,
    count: Number(buckets.get(date) || 0),
  }));
}

function listVisibleSourcesForDashboard(user) {
  const rows =
    user.role === ROLES.ADMIN
      ? getAll(
          `SELECT s.id, s.confidential_id, s.title, s.created_at,
                  st.code AS source_type_code,
                  (
                    SELECT GROUP_CONCAT(sa.subject_id)
                    FROM source_acl sa
                    WHERE sa.source_id = s.id AND sa.subject_type = 'TEAM'
                  ) AS source_team_ids
           FROM sources s
           JOIN source_types st ON st.id = s.source_type_id
           ORDER BY s.created_at DESC`
        )
      : getAll(
          `SELECT DISTINCT s.id, s.confidential_id, s.title, s.created_at,
                  st.code AS source_type_code,
                  (
                    SELECT GROUP_CONCAT(sa.subject_id)
                    FROM source_acl sa
                    WHERE sa.source_id = s.id AND sa.subject_type = 'TEAM'
                  ) AS source_team_ids
           FROM sources s
           JOIN source_types st ON st.id = s.source_type_id
           LEFT JOIN source_acl uacl
             ON uacl.source_id = s.id AND uacl.subject_type = 'USER' AND uacl.subject_id = ?
           LEFT JOIN source_acl tacl
             ON tacl.source_id = s.id AND tacl.subject_type = 'TEAM'
           LEFT JOIN team_memberships tm
             ON tm.team_id = tacl.subject_id AND tm.user_id = ?
           WHERE s.created_by = ? OR uacl.id IS NOT NULL OR tm.id IS NOT NULL
           ORDER BY s.created_at DESC`,
          user.id,
          user.id,
          user.id
        );

  const visibleRows = user.role === ROLES.ADMIN ? rows : rows.filter((row) => getSourceAccess(user, row.id).allowed);
  return visibleRows.map((row) => ({
    id: row.id,
    confidentialId: row.confidential_id,
    title: row.title,
    createdAt: row.created_at,
    sourceTypeCode: row.source_type_code,
    teamIds: parseCsvIntegers(row.source_team_ids),
  }));
}

function listExperimentsForDashboard(user) {
  const rows =
    user.role === ROLES.ADMIN
      ? getAll(
          `SELECT e.id, e.source_type_code, e.team_id, e.name, e.created_at
           FROM experiments e
           ORDER BY e.created_at DESC, e.id DESC`
        )
      : getAll(
          `SELECT e.id, e.source_type_code, e.team_id, e.name, e.created_at
           FROM experiments e
           JOIN team_memberships tm ON tm.team_id = e.team_id AND tm.user_id = ?
           ORDER BY e.created_at DESC, e.id DESC`,
          user.id
        );

  return rows.map((row) => ({
    id: row.id,
    sourceTypeCode: row.source_type_code,
    teamId: row.team_id,
    name: row.name,
    createdAt: row.created_at,
  }));
}

function listResultsForDashboard(user) {
  const rows =
    user.role === ROLES.ADMIN
      ? getAll(
          `SELECT r.id, r.recorded_at,
                  ss.team_id,
                  s.id AS source_id,
                  st.code AS source_type_code
           FROM results r
           JOIN subsample_experiments se ON se.id = r.subsample_experiment_id
           JOIN subsamples ss ON ss.id = se.subsample_id
           JOIN sources s ON s.id = ss.source_id
           JOIN source_types st ON st.id = s.source_type_id
           ORDER BY r.recorded_at DESC, r.id DESC`
        )
      : getAll(
          `SELECT DISTINCT r.id, r.recorded_at,
                  ss.team_id,
                  s.id AS source_id,
                  st.code AS source_type_code
           FROM results r
           JOIN subsample_experiments se ON se.id = r.subsample_experiment_id
           JOIN subsamples ss ON ss.id = se.subsample_id
           JOIN sources s ON s.id = ss.source_id
           JOIN source_types st ON st.id = s.source_type_id
           LEFT JOIN team_memberships tm
             ON tm.team_id = ss.team_id AND tm.user_id = ?
           LEFT JOIN source_acl uacl
             ON uacl.source_id = s.id AND uacl.subject_type = 'USER' AND uacl.subject_id = ?
           LEFT JOIN source_acl tacl
             ON tacl.source_id = s.id AND tacl.subject_type = 'TEAM'
           LEFT JOIN team_memberships tm_acl
             ON tm_acl.team_id = tacl.subject_id AND tm_acl.user_id = ?
           WHERE tm.id IS NOT NULL OR uacl.id IS NOT NULL OR tm_acl.id IS NOT NULL OR s.created_by = ?
           ORDER BY r.recorded_at DESC, r.id DESC`,
          user.id,
          user.id,
          user.id,
          user.id
        );

  const visibleRows = user.role === ROLES.ADMIN ? rows : rows.filter((row) => getSourceAccess(user, row.source_id).allowed);
  return visibleRows.map((row) => ({
    id: row.id,
    teamId: row.team_id,
    sourceId: row.source_id,
    sourceTypeCode: row.source_type_code,
    recordedAt: row.recorded_at,
  }));
}

addRoute("GET", "/api/dashboard", { auth: true }, async (ctx) => {
  const teamId = ctx.query.teamId ? parseId(ctx.query.teamId, "teamId") : null;
  const sourceTypeCode = ctx.query.sourceTypeCode
    ? normalizeSourceTypeCode(ctx.query.sourceTypeCode)
    : null;

  if (teamId !== null) {
    assertTeamAccess(ctx.user, teamId);
  }

  const sources = listVisibleSourcesForDashboard(ctx.user).filter((source) => {
    if (sourceTypeCode && source.sourceTypeCode !== sourceTypeCode) {
      return false;
    }
    if (teamId !== null && !source.teamIds.includes(teamId)) {
      return false;
    }
    return true;
  });

  const samples = listSamples(ctx.user).filter((sample) => {
    if (sourceTypeCode && sample.sourceTypeCode !== sourceTypeCode) {
      return false;
    }
    if (teamId !== null && sample.teamId !== teamId) {
      return false;
    }
    return true;
  });

  const experiments = listExperimentsForDashboard(ctx.user).filter((experiment) => {
    if (sourceTypeCode && experiment.sourceTypeCode !== sourceTypeCode) {
      return false;
    }
    if (teamId !== null && experiment.teamId !== teamId) {
      return false;
    }
    return true;
  });

  const results = listResultsForDashboard(ctx.user).filter((result) => {
    if (sourceTypeCode && result.sourceTypeCode !== sourceTypeCode) {
      return false;
    }
    if (teamId !== null && result.teamId !== teamId) {
      return false;
    }
    return true;
  });

  return {
    metrics: {
      sources: sources.length,
      samples: samples.length,
      experiments: experiments.length,
      results: results.length,
    },
    filters: {
      teamId,
      sourceTypeCode,
      timelineDays: 30,
    },
    recentSources: sources.slice(0, 8).map((source) => ({
      id: source.id,
      confidentialId: source.confidentialId,
      title: source.title,
      sourceTypeCode: source.sourceTypeCode,
      createdAt: source.createdAt,
      teamIds: source.teamIds,
    })),
    series: {
      sources: buildDailySeries(sources, "createdAt", 30),
      samples: buildDailySeries(samples, "createdAt", 30),
      experiments: buildDailySeries(experiments, "createdAt", 30),
      results: buildDailySeries(results, "recordedAt", 30),
    },
  };
});

const server = http.createServer(async (req, res) => {
  const requestOrigin = String(req.headers.origin || "");
  const allowOrigin = CORS_ORIGIN === "*" ? "*" : requestOrigin === CORS_ORIGIN ? requestOrigin : CORS_ORIGIN;
  res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Token, X-HTTP-Method-Override");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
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

    let body = {};
    if (!["GET", "HEAD"].includes(effectiveMethod)) {
      body = await parseJsonBody(req);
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

    sendJson(res, 200, payload ?? { ok: true });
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

    console.error(error);
    sendJson(res, 500, { error: "Internal server error" });
  }
});

server.listen(PORT, () => {
  console.log(`CTMA LIMS server running at http://localhost:${PORT}`);
});
