function normalizeCode(code) {
  return String(code || "").trim().toUpperCase();
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

const ICON_PATH_BY_TYPE = {
  PATIENT: "/assets/source-icons/patient.svg",
  MOSQ: "/assets/source-icons/mosquito.svg",
  MICRO: "/assets/source-icons/microorganism.svg",
  ENV: "/assets/source-icons/environment.svg",
  OTHER: "/assets/source-icons/other.svg",
};

function iconPathForCode(code) {
  const type = normalizeCode(code);
  return ICON_PATH_BY_TYPE[type] || ICON_PATH_BY_TYPE.OTHER;
}

export function sourceTypeIconSvg(code, size = 18) {
  const safeSize = Number(size) > 0 ? Number(size) : 14;
  const src = iconPathForCode(code);
  return `<img class="source-type-icon-img" src="${src}" width="${safeSize}" height="${safeSize}" alt="" draggable="false" />`;
}

export function sourceTypeIconBadgeHtml(code, label = "", size = 14) {
  const iconHtml = sourceTypeIconSvg(code, size);
  const text = String(label || "").trim();
  if (!text) {
    return `<span class="source-icon" data-source-code="${escapeHtml(code)}">${iconHtml}</span>`;
  }

  return `<span class="source-icon" data-source-code="${escapeHtml(code)}">${iconHtml}<span>${escapeHtml(text)}</span></span>`;
}
