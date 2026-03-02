import { readFile } from "node:fs/promises";

import {
  BACKUP_UPLOAD_MAX_BYTES,
  createBackup,
  deleteBackup,
  getBackupEntry,
  getBackupFilePath,
  getLiveDatabaseInfo,
  importBackupBuffer,
  listDatabaseBackups,
  restoreBackup,
} from "../backups.js";

export function registerBackupRoutes(deps) {
  const { addRoute, ApiError, ADMIN_ONLY_ROLES, logAudit } = deps;

  addRoute("GET", "/api/admin/backups", { auth: true, roles: ADMIN_ONLY_ROLES }, async () => {
    const [backups, liveDatabase] = await Promise.all([listDatabaseBackups(), getLiveDatabaseInfo()]);
    return {
      backups,
      liveDatabase,
      uploadLimitBytes: BACKUP_UPLOAD_MAX_BYTES,
    };
  });

  addRoute("POST", "/api/admin/backups", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const backup = await createBackup({
      label: ctx.body?.label || "",
      kind: "manual",
      createdByUserId: ctx.user.id,
      createdByUsername: ctx.user.username,
    });

    logAudit(ctx.user.id, "CREATE_DB_BACKUP", "DATABASE_BACKUP", backup.fileName, {
      fileName: backup.fileName,
      kind: backup.kind,
      sizeBytes: backup.sizeBytes,
      sha256: backup.sha256,
    });

    return { backup };
  });

  addRoute(
    "POST",
    "/api/admin/backups/upload",
    { auth: true, roles: ADMIN_ONLY_ROLES, bodyType: "raw", maxBodyBytes: BACKUP_UPLOAD_MAX_BYTES },
    async (ctx) => {
      const originalFileName = String(ctx.req.headers["x-backup-name"] || "uploaded-backup.db").trim() || "uploaded-backup.db";
      const label = String(ctx.req.headers["x-backup-label"] || "").trim();
      const backup = await importBackupBuffer(ctx.body, {
        originalFileName,
        label,
        createdByUserId: ctx.user.id,
        createdByUsername: ctx.user.username,
      });

      logAudit(ctx.user.id, "UPLOAD_DB_BACKUP", "DATABASE_BACKUP", backup.fileName, {
        fileName: backup.fileName,
        originalFileName,
        sizeBytes: backup.sizeBytes,
        sha256: backup.sha256,
      });

      return { backup };
    }
  );

  addRoute("GET", "/api/admin/backups/:fileName/download", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    let backup;
    try {
      backup = await getBackupEntry(ctx.params.fileName);
    } catch {
      throw new ApiError(404, "Backup not found");
    }

    const filePath = getBackupFilePath(backup.fileName);
    const body = await readFile(filePath).catch(() => null);
    if (!body) {
      throw new ApiError(404, "Backup not found");
    }

    ctx.res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": body.length,
      "Content-Disposition": `attachment; filename="${backup.fileName}"`,
      "Cache-Control": "no-store",
    });
    ctx.res.end(body);
    return null;
  });

  addRoute("POST", "/api/admin/backups/:fileName/restore", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    const requestedFileName = ctx.params.fileName;

    let existingBackup;
    try {
      existingBackup = await getBackupEntry(requestedFileName);
    } catch {
      throw new ApiError(404, "Backup not found");
    }

    const safetyBackup = await createBackup({
      label: `before-restore-${existingBackup.fileName}`,
      kind: "pre_restore",
      createdByUserId: ctx.user.id,
      createdByUsername: ctx.user.username,
    });

    const restoredBackup = await restoreBackup(requestedFileName);

    logAudit(ctx.user.id, "RESTORE_DB_BACKUP", "DATABASE_BACKUP", restoredBackup.fileName, {
      restoredFileName: restoredBackup.fileName,
      safetyBackupFileName: safetyBackup.fileName,
    });

    return {
      restoredBackup,
      safetyBackup,
      message: `Database restored from ${restoredBackup.fileName}`,
    };
  });

  addRoute("DELETE", "/api/admin/backups/:fileName", { auth: true, roles: ADMIN_ONLY_ROLES }, async (ctx) => {
    let backup;
    try {
      backup = await getBackupEntry(ctx.params.fileName);
    } catch {
      throw new ApiError(404, "Backup not found");
    }

    await deleteBackup(backup.fileName);
    logAudit(ctx.user.id, "DELETE_DB_BACKUP", "DATABASE_BACKUP", backup.fileName, {
      fileName: backup.fileName,
    });
    return { ok: true };
  });
}
