export function registerDashboardRoutes(deps) {
  const {
    addRoute,
    ROLES,
    getAll,
    parseId,
    parseCsvIntegers,
    normalizeSourceTypeCode,
    assertTeamAccess,
    listSamples,
    getSourceAccess,
  } = deps;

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
             LEFT JOIN source_user_access sua
               ON sua.source_id = s.id AND sua.user_id = ?
             WHERE s.created_by = ? OR sua.id IS NOT NULL
             ORDER BY s.created_at DESC`,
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
             LEFT JOIN source_user_access sua
               ON sua.source_id = s.id AND sua.user_id = ?
             WHERE tm.id IS NOT NULL OR sua.id IS NOT NULL OR s.created_by = ?
             ORDER BY r.recorded_at DESC, r.id DESC`,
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
}
