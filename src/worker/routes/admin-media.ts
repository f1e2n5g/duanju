import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { decide, hasRole, requirePermission } from "../auth/authz";
import { requireRecentAuth, requireStaff } from "../auth/session";
import { MediaJobCreate, ProcessingCredentialCreate } from "../../shared/schemas";
import { DAY, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { randomToken, sha256Hex } from "../lib/crypto";
import { auditStmt } from "../lib/audit";
import { serveR2Object } from "../media/range";
import { withIdempotency } from "../lib/idempotency";

export const adminMediaRoutes = new Hono<AppBindings>();

adminMediaRoutes.get("/media/:assetId/original", async (c) => {
  const actor = requireStaff(c);
  if (!hasRole(actor, "owner")) throw new AppError("PERMISSION_DENIED");
  const id = c.req.param("assetId");
  const asset = await c.env.DB.prepare(
    `SELECT storage_key, original_name, size_bytes FROM media_assets WHERE id = ?1 AND validation_status = 'valid'`,
  ).bind(id).first<{ storage_key: string; original_name: string; size_bytes: number }>();
  if (!asset) throw new AppError("RESOURCE_NOT_FOUND");
  const response = await serveR2Object(c.req.raw, c.env.UPLOAD_BUCKET, asset.storage_key, {
    size: asset.size_bytes, mime: "application/octet-stream", etag: id, cacheControl: "private, no-store",
  });
  if (response.status === 404) throw new AppError("RESOURCE_NOT_FOUND");
  if (response.ok) {
    const filename = encodeURIComponent(asset.original_name).replace(/'/g, "%27");
    response.headers.set("Content-Disposition", `attachment; filename*=UTF-8''${filename}`);
  }
  return response;
});

// ── 处理任务 ───────────────────────────────────────────────────
adminMediaRoutes.get("/media/jobs", async (c) => {
  const actor = requireStaff(c);
  const d = decide(actor, "media.process");
  const up = decide(actor, "media.upload_official");
  if (!d.allowed && !up.allowed) throw new AppError("PERMISSION_DENIED");
  const rows = await c.env.DB.prepare(
    `SELECT j.id, j.status, j.attempts, j.max_attempts, j.progress_stage, j.progress_percent, j.progress_reported_at, j.error_code, j.error_message,
            j.created_at, j.output_version_id, a.original_name, a.size_bytes, a.content_id, a.series_id, a.origin, sp.name AS worker_name,
            u.login_name AS uploader_login, u.status AS uploader_status, pi.display_name AS uploader_name,
            EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status = 'active') AS uploader_is_staff
     FROM media_jobs j JOIN media_assets a ON a.id = j.asset_id LEFT JOIN service_principals sp ON sp.id = j.claimed_by
     LEFT JOIN users u ON u.id = a.owner_user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
     WHERE (?1 = '' OR a.origin = ?1)
     ORDER BY j.created_at DESC LIMIT 200`,
  )
    .bind(["official", "fan"].includes(c.req.query("origin") ?? "") ? c.req.query("origin") : "")
    .all<Record<string, unknown> & { series_id: string | null; created_at: number; progress_reported_at: number | null }>();
  const scope = d.mode === "all" || up.mode === "all" ? null : [...(d.seriesIds ?? []), ...(up.seriesIds ?? [])];
  return ok(
    c,
    rows.results
      .filter((r) => scope === null || (r.series_id && scope.includes(r.series_id)))
      .map((r) => ({ ...r, created_at: iso(r.created_at), progress_reported_at: iso(r.progress_reported_at) })),
  );
});

// 重新处理（失败后重试，或换配方）：建立新任务，旧输出不被覆盖
adminMediaRoutes.post("/media/:assetId/jobs", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const asset = await db.prepare(`SELECT id, series_id, validation_status FROM media_assets WHERE id = ?1`).bind(c.req.param("assetId")).first<{ id: string; series_id: string | null; validation_status: string }>();
  if (!asset) throw new AppError("RESOURCE_NOT_FOUND");
  const canProcess = decide(actor, "media.process").allowed;
  if (!canProcess) requirePermission(actor, "media.upload_official", { seriesId: asset.series_id ?? undefined, modes: ["all", "scope"] });
  await parseJson(c, MediaJobCreate);
  if (asset.validation_status !== "valid") throw new AppError("INVALID_STATE_TRANSITION", { reason: "asset_not_validated" });
  return withIdempotency(c, actor.userId, `media.job:${asset.id}`, await c.req.text(), async () => {
    const open = await db.prepare(`SELECT 1 FROM media_jobs WHERE asset_id = ?1 AND status IN ('queued','claimed','uploading','validating')`).bind(asset.id).first();
    if (open) throw new AppError("INVALID_STATE_TRANSITION", { reason: "job_in_progress" });
    const now = nowMs();
    const id = newId("mjb");
    await runBatch(db, [
      db.prepare(`INSERT INTO media_jobs (id, asset_id, recipe_key, status, requested_by, created_at, updated_at) VALUES (?1, ?2, 'hls_h264_v1', 'queued', ?3, ?4, ?4)`).bind(id, asset.id, actor.userId, now),
      auditStmt(db, { actor, action: "media.job_created", targetType: "media_job", targetId: id, after: { asset_id: asset.id }, requestId: c.get("requestId"), at: now }),
    ]);
    return { status: 201, data: { media_job_id: id, status: "queued" } };
  });
});

adminMediaRoutes.post("/media/jobs/:id/cancel", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "media.process");
  const db = c.env.DB;
  const now = nowMs();
  const id = c.req.param("id");
  await runBatch(db, [
    db.prepare(`UPDATE media_jobs SET status = 'cancelled', lease_until = NULL, updated_at = ?2 WHERE id = ?1 AND status IN ('queued','claimed','uploading')`).bind(id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE media_versions SET processing_status = 'cancelled', updated_at = ?2 WHERE job_id = ?1 AND processing_status IN ('queued','processing')`).bind(id, now),
    auditStmt(db, { actor, action: "media.job_cancelled", targetType: "media_job", targetId: id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { media_job_id: id, status: "cancelled" });
});

// ── 处理工具凭证（最小服务身份，只能领取媒体处理任务） ─────────────
adminMediaRoutes.get("/media/processing-credentials", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "media.process");
  const rows = await c.env.DB.prepare(
    `SELECT sp.id, sp.name, sp.expires_at, sp.revoked_at, sp.last_used_at, sp.created_at, u.login_name AS created_by_login
     FROM service_principals sp JOIN users u ON u.id = sp.created_by ORDER BY sp.created_at DESC LIMIT 50`,
  ).all<{ id: string; name: string; expires_at: number; revoked_at: number | null; last_used_at: number | null; created_at: number; created_by_login: string }>();
  const now = nowMs();
  return ok(
    c,
    rows.results.map((r) => ({
      ...r,
      status: r.revoked_at ? "revoked" : r.expires_at <= now ? "expired" : "active",
      expires_at: iso(r.expires_at),
      revoked_at: iso(r.revoked_at),
      last_used_at: iso(r.last_used_at),
      created_at: iso(r.created_at),
    })),
  );
});

adminMediaRoutes.post("/media/processing-credentials", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "media.process");
  requireRecentAuth(actor);
  const body = await parseJson(c, ProcessingCredentialCreate);
  const db = c.env.DB;
  const now = nowMs();
  const token = `wkmp_${randomToken()}`;
  const id = newId("svc");
  const expiresAt = now + body.expires_in_days * DAY;
  await runBatch(db, [
    db
      .prepare(`INSERT INTO service_principals (id, name, token_hash, capabilities, created_by, expires_at, created_at) VALUES (?1, ?2, ?3, '["media.process"]', ?4, ?5, ?6)`)
      .bind(id, body.name, await sha256Hex(token), actor.userId, expiresAt, now),
    auditStmt(db, { actor, action: "media.credential_created", targetType: "service_principal", targetId: id, after: { name: body.name, expires_at: iso(expiresAt) }, requestId: c.get("requestId"), at: now }),
  ]);
  // 令牌只在此处出现一次
  return ok(c, { id, name: body.name, token, expires_at: iso(expiresAt) }, 201);
});

adminMediaRoutes.delete("/media/processing-credentials/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "media.process");
  const db = c.env.DB;
  const now = nowMs();
  const id = c.req.param("id");
  await runBatch(db, [
    db.prepare(`UPDATE service_principals SET revoked_at = ?2, revoked_by = ?3 WHERE id = ?1 AND revoked_at IS NULL`).bind(id, now, actor.userId),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    // 撤销凭证后，该凭证领取中的任务退回队列
    db.prepare(`UPDATE media_jobs SET status = 'queued', claimed_by = NULL, lease_until = NULL, updated_at = ?2 WHERE claimed_by = ?1 AND status IN ('claimed','uploading')`).bind(id, now),
    auditStmt(db, { actor, action: "media.credential_revoked", targetType: "service_principal", targetId: id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id, revoked: true });
});
