import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { hashPassword } from "./auth.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "data", "lims.db");
const SCHEMA_PATH = path.join(__dirname, "..", "sql", "schema.sql");

export const db = initDatabase();

function initDatabase() {
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const database = new DatabaseSync(DB_PATH);
  database.exec("PRAGMA foreign_keys = ON;");

  const schemaSql = readFileSync(SCHEMA_PATH, "utf-8");
  database.exec(schemaSql);
  runMigrations(database);

  seedDefaultAdmin(database);
  seedDefaultSourceTypes(database);
  seedExampleData(database);

  return database;
}

function tableHasColumn(database, tableName, columnName) {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.some((row) => row.name === columnName);
}

function runMigrations(database) {
  database.exec("BEGIN");
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS experiment_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_type_code TEXT NOT NULL CHECK (source_type_code IN ('PATIENT', 'MOSQ', 'MICRO', 'ENV', 'OTHER')),
        name TEXT NOT NULL,
        description TEXT,
        definition TEXT NOT NULL,
        created_by INTEGER NOT NULL REFERENCES users(id),
        updated_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(source_type_code, name)
      );
    `);

    if (!tableHasColumn(database, "experiments", "source_type_code")) {
      database.exec(
        "ALTER TABLE experiments ADD COLUMN source_type_code TEXT NOT NULL DEFAULT 'OTHER' CHECK (source_type_code IN ('PATIENT', 'MOSQ', 'MICRO', 'ENV', 'OTHER'));"
      );
    }

    if (!tableHasColumn(database, "experiments", "template_id")) {
      database.exec("ALTER TABLE experiments ADD COLUMN template_id INTEGER;");
    }

    if (!tableHasColumn(database, "experiments", "status")) {
      database.exec(
        "ALTER TABLE experiments ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED'));"
      );
    }

    if (!tableHasColumn(database, "experiments", "updated_by")) {
      database.exec("ALTER TABLE experiments ADD COLUMN updated_by INTEGER REFERENCES users(id);");
    }

    if (!tableHasColumn(database, "experiments", "updated_at")) {
      database.exec("ALTER TABLE experiments ADD COLUMN updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP;");
    }

    database.exec(
      `UPDATE experiments
       SET source_type_code = 'OTHER'
       WHERE source_type_code IS NULL OR TRIM(source_type_code) = ''`
    );

    database.exec(
      `UPDATE experiments
       SET updated_at = created_at
       WHERE updated_at IS NULL OR TRIM(updated_at) = ''`
    );

    database.exec("CREATE INDEX IF NOT EXISTS idx_experiments_source_type ON experiments(source_type_code);");
    database.exec("CREATE INDEX IF NOT EXISTS idx_experiments_template ON experiments(template_id);");
    database.exec(
      "CREATE INDEX IF NOT EXISTS idx_experiment_templates_source_type ON experiment_templates(source_type_code);"
    );
    database.exec(`
      CREATE TABLE IF NOT EXISTS api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    database.exec("CREATE INDEX IF NOT EXISTS idx_api_tokens_token_hash ON api_tokens(token_hash);");
    database.exec("CREATE INDEX IF NOT EXISTS idx_api_tokens_user_active ON api_tokens(user_id, revoked_at);");
    database.exec(`
      CREATE TABLE IF NOT EXISTS source_acl_exclusions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(source_id, user_id)
      );
    `);
    database.exec(
      "CREATE INDEX IF NOT EXISTS idx_source_acl_exclusions_source_user ON source_acl_exclusions(source_id, user_id);"
    );
    database.exec(`
      CREATE TABLE IF NOT EXISTS source_access_config (
        source_id INTEGER PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
        member_acl_strict INTEGER NOT NULL DEFAULT 0 CHECK (member_acl_strict IN (0, 1)),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    database.exec(`
      CREATE TABLE IF NOT EXISTS source_role_acl (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('MANAGER', 'SCIENTIST', 'TECHNICIAN')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(source_id, role)
      );
    `);
    database.exec("CREATE INDEX IF NOT EXISTS idx_source_role_acl_source_role ON source_role_acl(source_id, role);");
    database.exec(`
      CREATE TABLE IF NOT EXISTS mosquito_species (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        created_by INTEGER REFERENCES users(id),
        updated_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    database.exec(`
      CREATE TABLE IF NOT EXISTS mosquito_subspecies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        species_id INTEGER NOT NULL REFERENCES mosquito_species(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id),
        updated_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(species_id, name)
      );
    `);
    database.exec("CREATE INDEX IF NOT EXISTS idx_mosquito_subspecies_species ON mosquito_subspecies(species_id);");
    if (!tableHasColumn(database, "sources", "waypoint_id")) {
      database.exec("ALTER TABLE sources ADD COLUMN waypoint_id INTEGER REFERENCES waypoints(id) ON DELETE SET NULL;");
    }
    database.exec("CREATE INDEX IF NOT EXISTS idx_sources_waypoint ON sources(waypoint_id);");
    if (!tableHasColumn(database, "teams", "color_key")) {
      database.exec("ALTER TABLE teams ADD COLUMN color_key INTEGER CHECK (color_key BETWEEN 1 AND 10);");
    }
    database.exec(
      `DELETE FROM results
       WHERE id NOT IN (
         SELECT MAX(id)
         FROM results
         GROUP BY subsample_experiment_id, metric_name
       );`
    );
    database.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_results_assignment_metric_unique ON results(subsample_experiment_id, metric_name);"
    );

    // Legacy cleanup: remove deprecated trap-id keys from mosquito public payloads.
    const legacyTrapRows = database
      .prepare(
        `SELECT source_id, payload
         FROM source_public_data
         WHERE LOWER(payload) LIKE '%"trap_id"%'
            OR LOWER(payload) LIKE '%"trap id"%'
            OR LOWER(payload) LIKE '%"trapid"%'`
      )
      .all();
    const updatePublicPayload = database.prepare(
      "UPDATE source_public_data SET payload = ?, updated_at = CURRENT_TIMESTAMP WHERE source_id = ?"
    );
    for (const row of legacyTrapRows) {
      let parsed;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }

      let changed = false;
      for (const key of Object.keys(parsed)) {
        if (/^trap[\s_]?id$/i.test(String(key))) {
          delete parsed[key];
          changed = true;
        }
      }

      if (changed) {
        updatePublicPayload.run(JSON.stringify(parsed), row.source_id);
      }
    }

    seedMosquitoTaxonomy(database);
    migrateLegacyMosquitoSpecies(database);

    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function seedDefaultSourceTypes(database) {
  database.exec("BEGIN");
  try {
    const animal = database.prepare("SELECT id FROM source_types WHERE code = 'ANIMAL'").get();
    const mosq = database.prepare("SELECT id FROM source_types WHERE code = 'MOSQ'").get();

    if (animal && mosq) {
      database
        .prepare("UPDATE sources SET source_type_id = ? WHERE source_type_id = ?")
        .run(mosq.id, animal.id);
      database.prepare("DELETE FROM source_types WHERE id = ?").run(animal.id);
    } else if (animal && !mosq) {
      database
        .prepare(
          `UPDATE source_types
           SET code = 'MOSQ',
               name = 'Mosquitoes',
               description = 'Mosquito source for vector surveillance and entomology studies.',
               is_sensitive = 0
           WHERE id = ?`
        )
        .run(animal.id);
    }

  const defaults = [
    ["PATIENT", "Patient", "Human patient source. Sensitive by default.", 1],
      ["MOSQ", "Mosquitoes", "Mosquito source for vector surveillance and entomology studies.", 0],
      ["MICRO", "Microorganisms", "Bacterial, fungal, viral, and parasitic microorganism sources.", 0],
    ["ENV", "Environmental", "Environmental source (water, soil, air, surfaces).", 0],
    ["OTHER", "Other", "Other source category for non-standard samples.", 0],
  ];

  const stmt = database.prepare(
      `INSERT INTO source_types (code, name, description, is_sensitive)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         is_sensitive = excluded.is_sensitive`
  );

  for (const row of defaults) {
    stmt.run(...row);
  }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function seedMosquitoTaxonomy(database) {
  const admin = database.prepare("SELECT id FROM users WHERE username = 'admin'").get();
  const actorUserId = admin?.id || null;
  const speciesStmt = database.prepare(
    `INSERT INTO mosquito_species (name, created_by, updated_by, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(name) DO UPDATE SET
       updated_by = excluded.updated_by,
       updated_at = CURRENT_TIMESTAMP`
  );
  const findSpeciesStmt = database.prepare("SELECT id FROM mosquito_species WHERE name = ?");
  const subspeciesStmt = database.prepare(
    `INSERT INTO mosquito_subspecies (species_id, name, created_by, updated_by, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(species_id, name) DO UPDATE SET
       updated_by = excluded.updated_by,
       updated_at = CURRENT_TIMESTAMP`
  );

  const defaults = [
    { species: "Aedes", subspecies: ["aegypti", "albopictus"] },
    { species: "Anopheles", subspecies: ["gambiae", "funestus"] },
    { species: "Culex", subspecies: ["quinquefasciatus", "pipiens"] },
  ];

  for (const entry of defaults) {
    speciesStmt.run(entry.species, actorUserId, actorUserId);
    const species = findSpeciesStmt.get(entry.species);
    if (!species) {
      continue;
    }
    for (const subspecies of entry.subspecies) {
      subspeciesStmt.run(species.id, subspecies, actorUserId, actorUserId);
    }
  }
}

function migrateLegacyMosquitoSpecies(database) {
  const rows = database
    .prepare(
      `SELECT spd.source_id, spd.payload
       FROM source_public_data spd
       JOIN sources s ON s.id = spd.source_id
       JOIN source_types st ON st.id = s.source_type_id
       WHERE st.code = 'MOSQ'`
    )
    .all();
  const updateStmt = database.prepare(
    "UPDATE source_public_data SET payload = ?, updated_at = CURRENT_TIMESTAMP WHERE source_id = ?"
  );

  for (const row of rows) {
    let parsed;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const rawSpecies = String(parsed.species || "").trim();
    const rawSubspecies = String(parsed.subspecies || "").trim();
    if (!rawSpecies || rawSubspecies) {
      continue;
    }
    const tokens = rawSpecies.split(/\s+/).filter(Boolean);
    if (tokens.length < 2) {
      continue;
    }

    parsed.species = tokens[0];
    parsed.subspecies = tokens.slice(1).join(" ");
    updateStmt.run(JSON.stringify(parsed), row.source_id);
  }
}

function seedDefaultAdmin(database) {
  const existing = database.prepare("SELECT id FROM users WHERE username = ?").get("admin");
  if (existing) {
    return;
  }

  const passwordHash = hashPassword("admin");
  database
    .prepare(
      `INSERT INTO users (username, full_name, email, password_hash, role, status, approved_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'ACTIVE', CURRENT_TIMESTAMP)`
    )
    .run("admin", "System Administrator", "admin@local.lims", passwordHash);
}

function seedExampleData(database) {
  const admin = database.prepare("SELECT id FROM users WHERE username = 'admin'").get();
  if (!admin) {
    return;
  }

  database.exec("BEGIN");
  try {
    database
      .prepare(
        `INSERT OR IGNORE INTO teams (name, description, created_by)
         VALUES ('Vector Surveillance Team', 'Default seeded team for examples', ?)`
      )
      .run(admin.id);

    const team = database
      .prepare("SELECT id FROM teams WHERE name = 'Vector Surveillance Team'")
      .get();

    database
      .prepare(
        `INSERT OR IGNORE INTO team_memberships (user_id, team_id, membership_role)
         VALUES (?, ?, 'LEAD')`
      )
      .run(admin.id, team.id);

    const examples = [
      {
        sourceTypeCode: "PATIENT",
        confidentialId: "SRC-PAT-001",
        title: "Suspected dengue patient A",
        description: "Initial intake sample source for patient pathway.",
        publicData: {
          patient_code: "PT-2026-001",
          sex: "Female",
          age_years: 29,
          ward: "Infectious Diseases",
          collection_date: "2026-02-20",
          symptom_onset_date: "2026-02-17",
        },
        sensitiveData: {
          full_name: "Jane Doe",
          date_of_birth: "1996-07-13",
          phone: "+1-555-0128",
          address: "Confidential",
        },
        sample: {
          code: "SMP-PAT-001",
          status: "RECEIVED",
          location: "Cold Room A / Rack 1",
        },
      },
      {
        sourceTypeCode: "MOSQ",
        confidentialId: "SRC-MOSQ-001",
        title: "Trap cluster north zone",
        description: "Mosquito pool from ovitrap stations.",
        publicData: {
          species: "Aedes",
          subspecies: "aegypti",
          life_stage: "Adult",
          pool_size: 25,
          collection_date: "2026-02-18",
        },
        sensitiveData: null,
        sample: {
          code: "SMP-MOSQ-001",
          status: "IN_PROGRESS",
          location: "Entomology Bench / Basket 2",
        },
      },
      {
        sourceTypeCode: "MICRO",
        confidentialId: "SRC-MICRO-001",
        title: "Reference bacterial isolate",
        description: "Microorganism isolate sent for molecular typing.",
        publicData: {
          organism_group: "Bacteria",
          organism_name: "Escherichia coli",
          strain_or_isolate: "EC-CTMA-77",
          matrix: "Clinical swab",
          biosafety_level: "BSL-2",
          collection_date: "2026-02-16",
        },
        sensitiveData: {
          shipment_reference: "SHIP-9931",
          submitter_notes: "Handle under BSL-2 containment",
        },
        sample: {
          code: "SMP-MICRO-001",
          status: "RECEIVED",
          location: "Micro Lab / Incubator Shelf B",
        },
      },
      {
        sourceTypeCode: "ENV",
        confidentialId: "SRC-ENV-001",
        title: "Canal water checkpoint C3",
        description: "Weekly environmental surveillance sample source.",
        publicData: {
          matrix_type: "Water",
          site_code: "C3",
          collection_site: "Canal checkpoint C3",
          collection_date: "2026-02-15",
          temperature_c: 24.2,
          ph: 7.1,
        },
        sensitiveData: null,
        sample: {
          code: "SMP-ENV-001",
          status: "COMPLETE",
          location: "Env Storage / Shelf 4",
        },
      },
    ];

    for (const example of examples) {
      const sourceType = database
        .prepare("SELECT id FROM source_types WHERE code = ?")
        .get(example.sourceTypeCode);
      if (!sourceType) {
        continue;
      }

      database
        .prepare(
          `INSERT OR IGNORE INTO sources (confidential_id, source_type_id, title, description, created_by)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(
          example.confidentialId,
          sourceType.id,
          example.title,
          example.description,
          admin.id
        );

      const source = database
        .prepare("SELECT id FROM sources WHERE confidential_id = ?")
        .get(example.confidentialId);
      if (!source) {
        continue;
      }

      database
        .prepare(
          `INSERT INTO source_public_data (source_id, payload, updated_at)
           VALUES (?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = CURRENT_TIMESTAMP`
        )
        .run(source.id, JSON.stringify(example.publicData));

      if (example.sensitiveData) {
        database
          .prepare(
            `INSERT INTO source_sensitive_data (source_id, payload, updated_at)
             VALUES (?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = CURRENT_TIMESTAMP`
          )
          .run(source.id, JSON.stringify(example.sensitiveData));
      }

      database
        .prepare(
          `INSERT OR IGNORE INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
           VALUES (?, 'USER', ?, 1)`
        )
        .run(source.id, admin.id);

      database
        .prepare(
          `INSERT OR IGNORE INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
           VALUES (?, 'TEAM', ?, 0)`
        )
        .run(source.id, team.id);

      database
        .prepare(
          `INSERT OR IGNORE INTO subsamples (source_id, code, team_id, status, location, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          source.id,
          example.sample.code,
          team.id,
          example.sample.status,
          example.sample.location,
          admin.id
        );
    }

    const waypointExamples = [
      {
        sourceTypeCode: "MOSQ",
        name: "North Trap Gate",
        description: "Primary mosquito trap near north checkpoint.",
        latitude: 6.5324,
        longitude: 3.3762,
        status: "ACTIVE",
      },
      {
        sourceTypeCode: "MOSQ",
        name: "Canal Edge Station",
        description: "Secondary trap close to canal zone.",
        latitude: 6.5189,
        longitude: 3.4011,
        status: "ACTIVE",
      },
    ];

    for (const waypoint of waypointExamples) {
      const exists = database
        .prepare(
          `SELECT id
           FROM waypoints
           WHERE team_id = ? AND source_type_code = ? AND name = ?`
        )
        .get(team.id, waypoint.sourceTypeCode, waypoint.name);

      if (exists) {
        continue;
      }

      database
        .prepare(
          `INSERT INTO waypoints (
             source_type_code, team_id, name, description,
             latitude, longitude, status, created_by, updated_by
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          waypoint.sourceTypeCode,
          team.id,
          waypoint.name,
          waypoint.description,
          waypoint.latitude,
          waypoint.longitude,
          waypoint.status,
          admin.id,
          admin.id
        );
    }

    const primaryMosqWaypoint = database
      .prepare("SELECT id FROM waypoints WHERE source_type_code = 'MOSQ' ORDER BY id ASC LIMIT 1")
      .get();
    if (primaryMosqWaypoint) {
      database
        .prepare(
          `UPDATE sources
           SET waypoint_id = ?
           WHERE confidential_id = 'SRC-MOSQ-001'`
        )
        .run(primaryMosqWaypoint.id);
    }

    const templateExamples = [
      {
        sourceTypeCode: "PATIENT",
        name: "Patient PCR Panel",
        description: "Basic molecular panel for patient-derived samples.",
        definition: {
          metrics: [
            { name: "Ct Value", type: "NUMBER", unit: "Ct" },
            { name: "Interpretation", type: "TEXT", unit: "" },
          ],
        },
      },
      {
        sourceTypeCode: "MOSQ",
        name: "Mosquito Pool Screening",
        description: "Rapid screening template for mosquito pools.",
        definition: {
          metrics: [
            { name: "Pool Count", type: "NUMBER", unit: "count" },
            { name: "Positive", type: "BOOLEAN", unit: "" },
            { name: "Notes", type: "TEXT", unit: "" },
          ],
        },
      },
      {
        sourceTypeCode: "ENV",
        name: "Environmental Water Chemistry",
        description: "Core water chemistry metrics for environmental surveillance.",
        definition: {
          metrics: [
            { name: "pH", type: "NUMBER", unit: "pH" },
            { name: "Temperature", type: "NUMBER", unit: "C" },
            { name: "Comment", type: "TEXT", unit: "" },
          ],
        },
      },
    ];

    const templateStmt = database.prepare(
      `INSERT INTO experiment_templates (
         source_type_code, name, description, definition, created_by, updated_by, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(source_type_code, name)
       DO UPDATE SET description = excluded.description, definition = excluded.definition,
                     updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`
    );

    for (const template of templateExamples) {
      templateStmt.run(
        template.sourceTypeCode,
        template.name,
        template.description,
        JSON.stringify(template.definition),
        admin.id,
        admin.id
      );
    }

    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function getOne(sql, ...params) {
  return db.prepare(sql).get(...params);
}

export function getAll(sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function exec(sql, ...params) {
  return db.prepare(sql).run(...params);
}

export function withTransaction(work) {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function logAudit(actorUserId, action, entityType, entityId, details = null) {
  exec(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details)
     VALUES (?, ?, ?, ?, ?)`,
    actorUserId,
    action,
    entityType,
    String(entityId),
    details ? JSON.stringify(details) : null
  );
}
