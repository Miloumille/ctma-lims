import { api, changePassword, createApiToken, listApiTokens, logoutAll, revokeApiToken, updateCurrentUser } from "./api.js";
import { getActiveMode, requireAuth, setActiveMode, showStatus, wireShell } from "./shell.js";

const els = {
  profileForm: document.getElementById("profile-form"),
  username: document.getElementById("profile-username"),
  fullName: document.getElementById("profile-full-name"),
  email: document.getElementById("profile-email"),
  role: document.getElementById("profile-role"),
  prefForm: document.getElementById("preferences-form"),
  prefDefaultMode: document.getElementById("pref-default-mode"),
  prefDateFormat: document.getElementById("pref-date-format"),
  passwordForm: document.getElementById("password-form"),
  passwordRequired: document.getElementById("profile-password-required"),
  currentPassword: document.getElementById("current-password"),
  newPassword: document.getElementById("new-password"),
  confirmPassword: document.getElementById("confirm-password"),
  apiTokenForm: document.getElementById("api-token-form"),
  apiTokenName: document.getElementById("api-token-name"),
  apiTokenDays: document.getElementById("api-token-days"),
  apiTokenPassword: document.getElementById("api-token-password"),
  apiTokenCreated: document.getElementById("api-token-created"),
  apiTokenList: document.getElementById("api-token-list"),
  logoutAllBtn: document.getElementById("logout-all-btn"),
};

const state = {
  tokens: [],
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

function renderCreatedToken(payload = null) {
  if (!payload?.token) {
    els.apiTokenCreated.classList.add("hidden");
    els.apiTokenCreated.innerHTML = "";
    return;
  }

  els.apiTokenCreated.classList.remove("hidden");
  els.apiTokenCreated.innerHTML = `
    <div class="token-created-head">
      <strong>New API key</strong>
      <span class="muted">Visible only once</span>
    </div>
    <div class="token-created-value">${escapeHtml(payload.token)}</div>
  `;
}

function renderTokens() {
  if (!state.tokens.length) {
    els.apiTokenList.innerHTML = `<tr><td class="empty" colspan="7">No API keys yet.</td></tr>`;
    return;
  }

  els.apiTokenList.innerHTML = state.tokens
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

async function loadTokens() {
  const payload = await listApiTokens({ includeRevoked: true });
  state.tokens = Array.isArray(payload.tokens) ? payload.tokens : [];
  renderTokens();
}

function loadLocalPreferences() {
  const dateFormat = localStorage.getItem("lims_pref_date_format") || "locale";
  els.prefDateFormat.value = dateFormat;
}

function setAccountForm(user) {
  els.username.value = user.username || "";
  els.fullName.value = user.fullName || "";
  els.email.value = user.email || "";
  els.role.value = user.role || "";
}

async function init() {
  const user = await requireAuth();
  if (!user) {
    return;
  }

  try {
    await wireShell({
      activeKey: "profile",
      user,
      pageTitle: "Profile Settings",
      onModeChange: (mode, sourceTypes) => {
        const current = sourceTypes.some((type) => type.code === mode) ? mode : sourceTypes[0]?.code;
        if (current) {
          els.prefDefaultMode.innerHTML = sourceTypes
            .map((type) => `<option value="${type.code}">${type.name}</option>`)
            .join("");
          els.prefDefaultMode.value = current;
        }
      },
    });

    setAccountForm(user);
    loadLocalPreferences();
    els.prefDefaultMode.value = getActiveMode();
    const forcePasswordChange = new URLSearchParams(window.location.search).get("forcePasswordChange") === "1";
    if (user.forcePasswordChange || forcePasswordChange) {
      els.passwordRequired.classList.remove("hidden");
      els.passwordRequired.textContent = "Password change required before continuing.";
      showStatus("Password change required before continuing.", true);
    } else {
      els.passwordRequired.classList.add("hidden");
      els.passwordRequired.textContent = "";
    }
    await loadTokens();
  } catch (error) {
    showStatus(error.message, true);
    return;
  }

  els.profileForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    try {
      const updated = await updateCurrentUser({
        fullName: els.fullName.value,
        email: els.email.value,
      });

      setAccountForm(updated);
      showStatus("Profile updated");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.prefForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    setActiveMode(els.prefDefaultMode.value);
    localStorage.setItem("lims_pref_date_format", els.prefDateFormat.value);
    showStatus("Preferences saved");
  });

  els.passwordForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (els.newPassword.value !== els.confirmPassword.value) {
      showStatus("Password confirmation does not match", true);
      return;
    }

    try {
      await changePassword(els.currentPassword.value, els.newPassword.value);
      els.passwordForm.reset();
      els.passwordRequired.classList.add("hidden");
      els.passwordRequired.textContent = "";
      const url = new URL(window.location.href);
      url.searchParams.delete("forcePasswordChange");
      window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
      showStatus("Password updated");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.apiTokenForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    try {
      const payload = await createApiToken({
        name: els.apiTokenName.value,
        expiresInDays: Number(els.apiTokenDays.value),
        currentPassword: els.apiTokenPassword.value,
      });
      els.apiTokenForm.reset();
      els.apiTokenDays.value = 90;
      renderCreatedToken(payload);
      await loadTokens();
      showStatus("API key created");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.apiTokenList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-revoke-token]");
    if (!button) {
      return;
    }

    try {
      await revokeApiToken(Number(button.dataset.revokeToken));
      await loadTokens();
      showStatus("API key revoked");
    } catch (error) {
      showStatus(error.message, true);
    }
  });

  els.logoutAllBtn.addEventListener("click", async () => {
    try {
      await logoutAll();
      window.location.href = "/login.html";
    } catch (error) {
      showStatus(error.message, true);
    }
  });
}

init();
