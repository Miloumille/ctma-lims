import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DB_PATH, createDatabaseSnapshot, restoreDatabaseFromFile } from "./db.js";

export const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(DB_PATH), "backups");
export const BACKUP_UPLOAD_MAX_BYTES = Number(process.env.BACKUP_UPLOAD_MAX_BYTES || 512 * 1024 * 1024);

const REQUIRED_BACKUP_TABLES = ["users", "source_types", "sources"];
const BACKUP_KINDS = new Set(["manual", "upload", "pre_restore"]);

function formatTimestamp(date = new Date()) {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}

function slugifyLabel(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 48);
}

function sanitizeBackupFilename(filename) {
  const baseName = path.basename(String(filename || "").trim());
  if (!baseName || baseName.includes("..") || /[/\\]/.test(baseName)) {
    throw new Error("Invalid backup filename");
  }
  if (!/^[a-zA-Z0-9._-]+\.db$/i.test(baseName)) {
    throw new Error("Backup filename must end with .db");
  }
  return baseName;
}

function buildBackupFilename(kind, label = "") {
  const safeKind = BACKUP_KINDS.has(kind) ? kind : "manual";
  const stamp = formatTimestamp();
  const randomPart = randomBytes(3).toString("hex");
  const labelPart = slugifyLabel(label);
  return `${safeKind}-${stamp}-${randomPart}${labelPart ? `-${labelPart}` : ""}.db`;
}

function metadataPathFor(backupPath) {
  return `${backupPath}.meta.json`;
}

async function ensureBackupDir() {
  await mkdir(BACKUP_DIR, { recursive: true });
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function writeMetadata(filePath, metadata) {
  await writeFile(metadataPathFor(filePath), JSON.stringify(metadata, null, 2));
}

async function readMetadata(filePath) {
  try {
    return JSON.parse(await readFile(metadataPathFor(filePath), "utf-8"));
  } catch {
    return null;
  }
}

export async function validateBackupFile(filePath) {
  const probe = new DatabaseSync(filePath, { readOnly: true });
  try {
    const integrityRow = probe.prepare("PRAGMA integrity_check").get();
    const integrity = String(integrityRow?.integrity_check || "").trim().toLowerCase();
    if (integrity !== "ok") {
      throw new Error("Backup integrity check failed");
    }

    const tableNames = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
      .all()
      .map((row) => String(row.name));

    for (const requiredTable of REQUIRED_BACKUP_TABLES) {
      if (!tableNames.includes(requiredTable)) {
        throw new Error(`Backup is missing required table: ${requiredTable}`);
      }
    }

    return {
      integrity: "ok",
      tableCount: tableNames.length,
      tables: tableNames,
    };
  } finally {
    probe.close();
  }
}

async function toBackupEntry(fileName) {
  const resolvedName = sanitizeBackupFilename(fileName);
  const filePath = path.join(BACKUP_DIR, resolvedName);
  const fileStat = await stat(filePath);
  const metadata = await readMetadata(filePath);

  return {
    fileName: resolvedName,
    label: metadata?.label || null,
    kind: metadata?.kind || (resolvedName.startsWith("upload-") ? "upload" : resolvedName.startsWith("pre_restore-") ? "pre_restore" : "manual"),
    createdAt: metadata?.createdAt || fileStat.mtime.toISOString(),
    sizeBytes: fileStat.size,
    sha256: metadata?.sha256 || null,
    originalFileName: metadata?.originalFileName || null,
    createdByUserId: metadata?.createdByUserId || null,
    createdByUsername: metadata?.createdByUsername || null,
    validation: metadata?.validation || null,
    downloadUrl: `/api/admin/backups/${encodeURIComponent(resolvedName)}/download`,
  };
}

export async function listDatabaseBackups() {
  await ensureBackupDir();
  const fileNames = (await readdir(BACKUP_DIR))
    .filter((entry) => entry.toLowerCase().endsWith(".db"))
    .sort((left, right) => right.localeCompare(left));

  const entries = [];
  for (const fileName of fileNames) {
    entries.push(await toBackupEntry(fileName));
  }
  return entries.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

export async function getBackupEntry(fileName) {
  await ensureBackupDir();
  return toBackupEntry(fileName);
}

export function getBackupFilePath(fileName) {
  return path.join(BACKUP_DIR, sanitizeBackupFilename(fileName));
}

export async function createBackup({ label = "", kind = "manual", createdByUserId = null, createdByUsername = null } = {}) {
  await ensureBackupDir();
  const fileName = buildBackupFilename(kind, label);
  const filePath = path.join(BACKUP_DIR, fileName);

  createDatabaseSnapshot(filePath);
  const validation = await validateBackupFile(filePath);
  const sha256 = await computeFileSha256(filePath);
  const metadata = {
    fileName,
    label: String(label || "").trim() || null,
    kind,
    createdAt: new Date().toISOString(),
    sha256,
    createdByUserId,
    createdByUsername,
    validation: {
      integrity: validation.integrity,
      tableCount: validation.tableCount,
    },
  };
  await writeMetadata(filePath, metadata);
  return toBackupEntry(fileName);
}

export async function importBackupBuffer(buffer, {
  originalFileName = "uploaded-backup.db",
  label = "",
  createdByUserId = null,
  createdByUsername = null,
} = {}) {
  await ensureBackupDir();

  if (!Buffer.isBuffer(buffer) || buffer.length <= 0) {
    throw new Error("Uploaded backup file is empty");
  }
  if (buffer.length > BACKUP_UPLOAD_MAX_BYTES) {
    throw new Error(`Backup file exceeds the upload limit of ${Math.round(BACKUP_UPLOAD_MAX_BYTES / (1024 * 1024))} MB`);
  }

  const originalBaseName = path.basename(String(originalFileName || "uploaded-backup.db")).replace(/[^a-zA-Z0-9._-]+/g, "-");
  const fallbackLabel = label || originalBaseName.replace(/\.db$/i, "");
  const fileName = buildBackupFilename("upload", fallbackLabel);
  const filePath = path.join(BACKUP_DIR, fileName);

  await writeFile(filePath, buffer);
  try {
    const validation = await validateBackupFile(filePath);
    const sha256 = await computeFileSha256(filePath);
    const metadata = {
      fileName,
      label: String(label || "").trim() || originalBaseName,
      kind: "upload",
      createdAt: new Date().toISOString(),
      sha256,
      originalFileName: originalBaseName,
      createdByUserId,
      createdByUsername,
      validation: {
        integrity: validation.integrity,
        tableCount: validation.tableCount,
      },
    };
    await writeMetadata(filePath, metadata);
  } catch (error) {
    await rm(filePath, { force: true });
    await rm(metadataPathFor(filePath), { force: true });
    throw error;
  }

  return toBackupEntry(fileName);
}

export async function deleteBackup(fileName) {
  const filePath = getBackupFilePath(fileName);
  await rm(filePath, { force: true });
  await rm(metadataPathFor(filePath), { force: true });
}

export async function restoreBackup(fileName) {
  const filePath = getBackupFilePath(fileName);
  await validateBackupFile(filePath);
  restoreDatabaseFromFile(filePath);
  return toBackupEntry(fileName);
}

export async function getLiveDatabaseInfo() {
  const fileStat = await stat(DB_PATH);
  return {
    filePath: DB_PATH,
    sizeBytes: fileStat.size,
    updatedAt: fileStat.mtime.toISOString(),
  };
}
