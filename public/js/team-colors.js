export const TEAM_COLOR_PALETTE = [
  { bg: "#fde2e4", strong: "#8f4d59" },
  { bg: "#fff1d6", strong: "#8d6640" },
  { bg: "#e8f8e3", strong: "#4f7a46" },
  { bg: "#dff5ee", strong: "#3f7d6a" },
  { bg: "#deefff", strong: "#416f98" },
  { bg: "#e5e4ff", strong: "#514f8a" },
  { bg: "#f3e1ff", strong: "#6e4f86" },
  { bg: "#ffe3f0", strong: "#8c4f72" },
  { bg: "#eaf3d8", strong: "#5e7a40" },
  { bg: "#dff7f7", strong: "#3f7878" },
];

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function normalizeTeamId(teamId) {
  const parsed = Number(teamId);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
}

export function getTeamColorSpec(teamId) {
  return getTeamColorSpecWithOverride(teamId, null);
}

function normalizeColorKey(colorKey) {
  const parsed = Number(colorKey);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > TEAM_COLOR_PALETTE.length) {
    return null;
  }
  return parsed;
}

function getTeamColorSpecWithOverride(teamId, colorKey = null) {
  const explicitColorKey = normalizeColorKey(colorKey);
  if (explicitColorKey) {
    return TEAM_COLOR_PALETTE[explicitColorKey - 1];
  }

  const normalized = normalizeTeamId(teamId);
  if (!normalized) {
    return { bg: "#e8eef6", strong: "#4b6280" };
  }

  const index = (normalized - 1) % TEAM_COLOR_PALETTE.length;
  return TEAM_COLOR_PALETTE[index];
}

export function getTeamColorStyle(teamId, colorKey = null) {
  const spec = getTeamColorSpecWithOverride(teamId, colorKey);
  return `--team-color:${spec.bg};--team-color-strong:${spec.strong};`;
}

export function renderTeamBadge(teamId, label, colorKey = null) {
  const safeLabel = escapeHtml(label);
  const cssVars = getTeamColorStyle(teamId, colorKey);
  return `<span class="team-badge" style="${cssVars}"><span class="team-badge-dot"></span>${safeLabel}</span>`;
}
