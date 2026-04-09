export function createMosquitoTaxonomyDomain(deps) {
  const {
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
  } = deps;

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

  function findIdentificationMethodByName(name) {
    return getOne(
      "SELECT * FROM mosquito_identification_methods WHERE LOWER(name) = LOWER(?)",
      name
    );
  }

  function getIdentificationMethodById(methodId) {
    return getOne(
      `SELECT id, name, created_at, updated_at
       FROM mosquito_identification_methods
       WHERE id = ?`,
      methodId
    );
  }

  function listIdentificationMethods() {
    return getAll(
      `SELECT id, name, created_at, updated_at
       FROM mosquito_identification_methods
       ORDER BY LOWER(name) ASC, id ASC`
    ).map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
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

  function countIdentificationMethodUsage(methodName) {
    const normalized = String(methodName || "").trim().toLowerCase();
    if (!normalized) {
      return 0;
    }
    return listMosquitoSourcePayloads().filter(
      (payload) => String(payload?.identification_method || "").trim().toLowerCase() === normalized
    ).length;
  }

  function validateMosquitoPublicData(publicData) {
    const speciesName = String(publicData?.species || "").trim();
    const subspeciesName = String(publicData?.subspecies || "").trim();
    const identificationMethodName = String(publicData?.identification_method || "").trim();
    const maleCount = Number(publicData?.male_count);
    const femaleCount = Number(publicData?.female_count);

    if (!speciesName) {
      throw new ApiError(400, "publicData.species is required for mosquito sources");
    }
    if (!identificationMethodName) {
      throw new ApiError(400, "publicData.identification_method is required for mosquito sources");
    }
    if (!Number.isFinite(maleCount) || maleCount < 0 || !Number.isInteger(maleCount)) {
      throw new ApiError(400, "publicData.male_count must be a non-negative integer for mosquito sources");
    }
    if (!Number.isFinite(femaleCount) || femaleCount < 0 || !Number.isInteger(femaleCount)) {
      throw new ApiError(400, "publicData.female_count must be a non-negative integer for mosquito sources");
    }

    const species = findMosquitoSpeciesByName(speciesName);
    if (!species) {
      throw new ApiError(400, `Unknown mosquito species: ${speciesName}`);
    }
    const identificationMethod = findIdentificationMethodByName(identificationMethodName);
    if (!identificationMethod) {
      throw new ApiError(400, `Unknown mosquito identification method: ${identificationMethodName}`);
    }

    const totalIndividuals = maleCount + femaleCount;

    if (!subspeciesName) {
      return {
        ...publicData,
        species: species.name,
        subspecies: "",
        male_count: maleCount,
        female_count: femaleCount,
        total_ind: totalIndividuals,
        identification_method: identificationMethod.name,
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
      male_count: maleCount,
      female_count: femaleCount,
      total_ind: totalIndividuals,
      identification_method: identificationMethod.name,
    };
  }

  function registerRoutes() {
    addRoute("GET", "/api/mosquito-taxonomy", { auth: true }, async () => {
      return {
        species: listMosquitoTaxonomy(),
        identificationMethods: listIdentificationMethods(),
      };
    });

    addRoute(
      "POST",
      "/api/mosquito-identification-methods",
      { auth: true, roles: SOURCE_MANAGER_ROLES },
      async (ctx) => {
        assertBodyField(ctx.body, "name");
        const name = normalizeMosquitoTaxonomyName(ctx.body.name, "identification method");
        const existing = findIdentificationMethodByName(name);
        if (existing) {
          throw new ApiError(409, `Identification method "${existing.name}" already exists`);
        }

        const result = exec(
          `INSERT INTO mosquito_identification_methods (name, created_by, updated_by, updated_at)
           VALUES (?, ?, ?, ?)`,
          name,
          ctx.user.id,
          ctx.user.id,
          nowIso()
        );
        const methodId = Number(result.lastInsertRowid);
        logAudit(ctx.user.id, "CREATE_MOSQUITO_IDENTIFICATION_METHOD", "MOSQUITO_IDENTIFICATION_METHOD", methodId, { name });
        return {
          method: getIdentificationMethodById(methodId),
          identificationMethods: listIdentificationMethods(),
        };
      }
    );

    addRoute(
      "PATCH",
      "/api/mosquito-identification-methods/:id",
      { auth: true, roles: SOURCE_MANAGER_ROLES },
      async (ctx) => {
        const methodId = parseId(ctx.params.id, "methodId");
        const existing = getIdentificationMethodById(methodId);
        if (!existing) {
          throw new ApiError(404, "Identification method not found");
        }

        assertBodyField(ctx.body, "name");
        const name = normalizeMosquitoTaxonomyName(ctx.body.name, "identification method");
        const duplicate = findIdentificationMethodByName(name);
        if (duplicate && Number(duplicate.id) !== methodId) {
          throw new ApiError(409, `Identification method "${duplicate.name}" already exists`);
        }

        exec(
          `UPDATE mosquito_identification_methods
           SET name = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`,
          name,
          ctx.user.id,
          nowIso(),
          methodId
        );

        rewriteMosquitoSourcePayloads((payload) => {
          if (
            String(payload?.identification_method || "").trim().toLowerCase() !==
            String(existing.name).trim().toLowerCase()
          ) {
            return payload;
          }
          return {
            ...payload,
            identification_method: name,
          };
        });

        logAudit(ctx.user.id, "UPDATE_MOSQUITO_IDENTIFICATION_METHOD", "MOSQUITO_IDENTIFICATION_METHOD", methodId, {
          previousName: existing.name,
          name,
        });
        return {
          method: getIdentificationMethodById(methodId),
          identificationMethods: listIdentificationMethods(),
        };
      }
    );

    addRoute(
      "DELETE",
      "/api/mosquito-identification-methods/:id",
      { auth: true, roles: SOURCE_MANAGER_ROLES },
      async (ctx) => {
        const methodId = parseId(ctx.params.id, "methodId");
        const existing = getIdentificationMethodById(methodId);
        if (!existing) {
          throw new ApiError(404, "Identification method not found");
        }

        const usageCount = countIdentificationMethodUsage(existing.name);
        if (usageCount > 0) {
          throw new ApiError(400, `Identification method "${existing.name}" is used by ${usageCount} mosquito source(s)`);
        }

        exec("DELETE FROM mosquito_identification_methods WHERE id = ?", methodId);
        logAudit(ctx.user.id, "DELETE_MOSQUITO_IDENTIFICATION_METHOD", "MOSQUITO_IDENTIFICATION_METHOD", methodId, {
          name: existing.name,
        });
        return {
          message: "Identification method deleted",
          identificationMethods: listIdentificationMethods(),
        };
      }
    );

    addRoute(
      "POST",
      "/api/mosquito-taxonomy/species",
      { auth: true, roles: SOURCE_MANAGER_ROLES },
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
      { auth: true, roles: SOURCE_MANAGER_ROLES },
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
      { auth: true, roles: SOURCE_MANAGER_ROLES },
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
      { auth: true, roles: SOURCE_MANAGER_ROLES },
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
      { auth: true, roles: SOURCE_MANAGER_ROLES },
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
      { auth: true, roles: SOURCE_MANAGER_ROLES },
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
  }

  return {
    registerRoutes,
    validateMosquitoPublicData,
  };
}
