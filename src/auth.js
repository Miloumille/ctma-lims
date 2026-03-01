import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

const ITERATIONS = 150_000;
const KEY_LENGTH = 32;
const DIGEST = "sha256";

export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(password, salt, ITERATIONS, KEY_LENGTH, DIGEST).toString("hex");
  return `pbkdf2$${ITERATIONS}$${salt}$${hash}`;
}

export function verifyPassword(password, storedHash) {
  const [scheme, iterations, salt, expectedHash] = String(storedHash).split("$");
  if (scheme !== "pbkdf2" || !iterations || !salt || !expectedHash) {
    return false;
  }

  const derived = pbkdf2Sync(password, salt, Number(iterations), KEY_LENGTH, DIGEST).toString("hex");
  const a = Buffer.from(derived, "hex");
  const b = Buffer.from(expectedHash, "hex");

  if (a.length !== b.length) {
    return false;
  }

  return timingSafeEqual(a, b);
}

export function generateSessionToken() {
  return randomBytes(32).toString("base64url");
}

export function generateApiToken() {
  return `lims_pat_${randomBytes(36).toString("base64url")}`;
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
