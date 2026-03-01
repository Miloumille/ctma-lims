import { api, changePassword, logoutAll, updateCurrentUser } from "./api.js";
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
  currentPassword: document.getElementById("current-password"),
  newPassword: document.getElementById("new-password"),
  confirmPassword: document.getElementById("confirm-password"),
  logoutAllBtn: document.getElementById("logout-all-btn"),
};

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
      showStatus("Password updated");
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
