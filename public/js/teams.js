import { api } from "./api.js";
import { canCreateTeams, isAdmin } from "./permissions.js";
import { requireAuth, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { exportVisibleTableToCsv } from "./table-export.js";
import { TEAM_COLOR_PALETTE, getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const state = {
  user: null,
  teams: [],
  selectedTeamId: null,
  selectedTeam: null,
  memberSearchTimer: null,
  memberSearchQuery: "",
  memberDraftRole: "MEMBER",
  selectedMemberCandidate: null,
  memberCandidateMap: new Map(),
  createLeadSearchTimer: null,
  createLeadCandidates: [],
  createLeadCandidateMap: new Map(),
  createLeadMap: new Map(),
  teamsTableTools: null,
  membersTableTools: null,
};

const els = {
  teamsQuery: document.getElementById("teams-query"),
  teamsList: document.getElementById("teams-list"),
  exportTeamsBtn: document.getElementById("export-teams-btn"),
  membersQuery: document.getElementById("members-query"),
  exportMembersBtn: document.getElementById("export-members-btn"),
  addTeamBtn: document.getElementById("add-team-btn"),
  detailPanel: document.getElementById("team-detail-panel"),
  detailTitle: document.getElementById("team-detail-title"),
  detailMeta: document.getElementById("team-detail-meta"),
  deleteTeamBtn: document.getElementById("delete-team-btn"),
  teamEditForm: document.getElementById("team-edit-form"),
  teamColorField: document.getElementById("team-color-field"),
  teamColorSelect: document.getElementById("team-color-key"),
  teamColorPreview: document.getElementById("team-color-preview"),
  saveTeamBtn: document.getElementById("save-team-btn"),
  memberManageHint: document.getElementById("member-manage-hint"),
  membersList: document.getElementById("members-list"),
  createModal: document.getElementById("team-create-modal"),
  createClose: document.getElementById("team-create-close"),
  createCancel: document.getElementById("team-create-cancel"),
  createForm: document.getElementById("team-create-form"),
  createLeadSearchInput: document.getElementById("create-lead-search-input"),
  createLeadSearchResults: document.getElementById("create-lead-search-results"),
  createLeadSelected: document.getElementById("create-lead-selected"),
};

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatDate(value) {
  if (!value) {
    return "-";
  }
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function canEditTeamColor() {
  return Boolean(state.selectedTeam?.canManage);
}

function defaultColorKeyForTeam(teamId) {
  const id = Number(teamId);
  if (!Number.isInteger(id) || id < 1) {
    return 1;
  }
  return ((id - 1) % 10) + 1;
}

function normalizedColorKey(rawValue, fallback = 1) {
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > TEAM_COLOR_PALETTE.length) {
    return fallback;
  }
  return parsed;
}

function renderTeamColorPreview(selectedColorKey, disabled = false) {
  if (!els.teamColorPreview) {
    return;
  }

  const safeSelected = normalizedColorKey(selectedColorKey, 1);
  els.teamColorPreview.innerHTML = TEAM_COLOR_PALETTE.map((color, index) => {
    const key = index + 1;
    const isActive = key === safeSelected;
    return `
      <button
        type="button"
        class="team-color-chip ${isActive ? "active" : ""}"
        data-team-color-choice="${key}"
        ${disabled ? "disabled" : ""}
        style="--team-chip-bg:${color.bg};--team-chip-strong:${color.strong};"
      >
        <span class="team-color-chip-label">Pastel ${key}</span>
      </button>
    `;
  }).join("");
}

function visibleTeams() {
  return state.teams;
}

function renderTeams() {
  const rows = visibleTeams();

  if (!rows.length) {
    els.teamsList.innerHTML = `<tr><td class="empty" colspan="6">No teams found.</td></tr>`;
    state.teamsTableTools?.refresh();
    return;
  }

  els.teamsList.innerHTML = rows
    .map((team) => {
      const isSelected = team.id === state.selectedTeamId;
      const yourRole = team.membershipRole || (isAdmin(state.user) ? "ADMIN" : "-");
      return `
      <tr class="${isSelected ? "row-selected " : ""}team-accent-row" style="${getTeamColorStyle(team.id, team.colorKey)}">
        <td>${renderTeamBadge(team.id, team.name, team.colorKey)}</td>
        <td>${escapeHtml(team.description || "-")}</td>
        <td>${team.memberCount}</td>
        <td>${team.leadCount}</td>
        <td>${escapeHtml(yourRole)}</td>
        <td>
          <button class="btn tiny" type="button" data-open-team="${team.id}">Manage</button>
        </td>
      </tr>
    `;
    })
    .join("");

  state.teamsTableTools?.refresh();
}

function memberSearchInputEl() {
  return els.membersList.querySelector("[data-member-search-input]");
}

function memberSearchResultsEl() {
  return els.membersList.querySelector("[data-member-search-results]");
}

function memberPlatformRoleEl() {
  return els.membersList.querySelector("[data-member-platform-role]");
}

function memberNoteEl() {
  return els.membersList.querySelector("[data-member-note]");
}

function selectedMemberLabel(member) {
  if (!member) {
    return "";
  }
  const fullName = member.fullName || member.username || `User #${member.id}`;
  return `${fullName} (@${member.username || member.id})`;
}

function updateInlineMemberRowUi() {
  const input = memberSearchInputEl();
  const roleCell = memberPlatformRoleEl();
  const noteCell = memberNoteEl();
  if (!input || !roleCell || !noteCell) {
    return;
  }

  const selected = state.selectedMemberCandidate;
  if (selected) {
    input.value = selectedMemberLabel(selected);
    roleCell.textContent = selected.role || "-";
    noteCell.textContent = selected.isMember
      ? `Already in team as ${selected.membershipRole}. Click + to update role.`
      : "Ready to add to this team.";
    return;
  }

  input.value = state.memberSearchQuery || "";
  roleCell.textContent = "-";
  noteCell.textContent = "Type to search users, then pick one from the list.";
}

function clearMemberSearchSelection({ preserveQuery = false } = {}) {
  state.selectedMemberCandidate = null;
  if (!preserveQuery) {
    state.memberSearchQuery = "";
  }
  updateInlineMemberRowUi();
}

function hideMemberSearchResults() {
  const results = memberSearchResultsEl();
  if (!results) {
    return;
  }
  results.classList.add("hidden");
  results.innerHTML = "";
}

function renderMemberSearchResults(users) {
  const results = memberSearchResultsEl();
  if (!results) {
    return;
  }

  if (!users.length) {
    state.memberCandidateMap.clear();
    hideMemberSearchResults();
    return;
  }

  state.memberCandidateMap.clear();
  users.forEach((user) => state.memberCandidateMap.set(user.id, user));

  results.classList.remove("hidden");
  results.innerHTML = users
    .map((user) => {
      const marker = user.isMember ? ` (${user.membershipRole})` : "";
      return `
        <button type="button" class="search-result-item" data-pick-member-id="${user.id}">
          <strong>${escapeHtml(user.fullName)}</strong>
          <span class="muted">@${escapeHtml(user.username)} • ${escapeHtml(user.role)}${escapeHtml(marker)}</span>
        </button>
      `;
    })
    .join("");
}

async function searchMemberCandidates() {
  const teamId = state.selectedTeamId;
  const input = memberSearchInputEl();
  if (!teamId || !state.selectedTeam?.canManage || !input) {
    hideMemberSearchResults();
    return;
  }

  const term = String(input.value || "").trim();
  state.memberSearchQuery = term;
  if (!term) {
    hideMemberSearchResults();
    state.memberCandidateMap.clear();
    return;
  }
  const payload = await api(`/api/teams/${teamId}/member-candidates?q=${encodeURIComponent(term)}&limit=12`, {
    method: "GET",
  });
  renderMemberSearchResults(payload.users || []);
}

function scheduleMemberSearch() {
  clearTimeout(state.memberSearchTimer);
  state.memberSearchTimer = setTimeout(async () => {
    try {
      await searchMemberCandidates();
    } catch (error) {
      hideMemberSearchResults();
      showStatus(error.message, true);
    }
  }, 170);
}

function renderMembers() {
  const team = state.selectedTeam;
  if (!team) {
    els.membersList.innerHTML = `<tr><td class="empty" colspan="5">No team selected.</td></tr>`;
    state.membersTableTools?.refresh();
    return;
  }

  const members = Array.isArray(team.members) ? team.members : [];
  const leadCount = members.filter((member) => member.membershipRole === "LEAD").length;
  const canManage = Boolean(team.canManage);
  const selectedTeamStyle = getTeamColorStyle(team.id, team.colorKey);
  const addRow = canManage
    ? `
      <tr class="member-add-row team-accent-row" style="${selectedTeamStyle}" data-table-static="1">
        <td class="member-add-user-cell">
          <div class="member-search-wrap member-inline-wrap">
            <div class="search-field">
              <span class="search-field-icon" aria-hidden="true">⌕</span>
              <input
                type="text"
                autocomplete="off"
                placeholder="Type a name, username, or email"
                data-member-search-input
                value="${escapeHtml(state.memberSearchQuery || "")}"
              />
            </div>
            <div class="search-results hidden" data-member-search-results></div>
          </div>
          <small class="member-add-note muted" data-member-note></small>
        </td>
        <td data-member-platform-role>-</td>
        <td>
          <select data-member-role-select>
            <option value="MEMBER" ${state.memberDraftRole === "MEMBER" ? "selected" : ""}>MEMBER</option>
            <option value="LEAD" ${state.memberDraftRole === "LEAD" ? "selected" : ""}>LEAD</option>
          </select>
        </td>
        <td>-</td>
        <td>
          <button class="btn tiny member-add-btn" type="button" data-add-member-inline title="Add member">+</button>
        </td>
      </tr>
    `
    : "";

  const memberRows = members
    .map((member) => {
      const user = member.user || {};
      const isLead = member.membershipRole === "LEAD";
      const lockLeadAction = isLead && leadCount <= 1;
      const canToggle = canManage && !lockLeadAction;
      const canRemove = canManage && !lockLeadAction;

      return `
      <tr class="team-accent-row" style="${selectedTeamStyle}">
        <td>
          <strong>${escapeHtml(user.fullName || user.username || `User #${member.userId}`)}</strong>
          <div class="muted">${escapeHtml(user.username ? `@${user.username}` : "")}</div>
          <div class="muted">${escapeHtml(user.email || "")}</div>
        </td>
        <td>${escapeHtml(user.role || "-")}</td>
        <td>${escapeHtml(member.membershipRole)}</td>
        <td>${formatDate(member.joinedAt)}</td>
        <td>
          ${
            canManage
              ? `
            <button
              class="btn tiny ghost"
              type="button"
              data-toggle-role="${member.userId}"
              data-next-role="${isLead ? "MEMBER" : "LEAD"}"
              ${canToggle ? "" : "disabled"}
            >
              ${isLead ? "Set MEMBER" : "Set LEAD"}
            </button>
            <button
              class="btn tiny"
              type="button"
              data-remove-member="${member.userId}"
              ${canRemove ? "" : "disabled"}
            >
              Remove
            </button>`
              : `<span class="muted">Read only</span>`
          }
        </td>
      </tr>
    `;
    })
    .join("");

  if (!members.length) {
    els.membersList.innerHTML = `
      ${addRow}
      <tr><td class="empty" colspan="5">No team members.</td></tr>
    `;
    updateInlineMemberRowUi();
    state.membersTableTools?.refresh();
    return;
  }

  els.membersList.innerHTML = `${addRow}${memberRows}`;
  updateInlineMemberRowUi();
  state.membersTableTools?.refresh();
}

function renderTeamDetails() {
  const team = state.selectedTeam;
  if (!team) {
    els.detailPanel.classList.add("hidden");
    if (els.teamColorPreview) {
      els.teamColorPreview.innerHTML = "";
    }
    return;
  }

  els.detailPanel.classList.remove("hidden");
  els.detailTitle.textContent = `Team: ${team.name}`;
  els.detailMeta.textContent = `Created by ${team.createdBy} • ${team.memberCount} members • ${team.leadCount} leaders`;

  els.teamEditForm.elements.name.value = team.name || "";
  els.teamEditForm.elements.description.value = team.description || "";
  const effectiveColorKey = Number(team.colorKey || defaultColorKeyForTeam(team.id));
  if (els.teamColorSelect) {
    els.teamColorSelect.value = String(effectiveColorKey);
  }

  const canManage = Boolean(team.canManage);
  const editableElements = els.teamEditForm.querySelectorAll("input, button");
  editableElements.forEach((element) => {
    element.disabled = !canManage;
  });
  if (els.teamColorField) {
    els.teamColorField.classList.toggle("hidden", !canEditTeamColor());
  }
  if (els.teamColorSelect) {
    els.teamColorSelect.disabled = !canManage || !canEditTeamColor();
  }
  renderTeamColorPreview(effectiveColorKey, !canManage || !canEditTeamColor());

  els.memberManageHint.classList.toggle("hidden", canManage);
  els.memberManageHint.textContent = canManage ? "" : "You can view members but cannot manage this team.";
  els.deleteTeamBtn.classList.toggle("hidden", !team.canDelete);
  els.deleteTeamBtn.disabled = !team.canDelete;

  state.memberDraftRole = "MEMBER";
  clearMemberSearchSelection();
  hideMemberSearchResults();
  renderMembers();
}

async function loadTeamDetails(teamId) {
  if (!teamId) {
    state.selectedTeam = null;
    renderTeamDetails();
    return;
  }

  const payload = await api(`/api/teams/${teamId}`, { method: "GET" });
  state.selectedTeam = payload.team;
  renderTeamDetails();
}

async function refreshTeams(preferredTeamId = state.selectedTeamId) {
  const payload = await api("/api/teams", { method: "GET" });
  state.teams = payload.teams || [];

  if (!state.teams.length) {
    state.selectedTeamId = null;
    state.selectedTeam = null;
    renderTeams();
    renderTeamDetails();
    return;
  }

  const existingSelection = state.teams.find((team) => team.id === preferredTeamId);
  state.selectedTeamId = existingSelection ? existingSelection.id : null;

  renderTeams();
  if (!state.selectedTeamId) {
    state.selectedTeam = null;
    renderTeamDetails();
    return;
  }

  await loadTeamDetails(state.selectedTeamId);
}

function openCreateModal() {
  if (!canCreateTeams(state.user)) {
    return;
  }

  els.createForm.reset();
  state.createLeadMap.clear();
  state.createLeadCandidates = [];
  renderCreateLeadSelection();
  hideCreateLeadSearchResults();
  els.createModal.classList.add("show");
}

function closeCreateModal() {
  els.createModal.classList.remove("show");
  els.createForm.reset();
  state.createLeadMap.clear();
  state.createLeadCandidates = [];
  renderCreateLeadSelection();
  hideCreateLeadSearchResults();
}

function renderCreateLeadSelection() {
  const values = Array.from(state.createLeadMap.values());
  if (!values.length) {
    els.createLeadSelected.innerHTML = `<p class="muted">No additional leaders selected.</p>`;
    return;
  }

  els.createLeadSelected.innerHTML = values
    .map((user) => {
      return `
        <button type="button" class="lead-pill" data-remove-lead="${user.id}">
          ${escapeHtml(user.fullName)} (@${escapeHtml(user.username)}) ✕
        </button>
      `;
    })
    .join("");
}

function hideCreateLeadSearchResults() {
  els.createLeadSearchResults.classList.add("hidden");
  els.createLeadSearchResults.innerHTML = "";
}

function renderCreateLeadResults(users) {
  if (!users.length) {
    state.createLeadCandidateMap.clear();
    hideCreateLeadSearchResults();
    return;
  }

  state.createLeadCandidateMap.clear();
  users.forEach((user) => state.createLeadCandidateMap.set(user.id, user));

  els.createLeadSearchResults.classList.remove("hidden");
  els.createLeadSearchResults.innerHTML = users
    .map((user) => {
      const isSelected = state.createLeadMap.has(user.id);
      return `
        <button type="button" class="search-result-item" data-pick-create-lead-id="${user.id}">
          <strong>${escapeHtml(user.fullName)}</strong>
          <span class="muted">@${escapeHtml(user.username)} • ${escapeHtml(user.role)} ${isSelected ? "• Selected" : ""}</span>
        </button>
      `;
    })
    .join("");
}

async function searchCreateLeads() {
  const term = String(els.createLeadSearchInput.value || "").trim();
  const payload = await api(`/api/users/search?q=${encodeURIComponent(term)}&limit=12`, { method: "GET" });
  state.createLeadCandidates = payload.users || [];
  renderCreateLeadResults(state.createLeadCandidates);
}

function scheduleCreateLeadSearch() {
  clearTimeout(state.createLeadSearchTimer);
  state.createLeadSearchTimer = setTimeout(async () => {
    try {
      await searchCreateLeads();
    } catch (error) {
      hideCreateLeadSearchResults();
      showStatus(error.message, true);
    }
  }, 170);
}

function wirePageEvents() {
  els.teamsList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-open-team]");
    if (!button) {
      return;
    }

    state.selectedTeamId = Number(button.dataset.openTeam);
    renderTeams();
    try {
      await loadTeamDetails(state.selectedTeamId);
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.teamEditForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.selectedTeamId || !state.selectedTeam?.canManage) {
      return;
    }

    try {
      const formData = new FormData(els.teamEditForm);
      const payload = {
        name: formData.get("name"),
        description: formData.get("description") || null,
      };
      if (canEditTeamColor() && els.teamColorSelect && !els.teamColorSelect.disabled) {
        payload.colorKey = Number(els.teamColorSelect.value);
      }
      const body = JSON.stringify(payload);
      try {
        await api(`/api/teams/${state.selectedTeamId}`, {
          method: "PATCH",
          body,
        });
      } catch (patchError) {
        if (!String(patchError.message || "").includes("Route not found")) {
          throw patchError;
        }
        await api(`/api/teams/${state.selectedTeamId}`, {
          method: "POST",
          body,
        });
      }

      showStatus("Team updated");
      await refreshTeams(state.selectedTeamId);
    } catch (error) {
      showStatus(error.message, true);
      await refreshTeams(state.selectedTeamId).catch(() => {});
    }
  });

  if (els.teamColorPreview) {
    els.teamColorPreview.addEventListener("click", (event) => {
      const button = event.target.closest("[data-team-color-choice]");
      if (!button || !els.teamColorSelect || els.teamColorSelect.disabled) {
        return;
      }
      const colorKey = normalizedColorKey(button.dataset.teamColorChoice, 1);
      els.teamColorSelect.value = String(colorKey);
      renderTeamColorPreview(colorKey, els.teamColorSelect.disabled);
    });
  }

  els.deleteTeamBtn.addEventListener("click", async () => {
    if (!state.selectedTeamId || !state.selectedTeam?.canDelete) {
      return;
    }

    const confirmed = window.confirm(
      "Delete this team? Linked waypoints, samples, and experiments will be moved to another team if needed."
    );
    if (!confirmed) {
      return;
    }

    const deletedTeamId = state.selectedTeamId;

    try {
      let payload;
      try {
        payload = await api(`/api/teams/${deletedTeamId}`, { method: "DELETE" });
      } catch (deleteError) {
        if (!String(deleteError.message || "").includes("Route not found")) {
          throw deleteError;
        }
        payload = await api(`/api/teams/${deletedTeamId}/delete`, {
          method: "POST",
          body: JSON.stringify({}),
        });
      }
      showStatus(payload?.message || "Team deleted");
      await refreshTeams(null);
    } catch (error) {
      showStatus(error.message, true);
      await refreshTeams(state.selectedTeamId).catch(() => {});
    }
  });

  els.membersList.addEventListener("input", (event) => {
    const input = event.target.closest("[data-member-search-input]");
    if (!input) {
      return;
    }
    state.memberSearchQuery = String(input.value || "");
    state.selectedMemberCandidate = null;
    updateInlineMemberRowUi();
    scheduleMemberSearch();
  });

  els.membersList.addEventListener("focusin", (event) => {
    if (!event.target.closest("[data-member-search-input]")) {
      return;
    }
    scheduleMemberSearch();
  });

  els.membersList.addEventListener("change", (event) => {
    const roleSelect = event.target.closest("[data-member-role-select]");
    if (!roleSelect) {
      return;
    }
    state.memberDraftRole = String(roleSelect.value || "MEMBER").toUpperCase() === "LEAD" ? "LEAD" : "MEMBER";
  });

  els.membersList.addEventListener("click", async (event) => {
    const pickMember = event.target.closest("[data-pick-member-id]");
    if (pickMember) {
      const userId = Number(pickMember.dataset.pickMemberId);
      const user = state.memberCandidateMap.get(userId);
      if (!user) {
        return;
      }
      state.selectedMemberCandidate = user;
      state.memberSearchQuery = selectedMemberLabel(user);
      hideMemberSearchResults();
      updateInlineMemberRowUi();
      return;
    }

    const addMemberButton = event.target.closest("[data-add-member-inline]");
    if (addMemberButton) {
      if (!state.selectedTeamId || !state.selectedTeam?.canManage) {
        return;
      }
      if (!state.selectedMemberCandidate) {
        showStatus("Select a user from the suggestion list first", true);
        return;
      }
      try {
        await api(`/api/teams/${state.selectedTeamId}/members`, {
          method: "POST",
          body: JSON.stringify({
            userId: state.selectedMemberCandidate.id,
            membershipRole: state.memberDraftRole,
          }),
        });
        state.memberDraftRole = "MEMBER";
        clearMemberSearchSelection();
        hideMemberSearchResults();
        showStatus("Team membership updated");
        await refreshTeams(state.selectedTeamId);
      } catch (error) {
        showStatus(error.message, true);
      }
      return;
    }

    const toggleBtn = event.target.closest("[data-toggle-role]");
    if (toggleBtn) {
      const userId = Number(toggleBtn.dataset.toggleRole);
      const nextRole = String(toggleBtn.dataset.nextRole);
      try {
        const body = JSON.stringify({ membershipRole: nextRole });
        try {
          await api(`/api/teams/${state.selectedTeamId}/members/${userId}`, {
            method: "PATCH",
            body,
          });
        } catch (patchError) {
          if (!String(patchError.message || "").includes("Route not found")) {
            throw patchError;
          }
          await api(`/api/teams/${state.selectedTeamId}/members/${userId}`, {
            method: "POST",
            body,
          });
        }
        showStatus(`Member set to ${nextRole}`);
        await refreshTeams(state.selectedTeamId);
      } catch (error) {
        showStatus(error.message, true);
      }
      return;
    }

    const removeBtn = event.target.closest("[data-remove-member]");
    if (!removeBtn) {
      return;
    }

    const userId = Number(removeBtn.dataset.removeMember);
    const confirmed = window.confirm("Remove this member from the team?");
    if (!confirmed) {
      return;
    }

    try {
      await api(`/api/teams/${state.selectedTeamId}/members/${userId}`, {
        method: "DELETE",
      });
      showStatus("Member removed");
      await refreshTeams(state.selectedTeamId);
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  if (canCreateTeams(state.user)) {
    els.addTeamBtn.classList.remove("hidden");
    els.addTeamBtn.addEventListener("click", openCreateModal);
  } else {
    els.addTeamBtn.classList.add("hidden");
  }

  els.createClose.addEventListener("click", closeCreateModal);
  els.createCancel.addEventListener("click", closeCreateModal);
  els.createModal.addEventListener("click", (event) => {
    if (event.target === els.createModal) {
      closeCreateModal();
    }
  });

  els.createLeadSearchInput.addEventListener("input", scheduleCreateLeadSearch);
  els.createLeadSearchInput.addEventListener("focus", scheduleCreateLeadSearch);

  els.createLeadSearchResults.addEventListener("click", (event) => {
    const button = event.target.closest("[data-pick-create-lead-id]");
    if (!button) {
      return;
    }

    const userId = Number(button.dataset.pickCreateLeadId);
    const user = state.createLeadCandidateMap.get(userId);
    if (!user) {
      return;
    }
    if (state.createLeadMap.has(user.id)) {
      state.createLeadMap.delete(user.id);
    } else {
      state.createLeadMap.set(user.id, user);
    }

    renderCreateLeadSelection();
    renderCreateLeadResults(state.createLeadCandidates);
  });

  els.createLeadSelected.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-lead]");
    if (!button) {
      return;
    }

    const userId = Number(button.dataset.removeLead);
    state.createLeadMap.delete(userId);
    renderCreateLeadSelection();
    renderCreateLeadResults(state.createLeadCandidates);
  });

  els.createForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!canCreateTeams(state.user)) {
      return;
    }

    try {
      const formData = new FormData(els.createForm);
      const payload = await api("/api/teams", {
        method: "POST",
        body: JSON.stringify({
          name: formData.get("name"),
          description: formData.get("description") || null,
          leadUserIds: Array.from(state.createLeadMap.keys()),
        }),
      });

      closeCreateModal();
      showStatus("Team created");
      await refreshTeams(payload?.team?.id || null);
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  document.addEventListener("click", (event) => {
    const memberResults = memberSearchResultsEl();
    const memberInput = memberSearchInputEl();
    const insideMemberSearch =
      memberResults &&
      (memberResults.contains(event.target) || event.target === memberInput || memberInput?.contains?.(event.target));
    if (!insideMemberSearch) {
      hideMemberSearchResults();
    }

    const insideCreateSearch =
      els.createLeadSearchResults.contains(event.target) || event.target === els.createLeadSearchInput;
    if (!insideCreateSearch) {
      hideCreateLeadSearchResults();
    }
  });
}

async function init() {
  state.user = await requireAuth();
  if (!state.user) {
    return;
  }

  try {
    await wireShell({ activeKey: "teams", user: state.user, pageTitle: "Teams" });
    state.teamsTableTools = createDataTableController({
      table: els.teamsList.closest("table"),
      searchInput: els.teamsQuery,
    });
    state.membersTableTools = createDataTableController({
      table: els.membersList.closest("table"),
      searchInput: els.membersQuery,
    });
    els.exportTeamsBtn?.addEventListener("click", () => {
      try {
        exportVisibleTableToCsv({
          table: els.teamsList.closest("table"),
          filename: "teams",
        });
        showStatus("Teams exported");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    els.exportMembersBtn?.addEventListener("click", () => {
      try {
        exportVisibleTableToCsv({
          table: els.membersList.closest("table"),
          filename: state.selectedTeam ? `${state.selectedTeam.name}-members` : "team-members",
        });
        showStatus("Members exported");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    wirePageEvents();
    await refreshTeams(null);
  } catch (error) {
    showStatus(error.message, true);
  }
}

init();
