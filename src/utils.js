import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendText(res, statusCode, text, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

export async function parseJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON payload");
  }
}

export async function parseRawBody(req, options = {}) {
  const maxBytes = Number(options.maxBytes || 0);
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (maxBytes > 0 && totalBytes > maxBytes) {
      throw new Error("Payload too large");
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

export function nowIso() {
  return new Date().toISOString();
}

export function plusHoursIso(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

export function generateCode(prefix) {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const randomPart = randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-${stamp}-${randomPart}`;
}

export async function serveStaticFile(res, filePath) {
  try {
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".ico": "image/x-icon",
    };

    const body = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": mimeMap[ext] || "application/octet-stream",
      "Content-Length": body.length,
    });
    res.end(body);
  } catch {
    sendText(res, 404, "Not found");
  }
}

export function compilePath(template) {
  const keys = [];
  const escaped = template
    .split("/")
    .map((segment) => {
      if (segment.startsWith(":")) {
        keys.push(segment.slice(1));
        return "([^/]+)";
      }

      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");

  return {
    keys,
    regex: new RegExp(`^${escaped}$`),
  };
}

export function pickSourceTypeId(input) {
  if (typeof input?.sourceTypeId === "number") {
    return { by: "id", value: input.sourceTypeId };
  }

  if (typeof input?.sourceTypeCode === "string" && input.sourceTypeCode.trim()) {
    const normalizedCode = input.sourceTypeCode.trim().toUpperCase();
    return { by: "code", value: normalizedCode === "ANIMAL" ? "MOSQ" : normalizedCode };
  }

  return null;
}

export function normalizeList(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value;
}
