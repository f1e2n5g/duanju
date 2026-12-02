import { submissionAsset } from "../services/background-submission";
import { dailySubmissions, levelBonus } from "../services/member-growth";
import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requireRecentAuth, requireStaff, requireUser } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { businessDate, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { auditStmt } from "../lib/audit";
import { fanMetaView, loadContent, revisionHash, revisionView, type RevisionRow } from "../services/content";
import { activeSubmissionBan, banMessage, requireNotBanned } from "../services/fan-violations";
import { loadCollaborator } from "../services/collab";
import { FAN_MIN_SHORT_SIDE, FAN_WARNING_KEYS } from "../../shared/fanwork";
import { awardKpi, fanMetrics, kpiScore, submissionEligibility } from "../services/kpi";
import { loadSettings } from "../services/settings";
import { enforceMemberLimits, requireVerifiedEmail, hasUnlimitedUploads } from "../services/limits";
import { parseDouyinUrl } from "../../shared/douyin";
import { purgeOfficial } from "../services/purge";
import { weeklyEntryStmts } from "./weekly";

export const submissionRoutes = new Hono<AppBindings>();
export const adminSubmissionRoutes = new Hono<AppBindings>();

export const FAN_MAX_BYTES = 500 * 1024 * 1024; // uploads.fan_max_bytes
export const FAN_MAX_SECONDS = 600; // uploads.fan_video_max_seconds
export const FAN_TERMS_VERSION = "fan-terms-2026-11";

submissionRoutes.get("/submissions/eligibility", async (c) => {
  const actor = requireUser(c);
  const { values: s } = await loadSettings(c.env.DB);
  const el = await submissionEligibility(c.env.DB, actor);
  const ban = await activeSubmissionBan(c.env.DB, actor.userId, nowMs());
  return ok(c, {
    ...el,
    eligible: el.eligible && !ban,
    ban: ban ? { permanent: ban.permanent, until: iso(ban.until), message: banMessage(ban) } : null,
    terms_version: FAN_TERMS_VERSION,
    limits: { max_bytes: FAN_MAX_BYTES, max_seconds: FAN_MAX_SECONDS, min_short_side: actor.staff ? null : FAN_MIN_SHORT_SIDE, daily_count: hasUnlimitedUploads(actor) ? null : dailySubmissions(s, 1 + await levelBonus(c.env.DB, actor.identityId)) },
  });
});

const SubmissionCreate = z
  .object({ title: z.string().trim().min(1, "请填写标题").max(60), body_text: z.string().max(2000).default(""), source_series_id: z.string().min(4).max(64), weekly_issue_id: z.string().max(64).nullable().optional() })
  .strict();

submissionRoutes.post("/submissions", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, SubmissionCreate);
  const el = await submissionEligibility(db, actor);
  if (!el.enabled) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "submissions_closed" });
  await requireVerifiedEmail(db, actor, "submission", (await loadSettings(db)).values);
  await requireNotBanned(db, actor.userId, nowMs());
  if (!el.eligible) throw new AppError("PERMISSION_DENIED", { reason: "not_eligible", requirements: el.requirements });
  const series = await db.prepare(`SELECT id FROM series WHERE id = ?1 AND visibility = 'visible'`).bind(body.source_series_id).first();
  if (!series) throw new AppError("VALIDATION_FAILED", [{ path: "source_series_id", message: "请选择关联的原作", code: "invalid" }]);
  const { values: s } = await loadSettings(db);
  await enforceMemberLimits(db, actor, "submission", s);
  const now = nowMs();
  const dayStart = Date.parse(`${businessDate(now)}T00:00:00+08:00`);
  const today = await db.prepare(`SELECT COUNT(*) AS n FROM contents WHERE created_by = ?1 AND kind = 'fan_work' AND created_at >= ?2`).bind(actor.userId, dayStart).first<{ n: number }>();
  const max = dailySubmissions(s, 1 + await levelBonus(c.env.DB, actor.identityId));
  if (!actor.staff && !hasUnlimitedUploads(actor) && (today?.n ?? 0) >= max) throw new AppError("RATE_LIMITED", { reason: "daily_submission_limit", max, user_message: `每人每天最多新建 ${max} 件投稿，明天再来吧` });
  const contentId = newId("ct");
  const revisionId = newId("cr");
  const weekly = body.weekly_issue_id ? await weeklyEntryStmts(db, contentId, actor.userId, body.weekly_issue_id, now) : [];
  await runBatch(db, [
    db
      .prepare(`INSERT INTO contents (id, kind, origin, author_identity_id, created_by, primary_series_id, publication_status, version, created_at, updated_at) VALUES (?1, 'fan_work', 'fan', ?2, ?3, ?4, 'unpublished', 1, ?5, ?5)`)
      .bind(contentId, actor.identityId, actor.userId, body.source_series_id, now),
    db
      .prepare(`INSERT INTO content_revisions (id, content_id, revision_no, title, synopsis, body_text, access_mode, created_by, created_at, updated_at) VALUES (?1, ?2, 1, ?3, '', ?4, 'public', ?5, ?6, ?6)`)
      .bind(revisionId, contentId, body.title, body.body_text, actor.userId, now),
    db.prepare(`INSERT INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'creator')`).bind(revisionId, actor.userId),
    ...weekly,
    auditStmt(db, { actor, action: "submission.create", targetType: "content", targetId: contentId, after: { title: body.title, source_series_id: body.source_series_id, weekly_issue_id: body.weekly_issue_id ?? null }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { content_id: contentId, revision_id: revisionId }, 201);
});

/** 投稿参加的「每周必看」主题：查看 / 更换 / 退出（该期结算前） */
submissionRoutes.get("/submissions/:id/weekly", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const own = await db.prepare(`SELECT 1 FROM contents WHERE id = ?1 AND created_by = ?2 AND kind = 'fan_work'`).bind(c.req.param("id"), actor.userId).first();
  if (!own) throw new AppError("RESOURCE_NOT_FOUND");
  const cur = await db
    .prepare(`SELECT w.id, w.issue_no, w.theme_title, w.status FROM weekly_entries e JOIN weekly_issues w ON w.id = e.issue_id WHERE e.content_id = ?1`)
    .bind(c.req.param("id"))
    .first<{ id: string; issue_no: number; theme_title: string; status: string }>();
  return ok(c, { current: cur ?? null });
});

submissionRoutes.put("/submissions/:id/weekly", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  const body = await parseJson(c, z.object({ weekly_issue_id: z.string().max(64).nullable() }).strict());
  const own = await db.prepare(`SELECT 1 FROM contents WHERE id = ?1 AND created_by = ?2 AND kind = 'fan_work'`).bind(id, actor.userId).first();
  if (!own) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  const stmts = await weeklyEntryStmts(db, id, actor.userId, body.weekly_issue_id, now);
  if (stmts.length) {
    await runBatch(db, [
      ...stmts,
      auditStmt(db, { actor, action: "submission.weekly_entry", targetType: "content", targetId: id, after: { weekly_issue_id: body.weekly_issue_id }, requestId: c.get("requestId"), at: now }),
    ]);
  }
  return ok(c, { weekly_issue_id: body.weekly_issue_id });
});

async function ownFan(db: D1Database, userId: string, contentId: string) {
  const content = await loadContent(db, contentId);
  if (content.kind !== "fan_work" || content.created_by !== userId) throw new AppError("RESOURCE_NOT_FOUND");
  return content;
}

submissionRoutes.get("/me/submissions", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(
    `SELECT c.id AS content_id, c.publication_status, c.published_at, c.featured_at, c.created_at, s.title AS series_title,
            r.id AS revision_id, r.title, r.review_status, r.revision_no,
            (SELECT rr.reason FROM review_records rr WHERE rr.revision_id = r.id ORDER BY rr.created_at DESC LIMIT 1) AS review_reason,
            (SELECT j.status FROM media_assets a JOIN media_jobs j ON j.asset_id = a.id WHERE a.content_id = c.id ORDER BY j.created_at DESC LIMIT 1) AS job_status
     FROM contents c JOIN content_revisions r ON r.id = (SELECT id FROM content_revisions WHERE content_id = c.id ORDER BY revision_no DESC LIMIT 1)
     LEFT JOIN series s ON s.id = c.primary_series_id
     WHERE c.kind = 'fan_work' AND c.created_by = ?1 AND c.publication_status != 'archived' ORDER BY c.created_at DESC LIMIT 50`,
  )
    .bind(actor.userId)
    .all<{ created_at: number; published_at: number | null; featured_at: number | null } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, created_at: iso(r.created_at), published_at: iso(r.published_at), featured: !!r.featured_at, featured_at: undefined })));
});

submissionRoutes.get("/submissions/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const content = await ownFan(db, actor.userId, c.req.param("id"));
  const [revs, media, reviews, series] = await db.batch([
    db.prepare(`SELECT * FROM content_revisions WHERE content_id = ?1 ORDER BY revision_no DESC LIMIT 10`).bind(content.id),
    db
      .prepare(
        `SELECT a.id AS asset_id, a.original_name, a.size_bytes, a.created_at, j.status AS job_status, j.progress_percent, j.error_code,
                v.id AS media_version_id, v.processing_status, v.duration_ms, v.width, v.height, v.failure_reason
         FROM media_assets a LEFT JOIN media_jobs j ON j.id = (SELECT id FROM media_jobs WHERE asset_id = a.id ORDER BY created_at DESC LIMIT 1)
         LEFT JOIN media_versions v ON v.id = j.output_version_id WHERE a.content_id = ?1 ORDER BY a.created_at DESC LIMIT 10`,
      )
      .bind(content.id),
    db.prepare(`SELECT rr.revision_id, rr.decision, rr.reason, rr.created_at FROM review_records rr JOIN content_revisions r ON r.id = rr.revision_id WHERE r.content_id = ?1 ORDER BY rr.created_at DESC LIMIT 10`).bind(content.id),
    db.prepare(`SELECT id, title, slug FROM series WHERE id = ?1`).bind(content.primary_series_id),
  ]);
  return ok(c, {
    content: { id: content.id, publication_status: content.publication_status, published_at: iso(content.published_at) },
    series: series!.results[0] ?? null,
    revisions: (revs!.results as unknown as (RevisionRow & { terms_version: string | null })[]).map((r) => ({ ...revisionView(r), terms_accepted: !!r.terms_version })),
    media: (media!.results as Array<Record<string, unknown> & { created_at: number }>).map((m) => ({ ...m, created_at: iso(m.created_at) })),
    reviews: (reviews!.results as Array<Record<string, unknown> & { created_at: number }>).map((r) => ({ ...r, created_at: iso(r.created_at) })),
    collaborator: await loadCollaborator(db, content.id),
    terms_version: FAN_TERMS_VERSION,
  });
});

const FanRevisionPatch = z
  .object({
    title: z.string().trim().min(1).max(60).optional(),
    body_text: z.string().max(2000).optional(),
    media_version_id: z.string().min(4).max(64).nullable().optional(),
    ai_declaration: z.enum(["none", "ai_assisted", "ai_generated"]).optional(),
    /** 同一作品在抖音的影片链接（可粘贴整段分享文字；空字符串 / null = 清除） */
    external_url: z.string().max(2000).nullable().optional(),
    /** 素材出处：用到原作的哪几集（规范第 10 条） */
    source_episodes: z.array(z.number().int().min(1).max(9999)).max(200).nullable().optional(),
    /** 剧透写到第几集；null = 不含剧透（规范第 14、15 条） */
    spoiler_upto: z.number().int().min(1).max(9999).nullable().optional(),
    /** 警告标签；空数组 = 作者确认无需警告；null = 尚未填写 */
    warning_tags: z.array(z.enum(FAN_WARNING_KEYS)).max(FAN_WARNING_KEYS.length).nullable().optional(),
    accept_terms: z.literal(true).optional(),
    expected_version: z.number().int().positive(),
  })
  .strict();

submissionRoutes.patch("/submissions/:id/revisions/:rid", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const content = await ownFan(db, actor.userId, c.req.param("id"));
  const body = await parseJson(c, FanRevisionPatch);
  const rev = await db.prepare(`SELECT * FROM content_revisions WHERE id = ?1 AND content_id = ?2`).bind(c.req.param("rid"), content.id).first<RevisionRow>();
  if (!rev) throw new AppError("RESOURCE_NOT_FOUND");
  if (rev.review_status !== "draft") throw new AppError("INVALID_STATE_TRANSITION", { reason: "revision_not_draft" });
  if (body.media_version_id) {
    const mv = await db.prepare(`SELECT v.processing_status FROM media_versions v JOIN media_assets a ON a.id = v.asset_id WHERE v.id = ?1 AND a.content_id = ?2`).bind(body.media_version_id, content.id).first<{ processing_status: string }>();
    if (!mv) throw new AppError("VALIDATION_FAILED", { reason: "media_not_owned" });
    if (mv.processing_status !== "ready") throw new AppError("MEDIA_NOT_READY");
  }
  const now = nowMs();
  const sets: string[] = [];
  const params: unknown[] = [rev.id, body.expected_version, now];
  const put = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = ?${params.length}`);
  };
  if (body.title !== undefined) put("title", body.title);
  if (body.body_text !== undefined) put("body_text", body.body_text);
  if (body.media_version_id !== undefined) put("media_version_id", body.media_version_id);
  if (body.ai_declaration !== undefined) put("ai_declaration", body.ai_declaration);
  if (body.external_url !== undefined) {
    const raw = (body.external_url ?? "").trim();
    const url = raw ? parseDouyinUrl(raw, "video") : null;
    if (raw && !url) throw new AppError("VALIDATION_FAILED", [{ path: "external_url", message: "请粘贴抖音影片的分享链接（v.douyin.com 或 douyin.com/video/…）", code: "bad_douyin_url" }]);
    put("external_url", url);
  }
  if (body.source_episodes === null) put("source_episodes", null);
  if (body.source_episodes || body.spoiler_upto != null) {
    // 只能填原作已上架的集数
    const eps = await db
      .prepare(`SELECT e.episode_no FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = ?1 AND c.publication_status = 'published'`)
      .bind(content.primary_series_id)
      .all<{ episode_no: number }>();
    const have = new Set(eps.results.map((e) => e.episode_no));
    if (body.source_episodes) {
      const list = [...new Set(body.source_episodes)].sort((a, b) => a - b);
      const bad = list.filter((n) => !have.has(n));
      if (bad.length) throw new AppError("VALIDATION_FAILED", [{ path: "source_episodes", message: `原作还没有上架第 ${bad.join("、")} 集`, code: "unknown_episode" }]);
      // 空数组 = 确认没有使用正片画面
      put("source_episodes", JSON.stringify(list));
    }
    if (body.spoiler_upto != null && !have.has(body.spoiler_upto)) throw new AppError("VALIDATION_FAILED", [{ path: "spoiler_upto", message: `原作还没有上架第 ${body.spoiler_upto} 集`, code: "unknown_episode" }]);
  }
  if (body.spoiler_upto !== undefined) put("spoiler_upto", body.spoiler_upto);
  if (body.warning_tags !== undefined) put("warning_tags", body.warning_tags === null ? null : JSON.stringify(FAN_WARNING_KEYS.filter((k) => body.warning_tags!.includes(k))));
  if (body.accept_terms) {
    put("rights_source", "own_work");
    put("terms_version", FAN_TERMS_VERSION);
  }
  if (!sets.length) throw new AppError("VALIDATION_FAILED", { reason: "no_changes" });
  await runBatch(db, [
    db.prepare(`UPDATE content_revisions SET ${sets.join(", ")}, edit_version = edit_version + 1, updated_at = ?3 WHERE id = ?1 AND edit_version = ?2 AND review_status = 'draft'`).bind(...params),
    guardChanged(db, "VERSION_CONFLICT"),
  ]);
  return ok(c, { revision_id: rev.id, edit_version: body.expected_version + 1 });
});

submissionRoutes.post("/submissions/:id/submit", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const content = await ownFan(db, actor.userId, c.req.param("id"));
  const body = await parseJson(c, z.object({ revision_id: z.string().min(4).max(64), asset_id:z.string().min(4).max(64).optional() }).strict());
  const rev = await db.prepare(`SELECT * FROM content_revisions WHERE id = ?1 AND content_id = ?2`).bind(body.revision_id, content.id).first<RevisionRow & { terms_version: string | null }>();
  if (!rev) throw new AppError("RESOURCE_NOT_FOUND");
  if (rev.review_status !== "draft") throw new AppError("INVALID_STATE_TRANSITION");
  await requireVerifiedEmail(db, actor, "submission", (await loadSettings(db)).values);
  await requireNotBanned(db, actor.userId, nowMs());
  let pendingAsset: string | null = null;
    if (body.asset_id) {
      rev.media_version_id = await submissionAsset(db, content.id, body.asset_id);
      if (!rev.media_version_id) pendingAsset = body.asset_id;
    }
    const problems: string[] = [];
  if (!rev.media_version_id && !pendingAsset) problems.push("请先上传影片并等待处理完成");
  if (rev.ai_declaration === "undeclared") problems.push("请填写 AI 生成内容声明");
  if (rev.terms_version !== FAN_TERMS_VERSION) problems.push("请阅读并同意投稿授权说明");
  const meta = fanMetaView(rev);
  if (meta.source_episodes === null) problems.push("请填写素材出处：勾选用到原作的哪几集；没有使用正片画面就勾「没有使用正片画面」");
  if (meta.warning_tags === null) problems.push("请勾选警告标签；都不涉及就勾「无需警告」");
  const collab = await loadCollaborator(db, content.id);
  if (collab?.status === "pending") problems.push("合作者还没有接受联合投稿邀请；对方接受后才能送审，或先移除合作者");
  if (collab?.status === "declined") problems.push("合作者拒绝了联合投稿邀请，请移除或更换合作者");
  if (collab?.status === "accepted" && (await activeSubmissionBan(db, collab.user_id, nowMs()))) problems.push("合作者目前被禁止投稿，暂时不能联合投稿；请移除合作者后再送审");
  if (rev.media_version_id) {
    const mv = await db.prepare(`SELECT processing_status, duration_ms, width, height FROM media_versions WHERE id = ?1`).bind(rev.media_version_id).first<{ processing_status: string; duration_ms: number; width: number | null; height: number | null }>();
    if (mv?.processing_status !== "ready") problems.push("影片尚未处理完成");
    else {
      if (mv.duration_ms > FAN_MAX_SECONDS * 1000) problems.push(`影片时长不能超过 ${FAN_MAX_SECONDS / 60} 分钟`);
      const short = Math.min(mv.width ?? 0, mv.height ?? 0);
      if (!actor.staff && short < FAN_MIN_SHORT_SIDE) problems.push(`影片清晰度不足：需要 720p 以上（短边至少 ${FAN_MIN_SHORT_SIDE} 像素），这支是 ${mv.width ?? "?"}×${mv.height ?? "?"}，请重新导出后上传`);
    }
  }
  if (problems.length) throw new AppError("VALIDATION_FAILED", problems.map((m) => ({ path: "", message: m, code: "submit_check" })));
  const now = nowMs();
  const hash = await revisionHash(rev);
  await runBatch(db, [
    db.prepare(`UPDATE content_revisions SET pending_asset_id=?6, media_version_id=?7, processing_error=NULL, review_status = 'submitted', content_hash = ?2, submitted_by = ?3, submitted_at = ?4, updated_at = ?4 WHERE id = ?1 AND review_status = 'draft' AND edit_version = ?5`).bind(rev.id, hash, actor.userId, now, rev.edit_version,pendingAsset,rev.media_version_id),
    guardChanged(db, "VERSION_CONFLICT"),
    db.prepare(`INSERT OR IGNORE INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'submitter')`).bind(rev.id, actor.userId),
  ]);
  return ok(c, { revision_id: rev.id, review_status: "submitted", message: "已提交审核，审核通过后会出现在“发现”" });
});

// 修改：基于最新版本新建草稿（被要求修改后）
submissionRoutes.post("/submissions/:id/revisions", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const content = await ownFan(db, actor.userId, c.req.param("id"));
  const latest = await db.prepare(`SELECT id, review_status FROM content_revisions WHERE content_id = ?1 ORDER BY revision_no DESC LIMIT 1`).bind(content.id).first<{ id: string; review_status: string }>();
  if (!latest || !["changes_requested", "rejected", "approved"].includes(latest.review_status)) throw new AppError("INVALID_STATE_TRANSITION");
  await requireVerifiedEmail(db, actor, "submission", (await loadSettings(db)).values);
  const id = newId("cr");
  const now = nowMs();
  await requireNotBanned(db, actor.userId, now);
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO content_revisions (id, content_id, revision_no, title, synopsis, body_text, media_version_id, external_url, source_episodes, spoiler_upto, warning_tags, access_mode, rights_source, ai_declaration, terms_version, created_by, created_at, updated_at)
         SELECT ?1, content_id, revision_no + 1, title, synopsis, body_text, media_version_id, external_url, source_episodes, spoiler_upto, warning_tags, access_mode, rights_source, ai_declaration, terms_version, ?2, ?3, ?3 FROM content_revisions WHERE id = ?4`,
      )
      .bind(id, actor.userId, now, latest.id),
    db.prepare(`INSERT INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'creator')`).bind(id, actor.userId),
  ]);
  return ok(c, { revision_id: id }, 201);
});

// ── 后台：二创审核列表、KPI 数据、首页精选 ─────────────────────────
adminSubmissionRoutes.get("/submissions", async (c) => {
  const actor = requireStaff(c);
  const narrow = decide(actor, "fanwork.review_pending").allowed && !decide(actor, "submission.review").allowed;
  const d = requirePermission(actor, narrow ? "fanwork.review_pending" : "submission.review", { modes: ["all", "scope", "addon"] });
  const status = c.req.query("status") ?? "submitted";
  // draft = 会员尚未送审的草稿；all = 全部（每件作品只列最新版本）
  if (!["submitted", "approved", "changes_requested", "rejected", "draft", "all"].includes(status)) throw new AppError("VALIDATION_FAILED");
  const order = status === "submitted" ? "r.submitted_at ASC" : status === "draft" || status === "all" ? "r.updated_at DESC" : "r.submitted_at DESC";
  const rows = await c.env.DB.prepare(
    `SELECT c.id AS content_id, c.primary_series_id, c.publication_status, c.version AS content_version, c.published_revision_id, r.id AS revision_id, r.revision_no, r.review_status, r.title, r.body_text, r.ai_declaration, r.edit_version,
            r.source_episodes, r.spoiler_upto, r.warning_tags, r.submitted_at,
            (SELECT pi2.display_name FROM fan_collaborators fc JOIN users u2 ON u2.id = fc.user_id LEFT JOIN public_identities pi2 ON pi2.id = u2.default_identity_id WHERE fc.content_id = c.id) AS co_author,
            (SELECT fc.status FROM fan_collaborators fc WHERE fc.content_id = c.id) AS co_status, r.created_at, r.updated_at, r.media_version_id, v.duration_ms, v.width, v.height, pi.display_name AS author, u.login_name, u.status AS user_status,
            u.created_at AS user_created_at, s.title AS series_title,
            (SELECT COUNT(*) FROM upload_sessions us WHERE us.content_id = c.id) AS upload_count,
            (SELECT COUNT(*) FROM media_jobs j JOIN media_assets a ON a.id = j.asset_id WHERE a.content_id = c.id AND j.status = 'failed') AS failed_jobs,
            (SELECT a.original_name FROM media_assets a WHERE a.content_id = c.id ORDER BY a.created_at DESC LIMIT 1) AS latest_file,
            we.issue_id AS weekly_issue_id, wi.issue_no AS weekly_issue_no, wi.theme_title AS weekly_theme, wi.theme_desc AS weekly_theme_desc, wi.status AS weekly_status,
            (SELECT x.reason FROM weekly_exclusions x WHERE x.issue_id = we.issue_id AND x.content_id = c.id) AS weekly_excluded_reason
     FROM content_revisions r JOIN contents c ON c.id = r.content_id AND c.kind = 'fan_work'
     LEFT JOIN weekly_entries we ON we.content_id = c.id LEFT JOIN weekly_issues wi ON wi.id = we.issue_id
     LEFT JOIN media_versions v ON v.id = r.media_version_id JOIN users u ON u.id = c.created_by
     JOIN public_identities pi ON pi.id = c.author_identity_id LEFT JOIN series s ON s.id = c.primary_series_id
     WHERE r.pending_asset_id IS NULL AND ${status === "all" ? "r.revision_no = (SELECT MAX(revision_no) FROM content_revisions r2 WHERE r2.content_id = c.id)" : "r.review_status = ?1"}
     ORDER BY ${order} LIMIT 200`,
  )
    .bind(...(status === "all" ? [] : [status]))
    .all<{ primary_series_id: string; submitted_at: number | null; created_at: number; updated_at: number; user_created_at: number; source_episodes: string | null; spoiler_upto: number | null; warning_tags: string | null } & Record<string, unknown>>();
  const visible = (d.seriesIds === null ? rows.results : rows.results.filter((r) => d.seriesIds!.includes(r.primary_series_id))).map((r) => Object.assign(r, fanMetaView(r)) as unknown as typeof r);
  if (narrow) return ok(c, visible.map(r => ({
    source_episodes: r.source_episodes, spoiler_upto: r.spoiler_upto, warning_tags: r.warning_tags, co_author: r.co_author, co_status: r.co_status,
    content_id: r.content_id, content_version: r.content_version, publication_status: r.publication_status, published_revision_id: r.published_revision_id, review_status: r.review_status, updated_at: iso(r.updated_at), revision_id: r.revision_id, title: r.title, author: r.author, body_text: r.body_text,
    media_version_id: r.media_version_id, ai_declaration: r.ai_declaration, edit_version: r.edit_version,
    series_title: r.series_title, width: r.width, height: r.height, duration_ms: r.duration_ms, submitted_at: iso(r.submitted_at),
    weekly_issue_id: r.weekly_issue_id, weekly_issue_no: r.weekly_issue_no, weekly_theme: r.weekly_theme, weekly_theme_desc: r.weekly_theme_desc, weekly_status: r.weekly_status, weekly_excluded_reason: r.weekly_excluded_reason,
  })));
  return ok(c, visible.map((r) => ({ ...r, submitted_at: iso(r.submitted_at), created_at: iso(r.created_at), updated_at: iso(r.updated_at), user_created_at: iso(r.user_created_at) })));
});

adminSubmissionRoutes.get("/fanworks/kpi", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "submission.review", { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const { values } = await loadSettings(db);
  const awards = await db.prepare(`SELECT content_id, tier_index, points FROM kpi_awards`).all<{ content_id: string; tier_index: number; points: number }>();
  const authors = await db.prepare(`SELECT u.id, pi.display_name FROM users u JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.id IN (SELECT created_by FROM contents WHERE kind = 'fan_work')`).all<{ id: string; display_name: string }>();
  const name = new Map(authors.results.map((a) => [a.id, a.display_name]));
  const list = (await fanMetrics(db)).map((m) => {
    const score = kpiScore(m, values["kpi.weights"]);
    const got = awards.results.filter((a) => a.content_id === m.content_id);
    const nextTier = values["kpi.tiers"].find((t, i) => !got.some((g) => g.tier_index === i));
    return { ...m, author: name.get(m.user_id) ?? "", score, awarded_points: got.reduce((s, g) => s + g.points, 0), tiers_reached: got.length, next_tier: nextTier ?? null, featured: !!m.featured_at, featured_at: iso(m.featured_at), published_at: iso(m.published_at), user_id: undefined };
  });
  list.sort((a, b) => b.score - a.score);
  return ok(c, { weights: values["kpi.weights"], tiers: values["kpi.tiers"], items: list });
});

adminSubmissionRoutes.post("/fanworks/kpi/run", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "submission.review", { modes: ["all", "addon"] });
  return ok(c, { awarded: await awardKpi(c.env) });
});

const FeatureBody = z.object({ featured: z.boolean(), reason: z.string().trim().min(1).max(200) }).strict();
adminSubmissionRoutes.post("/contents/:id/feature", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "homepage.publish", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, FeatureBody);
  const content = await loadContent(db, c.req.param("id"));
  if (content.kind !== "fan_work" || content.publication_status !== "published") throw new AppError("INVALID_STATE_TRANSITION", { reason: "must_be_published_fan_work" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE contents SET featured_at = ?2, featured_by = ?3, updated_at = ?4 WHERE id = ?1`).bind(content.id, body.featured ? now : null, body.featured ? actor.userId : null, now),
    ...(body.featured
      ? [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', '你的二创被推上首页精选', ?3, ?4, ?5, ?6)`).bind(newId("ntf"), content.created_by, "恭喜！作品已出现在首页“精选二创”。", `/posts/${content.id}`, `featured:${content.id}`, now)]
      : []),
    auditStmt(db, { actor, action: body.featured ? "fanwork.featured" : "fanwork.unfeatured", targetType: "content", targetId: content.id, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { content_id: content.id, featured: body.featured });
});

// ── 会员删除自己的二创：从前台与“我的投稿”移除（保留记录供审核追溯，工作人员可再彻底删除） ──
submissionRoutes.delete("/submissions/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const content = await ownFan(db, actor.userId, c.req.param("id"));
  if (content.publication_status === "archived") return ok(c, { content_id: content.id, deleted: true });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE contents SET publication_status = 'archived', featured_at = NULL, featured_by = NULL, version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(content.id, now),
    db.prepare(`UPDATE content_revisions SET review_status = 'rejected', updated_at = ?2 WHERE content_id = ?1 AND review_status IN ('draft','submitted','in_review')`).bind(content.id, now),
    db.prepare(`DELETE FROM publication_jobs WHERE content_id = ?1 AND status = 'pending'`).bind(content.id),
    auditStmt(db, { actor, action: "submission.delete_by_author", targetType: "content", targetId: content.id, before: { status: content.publication_status }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { content_id: content.id, deleted: true });
});

// ── 后台：彻底删除粉丝二创（影片文件、评论、点赞、统计一起删除，操作记入审计） ──
const FanPurge = z.object({ reason: z.string().trim().min(1, "请填写删除原因").max(200) }).strict();
adminSubmissionRoutes.post("/fanworks/:id/purge", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const body = await parseJson(c, FanPurge);
  const content = await loadContent(db, c.req.param("id"));
  if (content.kind !== "fan_work") throw new AppError("RESOURCE_NOT_FOUND");
  requirePermission(actor, "submission.review", { seriesId: content.primary_series_id ?? undefined, modes: ["all", "scope", "addon"] });
  requireRecentAuth(actor);
  const snap = await db
    .prepare(`SELECT c.id, c.created_by, c.publication_status, c.published_at, r.title FROM contents c LEFT JOIN content_revisions r ON r.id = (SELECT id FROM content_revisions WHERE content_id = c.id ORDER BY revision_no DESC LIMIT 1) WHERE c.id = ?1`)
    .bind(content.id)
    .first();
  const r = await purgeOfficial(c.env, { actor, requestId: c.get("requestId"), contentIds: [content.id], reason: body.reason, snapshot: snap, action: "fanwork.purge" });
  return ok(c, r);
});

export { rateLimit };

