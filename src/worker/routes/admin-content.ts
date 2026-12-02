import { submissionAsset } from "../services/background-submission";
import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { decide, hasRole, requirePermission } from "../auth/authz";
import { requireRecentAuth, requireStaff } from "../auth/session";
import { iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { withIdempotency } from "../lib/idempotency";
import {
  ContentCreate,
  ContentSubmit,
  ContentTypePatch,
  ContentsPurge,
  EpisodeBatch,
  PurgeRequest,
  OperationModePatch,
  PublicationCreate,
  ReviewCreate,
  RevisionCreate,
  RevisionPatch,
  SeriesPatch,
  SuspensionCreate,
} from "../../shared/schemas";
import { loadContent, loadRevision, revisionHash, revisionView, singleOperatorMode, type RevisionRow } from "../services/content";
import { executePublication } from "../services/publish";
import { purgeOfficial } from "../services/purge";

export const adminContentRoutes = new Hono<AppBindings>();

// ── 作品详情与编辑 ─────────────────────────────────────────────
adminContentRoutes.get("/series/:id", async (c) => {
  const actor = requireStaff(c);
  const id = c.req.param("id");
  requirePermission(actor, "content.read_admin", { seriesId: id, modes: ["all", "scope", "summary", "readonly"] });
  const db = c.env.DB;
  const s = await db.prepare(`SELECT * FROM series WHERE id = ?1`).bind(id).first<Record<string, unknown> & { created_at: number; updated_at: number }>();
  if (!s) throw new AppError("RESOURCE_NOT_FOUND");
  const items = await db
    .prepare(
      `SELECT c.id AS content_id, c.kind, c.extra_type, c.publication_status, c.published_revision_id, c.published_at, c.version,
              e.id AS episode_id, e.season_no, e.episode_no,
              (SELECT title FROM content_revisions r WHERE r.content_id = c.id ORDER BY revision_no DESC LIMIT 1) AS latest_title,
              (SELECT review_status FROM content_revisions r WHERE r.content_id = c.id ORDER BY revision_no DESC LIMIT 1) AS latest_review_status,
              (SELECT v.duration_ms FROM content_revisions r JOIN media_versions v ON v.id = r.media_version_id WHERE r.content_id = c.id ORDER BY r.revision_no DESC LIMIT 1) AS duration_ms
       FROM contents c LEFT JOIN episodes e ON e.content_id = c.id
       WHERE c.primary_series_id = ?1 AND c.origin = 'official'
       ORDER BY c.kind, e.season_no, e.episode_no, c.created_at LIMIT 500`,
    )
    .bind(id)
    .all<{ content_id: string; kind: string; publication_status: string; published_at: number | null; episode_id: string | null; season_no: number | null; episode_no: number | null; latest_title: string; latest_review_status: string; version: number }>();
  return ok(c, {
    series: { ...s, is_demo: s.is_demo === 1, created_at: iso(s.created_at), updated_at: iso(s.updated_at) },
    contents: items.results.map((r) => ({ ...r, published_at: iso(r.published_at) })),
    permissions: {
      can_edit: decide(actor, "content.draft.write", id).allowed && ["all", "scope"].includes(decide(actor, "content.draft.write", id).mode!),
      can_publish: decide(actor, "content.publish", id).allowed,
      can_delete: decide(actor, "content.delete", id).allowed,
    },
  });
});

adminContentRoutes.patch("/series/:id", async (c) => {
  const actor = requireStaff(c);
  const id = c.req.param("id");
  requirePermission(actor, "content.draft.write", { seriesId: id, modes: ["all", "scope"] });
  const body = await parseJson(c, SeriesPatch);
  if (body.visibility !== undefined) requirePermission(actor, "content.publish", { seriesId: id });
  const db = c.env.DB;
  const now = nowMs();
  const before = await db.prepare(`SELECT title, synopsis, update_status, planned_episode_count, visibility, version FROM series WHERE id = ?1`).bind(id).first();
  if (!before) throw new AppError("RESOURCE_NOT_FOUND");
  const sets: string[] = [];
  const params: unknown[] = [id, body.expected_version, now];
  for (const k of ["title", "synopsis", "update_status", "planned_episode_count", "visibility"] as const) {
    if (body[k] !== undefined) {
      params.push(body[k]);
      sets.push(`${k} = ?${params.length}`);
    }
  }
  if (sets.length === 0) throw new AppError("VALIDATION_FAILED", { reason: "no_changes" });
  await runBatch(db, [
    db.prepare(`UPDATE series SET ${sets.join(", ")}, version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2`).bind(...params),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "series.update", targetType: "series", targetId: id, before, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id, version: body.expected_version + 1 });
});

// ── 批量修改集数 / 调整顺序 ─────────────────────────────────────
// 唯一约束 (series_id, season_no, episode_no) 下互换集数会撞号：先整体挪到临时区间，再写最终集数。
const EP_TEMP_OFFSET = 1_000_000;

adminContentRoutes.put("/series/:id/episodes", async (c) => {
  const actor = requireStaff(c);
  const sid = c.req.param("id");
  requirePermission(actor, "content.draft.write", { seriesId: sid, modes: ["all", "scope"] });
  const body = await parseJson(c, EpisodeBatch);
  const db = c.env.DB;
  const eps = await db
    .prepare(`SELECT content_id, season_no, episode_no FROM episodes WHERE series_id = ?1`)
    .bind(sid)
    .all<{ content_id: string; season_no: number; episode_no: number }>();
  const byId = new Map(eps.results.map((e) => [e.content_id, e]));
  const errors: Array<{ path: string; message: string; code: string }> = [];
  const seen = new Set<string>();
  body.items.forEach((it, i) => {
    if (!byId.has(it.content_id)) errors.push({ path: `items.${i}.content_id`, message: "不是这部作品的正片", code: "invalid" });
    if (seen.has(it.content_id)) errors.push({ path: `items.${i}.content_id`, message: "重复的集", code: "duplicate" });
    seen.add(it.content_id);
  });
  if (errors.length) throw new AppError("VALIDATION_FAILED", errors);
  // 修改后的最终集数（含没提交的集）同一季内不得重复
  const finalNo = new Map(eps.results.map((e) => [e.content_id, e.episode_no]));
  for (const it of body.items) finalNo.set(it.content_id, it.episode_no);
  const taken = new Map<string, string>();
  for (const [cid, no] of finalNo) {
    const k = `${byId.get(cid)!.season_no}:${no}`;
    if (taken.has(k)) {
      const other = taken.get(k)!;
      const idx = body.items.findIndex((x) => x.content_id === cid || x.content_id === other);
      throw new AppError("VALIDATION_FAILED", [{ path: `items.${Math.max(0, idx)}.episode_no`, message: `第 ${no} 集重复`, code: "duplicate" }]);
    }
    taken.set(k, cid);
  }
  const changed = body.items.filter((it) => byId.get(it.content_id)!.episode_no !== it.episode_no);
  if (changed.length === 0) return ok(c, { changed: 0 });
  const now = nowMs();
  const ids = JSON.stringify(changed.map((x) => x.content_id));
  await runBatch(db, [
    db.prepare(`UPDATE episodes SET episode_no = episode_no + ${EP_TEMP_OFFSET} WHERE series_id = ?1 AND content_id IN (SELECT value FROM json_each(?2))`).bind(sid, ids),
    ...changed.map((it) => db.prepare(`UPDATE episodes SET episode_no = ?2 WHERE content_id = ?1`).bind(it.content_id, it.episode_no)),
    db.prepare(`UPDATE contents SET version = version + 1, updated_at = ?2 WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids, now),
    auditStmt(db, {
      actor,
      action: "series.episodes_renumber",
      targetType: "series",
      targetId: sid,
      before: changed.map((x) => ({ content_id: x.content_id, episode_no: byId.get(x.content_id)!.episode_no })),
      after: changed,
      requestId: c.get("requestId"),
      at: now,
    }),
  ]);
  return ok(c, { changed: changed.length });
});

// ── 修改类型：正片 ↔ 花絮 / 预告 / 幕后 ──────────────────────────
adminContentRoutes.patch("/contents/:id/type", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  if (content.origin !== "official" || !["official_episode", "official_extra"].includes(content.kind) || !content.primary_series_id) throw new AppError("RESOURCE_NOT_FOUND");
  const sid = content.primary_series_id;
  requirePermission(actor, "content.draft.write", { seriesId: sid, modes: ["all", "scope"] });
  // 已上线（或已排程）的内容改类型会改变前台展示，需要发布权限
  if (["published", "scheduled"].includes(content.publication_status)) requirePermission(actor, "content.publish", { seriesId: sid });
  const body = await parseJson(c, ContentTypePatch);
  const now = nowMs();
  const ep = await db.prepare(`SELECT id, season_no, episode_no FROM episodes WHERE content_id = ?1`).bind(content.id).first<{ id: string; season_no: number; episode_no: number }>();
  const cur = await db.prepare(`SELECT extra_type FROM contents WHERE id = ?1`).bind(content.id).first<{ extra_type: string | null }>();
  const before = { kind: content.kind, extra_type: cur?.extra_type ?? null, episode_no: ep?.episode_no ?? null };
  const stmts: D1PreparedStatement[] = [];
  let episodeId: string | null = ep?.id ?? null;

  if (body.kind === "official_extra") {
    stmts.push(
      db.prepare(`UPDATE contents SET kind = 'official_extra', extra_type = ?2, version = version + 1, updated_at = ?3 WHERE id = ?1`).bind(content.id, body.extra_type, now),
    );
    if (ep) {
      stmts.push(db.prepare(`DELETE FROM episodes WHERE id = ?1`).bind(ep.id));
      if (body.close_gap) {
        stmts.push(
          db.prepare(`UPDATE episodes SET episode_no = episode_no + ${EP_TEMP_OFFSET} WHERE series_id = ?1 AND season_no = ?2 AND episode_no > ?3`).bind(sid, ep.season_no, ep.episode_no),
          db.prepare(`UPDATE episodes SET episode_no = episode_no - ${EP_TEMP_OFFSET + 1} WHERE series_id = ?1 AND season_no = ?2 AND episode_no > ${EP_TEMP_OFFSET}`).bind(sid, ep.season_no),
        );
      }
      episodeId = null;
    }
  } else {
    if (content.kind === "official_episode") throw new AppError("VALIDATION_FAILED", [{ path: "kind", message: "已经是正片", code: "unchanged" }]);
    const no = body.episode_no!;
    // 已上线的花絮改成正片，上线版本必须带有处理完成的影片
    if (content.publication_status === "published") {
      const mv = await db
        .prepare(`SELECT v.processing_status FROM content_revisions r JOIN media_versions v ON v.id = r.media_version_id WHERE r.id = ?1`)
        .bind(content.published_revision_id)
        .first<{ processing_status: string }>();
      if (mv?.processing_status !== "ready") throw new AppError("VALIDATION_FAILED", [{ path: "kind", message: "上线版本没有可播放的影片，不能改为正片", code: "no_media" }]);
    }
    const dup = await db.prepare(`SELECT 1 FROM episodes WHERE series_id = ?1 AND season_no = 1 AND episode_no = ?2`).bind(sid, no).first();
    if (dup && !body.shift_following) throw new AppError("VALIDATION_FAILED", [{ path: "episode_no", message: `第 ${no} 集已存在，可勾选“后面的集数顺延”`, code: "duplicate" }]);
    episodeId = newId("ep");
    stmts.push(db.prepare(`UPDATE contents SET kind = 'official_episode', extra_type = NULL, version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(content.id, now));
    if (dup) {
      stmts.push(
        db.prepare(`UPDATE episodes SET episode_no = episode_no + ${EP_TEMP_OFFSET} WHERE series_id = ?1 AND season_no = 1 AND episode_no >= ?2`).bind(sid, no),
        db.prepare(`UPDATE episodes SET episode_no = episode_no - ${EP_TEMP_OFFSET - 1} WHERE series_id = ?1 AND season_no = 1 AND episode_no >= ${EP_TEMP_OFFSET}`).bind(sid),
      );
    }
    stmts.push(db.prepare(`INSERT INTO episodes (id, content_id, series_id, season_no, episode_no, created_at) VALUES (?1, ?2, ?3, 1, ?4, ?5)`).bind(episodeId, content.id, sid, no, now));
  }
  stmts.push(auditStmt(db, { actor, action: "content.type_change", targetType: "content", targetId: content.id, before, after: body, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  return ok(c, { content_id: content.id, kind: body.kind, extra_type: body.kind === "official_extra" ? body.extra_type : null, episode_id: episodeId });
});

// ── 彻底删除（站主 / 超管，需重新验证与确认） ─────────────────────
async function purgeSnapshot(db: D1Database, ids: string[]) {
  const r = await db
    .prepare(
      `SELECT c.id, c.kind, c.extra_type, c.publication_status, e.episode_no,
              (SELECT title FROM content_revisions r WHERE r.content_id = c.id ORDER BY revision_no DESC LIMIT 1) AS title
       FROM contents c LEFT JOIN episodes e ON e.content_id = c.id WHERE c.id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify(ids))
    .all();
  return r.results;
}

adminContentRoutes.post("/series/:id/contents/purge", async (c) => {
  const actor = requireStaff(c);
  const sid = c.req.param("id");
  requirePermission(actor, "content.delete", { seriesId: sid });
  requireRecentAuth(actor);
  const body = await parseJson(c, ContentsPurge);
  const db = c.env.DB;
  const ids = [...new Set(body.content_ids)];
  if (body.confirm_count !== ids.length) throw new AppError("VALIDATION_FAILED", [{ path: "confirm_count", message: "确认数量不符", code: "confirm" }]);
  const found = await db
    .prepare(`SELECT id FROM contents WHERE id IN (SELECT value FROM json_each(?1)) AND primary_series_id = ?2 AND origin = 'official' AND kind IN ('official_episode','official_extra')`)
    .bind(JSON.stringify(ids), sid)
    .all<{ id: string }>();
  if (found.results.length !== ids.length) throw new AppError("VALIDATION_FAILED", [{ path: "content_ids", message: "有内容不属于这部作品", code: "invalid" }]);
  const snapshot = await purgeSnapshot(db, ids);
  const r = await purgeOfficial(c.env, { actor, requestId: c.get("requestId"), contentIds: ids, reason: body.reason || "彻底删除集数", snapshot: { series_id: sid, contents: snapshot } });
  return ok(c, r);
});

adminContentRoutes.post("/series/:id/purge", async (c) => {
  const actor = requireStaff(c);
  const sid = c.req.param("id");
  requirePermission(actor, "content.delete", { seriesId: sid });
  requireRecentAuth(actor);
  const body = await parseJson(c, PurgeRequest);
  const db = c.env.DB;
  const s = await db.prepare(`SELECT id, slug, title FROM series WHERE id = ?1`).bind(sid).first<{ id: string; slug: string; title: string }>();
  if (!s) throw new AppError("RESOURCE_NOT_FOUND");
  if (body.confirm_title !== s.title) throw new AppError("VALIDATION_FAILED", [{ path: "confirm_title", message: "作品名不一致", code: "confirm" }]);
  const list = await db
    .prepare(`SELECT id FROM contents WHERE primary_series_id = ?1 AND origin = 'official' AND kind IN ('official_episode','official_extra')`)
    .bind(sid)
    .all<{ id: string }>();
  const ids = list.results.map((x) => x.id);
  const snapshot = { series: s, contents: ids.length ? await purgeSnapshot(db, ids) : [] };
  const r = await purgeOfficial(c.env, { actor, requestId: c.get("requestId"), contentIds: ids, seriesId: sid, reason: body.reason || "彻底删除作品", snapshot });
  return ok(c, { series_id: sid, ...r });
});

// ── 新建官方内容（正片 / 幕后） ─────────────────────────────────
adminContentRoutes.post("/contents", async (c) => {
  const actor = requireStaff(c);
  const body = await parseJson(c, ContentCreate);
  requirePermission(actor, "content.draft.write", { seriesId: body.series_id, modes: ["all", "scope"] });
  const db = c.env.DB;
  const now = nowMs();
  const series = await db.prepare(`SELECT id FROM series WHERE id = ?1`).bind(body.series_id).first();
  if (!series) throw new AppError("VALIDATION_FAILED", { reason: "unknown_series" });
  if (body.kind === "official_episode") {
    const dup = await db.prepare(`SELECT 1 FROM episodes WHERE series_id = ?1 AND season_no = ?2 AND episode_no = ?3`).bind(body.series_id, body.season_no, body.episode_no).first();
    if (dup) throw new AppError("VALIDATION_FAILED", [{ path: "episode_no", message: "该集数已存在", code: "duplicate" }]);
  }
  // 官方内容的公开作者身份：站点官方账号（若已建立）否则为操作者个人身份；阶段 C 接入官方身份代理
  const contentId = newId("ct");
  const revisionId = newId("cr");
  const episodeId = body.kind === "official_episode" ? newId("ep") : null;
  const stmts = [
    db
      .prepare(
        `INSERT INTO contents (id, kind, extra_type, origin, author_identity_id, created_by, primary_series_id, publication_status, version, created_at, updated_at)
         VALUES (?1, ?2, ?7, 'official', ?3, ?4, ?5, 'unpublished', 1, ?6, ?6)`,
      )
      .bind(contentId, body.kind, actor.identityId, actor.userId, body.series_id, now, body.kind === "official_extra" ? (body.extra_type ?? "bloopers") : null),
    db
      .prepare(
        `INSERT INTO content_revisions (id, content_id, revision_no, title, synopsis, created_by, created_at, updated_at)
         VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?6)`,
      )
      .bind(revisionId, contentId, body.title, body.synopsis, actor.userId, now),
    db.prepare(`INSERT INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'creator')`).bind(revisionId, actor.userId),
  ];
  if (episodeId) {
    stmts.push(
      db.prepare(`INSERT INTO episodes (id, content_id, series_id, season_no, episode_no, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).bind(episodeId, contentId, body.series_id, body.season_no, body.episode_no, now),
    );
  }
  stmts.push(auditStmt(db, { actor, action: "content.create", targetType: "content", targetId: contentId, after: body, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  return ok(c, { content_id: contentId, revision_id: revisionId, episode_id: episodeId }, 201);
});

adminContentRoutes.get("/contents/:id", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  if (content.origin !== "official") throw new AppError("RESOURCE_NOT_FOUND");
  requirePermission(actor, "content.read_admin", { seriesId: content.primary_series_id ?? undefined, modes: ["all", "scope", "summary", "readonly"] });
  const sid = content.primary_series_id ?? undefined;
  const [ep, revs, reviews, jobs, assets, series] = await db.batch([
    db.prepare(`SELECT id, season_no, episode_no FROM episodes WHERE content_id = ?1`).bind(content.id),
    db.prepare(`SELECT * FROM content_revisions WHERE content_id = ?1 ORDER BY revision_no DESC LIMIT 20`).bind(content.id),
    db
      .prepare(
        `SELECT rr.id, rr.revision_id, rr.decision, rr.reason, rr.review_mode, rr.created_at, u.login_name AS reviewer
         FROM review_records rr JOIN content_revisions r ON r.id = rr.revision_id JOIN users u ON u.id = rr.reviewer_id
         WHERE r.content_id = ?1 ORDER BY rr.created_at DESC LIMIT 50`,
      )
      .bind(content.id),
    db.prepare(`SELECT id, revision_id, publish_at, status, failure_code, executed_at, created_at FROM publication_jobs WHERE content_id = ?1 ORDER BY created_at DESC LIMIT 20`).bind(content.id),
    db
      .prepare(
        `SELECT a.id AS asset_id, a.original_name, a.size_bytes, a.created_at,
                j.id AS job_id, j.status AS job_status, j.progress_stage, j.progress_percent, j.error_code, j.error_message, j.attempts,
                v.id AS media_version_id, v.processing_status, v.duration_ms, v.width, v.height, v.qualities_json, v.failure_reason
         FROM media_assets a
         LEFT JOIN media_jobs j ON j.id = (SELECT id FROM media_jobs WHERE asset_id = a.id ORDER BY created_at DESC LIMIT 1)
         LEFT JOIN media_versions v ON v.id = j.output_version_id
         WHERE a.content_id = ?1 ORDER BY a.created_at DESC LIMIT 20`,
      )
      .bind(content.id),
    db.prepare(`SELECT id, title, slug FROM series WHERE id = ?1`).bind(content.primary_series_id),
  ]);
  const mode = await singleOperatorMode(db);
  return ok(c, {
    content: { ...content, published_at: iso(content.published_at), created_at: iso(content.created_at) },
    series: series!.results[0] ?? null,
    episode: ep!.results[0] ?? null,
    revisions: (revs!.results as unknown as RevisionRow[]).map(revisionView),
    reviews: (reviews!.results as Array<Record<string, unknown> & { created_at: number }>).map((r) => ({ ...r, created_at: iso(r.created_at) })),
    publication_jobs: (jobs!.results as Array<Record<string, unknown> & { publish_at: number; executed_at: number | null; created_at: number }>).map((j) => ({ ...j, publish_at: iso(j.publish_at), executed_at: iso(j.executed_at), created_at: iso(j.created_at) })),
    media: (assets!.results as Array<Record<string, unknown> & { created_at: number; qualities_json: string | null }>).map((a) => ({ ...a, qualities: a.qualities_json ? JSON.parse(a.qualities_json) : [], qualities_json: undefined, created_at: iso(a.created_at) })),
    single_operator_mode: mode.enabled,
    permissions: {
      can_edit: ["all", "scope"].includes(decide(actor, "content.draft.write", sid).mode ?? ""),
      can_upload: ["all", "scope"].includes(decide(actor, "media.upload_official", sid).mode ?? ""),
      can_submit: ["all", "scope"].includes(decide(actor, "content.submit", sid).mode ?? ""),
      can_review: ["all", "scope"].includes(decide(actor, "content.review", sid).mode ?? ""),
      can_publish: decide(actor, "content.publish", sid).allowed,
      can_suspend: decide(actor, "content.suspend", sid).allowed,
      can_preview: decide(actor, "content.preview", sid).allowed,
      can_review_own: decide(actor, "content.review_own", sid).allowed,
      is_owner: hasRole(actor, "owner"),
    },
  });
});

// ── 编辑草稿版本 ───────────────────────────────────────────────
adminContentRoutes.patch("/contents/:id/revisions/:rid", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  requirePermission(actor, "content.draft.write", { seriesId: content.primary_series_id ?? undefined, modes: ["all", "scope"] });
  const rev = await loadRevision(db, content.id, c.req.param("rid"));
  const body = await parseJson(c, RevisionPatch);
  if (rev.review_status !== "draft") throw new AppError("INVALID_STATE_TRANSITION", { reason: "revision_not_draft" });
  if (body.media_version_id) {
    const mv = await db
      .prepare(`SELECT v.processing_status FROM media_versions v JOIN media_assets a ON a.id = v.asset_id WHERE v.id = ?1 AND a.content_id = ?2`)
      .bind(body.media_version_id, content.id)
      .first<{ processing_status: string }>();
    if (!mv) throw new AppError("VALIDATION_FAILED", [{ path: "media_version_id", message: "影片版本不属于此内容", code: "invalid" }]);
    if (mv.processing_status !== "ready") throw new AppError("MEDIA_NOT_READY");
  }
  const now = nowMs();
  const sets: string[] = [];
  const params: unknown[] = [rev.id, body.expected_version, now];
  for (const k of ["title", "synopsis", "body_text", "media_version_id", "access_mode", "rights_source", "ai_declaration"] as const) {
    if (body[k] !== undefined) {
      params.push(body[k]);
      sets.push(`${k} = ?${params.length}`);
    }
  }
  if (sets.length === 0) throw new AppError("VALIDATION_FAILED", { reason: "no_changes" });
  await runBatch(db, [
    db.prepare(`UPDATE content_revisions SET ${sets.join(", ")}, edit_version = edit_version + 1, updated_at = ?3 WHERE id = ?1 AND edit_version = ?2 AND review_status = 'draft'`).bind(...params),
    guardChanged(db, "VERSION_CONFLICT"),
    db.prepare(`INSERT OR IGNORE INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'editor')`).bind(rev.id, actor.userId),
    auditStmt(db, { actor, action: "content.revision_edit", targetType: "content_revision", targetId: rev.id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { revision_id: rev.id, edit_version: body.expected_version + 1 });
});

// 基于已有版本建立新草稿（审核后修改、替换影片都走新版本）
adminContentRoutes.post("/contents/:id/revisions", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  requirePermission(actor, "content.draft.write", { seriesId: content.primary_series_id ?? undefined, modes: ["all", "scope"] });
  const body = await parseJson(c, RevisionCreate);
  const from = await loadRevision(db, content.id, body.from_revision_id);
  const now = nowMs();
  const id = newId("cr");
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO content_revisions (id, content_id, revision_no, title, synopsis, body_text, media_version_id, access_mode, rights_source, ai_declaration, created_by, created_at, updated_at)
         SELECT ?1, ?2, (SELECT MAX(revision_no) + 1 FROM content_revisions WHERE content_id = ?2), title, synopsis, body_text, media_version_id, access_mode, rights_source, ai_declaration, ?3, ?4, ?4
         FROM content_revisions WHERE id = ?5`,
      )
      .bind(id, content.id, actor.userId, now, from.id),
    db.prepare(`INSERT INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'creator')`).bind(id, actor.userId),
    auditStmt(db, { actor, action: "content.revision_create", targetType: "content_revision", targetId: id, after: { from_revision_id: from.id }, requestId: c.get("requestId"), at: now }),
  ]).catch((e) => {
    if (String(e?.message ?? e).includes("content_revisions_one_open") || String(e?.message ?? e).includes("UNIQUE")) throw new AppError("INVALID_STATE_TRANSITION", { reason: "open_revision_exists" });
    throw e;
  });
  return ok(c, { revision_id: id }, 201);
});

// ── 送审 ───────────────────────────────────────────────────────
adminContentRoutes.post("/contents/:id/submit", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  requirePermission(actor, "content.submit", { seriesId: content.primary_series_id ?? undefined, modes: ["all", "scope"] });
  const body = await parseJson(c, ContentSubmit);
  return withIdempotency(c, actor.userId, `content.submit:${content.id}`, await c.req.text(), async () => {
    const rev = await loadRevision(db, content.id, body.revision_id);
    if (rev.review_status !== "draft") throw new AppError("INVALID_STATE_TRANSITION", { reason: "revision_not_draft" });
    let pendingAsset: string | null = null;
    if (body.asset_id) {
      rev.media_version_id = await submissionAsset(db, content.id, body.asset_id);
      if (!rev.media_version_id) pendingAsset = body.asset_id;
    }
    const problems: string[] = [];
    if (content.kind === "official_episode" && !rev.media_version_id && !pendingAsset) problems.push("正片需要选择已处理完成的影片版本");
    if (rev.rights_source === "undeclared") problems.push("请填写权利来源");
    if (rev.ai_declaration === "undeclared") problems.push("请填写 AI 生成内容声明");
    if (rev.media_version_id) {
      const mv = await db.prepare(`SELECT processing_status FROM media_versions WHERE id = ?1`).bind(rev.media_version_id).first<{ processing_status: string }>();
      if (mv?.processing_status !== "ready") problems.push("所选影片版本尚未处理完成");
    }
    if (problems.length) throw new AppError("VALIDATION_FAILED", problems.map((m) => ({ path: "", message: m, code: "submit_check" })));
    const now = nowMs();
    const hash = await revisionHash(rev);
    await runBatch(db, [
      db
        .prepare(`UPDATE content_revisions SET pending_asset_id=?6, media_version_id=?7, processing_error=NULL, review_status = 'submitted', content_hash = ?2, submitted_by = ?3, submitted_at = ?4, updated_at = ?4 WHERE id = ?1 AND review_status = 'draft' AND edit_version = ?5`)
        .bind(rev.id, hash, actor.userId, now, rev.edit_version,pendingAsset,rev.media_version_id),
      guardChanged(db, "VERSION_CONFLICT"),
      db.prepare(`INSERT OR IGNORE INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'submitter')`).bind(rev.id, actor.userId),
      auditStmt(db, { actor, action: "content.submit", targetType: "content_revision", targetId: rev.id, after: { content_hash: hash }, requestId: c.get("requestId"), at: now }),
    ]);
    return { status: 200, data: { revision_id: rev.id, review_status: "submitted", content_hash: hash } };
  });
});

// ── 审核队列 ───────────────────────────────────────────────────
adminContentRoutes.get("/reviews", async (c) => {
  const actor = requireStaff(c);
  const d = requirePermission(actor, "content.review", { modes: ["all", "scope"] });
  const db = c.env.DB;
  const rows = await db
    .prepare(
      `SELECT r.id AS revision_id, r.content_id, r.revision_no, r.title, r.review_status, r.submitted_at, c.kind, c.primary_series_id,
              s.title AS series_title, e.episode_no, u.login_name AS submitted_by_login,
              EXISTS (SELECT 1 FROM revision_participants p WHERE p.revision_id = r.id AND p.user_id = ?1) AS self_involved
       FROM content_revisions r JOIN contents c ON c.id = r.content_id
       LEFT JOIN series s ON s.id = c.primary_series_id LEFT JOIN episodes e ON e.content_id = c.id
       LEFT JOIN users u ON u.id = r.submitted_by
       WHERE r.pending_asset_id IS NULL AND r.review_status IN ('submitted','in_review') AND c.origin = 'official'
       ORDER BY r.submitted_at LIMIT 100`,
    )
    .bind(actor.userId)
    .all<{ primary_series_id: string; submitted_at: number; self_involved: number } & Record<string, unknown>>();
  const visible = d.seriesIds === null ? rows.results : rows.results.filter((r) => d.seriesIds!.includes(r.primary_series_id));
  return ok(c, visible.map((r) => ({ ...r, submitted_at: iso(r.submitted_at), self_involved: r.self_involved === 1 })));
});

// ── 审核（A04：防自审；单人运营模式如实记录） ───────────────────
adminContentRoutes.post("/revisions/:id/reviews", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const rev = await db.prepare(`SELECT * FROM content_revisions WHERE id = ?1`).bind(c.req.param("id")).first<RevisionRow>();
  if (!rev) throw new AppError("RESOURCE_NOT_FOUND");
  const content = await loadContent(db, rev.content_id);
  const fan = content.origin === "fan";
  // 官方内容用 content.review；粉丝二创用 submission.review
  const narrow = fan && content.kind === "fan_work" && decide(actor, "fanwork.review_pending").allowed && !decide(actor, "submission.review", content.primary_series_id ?? undefined).allowed;
  if (narrow && actor.userId === content.created_by) throw new AppError("PERMISSION_DENIED");
  requirePermission(actor, narrow ? "fanwork.review_pending" : fan ? "submission.review" : "content.review", { seriesId: content.primary_series_id ?? undefined, modes: fan ? ["all", "scope", "addon"] : ["all", "scope"] });
  const body = await parseJson(c, ReviewCreate);
  if (rev.pending_asset_id) throw new AppError("MEDIA_NOT_READY");
  if (!["submitted", "in_review"].includes(rev.review_status)) throw new AppError("INVALID_STATE_TRANSITION");
  const involved = await db.prepare(`SELECT 1 FROM revision_participants WHERE revision_id = ?1 AND user_id = ?2 LIMIT 1`).bind(rev.id, actor.userId).first();
  let reviewMode: "standard" | "single_operator" = "standard";
  const now = nowMs();
  if (involved) {
    const mode = await singleOperatorMode(db);
    const ownerSolo = mode.enabled && hasRole(actor, "owner");
    // 官方内容：站主专门授权的审核员也可审核自己参与的版本（同样如实标记单人运营）
    const grantedSelf = !fan && decide(actor, "content.review_own", content.primary_series_id ?? undefined).allowed;
    if (!ownerSolo && !grantedSelf) {
      await auditStmt(db, { actor, action: "content.review", targetType: "content_revision", targetId: rev.id, after: { decision: body.decision, why: "self_review_blocked" }, result: "denied", requestId: c.get("requestId"), at: now }).run();
      throw new AppError("PERMISSION_DENIED", { reason: "self_review_not_allowed" });
    }
    requireRecentAuth(actor);
    reviewMode = "single_operator";
  }
  // 审核绑定具体版本：摘要须与送审时一致
  const hash = await revisionHash(rev);
  if (hash !== rev.content_hash || body.expected_version !== rev.edit_version) throw new AppError("VERSION_CONFLICT");
  await runBatch(db, [
    db
      .prepare(`UPDATE content_revisions SET review_status = ?2, updated_at = ?3 WHERE id = ?1 AND review_status IN ('submitted','in_review') AND content_hash = ?4 AND edit_version = ?5`)
      .bind(rev.id, body.decision, now, hash, body.expected_version),
    guardChanged(db, "VERSION_CONFLICT"),
    db
      .prepare(`INSERT INTO review_records (id, revision_id, decision, reason, reviewer_id, review_mode, content_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(newId("rv"), rev.id, body.decision, body.reason, actor.userId, reviewMode, hash, now),
    auditStmt(db, { actor, action: fan ? "submission.review" : "content.review", targetType: "content_revision", targetId: rev.id, after: { decision: body.decision, review_mode: reviewMode }, reason: body.reason, singleOperator: reviewMode === "single_operator", requestId: c.get("requestId"), at: now }),
    ...(fan
      ? [
          db
            .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, '/me/submissions', ?5, ?6)`)
            .bind(newId("ntf"), content.created_by, body.decision === "approved" ? `你的投稿《${rev.title}》已通过审核` : body.decision === "changes_requested" ? `你的投稿《${rev.title}》需要修改` : `你的投稿《${rev.title}》未通过审核`, `审核意见：${body.reason}`, `review:${rev.id}`, now),
        ]
      : []),
  ]);
  // 粉丝二创：审核通过即发布到“发现”
  let published = false;
  if (fan && body.decision === "approved") {
    const jobId = newId("pj");
    await db
      .prepare(`INSERT INTO publication_jobs (id, content_id, revision_id, publish_at, status, idempotency_key, requested_by, reason, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, '二创审核通过自动发布', ?4, ?4)`)
      .bind(jobId, content.id, rev.id, now, `fan-auto:${rev.id}`, actor.userId)
      .run();
    published = (await executePublication(c.env, jobId, actor.userId, c.get("requestId"))).ok;
  }
  return ok(c, { revision_id: rev.id, review_status: body.decision, review_mode: reviewMode, published });
});

// ── 发布 / 排程（A05：只接受仍有效的已批准版本） ──────────────────
adminContentRoutes.post("/contents/:id/publications", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  requirePermission(actor, "content.publish", { seriesId: content.primary_series_id ?? undefined });
  const body = await parseJson(c, PublicationCreate);
  const key = c.req.header("Idempotency-Key") ?? "";
  return withIdempotency(c, actor.userId, `content.publish:${content.id}`, await c.req.text(), async () => {
    const now = nowMs();
    const publishAt = body.publish_at ? Date.parse(body.publish_at) : now;
    const rev = await loadRevision(db, content.id, body.revision_id);
    if (rev.review_status !== "approved") throw new AppError("INVALID_STATE_TRANSITION", { reason: "revision_not_approved" });
    // 不允许把比线上更旧的版本发布出去（避免误按旧版本覆盖新版本）
    if (content.published_revision_id && content.published_revision_id !== rev.id) {
      const online = await db.prepare(`SELECT revision_no FROM content_revisions WHERE id = ?1`).bind(content.published_revision_id).first<{ revision_no: number }>();
      if (online && rev.revision_no < online.revision_no)
        throw new AppError("INVALID_STATE_TRANSITION", { reason: "revision_older_than_published", user_message: `版本 ${rev.revision_no} 比线上的版本 ${online.revision_no} 更旧，不能发布` });
    }
    const jobId = newId("pj");
    await runBatch(db, [
      db
        .prepare(
          `INSERT INTO publication_jobs (id, content_id, revision_id, publish_at, status, idempotency_key, requested_by, reason, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, ?8)`,
        )
        .bind(jobId, content.id, rev.id, publishAt, `${actor.userId}:${key}`, actor.userId, body.reason, now),
      ...(publishAt > now && content.publication_status === "unpublished"
        ? [db.prepare(`UPDATE contents SET publication_status = 'scheduled', version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'unpublished'`).bind(content.id, now)]
        : []),
      auditStmt(db, { actor, action: "content.publication_requested", targetType: "content", targetId: content.id, after: { revision_id: rev.id, publish_at: iso(publishAt) }, reason: body.reason, requestId: c.get("requestId"), at: now }),
    ]).catch((e) => {
      if (String(e?.message ?? e).includes("publication_jobs")) throw new AppError("INVALID_STATE_TRANSITION", { reason: "pending_publication_exists" });
      throw e;
    });
    if (publishAt <= now) {
      const r = await executePublication(c.env, jobId, actor.userId, c.get("requestId"));
      if (!r.ok) throw new AppError(r.code === "MEDIA_NOT_READY" ? "MEDIA_NOT_READY" : "INVALID_STATE_TRANSITION", { reason: r.code });
      return { status: 201, data: { publication_job_id: jobId, status: "succeeded", publication_status: "published" } };
    }
    return { status: 201, data: { publication_job_id: jobId, status: "pending", publish_at: iso(publishAt) } };
  });
});

adminContentRoutes.delete("/publication-jobs/:id", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const job = await db.prepare(`SELECT id, content_id, status FROM publication_jobs WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; content_id: string; status: string }>();
  if (!job) throw new AppError("RESOURCE_NOT_FOUND");
  const content = await loadContent(db, job.content_id);
  requirePermission(actor, "content.publish", { seriesId: content.primary_series_id ?? undefined });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE publication_jobs SET status = 'cancelled', updated_at = ?2 WHERE id = ?1 AND status = 'pending'`).bind(job.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE contents SET publication_status = 'unpublished', version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'scheduled'`).bind(content.id, now),
    auditStmt(db, { actor, action: "content.publication_cancelled", targetType: "publication_job", targetId: job.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { publication_job_id: job.id, status: "cancelled" });
});

// ── 下架：立即拒绝新会话与续签 ─────────────────────────────────
adminContentRoutes.post("/contents/:id/suspensions", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  const fanModeration = content.kind === "fan_work" && content.origin === "fan" && decide(actor, "fanwork.moderate").allowed;
  requirePermission(actor, fanModeration ? "fanwork.moderate" : "content.suspend", { seriesId: content.primary_series_id ?? undefined });
  const body = await parseJson(c, SuspensionCreate);
  const now = nowMs();
  await runBatch(db, [
    db
      .prepare(`UPDATE contents SET publication_status = 'suspended', version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2 AND publication_status IN ('published','scheduled')`)
      .bind(content.id, body.expected_version, now),
    guardChanged(db, "VERSION_CONFLICT"),
    db.prepare(`UPDATE publication_jobs SET status = 'cancelled', updated_at = ?2 WHERE content_id = ?1 AND status = 'pending'`).bind(content.id, now),
    db.prepare(`UPDATE playback_sessions SET revoked_at = ?2, revoke_reason = 'content_suspended', updated_at = ?2 WHERE content_id = ?1 AND revoked_at IS NULL`).bind(content.id, now),
    auditStmt(db, { actor, action: "content.suspended", targetType: "content", targetId: content.id, before: { publication_status: content.publication_status }, after: { publication_status: "suspended" }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { content_id: content.id, publication_status: "suspended", version: body.expected_version + 1 });
});

// ── 单人运营模式（仅站主，需原因与近期验证） ─────────────────────
adminContentRoutes.get("/operation-modes", async (c) => {
  requireStaff(c);
  const r = await c.env.DB.prepare(`SELECT key, enabled, version, reason, updated_at FROM operation_modes`).all<{ key: string; enabled: number; version: number; reason: string | null; updated_at: number }>();
  return ok(c, r.results.map((m) => ({ ...m, enabled: m.enabled === 1, updated_at: iso(m.updated_at) })));
});

adminContentRoutes.patch("/operation-modes/single-operator", async (c) => {
  const actor = requireStaff(c);
  if (!hasRole(actor, "owner")) throw new AppError("PERMISSION_DENIED");
  requireRecentAuth(actor);
  const body = await parseJson(c, OperationModePatch);
  const db = c.env.DB;
  const now = nowMs();
  await runBatch(db, [
    db
      .prepare(`UPDATE operation_modes SET enabled = ?2, version = version + 1, updated_by = ?3, reason = ?4, updated_at = ?5 WHERE key = 'staff.single_operator_mode' AND version = ?1`)
      .bind(body.expected_version, body.enabled ? 1 : 0, actor.userId, body.reason, now),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "settings.single_operator_mode", targetType: "operation_mode", targetId: "staff.single_operator_mode", after: { enabled: body.enabled }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { enabled: body.enabled, version: body.expected_version + 1 });
});


