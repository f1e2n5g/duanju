import { finishSubmissions } from "../services/background-submission";
import { Hono, type Context } from "hono";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { JobClaim, JobComplete, JobFail, JobHeartbeat, JobOutputs } from "../../shared/schemas";
import { MINUTE, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { sha256Hex } from "../lib/crypto";
import { auditStmt } from "../lib/audit";
import { rateLimit } from "../lib/rate-limit";
import { validateHls, type ResourceRef } from "../media/hls";
import { serveR2Object } from "../media/range";

/**
 * 离线媒体处理工具专用接口（规格 05 §10）。
 * 认证：Authorization: Bearer <处理凭证>，凭证只具备 media.process 能力，绑定领取的任务与租约。
 */
export const internalMediaRoutes = new Hono<AppBindings>();
const LEASE = 15 * MINUTE;

interface Principal {
  id: string;
  name: string;
}
interface JobRow {
  id: string;
  asset_id: string;
  recipe_key: string;
  status: string;
  claimed_by: string | null;
  lease_until: number | null;
  attempts: number;
  max_attempts: number;
  output_version_id: string | null;
}

async function principal(c: Context<AppBindings>): Promise<Principal> {
  const auth = c.req.header("Authorization") ?? "";
  const m = auth.match(/^Bearer (wkmp_[A-Za-z0-9_-]{20,100})$/);
  if (!m) throw new AppError("AUTH_REQUIRED");
  const now = nowMs();
  const p = await c.env.DB.prepare(
    `SELECT id, name, capabilities, last_used_at FROM service_principals WHERE token_hash = ?1 AND revoked_at IS NULL AND expires_at > ?2`,
  )
    .bind(await sha256Hex(m[1]!), now)
    .first<{ id: string; name: string; capabilities: string; last_used_at: number | null }>();
  if (!p || !(JSON.parse(p.capabilities) as string[]).includes("media.process")) throw new AppError("AUTH_REQUIRED");
  await rateLimit(c.env.DB, `svc:${p.id}`, 6000, 10 * MINUTE);
  if (!p.last_used_at || now - p.last_used_at > MINUTE) await c.env.DB.prepare(`UPDATE service_principals SET last_used_at = ?2 WHERE id = ?1`).bind(p.id, now).run();
  return { id: p.id, name: p.name };
}

/** 任务必须由本凭证领取、租约有效、状态允许 */
async function leasedJob(c: Context<AppBindings>, p: Principal, statuses: string[]): Promise<JobRow> {
  const job = await c.env.DB.prepare(`SELECT * FROM media_jobs WHERE id = ?1`).bind(c.req.param("id")).first<JobRow>();
  if (!job || job.claimed_by !== p.id) throw new AppError("RESOURCE_NOT_FOUND");
  if (!statuses.includes(job.status)) throw new AppError("INVALID_STATE_TRANSITION", { status: job.status });
  if (!job.lease_until || job.lease_until <= nowMs()) throw new AppError("INVALID_STATE_TRANSITION", { reason: "lease_expired" });
  return job;
}

const svcActor = (p: Principal) => ({ userId: null, principal: p.id });

internalMediaRoutes.post("/claim", async (c) => {
  const p = await principal(c);
  const body = await parseJson(c, JobClaim);
  const db = c.env.DB;
  const now = nowMs();
  const placeholders = body.recipes.map((_, i) => `?${i + 4}`).join(",");
  const job = await db
    .prepare(
      `UPDATE media_jobs SET status = 'claimed', claimed_by = ?1, lease_until = ?2, attempts = attempts + 1, output_version_id = NULL,
         progress_stage = NULL, progress_percent = NULL, error_code = NULL, error_message = NULL, updated_at = ?3
       WHERE id = (SELECT id FROM media_jobs WHERE status = 'queued' AND attempts < max_attempts AND recipe_key IN (${placeholders}) ORDER BY created_at LIMIT 1)
         AND status = 'queued'
       RETURNING id, asset_id, recipe_key, attempts, lease_until`,
    )
    .bind(p.id, now + LEASE, now, ...body.recipes)
    .first<{ id: string; asset_id: string; recipe_key: string; attempts: number; lease_until: number }>();
  if (!job) return ok(c, { job: null });
  const asset = await db.prepare(`SELECT id, original_name, actual_format, size_bytes FROM media_assets WHERE id = ?1`).bind(job.asset_id).first<{ id: string; original_name: string; actual_format: string; size_bytes: number }>();
  await auditStmt(db, { actor: null, action: "media.job_claimed", targetType: "media_job", targetId: job.id, after: { ...svcActor(p), attempt: job.attempts }, requestId: c.get("requestId"), at: now }).run();
  return ok(c, {
    job: {
      id: job.id,
      recipe_key: job.recipe_key,
      recipe_version: 1,
      attempt: job.attempts,
      lease_until: iso(job.lease_until),
      source: { format: asset!.actual_format, size_bytes: asset!.size_bytes, original_name: asset!.original_name },
    },
  });
});

internalMediaRoutes.post("/:id/heartbeat", async (c) => {
  const p = await principal(c);
  const job = await leasedJob(c, p, ["claimed", "uploading"]);
  const body = await parseJson(c, JobHeartbeat);
  const now = nowMs();
  const r = await c.env.DB.prepare(
    `UPDATE media_jobs SET lease_until = ?2, progress_stage = ?3, progress_percent = ?4, progress_reported_at = ?5, updated_at = ?5
     WHERE id = ?1 AND claimed_by = ?6 AND status IN ('claimed','uploading')`,
  )
    .bind(job.id, now + LEASE, body.stage, body.percent, now, p.id)
    .run();
  if (r.meta.changes !== 1) throw new AppError("INVALID_STATE_TRANSITION");
  return ok(c, { lease_until: iso(now + LEASE) });
});

// 只能读取该任务绑定的隔离源文件
internalMediaRoutes.on(["GET", "HEAD"], "/:id/source", async (c) => {
  const p = await principal(c);
  const job = await leasedJob(c, p, ["claimed"]);
  const asset = await c.env.DB.prepare(`SELECT storage_key, size_bytes, actual_format FROM media_assets WHERE id = ?1`).bind(job.asset_id).first<{ storage_key: string; size_bytes: number; actual_format: string }>();
  if (!asset) throw new AppError("RESOURCE_NOT_FOUND");
  return serveR2Object(c.req.raw, c.env.UPLOAD_BUCKET, asset.storage_key, { size: asset.size_bytes, mime: asset.actual_format, etag: job.asset_id, cacheControl: "no-store" });
});

// 登记输出清单：服务端建立新的媒体版本与版本化前缀
internalMediaRoutes.post("/:id/outputs", async (c) => {
  const p = await principal(c);
  const job = await leasedJob(c, p, ["claimed", "uploading"]);
  const body = await parseJson(c, JobOutputs);
  const db = c.env.DB;
  if (job.output_version_id) {
    const pending = await db.prepare(`SELECT relative_path FROM media_resources WHERE media_version_id = ?1 AND uploaded_at IS NULL`).bind(job.output_version_id).all<{ relative_path: string }>();
    return ok(c, { media_version_id: job.output_version_id, pending_paths: pending.results.map((r) => r.relative_path), resumed: true });
  }
  const paths = new Set(body.files.map((f) => f.relative_path));
  if (paths.size !== body.files.length) throw new AppError("VALIDATION_FAILED", { reason: "duplicate_paths" });
  const master = body.files.find((f) => f.relative_path === body.master_path);
  if (!master || master.resource_type !== "master_playlist") throw new AppError("VALIDATION_FAILED", { reason: "master_missing" });
  const total = body.files.reduce((s, f) => s + f.size_bytes, 0);
  if (total > 8 * 1024 * 1024 * 1024) throw new AppError("FILE_TOO_LARGE");
  const now = nowMs();
  const versionId = newId("mv");
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO media_versions (id, asset_id, job_id, recipe_key, processing_status, master_path, duration_ms, width, height, has_audio, qualities_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'processing', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`,
      )
      .bind(versionId, job.asset_id, job.id, job.recipe_key, body.master_path, body.media.duration_ms, body.media.width, body.media.height, body.media.has_audio ? 1 : 0, JSON.stringify(body.media.qualities), now),
    db
      .prepare(`UPDATE media_jobs SET status = 'uploading', output_version_id = ?2, lease_until = ?3, updated_at = ?4 WHERE id = ?1 AND claimed_by = ?5 AND status = 'claimed' AND output_version_id IS NULL`)
      .bind(job.id, versionId, now + LEASE, now, p.id),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ];
  for (const f of body.files) {
    stmts.push(
      db
        .prepare(`INSERT INTO media_resources (id, media_version_id, relative_path, resource_type, storage_key, mime, size_bytes, sha256) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
        .bind(newId("mr"), versionId, f.relative_path, f.resource_type, `media/${versionId}/${f.relative_path}`, f.mime, f.size_bytes, f.sha256),
    );
  }
  // 版本、任务状态与全部资源登记在同一事务中；单次调用的查询数受 Workers 限制，故文件数上限 900
  if (body.files.length > 900) throw new AppError("VALIDATION_FAILED", { reason: "too_many_files", max: 900 });
  await runBatch(db, stmts);
  return ok(c, { media_version_id: versionId, upload_prefix: `/api/v1/internal/media/jobs/${job.id}/files/`, pending_paths: [...paths] }, 201);
});

// 上传单个衍生文件（≤32 MiB，分片/清单/封面），服务端核对大小与 SHA-256
internalMediaRoutes.put("/:id/files/*", async (c) => {
  const p = await principal(c);
  const job = await leasedJob(c, p, ["uploading"]);
  const prefix = `/api/v1/internal/media/jobs/${job.id}/files/`;
  const rel = decodeURIComponent(c.req.path.slice(prefix.length));
  const db = c.env.DB;
  const res = await db
    .prepare(`SELECT id, storage_key, mime, size_bytes, sha256 FROM media_resources WHERE media_version_id = ?1 AND relative_path = ?2`)
    .bind(job.output_version_id, rel)
    .first<{ id: string; storage_key: string; mime: string; size_bytes: number; sha256: string }>();
  if (!res) throw new AppError("RESOURCE_NOT_FOUND", { reason: "path_not_registered" });
  const len = Number(c.req.header("Content-Length") ?? "-1");
  if (len !== res.size_bytes) throw new AppError("VALIDATION_FAILED", { reason: "size_mismatch" });
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength !== res.size_bytes) throw new AppError("VALIDATION_FAILED", { reason: "size_mismatch" });
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (digest !== res.sha256) throw new AppError("VALIDATION_FAILED", { reason: "sha256_mismatch" });
  await c.env.MEDIA_BUCKET.put(res.storage_key, buf, { httpMetadata: { contentType: res.mime }, sha256: digest });
  await db.prepare(`UPDATE media_resources SET uploaded_at = ?2 WHERE id = ?1`).bind(res.id, nowMs()).run();
  return ok(c, { relative_path: rel, stored: true });
});

// 完成：进入 validating，后端核对全部对象与清单引用后才设为 ready
internalMediaRoutes.post("/:id/complete", async (c) => {
  const p = await principal(c);
  const job = await leasedJob(c, p, ["uploading"]);
  const body = await parseJson(c, JobComplete);
  const db = c.env.DB;
  const now = nowMs();
  const version = await db.prepare(`SELECT id, master_path FROM media_versions WHERE id = ?1`).bind(job.output_version_id).first<{ id: string; master_path: string }>();
  if (!version || version.master_path !== body.master_path) throw new AppError("VALIDATION_FAILED", { reason: "master_mismatch" });
  await runBatch(db, [
    db.prepare(`UPDATE media_jobs SET status = 'validating', updated_at = ?2 WHERE id = ?1 AND status = 'uploading' AND claimed_by = ?3`).bind(job.id, now, p.id),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE media_versions SET processing_status = 'validating', updated_at = ?2 WHERE id = ?1 AND processing_status = 'processing'`).bind(version.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);
  const rows = await db.prepare(`SELECT relative_path, resource_type, storage_key, size_bytes, uploaded_at FROM media_resources WHERE media_version_id = ?1`).bind(version.id).all<ResourceRef>();
  const map = new Map(rows.results.map((r) => [r.relative_path, r]));
  const errors = await validateHls(c.env.MEDIA_BUCKET, version.master_path, map);
  const done = nowMs();
  if (errors.length) {
    await runBatch(db, [
      db.prepare(`UPDATE media_versions SET processing_status = 'failed', failure_reason = ?2, updated_at = ?3 WHERE id = ?1`).bind(version.id, errors.slice(0, 5).join("；").slice(0, 500), done),
      db.prepare(`UPDATE media_jobs SET status = 'failed', error_code = 'OUTPUT_INVALID', error_message = ?2, lease_until = NULL, updated_at = ?3 WHERE id = ?1`).bind(job.id, errors[0]!.slice(0, 500), done),
      auditStmt(db, { actor: null, action: "media.output_rejected", targetType: "media_version", targetId: version.id, after: { ...svcActor(p), errors: errors.slice(0, 10) }, result: "failed", requestId: c.get("requestId"), at: done }),
    ]);
    throw new AppError("VALIDATION_FAILED", errors.slice(0, 20).map((m) => ({ path: "", message: m, code: "hls" })));
  }
  await runBatch(db, [
    db.prepare(`UPDATE media_versions SET processing_status = 'ready', ready_at = ?2, updated_at = ?2 WHERE id = ?1 AND processing_status = 'validating'`).bind(version.id, done),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE media_jobs SET status = 'succeeded', progress_percent = 100, lease_until = NULL, updated_at = ?2 WHERE id = ?1`).bind(job.id, done),
    auditStmt(db, { actor: null, action: "media.version_ready", targetType: "media_version", targetId: version.id, after: { ...svcActor(p), media_job_id: job.id, resources: map.size }, requestId: c.get("requestId"), at: done }),
  ]);
  await finishSubmissions(db);
  return ok(c, { media_version_id: version.id, processing_status: "ready" });
});

internalMediaRoutes.post("/:id/fail", async (c) => {
  const p = await principal(c);
  const job = await leasedJob(c, p, ["claimed", "uploading"]);
  const body = await parseJson(c, JobFail);
  const db = c.env.DB;
  const now = nowMs();
  const retry = body.retryable && job.attempts < job.max_attempts;
  await runBatch(db, [
    db
      .prepare(`UPDATE media_jobs SET status = ?2, claimed_by = CASE WHEN ?2 = 'queued' THEN NULL ELSE claimed_by END, lease_until = NULL, error_code = ?3, error_message = ?4, updated_at = ?5 WHERE id = ?1 AND claimed_by = ?6`)
      .bind(job.id, retry ? "queued" : "failed", body.error_code, body.message, now, p.id),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE media_versions SET processing_status = 'failed', failure_reason = ?2, updated_at = ?3 WHERE job_id = ?1 AND processing_status IN ('processing','validating')`).bind(job.id, body.error_code, now),
    auditStmt(db, { actor: null, action: "media.job_failed", targetType: "media_job", targetId: job.id, after: { ...svcActor(p), error_code: body.error_code, requeued: retry }, result: "failed", requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { media_job_id: job.id, status: retry ? "queued" : "failed" });
});
