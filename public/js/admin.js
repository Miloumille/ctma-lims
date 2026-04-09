import { api, getToken, setToken } from "./api.js";
import { requireAuth, showStatus, wireShell } from "./shell.js";
import { createDataTableController } from "./table-tools.js";
import { getTeamColorStyle, renderTeamBadge } from "./team-colors.js";

const state = {
  user: null,
  pendingUsers: [],
  users: [],
  teams: [],
  tokens: [],
  backups: [],
  liveDatabase: null,
  selectedUserTokens: [],
  selectedUserId: null,
  selectedUser: null,
  usersTableTools: null,
  tokensTableTools: null,
  backupsTableTools: null,
};

const els = {
  pendingUsers: document.getElementById("pending-users"),
  createUserForm: document.getElementById("admin-create-user-form"),
  createUserTeams: document.getElementById("admin-create-user-teams"),
  createdAccountPanel: document.getElementById("admin-created-account-panel"),
  usersQuery: document.getElementById("admin-users-query"),
  usersList: document.getElementById("admin-users-list"),
  detailPanel: document.getElementById("admin-user-detail-panel"),
  detailTitle: document.getElementById("admin-user-detail-title"),
  detailMeta: document.getElementById("admin-user-detail-meta"),
  userForm: document.getElementById("admin-user-form"),
  userTeams: document.getElementById("admin-user-teams"),
  adminTokenName: document.getElementById("admin-token-name"),
  adminTokenDays: document.getElementById("admin-token-days"),
  adminCreateTokenBtn: document.getElementById("admin-create-token-btn"),
  adminRevokeAllTokensBtn: document.getElementById("admin-revoke-all-tokens-btn"),
  adminTokenCreated: document.getElementById("admin-token-created"),
  adminUserTokenList: document.getElementById("admin-user-token-list"),
  tokensQuery: document.getElementById("admin-token-query"),
  tokensList: document.getElementById("admin-token-list"),
  backupQuery: document.getElementById("admin-backup-query"),
  backupLabel: document.getElementById("admin-backup-label"),
  createBackupBtn: document.getElementById("admin-create-backup-btn"),
  backupFile: document.getElementById("admin-backup-file"),
  uploadBackupBtn: document.getElementById("admin-upload-backup-btn"),
  liveDbMeta: document.getElementById("admin-live-db-meta"),
  backupList: document.getElementById("admin-backup-list"),
  saveButton: document.getElementById("admin-user-save-btn"),
  deleteUserButton: document.getElementById("admin-user-delete-btn"),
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

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, bytes)} B`;
  }

  const units = ["KB", "MB", "GB", "TB"];
  let current = bytes / 1024;
  let unitIndex = 0;
  while (current >= 1024 && unitIndex < units.length - 1) {
    current /= 1024;
    unitIndex += 1;
  }
  return `${current.toFixed(current >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

function tokenStatusLabel(token) {
  if (token.revokedAt) {
    return "REVOKED";
  }
  const expiresAt = new Date(String(token.expiresAt || ""));
  if (!Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() < Date.now()) {
    return "EXPIRED";
  }
  return "ACTIVE";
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

function renderCreateTeamMembershipEditor() {
  if (!state.teams.length) {
    els.createUserTeams.innerHTML = `<p class="muted">No teams available.</p>`;
    return;
  }

  els.createUserTeams.innerHTML = state.teams
    .map((team) => {
      return `
        <label class="grant-row admin-team-row">
          <input type="checkbox" data-create-account-team-enabled value="${team.id}" />
          <span>${renderTeamBadge(team.id, team.name, team.colorKey)}</span>
          <select data-create-account-team-role="${team.id}" disabled>
            <option value="MEMBER" selected>MEMBER</option>
            <option value="LEAD">LEAD</option>
          </select>
        </label>
      `;
    })
    .join("");

  for (const checkbox of els.createUserTeams.querySelectorAll("[data-create-account-team-enabled]")) {
    checkbox.addEventListener("change", () => {
      const roleSelect = els.createUserTeams.querySelector(`[data-create-account-team-role="${checkbox.value}"]`);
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
  if (els.deleteUserButton) {
    const deletingSelf = Number(state.user?.id) === Number(state.selectedUser.id);
    els.deleteUserButton.disabled = deletingSelf;
    els.deleteUserButton.title = deletingSelf ? "You cannot delete your own account" : "";
  }

  renderTeamMembershipEditor();
  renderSelectedUserTokens();
}

function renderCreatedToken(payload = null) {
  if (!payload?.token) {
    els.adminTokenCreated.classList.add("hidden");
    els.adminTokenCreated.innerHTML = "";
    return;
  }

  els.adminTokenCreated.classList.remove("hidden");
  els.adminTokenCreated.innerHTML = `
    <div class="token-created-head">
      <strong>New API key</strong>
      <span class="muted">Visible only once</span>
    </div>
    <div class="token-created-value">${escapeHtml(payload.token)}</div>
  `;
}

function renderCreatedAccount(payload = null) {
  if (!payload?.temporaryPassword || !payload?.user) {
    els.createdAccountPanel.classList.add("hidden");
    els.createdAccountPanel.innerHTML = "";
    return;
  }

  els.createdAccountPanel.classList.remove("hidden");
  els.createdAccountPanel.innerHTML = `
    <div class="token-created-head">
      <strong>Invite created</strong>
      <span class="muted">Visible only once</span>
    </div>
    <div><strong>${escapeHtml(payload.user.username)}</strong> • ${escapeHtml(payload.user.email || "-")}</div>
    <div class="token-created-value">${escapeHtml(payload.temporaryPassword)}</div>
  `;
}

function renderSelectedUserTokens() {
  if (!state.selectedUserId) {
    els.adminUserTokenList.innerHTML = `<tr><td class="empty" colspan="7">Select an account first.</td></tr>`;
    return;
  }

  if (!state.selectedUserTokens.length) {
    els.adminUserTokenList.innerHTML = `<tr><td class="empty" colspan="7">No API keys for this account.</td></tr>`;
    return;
  }

  els.adminUserTokenList.innerHTML = state.selectedUserTokens
    .map(
      (token) => `
        <tr>
          <td>${escapeHtml(token.name)}</td>
          <td>${escapeHtml(token.tokenPrefix)}</td>
          <td>${escapeHtml(formatDate(token.createdAt))}</td>
          <td>${escapeHtml(formatDate(token.expiresAt))}</td>
          <td>${escapeHtml(formatDate(token.lastUsedAt))}</td>
          <td>${escapeHtml(tokenStatusLabel(token))}</td>
          <td>
            ${token.revokedAt ? "-" : `<button class="btn tiny ghost" type="button" data-revoke-token="${token.id}">Revoke</button>`}
          </td>
        </tr>
      `
    )
    .join("");
}

function renderAllTokens() {
  if (!state.tokens.length) {
    els.tokensList.innerHTML = `<tr><td class="empty" colspan="8">No API keys found.</td></tr>`;
    state.tokensTableTools?.refresh();
    return;
  }

  els.tokensList.innerHTML = state.tokens
    .map(
      (token) => `
        <tr>
          <td>${escapeHtml(token.fullName || token.username || `User #${token.userId}`)} (${escapeHtml(token.username || "-")})</td>
          <td>${escapeHtml(token.name)}</td>
          <td>${escapeHtml(token.tokenPrefix)}</td>
          <td>${escapeHtml(formatDate(token.createdAt))}</td>
          <td>${escapeHtml(formatDate(token.expiresAt))}</td>
          <td>${escapeHtml(formatDate(token.lastUsedAt))}</td>
          <td>${escapeHtml(tokenStatusLabel(token))}</td>
          <td>
            ${token.revokedAt ? "-" : `<button class="btn tiny ghost" type="button" data-revoke-global-token="${token.id}">Revoke</button>`}
          </td>
        </tr>
      `
    )
    .join("");

  state.tokensTableTools?.refresh();
}

function renderBackups() {
  if (els.liveDbMeta) {
    if (state.liveDatabase) {
      els.liveDbMeta.textContent = `Live database: ${formatBytes(state.liveDatabase.sizeBytes)} • Updated ${formatDate(
        state.liveDatabase.updatedAt
      )}`;
    } else {
      els.liveDbMeta.textContent = "";
    }
  }

  if (!state.backups.length) {
    els.backupList.innerHTML = `<tr><td class="empty" colspan="7">No backups available.</td></tr>`;
    state.backupsTableTools?.refresh();
    return;
  }

  els.backupList.innerHTML = state.backups
    .map(
      (backup) => `
        <tr>
          <td><strong>${escapeHtml(backup.fileName)}</strong></td>
          <td>${escapeHtml(backup.kind || "-")}</td>
          <td>${escapeHtml(backup.label || backup.originalFileName || "-")}</td>
          <td>${escapeHtml(formatDate(backup.createdAt))}</td>
          <td>${escapeHtml(formatBytes(backup.sizeBytes))}</td>
          <td class="backup-hash-cell">${escapeHtml(backup.sha256 || "-")}</td>
          <td>
            <button class="btn tiny ghost" type="button" data-download-backup="${backup.fileName}">Download</button>
            <button class="btn tiny" type="button" data-restore-backup="${backup.fileName}">Restore</button>
            <button class="btn tiny ghost" type="button" data-delete-backup="${backup.fileName}">Delete</button>
          </td>
        </tr>
      `
    )
    .join("");

  state.backupsTableTools?.refresh();
}

function collectMemberships(container, enabledSelector, roleSelector) {
  return Array.from(container.querySelectorAll(enabledSelector))
    .filter((input) => input.checked)
    .map((input) => {
      const teamId = Number(input.value);
      const roleSelect = container.querySelector(`${roleSelector}${input.value}"]`);
      return {
        teamId,
        membershipRole: roleSelect?.value || "MEMBER",
      };
    })
    .filter((membership) => Number.isInteger(membership.teamId) && membership.teamId > 0);
}

function collectTeamMemberships() {
  return collectMemberships(els.userTeams, "[data-account-team-enabled]", "[data-account-team-role=\"");
}

function collectCreateTeamMemberships() {
  return collectMemberships(
    els.createUserTeams,
    "[data-create-account-team-enabled]",
    "[data-create-account-team-role=\""
  );
}

async function loadAdminData({ preserveSelected = true } = {}) {
  const [pendingPayload, usersPayload, teamsPayload, tokensPayload, backupsPayload] = await Promise.all([
    api("/api/admin/users/pending", { method: "GET" }),
    api("/api/admin/users", { method: "GET" }),
    api("/api/teams", { method: "GET" }),
    api("/api/admin/api-tokens?includeRevoked=1", { method: "GET" }),
    api("/api/admin/backups", { method: "GET" }),
  ]);

  state.pendingUsers = pendingPayload.users || [];
  state.users = usersPayload.users || [];
  state.teams = teamsPayload.teams || [];
  state.tokens = tokensPayload.tokens || [];
  state.backups = backupsPayload.backups || [];
  state.liveDatabase = backupsPayload.liveDatabase || null;

  renderPending();
  renderUsers();
  renderAllTokens();
  renderBackups();
  renderCreateTeamMembershipEditor();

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

async function downloadBackup(fileName) {
  const token = getToken();
  const response = await fetch(`/api/admin/backups/${encodeURIComponent(fileName)}/download`, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || `Download failed (${response.status})`);
  }

  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

async function openUser(userId, { silent = false } = {}) {
  try {
    const [payload, tokensPayload] = await Promise.all([
      api(`/api/admin/users/${userId}`, { method: "GET" }),
      api(`/api/admin/api-tokens?includeRevoked=1&userId=${encodeURIComponent(userId)}`, { method: "GET" }),
    ]);
    state.selectedUserId = userId;
    state.selectedUser = payload.user;
    state.selectedUserTokens = tokensPayload.tokens || [];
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

function wireDeleteUserAction() {
  els.deleteUserButton?.addEventListener("click", async () => {
    if (!state.selectedUserId || !state.selectedUser) {
      showStatus("Select an account first", true);
      return;
    }

    if (Number(state.user?.id) === Number(state.selectedUserId)) {
      showStatus("You cannot delete your own account", true);
      return;
    }

    const accountLabel = `${state.selectedUser.username} (#${state.selectedUser.id})`;
    const confirmed = window.confirm(
      `Delete account ${accountLabel}? This action is permanent and cannot be undone.`
    );
    if (!confirmed) {
      return;
    }

    try {
      const payload = await api(`/api/admin/users/${state.selectedUserId}`, {
        method: "DELETE",
      });
      const deletedUsername = payload?.deletedUser?.username || state.selectedUser.username;
      state.selectedUserId = null;
      state.selectedUser = null;
      state.selectedUserTokens = [];
      renderDetailPanel();
      await loadAdminData({ preserveSelected: false });
      showStatus(`Account ${deletedUsername} deleted`);
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

function wireCreateUserForm() {
  els.createUserForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    const formData = new FormData(els.createUserForm);
    const payload = {
      username: formData.get("username"),
      fullName: formData.get("fullName"),
      email: formData.get("email"),
      role: formData.get("role"),
      teamMemberships: collectCreateTeamMemberships(),
    };

    try {
      const response = await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      els.createUserForm.reset();
      renderCreateTeamMembershipEditor();
      renderCreatedAccount(response);
      await loadAdminData({ preserveSelected: true });
      showStatus(
        response.emailSent === false && response.emailError
          ? `${response.message}. ${response.emailError}`
          : response.message || `Account ${response.user.username} created`,
        response.emailSent === false
      );
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

function wireTokenActions() {
  els.adminCreateTokenBtn.addEventListener("click", async () => {
    if (!state.selectedUserId) {
      showStatus("Select an account first", true);
      return;
    }

    try {
      const payload = await api(`/api/admin/users/${state.selectedUserId}/tokens`, {
        method: "POST",
        body: JSON.stringify({
          name: els.adminTokenName.value,
          expiresInDays: Number(els.adminTokenDays.value),
        }),
      });
      els.adminTokenName.value = "";
      els.adminTokenDays.value = 90;
      renderCreatedToken(payload);
      await loadAdminData({ preserveSelected: true });
      showStatus("API key created for account");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.adminRevokeAllTokensBtn.addEventListener("click", async () => {
    if (!state.selectedUserId) {
      showStatus("Select an account first", true);
      return;
    }

    try {
      await api(`/api/admin/users/${state.selectedUserId}/tokens/revoke-all`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      await loadAdminData({ preserveSelected: true });
      showStatus("All API keys revoked for account");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.adminUserTokenList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-revoke-token]");
    if (!button) {
      return;
    }

    try {
      await api(`/api/auth/tokens/${Number(button.dataset.revokeToken)}`, { method: "DELETE" });
      await loadAdminData({ preserveSelected: true });
      showStatus("API key revoked");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.tokensList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-revoke-global-token]");
    if (!button) {
      return;
    }

    try {
      await api(`/api/auth/tokens/${Number(button.dataset.revokeGlobalToken)}`, { method: "DELETE" });
      await loadAdminData({ preserveSelected: true });
      showStatus("API key revoked");
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

function wireBackupActions() {
  els.createBackupBtn.addEventListener("click", async () => {
    try {
      const payload = await api("/api/admin/backups", {
        method: "POST",
        body: JSON.stringify({ label: els.backupLabel.value.trim() }),
      });
      els.backupLabel.value = "";
      await loadAdminData({ preserveSelected: true });
      showStatus(`Backup created: ${payload.backup.fileName}`);
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.uploadBackupBtn.addEventListener("click", async () => {
    const file = els.backupFile.files?.[0];
    if (!file) {
      showStatus("Choose a backup file first", true);
      return;
    }

    try {
      const token = getToken();
      const response = await fetch("/api/admin/backups/upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "X-Backup-Name": file.name,
          "X-Backup-Label": els.backupLabel.value.trim(),
        },
        body: await file.arrayBuffer(),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || `Upload failed (${response.status})`);
      }

      els.backupFile.value = "";
      els.backupLabel.value = "";
      await loadAdminData({ preserveSelected: true });
      showStatus(`Backup uploaded: ${payload.backup.fileName}`);
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.backupList.addEventListener("click", async (event) => {
    const downloadButton = event.target.closest("[data-download-backup]");
    const restoreButton = event.target.closest("[data-restore-backup]");
    const deleteButton = event.target.closest("[data-delete-backup]");

    try {
      if (downloadButton) {
        await downloadBackup(downloadButton.dataset.downloadBackup);
        showStatus("Backup downloaded");
        return;
      }

      if (restoreButton) {
        const fileName = restoreButton.dataset.restoreBackup;
        if (!window.confirm(`Restore the full database from ${fileName}? A safety backup will be created first.`)) {
          return;
        }
        const payload = await api(`/api/admin/backups/${encodeURIComponent(fileName)}/restore`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        sessionStorage.setItem(
          "lims_restore_notice",
          `${payload.message}. Safety backup: ${payload.safetyBackup.fileName}. Please sign in again.`
        );
        setToken(null);
        window.location.href = "/login.html?restored=1";
        return;
      }

      if (deleteButton) {
        const fileName = deleteButton.dataset.deleteBackup;
        if (!window.confirm(`Delete backup ${fileName}? This cannot be undone.`)) {
          return;
        }
        await api(`/api/admin/backups/${encodeURIComponent(fileName)}`, { method: "DELETE" });
        await loadAdminData({ preserveSelected: true });
        showStatus(`Backup deleted: ${fileName}`);
      }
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
    state.tokensTableTools = createDataTableController({
      table: els.tokensList.closest("table"),
      searchInput: els.tokensQuery,
    });
    state.backupsTableTools = createDataTableController({
      table: els.backupList.closest("table"),
      searchInput: els.backupQuery,
    });
    wirePendingActions();
    wireCreateUserForm();
    wireUserListActions();
    wireFormSubmit();
    wireDeleteUserAction();
    wireTokenActions();
    wireBackupActions();
    await loadAdminData({ preserveSelected: false });
  } catch (error) {
    showStatus(error.message, true);
  }
}

init();
