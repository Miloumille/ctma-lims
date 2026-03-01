import { api, logout } from "./api.js";
import { sourceTypeIconBadgeHtml } from "./source-icons.js";

const MODE_KEY = "lims_mode";

const NAV_LINKS = [
  { href: "/sources.html", key: "sources", label: "Sources", side: "left" },
  { href: "/samples.html", key: "samples", label: "Samples", side: "left" },
  { href: "/experiments.html", key: "experiments", label: "Experiments", side: "left" },
  { href: "/geodata.html", key: "geodata", label: "GeoData", onlyModes: ["MOSQ"], side: "left" },
  { href: "/teams.html", key: "teams", label: "Teams", side: "right" },
  { href: "/admin.html", key: "admin", label: "Admin", side: "right" },
];

function getStoredMode() {
  return localStorage.getItem(MODE_KEY) || "PATIENT";
}

export function setActiveMode(mode) {
  localStorage.setItem(MODE_KEY, mode);
}

export function getActiveMode() {
  return getStoredMode();
}

export async function requireAuth() {
  try {
    const payload = await api("/api/auth/me", { method: "GET" });
    return payload.user;
  } catch {
    window.location.href = "/login.html";
    return null;
  }
}

function navHtml(activeKey, role, mode, side = "left") {
  return NAV_LINKS.filter((link) => {
    if (link.key === "admin" && role !== "ADMIN") {
      return false;
    }

    if (Array.isArray(link.onlyModes) && !link.onlyModes.includes(mode)) {
      return false;
    }

    if ((link.side || "left") !== side) {
      return false;
    }

    return true;
  })
    .map((link) => `<a class="nav-link ${link.key === activeKey ? "active" : ""}" href="${link.href}">${link.label}</a>`)
    .join("");
}

function initialsFromName(fullName) {
  const parts = String(fullName || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);

  if (!parts.length) {
    return "U";
  }

  return parts.map((part) => part[0].toUpperCase()).join("");
}

export async function wireShell({ activeKey, user, pageTitle, onModeChange }) {
  const title = document.getElementById("page-title");
  const userMeta = document.getElementById("user-meta");
  const profileAvatar = document.getElementById("profile-avatar");
  const navLeft = document.getElementById("top-nav");
  const topbarRight = document.querySelector(".topbar-right");
  let navRight = document.getElementById("top-nav-right");
  if (!navRight && topbarRight) {
    navRight = document.createElement("nav");
    navRight.id = "top-nav-right";
    navRight.className = "top-nav top-nav-right";
    topbarRight.prepend(navRight);
  }
  const modeSelect = document.getElementById("global-mode-select");
  const profileMenuBtn = document.getElementById("profile-menu-btn");
  const profileMenu = document.getElementById("profile-menu");
  const profileLogoutBtn = document.getElementById("profile-logout-btn");

  if (title) {
    title.textContent = pageTitle;
  }

  if (userMeta) {
    userMeta.textContent = `${user.fullName} (${user.role})`;
  }

  if (profileAvatar) {
    profileAvatar.textContent = initialsFromName(user.fullName);
  }

  if (navLeft) {
    navLeft.innerHTML = navHtml(activeKey, user.role, getStoredMode(), "left");
  }
  if (navRight) {
    navRight.innerHTML = navHtml(activeKey, user.role, getStoredMode(), "right");
  }

  if (profileMenuBtn && profileMenu) {
    const closeProfileMenu = () => profileMenu.classList.add("hidden");

    profileMenuBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      profileMenu.classList.toggle("hidden");
    });

    document.addEventListener("click", (event) => {
      if (!profileMenu.contains(event.target) && event.target !== profileMenuBtn && !profileMenuBtn.contains(event.target)) {
        closeProfileMenu();
      }
    });

    profileMenu.querySelectorAll("a").forEach((anchor) => {
      anchor.addEventListener("click", () => closeProfileMenu());
    });
  }

  if (profileLogoutBtn) {
    profileLogoutBtn.addEventListener("click", async () => {
      await logout();
      window.location.href = "/login.html";
    });
  }

  const sourceTypesPayload = await api("/api/source-types", { method: "GET" });
  const sourceTypes = sourceTypesPayload.sourceTypes;

  if (modeSelect) {
    const modeInline = modeSelect.closest(".mode-inline");
    let modeIcon = document.getElementById("global-mode-icon");
    if (!modeIcon && modeInline) {
      modeIcon = document.createElement("span");
      modeIcon.id = "global-mode-icon";
      modeIcon.className = "mode-icon-badge";
      modeInline.prepend(modeIcon);
    }

    const setModeIcon = (modeCode) => {
      if (!modeIcon) {
        return;
      }
      const type = sourceTypes.find((item) => item.code === modeCode);
      modeIcon.innerHTML = sourceTypeIconBadgeHtml(modeCode, "", 20);
      modeIcon.title = type?.name || modeCode;
      modeIcon.setAttribute("aria-label", type?.name || modeCode);
    };

    modeSelect.innerHTML = sourceTypes
      .map((type) => `<option value="${type.code}">${type.name}</option>`)
      .join("");

    let activeMode = getStoredMode();
    if (!sourceTypes.some((type) => type.code === activeMode)) {
      activeMode = sourceTypes[0]?.code || "PATIENT";
      setActiveMode(activeMode);
    }

    modeSelect.value = activeMode;
    setModeIcon(activeMode);

    if (navLeft) {
      navLeft.innerHTML = navHtml(activeKey, user.role, activeMode, "left");
    }
    if (navRight) {
      navRight.innerHTML = navHtml(activeKey, user.role, activeMode, "right");
    }
    if (typeof onModeChange === "function") {
      onModeChange(activeMode, sourceTypes);
    }

    modeSelect.addEventListener("change", () => {
      setActiveMode(modeSelect.value);
      setModeIcon(modeSelect.value);
      if (navLeft) {
        navLeft.innerHTML = navHtml(activeKey, user.role, modeSelect.value, "left");
      }
      if (navRight) {
        navRight.innerHTML = navHtml(activeKey, user.role, modeSelect.value, "right");
      }
      if (typeof onModeChange === "function") {
        onModeChange(modeSelect.value, sourceTypes);
      }
    });
  }
}

export function showStatus(message, isError = false) {
  const status = document.getElementById("status");
  if (!status) {
    return;
  }

  status.textContent = message || "";
  status.classList.toggle("error", Boolean(isError));
}
