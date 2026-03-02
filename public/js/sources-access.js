export function createSourceAccessController(deps) {
  const {
    state,
    els,
    api,
    showStatus,
    escapeHtml,
    renderTeamBadge,
    updateSourceModalSections,
  } = deps;

  function renderWaypointOptions(selectedWaypointId = null) {
    const options = [`<option value="">No waypoint</option>`];
    for (const waypoint of state.waypoints) {
      const selected = waypoint.id === selectedWaypointId ? "selected" : "";
      const teamLabel = waypoint.teamName ? ` (${waypoint.teamName})` : "";
      options.push(`<option value="${waypoint.id}" ${selected}>${escapeHtml(waypoint.name)}${escapeHtml(teamLabel)}</option>`);
    }
    els.waypointSelect.innerHTML = options.join("");
  }

  function selectedTeamIds() {
    return Array.from(els.teamGrantList.querySelectorAll("[data-team-enabled]"))
      .filter((input) => input.checked)
      .map((input) => Number(input.value))
      .filter((teamId) => Number.isInteger(teamId) && teamId > 0);
  }

  async function ensureTeamMembersLoaded(teamId) {
    if (!Number.isInteger(teamId) || teamId <= 0 || state.teamMembersByTeam.has(teamId) || state.loadingTeamMembers.has(teamId)) {
      return;
    }
    state.loadingTeamMembers.add(teamId);
    try {
      const payload = await api(`/api/teams/${teamId}`, { method: "GET" });
      state.teamMembersByTeam.set(teamId, Array.isArray(payload.team?.members) ? payload.team.members : []);
    } finally {
      state.loadingTeamMembers.delete(teamId);
    }
  }

  async function hydrateSelectedTeamMembers() {
    const teamIds = selectedTeamIds();
    await Promise.all(teamIds.map((teamId) => ensureTeamMembersLoaded(teamId)));
  }

  function collectAllowedUserGrants() {
    const seen = new Set();
    return Array.from(els.memberAccessList.querySelectorAll("[data-member-access]"))
      .filter((input) => input.checked && !input.disabled)
      .map((input) => Number(input.value))
      .filter((userId) => Number.isInteger(userId) && userId > 0 && !seen.has(userId) && seen.add(userId))
      .map((userId) => ({
        userId,
        canViewSensitive: false,
      }));
  }

  function syncExplicitUsersFromDom() {
    state.explicitUserGrantIds = new Set(
      collectAllowedUserGrants()
        .map((grant) => Number(grant.userId))
        .filter((userId) => Number.isInteger(userId) && userId > 0)
    );
  }

  function applyMemberBulkAction(action) {
    const checkboxes = Array.from(els.memberAccessList.querySelectorAll("[data-member-access]"));
    for (const checkbox of checkboxes) {
      if (checkbox.disabled) {
        continue;
      }
      if (action === "all") {
        checkbox.checked = true;
      } else if (action === "clear") {
        checkbox.checked = false;
      } else if (action === "leads") {
        checkbox.checked = String(checkbox.dataset.membershipRole || "").toUpperCase() === "LEAD";
      }
    }
    syncExplicitUsersFromDom();
  }

  function renderMemberAccess() {
    if (!state.canManageGrants) {
      els.memberAccessSection?.classList.add("hidden");
      return;
    }

    const teamIds = selectedTeamIds();
    els.memberAccessSection?.classList.toggle("hidden", !teamIds.length);
    if (!teamIds.length) {
      els.memberAccessList.innerHTML = `<p class="muted">Select one or more teams first, then choose exactly which accounts can access this source.</p>`;
      return;
    }

    const sectionsHtml = teamIds
      .map((teamId) => {
        const team = state.teams.find((item) => item.id === teamId);
        const members = state.teamMembersByTeam.get(teamId);
        if (!members) {
          return `
            <section class="member-access-team">
              <div class="member-access-team-head">
                ${renderTeamBadge(teamId, team?.name || `Team ${teamId}`)}
              </div>
              <p class="muted">Loading team members...</p>
            </section>
          `;
        }

        if (!members.length) {
          return `
            <section class="member-access-team">
              <div class="member-access-team-head">
                ${renderTeamBadge(teamId, team?.name || `Team ${teamId}`)}
              </div>
              <p class="muted">No members in this team.</p>
            </section>
          `;
        }

        const rows = members
          .map((member) => {
            const user = member.user || {};
            const userId = Number(member.userId);
            const forcedAccess = userId === state.currentSourceCreatorId;
            const checked = forcedAccess || state.explicitUserGrantIds.has(userId);
            return `
              <label class="member-access-row">
                <input
                  type="checkbox"
                  data-member-access
                  data-team-id="${teamId}"
                  data-membership-role="${escapeHtml(member.membershipRole)}"
                  value="${userId}"
                  ${checked ? "checked" : ""}
                  ${forcedAccess ? "disabled" : ""}
                />
                <span class="member-access-main">
                  <strong>${escapeHtml(user.fullName || user.username || `User #${userId}`)}</strong>
                  <span class="muted">@${escapeHtml(user.username || String(userId))}</span>
                </span>
                <span class="member-access-meta muted">${escapeHtml(member.membershipRole)} • ${escapeHtml(
                  user.role || "-"
                )}${forcedAccess ? " • creator" : ""}</span>
              </label>
            `;
          })
          .join("");

        return `
          <section class="member-access-team">
            <div class="member-access-team-head">
              ${renderTeamBadge(teamId, team?.name || `Team ${teamId}`)}
            </div>
            <div class="member-access-list">${rows}</div>
          </section>
        `;
      })
      .join("");

    els.memberAccessList.innerHTML = `
      <div class="member-access-toolbar">
        <button class="btn tiny ghost" type="button" data-member-bulk="leads">Select Leads</button>
        <button class="btn tiny ghost" type="button" data-member-bulk="all">Select All</button>
        <button class="btn tiny ghost" type="button" data-member-bulk="clear">Clear All</button>
      </div>
      ${sectionsHtml}
    `;

    for (const button of els.memberAccessList.querySelectorAll("[data-member-bulk]")) {
      button.addEventListener("click", () => {
        applyMemberBulkAction(button.dataset.memberBulk);
      });
    }

    for (const checkbox of els.memberAccessList.querySelectorAll("[data-member-access]")) {
      checkbox.addEventListener("change", () => {
        syncExplicitUsersFromDom();
      });
    }
  }

  function renderTeamGrants() {
    if (!state.teams.length) {
      els.teamGrantList.innerHTML = `<p class="muted">No teams available.</p>`;
      renderMemberAccess();
      return;
    }

    els.teamGrantList.innerHTML = state.teams
      .map(
        (team) => `
        <label class="grant-row">
          <input data-team-enabled type="checkbox" value="${team.id}" />
          <span>${renderTeamBadge(team.id, team.name)}</span>
        </label>
      `
      )
      .join("");

    for (const checkbox of els.teamGrantList.querySelectorAll("[data-team-enabled]")) {
      checkbox.addEventListener("change", async () => {
        if (checkbox.checked) {
          try {
            await ensureTeamMembersLoaded(Number(checkbox.value));
          } catch (error) {
            checkbox.checked = false;
            showStatus(error.message, true);
          }
        }
        syncExplicitUsersFromDom();
        renderMemberAccess();
        updateSourceModalSections();
      });
    }

    renderMemberAccess();
  }

  function resetTeamGrants() {
    for (const input of els.teamGrantList.querySelectorAll("[data-team-enabled]")) {
      input.checked = false;
    }
    renderMemberAccess();
  }

  function applyTeamGrants(grants) {
    resetTeamGrants();

    for (const grant of grants || []) {
      if (grant.subjectType !== "TEAM") {
        continue;
      }

      const enabled = els.teamGrantList.querySelector(`[data-team-enabled][value="${grant.subjectId}"]`);
      if (!enabled) {
        continue;
      }

      enabled.checked = true;
    }

    renderMemberAccess();
  }

  function collectTeamGrants() {
    return Array.from(els.teamGrantList.querySelectorAll("[data-team-enabled]"))
      .filter((input) => input.checked)
      .map((input) => ({
        teamId: Number(input.value),
        canViewSensitive: false,
      }));
  }

  return {
    renderWaypointOptions,
    selectedTeamIds,
    ensureTeamMembersLoaded,
    hydrateSelectedTeamMembers,
    renderMemberAccess,
    renderTeamGrants,
    resetTeamGrants,
    applyTeamGrants,
    collectTeamGrants,
    syncExplicitUsersFromDom,
    collectAllowedUserGrants,
    applyMemberBulkAction,
  };
}
