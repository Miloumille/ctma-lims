const VALID_MODE_CODES = ["PATIENT", "MOSQ", "MICRO", "ENV", "OTHER"];

export function normalizeModeCode(rawValue) {
  const normalized = String(rawValue || "")
    .trim()
    .toUpperCase();

  if (!normalized) {
    return null;
  }

  if (normalized === "ANIMAL") {
    return "MOSQ";
  }

  return VALID_MODE_CODES.includes(normalized) ? normalized : null;
}
