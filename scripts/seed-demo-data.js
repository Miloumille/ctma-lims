import { hashPassword } from "../src/auth.js";
import { db, exec, getAll, getOne, withTransaction } from "../src/db.js";

const DEMO_TEAM_NAME = "Demo Team";
const DEMO_USERS = [
  {
    username: "demo_manager",
    fullName: "Demo Manager",
    email: "demo.manager@local.lims",
    role: "MANAGER",
    teamRole: "LEAD",
  },
  {
    username: "demo_scientist",
    fullName: "Demo Scientist",
    email: "demo.scientist@local.lims",
    role: "SCIENTIST",
    teamRole: "LEAD",
  },
  {
    username: "demo_technician",
    fullName: "Demo Technician",
    email: "demo.technician@local.lims",
    role: "TECHNICIAN",
    teamRole: "MEMBER",
  },
];

const DEMO_TEMPLATE_DEFINITIONS = [
  {
    sourceTypeCode: "PATIENT",
    name: "Demo Patient PCR Review",
    description: "PCR review workflow for demo patient-derived samples.",
    metrics: [
      { name: "Ct Value", type: "NUMBER", unit: "Ct" },
      { name: "Interpretation", type: "TEXT", unit: "" },
    ],
  },
  {
    sourceTypeCode: "MOSQ",
    name: "Demo Mosquito Surveillance Panel",
    description: "Arbovirus screening workflow for demo mosquito pools.",
    metrics: [
      { name: "Pool Count", type: "NUMBER", unit: "count" },
      { name: "Positive", type: "BOOLEAN", unit: "" },
      { name: "Notes", type: "TEXT", unit: "" },
    ],
  },
  {
    sourceTypeCode: "MICRO",
    name: "Demo Micro Confirmation",
    description: "Identification and resistance confirmation workflow.",
    metrics: [
      { name: "Identification", type: "TEXT", unit: "" },
      { name: "Load", type: "NUMBER", unit: "CFU/mL" },
      { name: "Resistant", type: "BOOLEAN", unit: "" },
    ],
  },
  {
    sourceTypeCode: "ENV",
    name: "Demo Environmental Chemistry",
    description: "Environmental chemistry review workflow.",
    metrics: [
      { name: "pH", type: "NUMBER", unit: "pH" },
      { name: "Temperature", type: "NUMBER", unit: "C" },
      { name: "Comment", type: "TEXT", unit: "" },
    ],
  },
  {
    sourceTypeCode: "OTHER",
    name: "Demo Control Material Check",
    description: "Quality control review for demo other-type sources.",
    metrics: [
      { name: "Condition", type: "TEXT", unit: "" },
      { name: "Pass", type: "BOOLEAN", unit: "" },
      { name: "Notes", type: "TEXT", unit: "" },
    ],
  },
];

const DEMO_WAYPOINTS = [
  {
    name: "Demo Canal Inlet",
    description: "Mosquito capture waypoint near canal inlet.",
    latitude: 50.8424,
    longitude: 4.3611,
    status: "ACTIVE",
  },
  {
    name: "Demo Schoolyard Trap",
    description: "Routine trap point near school perimeter.",
    latitude: 50.8468,
    longitude: 4.3722,
    status: "ACTIVE",
  },
  {
    name: "Demo Market Drain",
    description: "Waypoint near market drainage network.",
    latitude: 50.8391,
    longitude: 4.3557,
    status: "ACTIVE",
  },
];

const DEMO_SOURCE_DEFINITIONS = [
  {
    confidentialId: "SRC-DEMO-PAT-001",
    sourceTypeCode: "PATIENT",
    title: "Demo febrile patient alpha",
    description: "Patient intake for arbovirus review.",
    publicData: {
      patient_code: "PT-DEMO-001",
      sex: "Female",
      age_years: 34,
      ward: "Tropical Medicine",
      collection_date: "2026-03-01",
      symptom_onset_date: "2026-02-27",
    },
    sensitiveData: {
      full_name: "Patient Alpha",
      date_of_birth: "1991-08-13",
      phone: "+32-555-0101",
      address: "Protected record",
    },
    samples: [
      { code: "SMP-DEMO-PAT-001", status: "RECEIVED", location: "Clinical Fridge / Rack A1" },
    ],
    experiment: {
      name: "Demo Patient PCR Batch A",
      protocol: "RNA extraction and arbovirus PCR triage",
      templateName: "Demo Patient PCR Review",
      assignmentStatus: "RUNNING",
      results: {
        "Ct Value": 27.8,
        Interpretation: "Positive dengue signal",
      },
    },
  },
  {
    confidentialId: "SRC-DEMO-PAT-002",
    sourceTypeCode: "PATIENT",
    title: "Demo patient follow-up beta",
    description: "Follow-up collection for comparative review.",
    publicData: {
      patient_code: "PT-DEMO-002",
      sex: "Male",
      age_years: 42,
      ward: "Emergency Intake",
      collection_date: "2026-03-02",
      symptom_onset_date: "2026-02-28",
    },
    sensitiveData: {
      full_name: "Patient Beta",
      date_of_birth: "1983-04-22",
      phone: "+32-555-0102",
      address: "Protected record",
    },
    samples: [
      { code: "SMP-DEMO-PAT-002", status: "IN_PROGRESS", location: "Clinical Fridge / Rack A2" },
    ],
  },
  {
    confidentialId: "SRC-DEMO-MOSQ-001",
    sourceTypeCode: "MOSQ",
    title: "Demo ovitrap sector A",
    description: "Adult mosquito pool collected from sector A.",
    publicData: {
      species: "Aedes",
      subspecies: "aegypti",
      life_stage: "Adult",
      male_count: 7,
      female_count: 11,
      total_ind: 18,
      identification_method: "Morphology",
      collection_date: "2026-03-01",
    },
    waypointName: "Demo Canal Inlet",
    samples: [
      { code: "SMP-DEMO-MOSQ-001", status: "IN_PROGRESS", location: "Entomology Bench / Tray 1" },
    ],
    experiment: {
      name: "Demo Mosquito Screen Week 10",
      protocol: "Pool homogenization and multiplex screen",
      templateName: "Demo Mosquito Surveillance Panel",
      assignmentStatus: "RUNNING",
      results: {
        "Pool Count": 18,
        Positive: false,
        Notes: "No arbovirus target detected in first pass",
      },
    },
  },
  {
    confidentialId: "SRC-DEMO-MOSQ-002",
    sourceTypeCode: "MOSQ",
    title: "Demo canal edge gravid trap",
    description: "Female mosquito pool from canal edge trap.",
    publicData: {
      species: "Culex",
      subspecies: "pipiens",
      life_stage: "Adult",
      male_count: 9,
      female_count: 23,
      total_ind: 32,
      identification_method: "PCR",
      collection_date: "2026-03-02",
    },
    waypointName: "Demo Market Drain",
    samples: [
      { code: "SMP-DEMO-MOSQ-002", status: "RECEIVED", location: "Entomology Bench / Tray 2" },
    ],
  },
  {
    confidentialId: "SRC-DEMO-MOSQ-003",
    sourceTypeCode: "MOSQ",
    title: "Demo schoolyard larval dip",
    description: "Larval collection from schoolyard standing water.",
    publicData: {
      species: "Anopheles",
      subspecies: "gambiae",
      life_stage: "Larva",
      male_count: 0,
      female_count: 12,
      total_ind: 12,
      identification_method: "Morphology",
      collection_date: "2026-03-02",
    },
    waypointName: "Demo Schoolyard Trap",
    samples: [
      { code: "SMP-DEMO-MOSQ-003", status: "RECEIVED", location: "Entomology Bench / Tray 3" },
    ],
  },
  {
    confidentialId: "SRC-DEMO-MICRO-001",
    sourceTypeCode: "MICRO",
    title: "Demo ICU isolate review",
    description: "Klebsiella isolate awaiting confirmation.",
    publicData: {
      organism_group: "Bacteria",
      organism_name: "Klebsiella pneumoniae",
      strain_or_isolate: "KP-DEMO-01",
      matrix: "Blood culture",
      biosafety_level: "BSL-2",
      collection_date: "2026-03-01",
    },
    sensitiveData: {
      shipment_reference: "SHIP-DEMO-101",
      submitter_notes: "Escalate if resistant phenotype confirmed",
    },
    samples: [
      { code: "SMP-DEMO-MICRO-001", status: "IN_PROGRESS", location: "Micro Lab / Shelf B1" },
    ],
    experiment: {
      name: "Demo Micro Confirmation Run A",
      protocol: "Biochemical panel and resistance triage",
      templateName: "Demo Micro Confirmation",
      assignmentStatus: "RUNNING",
      results: {
        Identification: "Klebsiella pneumoniae",
        Load: 540000,
        Resistant: true,
      },
    },
  },
  {
    confidentialId: "SRC-DEMO-MICRO-002",
    sourceTypeCode: "MICRO",
    title: "Demo fungal culture south wing",
    description: "Culture plate for fungal review.",
    publicData: {
      organism_group: "Fungi",
      organism_name: "Aspergillus fumigatus",
      strain_or_isolate: "AF-DEMO-02",
      matrix: "Air sampler plate",
      biosafety_level: "BSL-2",
      collection_date: "2026-02-28",
    },
    sensitiveData: {
      shipment_reference: "SHIP-DEMO-102",
      submitter_notes: "Environmental follow-up requested",
    },
    samples: [
      { code: "SMP-DEMO-MICRO-002", status: "RECEIVED", location: "Micro Lab / Shelf B2" },
    ],
  },
  {
    confidentialId: "SRC-DEMO-ENV-001",
    sourceTypeCode: "ENV",
    title: "Demo cooling tower swab east",
    description: "Surface environmental surveillance swab.",
    publicData: {
      matrix_type: "Surface",
      site_code: "ENV-DEMO-E1",
      collection_site: "Cooling tower east access panel",
      collection_date: "2026-03-01",
      temperature_c: 19.4,
      ph: 6.8,
    },
    samples: [
      { code: "SMP-DEMO-ENV-001", status: "COMPLETE", location: "Env Store / Shelf 1" },
    ],
    experiment: {
      name: "Demo Environmental Chemistry Batch A",
      protocol: "Basic chemistry and review notes",
      templateName: "Demo Environmental Chemistry",
      assignmentStatus: "COMPLETED",
      results: {
        pH: 6.8,
        Temperature: 19.4,
        Comment: "Surface panel within expected range",
      },
    },
  },
  {
    confidentialId: "SRC-DEMO-ENV-002",
    sourceTypeCode: "ENV",
    title: "Demo wastewater inlet composite",
    description: "Composite environmental monitoring sample.",
    publicData: {
      matrix_type: "Water",
      site_code: "ENV-DEMO-W2",
      collection_site: "Wastewater inlet composite sampler",
      collection_date: "2026-03-02",
      temperature_c: 14.1,
      ph: 7.4,
    },
    samples: [
      { code: "SMP-DEMO-ENV-002", status: "RECEIVED", location: "Env Store / Shelf 2" },
    ],
  },
  {
    confidentialId: "SRC-DEMO-OTH-001",
    sourceTypeCode: "OTHER",
    title: "Demo reagent stability control",
    description: "Control material for stability follow-up.",
    publicData: {
      category: "Control material",
      origin: "Internal QC stock",
      collection_date: "2026-03-01",
      extra_reference: "LOT-23B",
    },
    sensitiveData: {
      notes: "Tracked under internal quality system",
    },
    samples: [
      { code: "SMP-DEMO-OTH-001", status: "IN_PROGRESS", location: "QC Cabinet / Box 3" },
    ],
    experiment: {
      name: "Demo QC Material Review",
      protocol: "Visual inspection and pass/fail check",
      templateName: "Demo Control Material Check",
      assignmentStatus: "RUNNING",
      results: {
        Condition: "Stable",
        Pass: true,
        Notes: "No drift detected",
      },
    },
  },
];

function ensureUser(user) {
  let existing = getOne("SELECT id, username FROM users WHERE username = ?", user.username);
  if (!existing) {
    exec(
      `INSERT INTO users (username, full_name, email, password_hash, role, status, approved_at)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE', CURRENT_TIMESTAMP)`,
      user.username,
      user.fullName,
      user.email,
      hashPassword("demo12345"),
      user.role
    );
    existing = getOne("SELECT id, username FROM users WHERE username = ?", user.username);
  }
  return existing;
}

function ensureTeam(name, description, createdBy) {
  let team = getOne("SELECT id, name FROM teams WHERE name = ?", name);
  if (!team) {
    exec("INSERT INTO teams (name, description, created_by) VALUES (?, ?, ?)", name, description, createdBy);
    team = getOne("SELECT id, name FROM teams WHERE name = ?", name);
  }
  return team;
}

function ensureMembership(userId, teamId, membershipRole) {
  exec(
    `INSERT OR IGNORE INTO team_memberships (user_id, team_id, membership_role)
     VALUES (?, ?, ?)`,
    userId,
    teamId,
    membershipRole
  );
}

function getSourceTypeId(code) {
  const row = getOne("SELECT id FROM source_types WHERE code = ?", code);
  if (!row) {
    throw new Error(`Missing source type ${code}`);
  }
  return row.id;
}

function ensureTemplate(template, actorUserId) {
  exec(
    `INSERT INTO experiment_templates (
       source_type_code, name, description, definition, created_by, updated_by, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(source_type_code, name)
     DO UPDATE SET description = excluded.description,
                   definition = excluded.definition,
                   updated_by = excluded.updated_by,
                   updated_at = CURRENT_TIMESTAMP`,
    template.sourceTypeCode,
    template.name,
    template.description,
    JSON.stringify({ metrics: template.metrics }),
    actorUserId,
    actorUserId
  );
  return getOne(
    "SELECT id, source_type_code, name, definition FROM experiment_templates WHERE source_type_code = ? AND name = ?",
    template.sourceTypeCode,
    template.name
  );
}

function ensureWaypoint(teamId, actorUserId, waypoint) {
  let row = getOne(
    `SELECT id, name FROM waypoints WHERE team_id = ? AND source_type_code = 'MOSQ' AND name = ?`,
    teamId,
    waypoint.name
  );
  if (!row) {
    exec(
      `INSERT INTO waypoints (
         source_type_code, team_id, name, description, latitude, longitude, status, created_by, updated_by
       ) VALUES ('MOSQ', ?, ?, ?, ?, ?, ?, ?, ?)`,
      teamId,
      waypoint.name,
      waypoint.description,
      waypoint.latitude,
      waypoint.longitude,
      waypoint.status,
      actorUserId,
      actorUserId
    );
    row = getOne(
      `SELECT id, name FROM waypoints WHERE team_id = ? AND source_type_code = 'MOSQ' AND name = ?`,
      teamId,
      waypoint.name
    );
  } else {
    exec(
      `UPDATE waypoints
       SET description = ?, latitude = ?, longitude = ?, status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      waypoint.description,
      waypoint.latitude,
      waypoint.longitude,
      waypoint.status,
      actorUserId,
      row.id
    );
  }
  return row;
}

function ensureSource(definition, context) {
  const sourceTypeId = getSourceTypeId(definition.sourceTypeCode);
  const waypointId = definition.waypointName ? context.waypointIdByName.get(definition.waypointName) || null : null;

  exec(
    `INSERT OR IGNORE INTO sources (confidential_id, source_type_id, waypoint_id, title, description, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    definition.confidentialId,
    sourceTypeId,
    waypointId,
    definition.title,
    definition.description,
    context.actorUserId
  );

  const source = getOne("SELECT id, confidential_id FROM sources WHERE confidential_id = ?", definition.confidentialId);
  exec(
    `UPDATE sources
     SET source_type_id = ?, waypoint_id = ?, title = ?, description = ?
     WHERE id = ?`,
    sourceTypeId,
    waypointId,
    definition.title,
    definition.description,
    source.id
  );

  exec(
    `INSERT INTO source_public_data (source_id, payload, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = CURRENT_TIMESTAMP`,
    source.id,
    JSON.stringify(definition.publicData)
  );

  if (definition.sensitiveData) {
    exec(
      `INSERT INTO source_sensitive_data (source_id, payload, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(source_id) DO UPDATE SET payload = excluded.payload, updated_at = CURRENT_TIMESTAMP`,
      source.id,
      JSON.stringify(definition.sensitiveData)
    );
  } else {
    exec("DELETE FROM source_sensitive_data WHERE source_id = ?", source.id);
  }

  exec("DELETE FROM source_acl WHERE source_id = ?", source.id);
  exec(
    `INSERT OR IGNORE INTO source_acl (source_id, subject_type, subject_id, can_view_sensitive)
     VALUES (?, 'TEAM', ?, 0)`,
    source.id,
    context.teamId
  );

  exec("DELETE FROM source_user_access WHERE source_id = ?", source.id);
  for (const member of context.teamMembers) {
    const canViewSensitive = member.membership_role === "LEAD" ? 1 : 0;
    exec(
      `INSERT INTO source_user_access (source_id, user_id, can_view_sensitive, updated_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(source_id, user_id) DO UPDATE SET
         can_view_sensitive = excluded.can_view_sensitive,
         updated_at = CURRENT_TIMESTAMP`,
      source.id,
      member.user_id,
      canViewSensitive
    );
  }

  exec(
    `INSERT INTO source_access_config (source_id, member_acl_strict, updated_at)
     VALUES (?, 1, CURRENT_TIMESTAMP)
     ON CONFLICT(source_id) DO UPDATE SET member_acl_strict = 1, updated_at = CURRENT_TIMESTAMP`,
    source.id
  );

  const samples = [];
  for (const sampleDef of definition.samples || []) {
    exec(
      `INSERT OR IGNORE INTO subsamples (source_id, code, team_id, status, location, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      source.id,
      sampleDef.code,
      context.teamId,
      sampleDef.status,
      sampleDef.location,
      context.actorUserId
    );
    const sample = getOne("SELECT id, code FROM subsamples WHERE code = ?", sampleDef.code);
    exec(
      `UPDATE subsamples
       SET source_id = ?, team_id = ?, status = ?, location = ?
       WHERE id = ?`,
      source.id,
      context.teamId,
      sampleDef.status,
      sampleDef.location,
      sample.id
    );
    samples.push(sample);
  }

  return { source, samples };
}

function ensureExperimentForSource(definition, primarySample, context) {
  if (!definition.experiment || !primarySample) {
    return null;
  }

  const template = context.templateByName.get(definition.experiment.templateName);
  if (!template) {
    throw new Error(`Missing template ${definition.experiment.templateName}`);
  }

  let experiment = getOne(
    "SELECT id FROM experiments WHERE team_id = ? AND source_type_code = ? AND name = ?",
    context.teamId,
    definition.sourceTypeCode,
    definition.experiment.name
  );

  if (!experiment) {
    exec(
      `INSERT INTO experiments (
         source_type_code, team_id, template_id, name, protocol, status, created_by, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, CURRENT_TIMESTAMP)`,
      definition.sourceTypeCode,
      context.teamId,
      template.id,
      definition.experiment.name,
      definition.experiment.protocol || null,
      context.actorUserId,
      context.actorUserId
    );
    experiment = getOne(
      "SELECT id FROM experiments WHERE team_id = ? AND source_type_code = ? AND name = ?",
      context.teamId,
      definition.sourceTypeCode,
      definition.experiment.name
    );
  } else {
    exec(
      `UPDATE experiments
       SET template_id = ?, protocol = ?, status = 'ACTIVE', updated_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      template.id,
      definition.experiment.protocol || null,
      context.actorUserId,
      experiment.id
    );
  }

  exec(
    `INSERT INTO subsample_experiments (subsample_id, experiment_id, status, assigned_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(subsample_id, experiment_id) DO UPDATE SET status = excluded.status`,
    primarySample.id,
    experiment.id,
    definition.experiment.assignmentStatus || "PLANNED",
    context.actorUserId
  );

  const assignment = getOne(
    "SELECT id FROM subsample_experiments WHERE subsample_id = ? AND experiment_id = ?",
    primarySample.id,
    experiment.id
  );

  const metrics = JSON.parse(template.definition || "{}")?.metrics || [];
  for (const metric of metrics) {
    if (!(metric.name in definition.experiment.results)) {
      continue;
    }
    const value = definition.experiment.results[metric.name];
    const valueText = metric.type === "TEXT" ? String(value) : null;
    const valueNumber = metric.type === "NUMBER" ? Number(value) : null;
    const valueBoolean = metric.type === "BOOLEAN" ? (value ? 1 : 0) : null;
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
      assignment.id,
      metric.name,
      metric.type,
      valueText,
      Number.isFinite(valueNumber) ? valueNumber : null,
      valueBoolean,
      metric.unit || null,
      context.actorUserId
    );
  }

  return experiment;
}

function main() {
  const admin = getOne("SELECT id, username FROM users WHERE username = 'admin'");
  if (!admin) {
    throw new Error("Admin account is missing");
  }

  withTransaction(() => {
    const demoTeam = ensureTeam(DEMO_TEAM_NAME, "Shared demonstration team populated with reusable example records.", admin.id);

    const coreUsernames = [
      "admin",
      "lab",
      "emilevancauwenberghe",
      "mgr_96612300",
      "sci_96612300",
      "tech_96612300",
    ];

    for (const user of DEMO_USERS) {
      const created = ensureUser(user);
      ensureMembership(created.id, demoTeam.id, user.teamRole);
    }

    for (const username of coreUsernames) {
      const existing = getOne("SELECT id, role FROM users WHERE username = ? AND status = 'ACTIVE'", username);
      if (!existing) continue;
      const teamRole = existing.role === "TECHNICIAN" ? "MEMBER" : "LEAD";
      ensureMembership(existing.id, demoTeam.id, teamRole);
    }

    const teamMembers = getAll(
      `SELECT tm.user_id, tm.membership_role, u.username
       FROM team_memberships tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = ?
       ORDER BY CASE tm.membership_role WHEN 'LEAD' THEN 0 ELSE 1 END, u.username ASC`,
      demoTeam.id
    );

    const waypointIdByName = new Map();
    for (const waypoint of DEMO_WAYPOINTS) {
      const row = ensureWaypoint(demoTeam.id, admin.id, waypoint);
      waypointIdByName.set(waypoint.name, row.id);
    }

    const templateByName = new Map();
    for (const template of DEMO_TEMPLATE_DEFINITIONS) {
      const row = ensureTemplate(template, admin.id);
      templateByName.set(template.name, row);
    }

    const context = {
      actorUserId: admin.id,
      teamId: demoTeam.id,
      teamMembers,
      waypointIdByName,
      templateByName,
    };

    for (const definition of DEMO_SOURCE_DEFINITIONS) {
      const { samples } = ensureSource(definition, context);
      ensureExperimentForSource(definition, samples[0] || null, context);
    }
  });

  const summary = {
    users: getOne("SELECT COUNT(*) AS count FROM users").count,
    teams: getOne("SELECT COUNT(*) AS count FROM teams").count,
    sources: getOne("SELECT COUNT(*) AS count FROM sources").count,
    subsamples: getOne("SELECT COUNT(*) AS count FROM subsamples").count,
    experiments: getOne("SELECT COUNT(*) AS count FROM experiments").count,
    assignments: getOne("SELECT COUNT(*) AS count FROM subsample_experiments").count,
    results: getOne("SELECT COUNT(*) AS count FROM results").count,
    waypoints: getOne("SELECT COUNT(*) AS count FROM waypoints").count,
  };

  console.log("Demo data seeded successfully");
  console.log(JSON.stringify(summary, null, 2));
}

main();
