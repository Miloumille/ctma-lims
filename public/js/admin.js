import { api } from "./api.js";
import { requireAuth, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const state = {
  user: null,
  pendingUsers: [],
  users: [],
  teams: [],
  selectedUserId: null,
  selectedUser: null,
  usersTableTools: null,
};

const els = {
  pendingUsers: document.getElementById("pending-users"),
  usersQuery: document.getElementById("admin-users-query"),
  usersList: document.getElementById("admin-users-list"),
  detailPanel: document.getElementById("admin-user-detail-panel"),
  detailTitle: document.getElementById("admin-user-detail-title"),
  detailMeta: document.getElementById("admin-user-detail-meta"),
  userForm: document.getElementById("admin-user-form"),
  userTeams: document.getElementById("admin-user-teams"),
  saveButton: document.getElementById("admin-user-save-btn"),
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

function currentUserSummary(userId) {
  return state.users.find((user) => user.id === userId) || null;
}

function renderPending() {
  if (!state.pendingUsers.length) {
    els.pendingUsers.innerHTML = `<p class="muted">No pending users.</p>`;
    return;
  }

  els.pendingUsers.innerHTML = state.pendingUsers
    .map(
      (user) => `
        <article class="approval-card" data-pending-id="${user.id}">
          <div>
            <h3>${escapeHtml(user.username)}</h3>
            <p>${escapeHtml(user.fullName)}${user.email ? ` - ${escapeHtml(user.email)}` : ""}</p>
          </div>
          <div class="approval-actions">
            <select data-pending-role>
              <option value="TECHNICIAN" ${user.role === "TECHNICIAN" ? "selected" : ""}>Technician</option>
              <option value="SCIENTIST" ${user.role === "SCIENTIST" ? "selected" : ""}>Scientist</option>
              <option value="MANAGER" ${user.role === "MANAGER" ? "selected" : ""}>Manager</option>
              <option value="ADMIN" ${user.role === "ADMIN" ? "selected" : ""}>Admin</option>
            </select>
            <button class="btn small" type="button" data-approve>Approve</button>
            <button class="btn ghost small" type="button" data-reject>Reject</button>
          </div>
        </article>
      `
    )
    .join("");
}

function renderUsers() {
  if (!state.users.length) {
    els.usersList.innerHTML = `<tr><td class="empty" colspan="7">No accounts found.</td></tr>`;
    state.usersTableTools?.refresh();
    return;
  }

  els.usersList.innerHTML = state.users
    .map((user) => {
      const isSelected = user.id === state.selectedUserId;
      const teamNames = Array.isArray(user.teams) ? user.teams.map((team) => team.teamName).join(", ") : "";
      return `
        <tr class="${isSelected ? "row-selected " : ""}">
          <td><strong>${escapeHtml(user.username)}</strong></td>
          <td>${escapeHtml(user.fullName)}</td>
          <td>${escapeHtml(user.role)}</td>
          <td>${escapeHtml(user.status)}</td>
          <td>${escapeHtml(teamNames || "-")}</td>
          <td>${escapeHtml(formatDate(user.createdAt))}</td>
          <td>
            <button class="btn tiny" type="button" data-open-user="${user.id}">Manage</button>
          </td>
        </tr>
      `;
    })
    .join("");

  state.usersTableTools?.refresh();
}

function renderTeamMembershipEditor() {
  if (!state.selectedUser) {
    els.userTeams.innerHTML = "";
    return;
  }

  const membershipMap = new Map(
    (state.selectedUser.teams || []).map((membership) => [membership.teamId, membership])
  );

  if (!state.teams.length) {
    els.userTeams.innerHTML = `<p class="muted">No teams available.</p>`;
    return;
  }

  els.userTeams.innerHTML = state.teams
    .map((team) => {
      const membership = membershipMap.get(team.id) || null;
      const checked = Boolean(membership);
      return `
        <label class="grant-row admin-team-row">
          <input type="checkbox" data-account-team-enabled value="${team.id}" ${checked ? "checked" : ""} />
          <span>${renderTeamBadge(team.id, team.name, team.colorKey)}</span>
          <select data-account-team-role="${team.id}" ${checked ? "" : "disabled"}>
            <option value="MEMBER" ${membership?.membershipRole === "MEMBER" ? "selected" : ""}>MEMBER</option>
            <option value="LEAD" ${membership?.membershipRole === "LEAD" ? "selected" : ""}>LEAD</option>
          </select>
        </label>
      `;
    })
    .join("");

  for (const checkbox of els.userTeams.querySelectorAll("[data-account-team-enabled]")) {
    checkbox.addEventListener("change", () => {
      const roleSelect = els.userTeams.querySelector(`[data-account-team-role="${checkbox.value}"]`);
      if (roleSelect) {
        roleSelect.disabled = !checkbox.checked;
      }
    });
  }
}

function renderDetailPanel() {
  if (!state.selectedUser) {
    els.detailPanel.classList.add("hidden");
    return;
  }

  els.detailPanel.classList.remove("hidden");
  els.detailTitle.textContent = `Account: ${state.selectedUser.username}`;
  els.detailMeta.textContent = `Created ${formatDate(state.selectedUser.createdAt)} • Approved ${formatDate(
    state.selectedUser.approvedAt
  )} • Approved by ${state.selectedUser.approvedBy || "-"}`;

  els.userForm.elements.username.value = state.selectedUser.username || "";
  els.userForm.elements.fullName.value = state.selectedUser.fullName || "";
  els.userForm.elements.email.value = state.selectedUser.email || "";
  els.userForm.elements.newPassword.value = "";
  els.userForm.elements.role.value = state.selectedUser.role || "TECHNICIAN";
  els.userForm.elements.status.value = state.selectedUser.status || "ACTIVE";

  renderTeamMembershipEditor();
}

function collectTeamMemberships() {
  return Array.from(els.userTeams.querySelectorAll("[data-account-team-enabled]"))
    .filter((input) => input.checked)
    .map((input) => {
      const teamId = Number(input.value);
      const roleSelect = els.userTeams.querySelector(`[data-account-team-role="${input.value}"]`);
      return {
        teamId,
        membershipRole: roleSelect?.value || "MEMBER",
      };
    })
    .filter((membership) => Number.isInteger(membership.teamId) && membership.teamId > 0);
}

async function loadAdminData({ preserveSelected = true } = {}) {
  const [pendingPayload, usersPayload, teamsPayload] = await Promise.all([
    api("/api/admin/users/pending", { method: "GET" }),
    api("/api/admin/users", { method: "GET" }),
    api("/api/teams", { method: "GET" }),
  ]);

  state.pendingUsers = pendingPayload.users || [];
  state.users = usersPayload.users || [];
  state.teams = teamsPayload.teams || [];

  renderPending();
  renderUsers();

  if (!preserveSelected || !state.selectedUserId) {
    state.selectedUserId = null;
    state.selectedUser = null;
    renderDetailPanel();
    return;
  }

  const selectedStillExists = currentUserSummary(state.selectedUserId);
  if (!selectedStillExists) {
    state.selectedUserId = null;
    state.selectedUser = null;
    renderDetailPanel();
    return;
  }

  await openUser(state.selectedUserId, { silent: true });
}

async function openUser(userId, { silent = false } = {}) {
  try {
    const payload = await api(`/api/admin/users/${userId}`, { method: "GET" });
    state.selectedUserId = userId;
    state.selectedUser = payload.user;
    renderUsers();
    renderDetailPanel();
  } catch (error) {
    if (!silent) {
      showStatus(error.message, true);
    }
  }
}

function wirePendingActions() {
  els.pendingUsers.addEventListener("click", async (event) => {
    const card = event.target.closest("[data-pending-id]");
    if (!card) {
      return;
    }

    const userId = Number(card.dataset.pendingId);
    const roleSelect = card.querySelector("[data-pending-role]");

    try {
      if (event.target.closest("[data-approve]")) {
        await api(`/api/admin/users/${userId}/approve`, {
          method: "PATCH",
          body: JSON.stringify({ role: roleSelect?.value || "TECHNICIAN" }),
        });
        showStatus(`User ${userId} approved`);
        await loadAdminData({ preserveSelected: true });
        return;
      }

      if (event.target.closest("[data-reject]")) {
        await api(`/api/admin/users/${userId}/reject`, {
          method: "PATCH",
          body: JSON.stringify({}),
        });
        showStatus(`User ${userId} rejected`);
        await loadAdminData({ preserveSelected: true });
      }
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

function wireUserListActions() {
  els.usersList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-open-user]");
    if (!button) {
      return;
    }

    await openUser(Number(button.dataset.openUser));
  });
}

function wireFormSubmit() {
  els.userForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (!state.selectedUserId) {
      showStatus("Select an account first", true);
      return;
    }

    const formData = new FormData(els.userForm);
    const payload = {
      username: formData.get("username"),
      fullName: formData.get("fullName"),
      email: formData.get("email") || null,
      newPassword: formData.get("newPassword") || "",
      role: formData.get("role"),
      status: formData.get("status"),
      teamMemberships: collectTeamMemberships(),
    };

    try {
      const response = await api(`/api/admin/users/${state.selectedUserId}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      state.selectedUser = response.user;
      showStatus(`Account ${state.selectedUserId} updated`);
      await loadAdminData({ preserveSelected: true });
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

async function init() {
  const user = await requireAuth();
  if (!user) {
    return;
  }

  if (user.role !== "ADMIN") {
    window.location.href = "/dashboard.html";
    return;
  }

  state.user = user;

  try {
    await wireShell({ activeKey: "admin", user, pageTitle: "Admin" });
    state.usersTableTools = createDataTableController({
      table: els.usersList.closest("table"),
      searchInput: els.usersQuery,
    });
    wirePendingActions();
    wireUserListActions();
    wireFormSubmit();
    await loadAdminData({ preserveSelected: false });
  } catch (error) {
    showStatus(error.message, true);
  }
}

init();
