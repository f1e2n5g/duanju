import { Hono } from "hono";
import type { Actor, AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { decide, requirePermission } from "../auth/authz";
import { requireUser } from "../auth/session";
import { submissionEligibility } from "../services/kpi";
import { FAN_MAX_BYTES } from "./submissions";
import { UploadComplete, UploadCreate } from "../../shared/schemas";
import { HOUR, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { loadContent } from "../services/content";
import { loadSettings } from "../services/settings";
import { enforceMemberLimits, requireVerifiedEmail } from "../services/limits";
import { VIDEO_SNIFF_BYTES, sniffVideo } from "../media/sniff";

/**
 * 官方影片上传（规格 03 §4）。P0 采用“经 Worker 转发的 R2 multipart”：
 * 浏览器只持有登录会话，不取得任何 R2 凭证；每个分片请求都重新验证归属与状态。
 * 分片 32 MiB（低于 Workers 请求体上限），支持断点续传：已确认分片可查询，缺失分片重传。
 */
export const PART_SIZE = 32 * 1024 * 1024;
export const OFFICIAL_MAX_BYTES = 2 * 1024 * 1024 * 1024; // uploads.official_max_bytes
const UPLOAD_TTL = 24 * HOUR;
const IDLE_RELEASE_MS = 15 * 60_000; // 15 分钟没有任何分片进展的任务视为已放弃

/**
 * 释放本人已放弃的上传任务：同一作品的旧任务（新上传会取代它）、或 15 分钟没有进展的任务。
 * 手机端分片失败、关闭页面后，任务会一直占名额（24 小时有效），导致再也传不上去。
 */
async function releaseStaleUploads(db: D1Database, bucket: R2Bucket, userId: string, contentId: string, now: number): Promise<void> {
  const stale = await db
    .prepare(
      `SELECT id, object_key, multipart_upload_id FROM upload_sessions
        WHERE uploader_user_id = ?1 AND upload_status IN ('created','uploading') AND expires_at > ?2
          AND (content_id = ?3 OR updated_at < ?4)`,
    )
    .bind(userId, now, contentId, now - IDLE_RELEASE_MS)
    .all<{ id: string; object_key: string; multipart_upload_id: string | null }>();
  for (const s of stale.results) {
    if (s.multipart_upload_id) await bucket.resumeMultipartUpload(s.object_key, s.multipart_upload_id).abort().catch(() => undefined);
    await db
      .prepare(`UPDATE upload_sessions SET upload_status = 'cancelled', failure_reason = 'superseded_or_idle', updated_at = ?2 WHERE id = ?1 AND upload_status IN ('created','uploading')`)
      .bind(s.id, now)
      .run();
  }
}

export const uploadRoutes = new Hono<AppBindings>();

interface UploadRow {
  id: string;
  uploader_user_id: string;
  content_id: string;
  series_id: string | null;
  declared_file_name: string;
  declared_mime: string;
  declared_size: number;
  object_key: string;
  upload_status: string;
  multipart_upload_id: string | null;
  part_size: number;
  part_count: number;
  expires_at: number;
  failure_reason: string | null;
  version: number;
  created_at: number;
}

async function loadUpload(db: D1Database, actor: Actor, id: string): Promise<UploadRow> {
  const u = await db.prepare(`SELECT * FROM upload_sessions WHERE id = ?1`).bind(id).first<UploadRow>();
  if (!u) throw new AppError("RESOURCE_NOT_FOUND");
  const own = u.uploader_user_id === actor.userId;
  const d = decide(actor, "media.upload_official", u.series_id ?? undefined);
  // 他人上传任务只对全站素材管理者可见；按 ID 猜测不能越权
  if (!own && d.mode !== "all") throw new AppError("RESOURCE_NOT_FOUND");
  return u;
}

function expectedPartSize(u: UploadRow, n: number) {
  return n < u.part_count ? u.part_size : u.declared_size - u.part_size * (u.part_count - 1);
}

function uploadView(u: UploadRow, parts: Array<{ part_number: number; size_bytes: number }>) {
  const have = new Set(parts.map((p) => p.part_number));
  const missing: number[] = [];
  for (let i = 1; i <= u.part_count; i++) if (!have.has(i)) missing.push(i);
  return {
    upload_id: u.id,
    upload_status: u.upload_status,
    file_name: u.declared_file_name,
    size_bytes: u.declared_size,
    part_size: u.part_size,
    part_count: u.part_count,
    confirmed_parts: [...have].sort((a, b) => a - b),
    missing_parts: missing,
    failure_reason: u.failure_reason,
    expires_at: iso(u.expires_at),
    method: "worker_multipart",
    part_url_template: `/api/v1/uploads/${u.id}/parts/{part_number}`,
  };
}

uploadRoutes.post("/", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, UploadCreate);
  const content = await loadContent(db, body.content_id);
  const fan = content.origin === "fan";
  let s: Awaited<ReturnType<typeof loadSettings>>["values"] | null = null;
  if (fan) {
    // 粉丝只能为自己的投稿上传，且需满足投稿门槛
    if (content.created_by !== actor.userId || content.kind !== "fan_work") throw new AppError("PERMISSION_DENIED");
    s = (await loadSettings(db)).values;
    await requireVerifiedEmail(db, actor, "submission", s);
    if (!(await submissionEligibility(db, actor)).eligible) throw new AppError("PERMISSION_DENIED", { reason: "not_eligible" });
    if (body.size_bytes > FAN_MAX_BYTES) throw new AppError("FILE_TOO_LARGE", { max_bytes: FAN_MAX_BYTES });
  } else {
    if (!actor.staff) throw new AppError("PERMISSION_DENIED");
    requirePermission(actor, "media.upload_official", { seriesId: content.primary_series_id ?? undefined, modes: ["all", "scope"] });
    if (body.size_bytes > OFFICIAL_MAX_BYTES) throw new AppError("FILE_TOO_LARGE", { max_bytes: OFFICIAL_MAX_BYTES });
  }
  const now = nowMs();
  await releaseStaleUploads(db, c.env.UPLOAD_BUCKET, actor.userId, content.id, now);
  // 同时进行中的上传数：后台“频率限制 → 影片上传：每人同时进行中的上传最多”，工作人员不受限
  if (!actor.staff) {
    s ??= (await loadSettings(db)).values;
    const max = s["limits.max_active_uploads"];
    const active = await db
      .prepare(`SELECT COUNT(*) AS n FROM upload_sessions WHERE uploader_user_id = ?1 AND upload_status IN ('created','uploading','uploaded','validating') AND expires_at > ?2`)
      .bind(actor.userId, now)
      .first<{ n: number }>();
    if ((active?.n ?? 0) >= max) {
      throw new AppError("RATE_LIMITED", { reason: "too_many_active_uploads", max, user_message: `同时最多 ${max} 个影片在上传，请等前面的上传完成，或 15 分钟后再试` });
    }
  }
  // 名额检查通过后才计入每小时/每日上传次数，被拒绝的请求不消耗额度
  if (fan && s) await enforceMemberLimits(db, actor, "fan_upload", s);

  const id = newId("upl");
  const key = `${fan ? "fan" : "official"}/${content.id}/${id}/source`; // 服务端决定 key，客户端不能指定 bucket 或路径
  const partCount = Math.max(1, Math.ceil(body.size_bytes / PART_SIZE));
  const mpu = await c.env.UPLOAD_BUCKET.createMultipartUpload(key, { httpMetadata: { contentType: body.declared_mime } });
  const row: UploadRow = {
    id,
    uploader_user_id: actor.userId,
    content_id: content.id,
    series_id: content.primary_series_id,
    declared_file_name: body.file_name,
    declared_mime: body.declared_mime,
    declared_size: body.size_bytes,
    object_key: key,
    upload_status: "created",
    multipart_upload_id: mpu.uploadId,
    part_size: PART_SIZE,
    part_count: partCount,
    expires_at: now + UPLOAD_TTL,
    failure_reason: null,
    version: 1,
    created_at: now,
  };
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO upload_sessions (id, uploader_user_id, purpose, content_id, series_id, declared_file_name, declared_mime, declared_size, object_key,
           upload_status, multipart_upload_id, part_size, part_count, expires_at, version, created_at, updated_at, origin)
         VALUES (?1, ?2, 'official_video', ?3, ?4, ?5, ?6, ?7, ?8, 'created', ?9, ?10, ?11, ?12, 1, ?13, ?13, ?14)`,
      )
      .bind(id, actor.userId, content.id, content.primary_series_id, body.file_name, body.declared_mime, body.size_bytes, key, mpu.uploadId, PART_SIZE, partCount, row.expires_at, now, fan ? "fan" : "official"),
    auditStmt(db, { actor, action: "upload.create", targetType: "upload_session", targetId: id, after: { content_id: content.id, file_name: body.file_name, size_bytes: body.size_bytes }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, uploadView(row, []), 201);
});

uploadRoutes.get("/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const u = await loadUpload(db, actor, c.req.param("id"));
  const parts = await db.prepare(`SELECT part_number, size_bytes FROM upload_parts WHERE upload_id = ?1`).bind(u.id).all<{ part_number: number; size_bytes: number }>();
  return ok(c, uploadView(u, parts.results));
});

// 分片：原始字节，Content-Length 必须等于该分片的应有大小
uploadRoutes.put("/:id/parts/:n", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const u = await loadUpload(db, actor, c.req.param("id"));
  if (u.uploader_user_id !== actor.userId) throw new AppError("PERMISSION_DENIED");
  const n = Number(c.req.param("n"));
  const now = nowMs();
  if (!Number.isInteger(n) || n < 1 || n > u.part_count) throw new AppError("VALIDATION_FAILED", { reason: "invalid_part_number" });
  if (!["created", "uploading"].includes(u.upload_status)) throw new AppError("INVALID_STATE_TRANSITION");
  if (u.expires_at <= now) throw new AppError("INVALID_STATE_TRANSITION", { reason: "upload_expired" });
  const expected = expectedPartSize(u, n);
  // 记下分片被拒的原因，方便排查手机端（尤其 iPhone 相册影片）上传失败
  const partFail = async (reason: string, extra: Record<string, unknown>) => {
    await db.prepare(`UPDATE upload_sessions SET failure_reason = ?2, updated_at = ?3 WHERE id = ?1`).bind(u.id, `part${n}:${reason}:${JSON.stringify(extra)}`.slice(0, 200), now).run();
    throw new AppError("VALIDATION_FAILED", { reason, ...extra });
  };
  const header = c.req.header("Content-Length");
  if (!c.req.raw.body) return partFail("empty_body", { expected });
  let body: ReadableStream | ArrayBuffer = c.req.raw.body;
  if (header !== undefined) {
    if (Number(header) !== expected) return partFail("part_size_mismatch", { expected, got: Number(header) });
  } else {
    // 部分手机浏览器以分块方式发送、不带 Content-Length；R2 需要已知长度，先读入内存（单片最多 32 MiB）再核对
    body = await c.req.arrayBuffer();
    if (body.byteLength !== expected) return partFail("part_size_mismatch", { expected, got: body.byteLength });
  }
  const len = expected;
  const mpu = c.env.UPLOAD_BUCKET.resumeMultipartUpload(u.object_key, u.multipart_upload_id!);
  const part = await mpu.uploadPart(n, body);
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO upload_parts (upload_id, part_number, etag, size_bytes, uploaded_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (upload_id, part_number) DO UPDATE SET etag = excluded.etag, size_bytes = excluded.size_bytes, uploaded_at = excluded.uploaded_at`,
      )
      .bind(u.id, n, part.etag, len, now),
    db.prepare(`UPDATE upload_sessions SET upload_status = 'uploading', updated_at = ?2 WHERE id = ?1 AND upload_status IN ('created','uploading')`).bind(u.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);
  return ok(c, { part_number: n, etag: part.etag, size_bytes: len });
});

/** 读取文件头判断真实容器（扩展名与 MIME 都不可信；编码由转档工具处理，HEVC 等都可以） */
async function sniffFormat(bucket: R2Bucket, key: string): Promise<string | null> {
  const obj = await bucket.get(key, { range: { offset: 0, length: VIDEO_SNIFF_BYTES } });
  if (!obj) return null;
  return sniffVideo(new Uint8Array(await obj.arrayBuffer()));
}

uploadRoutes.post("/:id/complete", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const u = await loadUpload(db, actor, c.req.param("id"));
  if (u.uploader_user_id !== actor.userId) throw new AppError("PERMISSION_DENIED");
  const body = await parseJson(c, UploadComplete);
  const now = nowMs();
  if (u.upload_status === "validated") {
    const a = await db.prepare(`SELECT id FROM media_assets WHERE source_upload_id = ?1`).bind(u.id).first<{ id: string }>();
    return ok(c, { upload_id: u.id, upload_status: "validated", asset_id: a?.id ?? null });
  }
  if (u.upload_status !== "uploading") throw new AppError("INVALID_STATE_TRANSITION");
  const parts = await db.prepare(`SELECT part_number, etag FROM upload_parts WHERE upload_id = ?1 ORDER BY part_number`).bind(u.id).all<{ part_number: number; etag: string }>();
  const recorded = new Map(parts.results.map((p) => [p.part_number, p.etag]));
  if (body.parts.length !== u.part_count || body.parts.some((p) => recorded.get(p.part_number) !== p.etag) || recorded.size !== u.part_count) {
    throw new AppError("VALIDATION_FAILED", { reason: "parts_incomplete_or_mismatch" });
  }
  await runBatch(db, [
    db.prepare(`UPDATE upload_sessions SET upload_status = 'validating', updated_at = ?2 WHERE id = ?1 AND upload_status = 'uploading'`).bind(u.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);

  const reject = async (reason: string) => {
    await c.env.UPLOAD_BUCKET.delete(u.object_key).catch(() => undefined);
    await runBatch(db, [
      db.prepare(`UPDATE upload_sessions SET upload_status = 'rejected', failure_reason = ?2, updated_at = ?3 WHERE id = ?1`).bind(u.id, reason, now),
      auditStmt(db, { actor, action: "upload.rejected", targetType: "upload_session", targetId: u.id, after: { reason }, result: "failed", requestId: c.get("requestId"), at: now }),
    ]);
    throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason });
  };

  try {
    const mpu = c.env.UPLOAD_BUCKET.resumeMultipartUpload(u.object_key, u.multipart_upload_id!);
    await mpu.complete(body.parts.map((p) => ({ partNumber: p.part_number, etag: p.etag })).sort((a, b) => a.partNumber - b.partNumber));
  } catch (e) {
    await db.prepare(`UPDATE upload_sessions SET upload_status = 'failed', failure_reason = 'multipart_complete_failed', updated_at = ?2 WHERE id = ?1`).bind(u.id, now).run();
    throw new AppError("INVALID_STATE_TRANSITION", { reason: "multipart_complete_failed" });
  }
  // 核对实际对象存在、大小与真实格式
  const head = await c.env.UPLOAD_BUCKET.head(u.object_key);
  if (!head) return reject("object_missing");
  if (head.size !== u.declared_size) return reject("size_mismatch");
  const fmt = await sniffFormat(c.env.UPLOAD_BUCKET, u.object_key);
  // 以文件头为准：手机给的 MIME 常常不准（如 HEVC 的 .mov 报成 video/mp4、或为空），不再要求与声明一致
  if (!fmt) return reject("unrecognized_video_container");

  const assetId = newId("ast");
  const jobId = newId("mjb");
  await runBatch(db, [
    db.prepare(`UPDATE upload_sessions SET upload_status = 'validated', actual_size = ?2, detected_format = ?3, updated_at = ?4 WHERE id = ?1 AND upload_status = 'validating'`).bind(u.id, head.size, fmt, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db
      .prepare(
        `INSERT INTO media_assets (id, owner_user_id, purpose, content_id, series_id, source_upload_id, storage_key, original_name, actual_format, size_bytes, validation_status, created_at, origin)
         VALUES (?1, ?2, 'official_video', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'valid', ?10, (SELECT origin FROM upload_sessions WHERE id = ?5))`,
      )
      .bind(assetId, u.uploader_user_id, u.content_id, u.series_id, u.id, u.object_key, u.declared_file_name, fmt, head.size, now),
    db
      .prepare(`INSERT INTO media_jobs (id, asset_id, recipe_key, status, requested_by, created_at, updated_at) VALUES (?1, ?2, 'hls_h264_v1', 'queued', ?3, ?4, ?4)`)
      .bind(jobId, assetId, actor.userId, now),
    auditStmt(db, { actor, action: "upload.validated", targetType: "media_asset", targetId: assetId, after: { upload_id: u.id, format: fmt, size_bytes: head.size, media_job_id: jobId }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { upload_id: u.id, upload_status: "validated", asset_id: assetId, media_job_id: jobId, processing_status: "queued" });
});

uploadRoutes.delete("/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const u = await loadUpload(db, actor, c.req.param("id"));
  if (["cancelled", "rejected", "expired"].includes(u.upload_status)) return ok(c, { upload_id: u.id, upload_status: u.upload_status });
  if (!["created", "uploading", "failed"].includes(u.upload_status)) throw new AppError("INVALID_STATE_TRANSITION");
  try {
    await c.env.UPLOAD_BUCKET.resumeMultipartUpload(u.object_key, u.multipart_upload_id!).abort();
  } catch {
    // 清理失败保留任务，由定时清理重试
    await db.prepare(`UPDATE upload_sessions SET failure_reason = 'abort_failed_retry_pending', updated_at = ?2 WHERE id = ?1`).bind(u.id, nowMs()).run();
    throw new AppError("PROVIDER_UNAVAILABLE");
  }
  await db.prepare(`UPDATE upload_sessions SET upload_status = 'cancelled', updated_at = ?2 WHERE id = ?1`).bind(u.id, nowMs()).run();
  return ok(c, { upload_id: u.id, upload_status: "cancelled" });
});
