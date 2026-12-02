/**
 * 二创违规记录、禁止投稿与申诉（投稿规范第 23–25 条）
 * - 工作人员对一件二创记违规：自动下架（停止公开，文件保留）、按累进规则决定处罚、通知作者
 * - 作者对每条违规可申诉一次；管理员 7 天内回复；申诉成立则撤销违规（解除禁投、恢复因此下架的作品）
 */
import { Hono } from "hono";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, hasRole, requirePermission } from "../auth/authz";
import { DAY, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { loadContent } from "../services/content";
import { decidePenalty } from "../services/fan-violations";
import { acceptedCollaborator } from "../services/collab";
import { FAN_APPEAL_REPLY_DAYS, FAN_PENALTY_LABEL, FAN_VIOLATION_KEYS, FAN_VIOLATION_LABEL } from "../../shared/fanwork";

export const fanViolationRoutes = new Hono<AppBindings>();
export const adminFanViolationRoutes = new Hono<AppBindings>();

const fmtCn = (ms: number) => new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** 二创举报处理员（fanwork.moderate）或二创审核（submission.review）可处理违规 */
function requireFanModeration(actor: Actor, seriesId?: string) {
  if (decide(actor, "fanwork.moderate").allowed) return requirePermission(actor, "fanwork.moderate", { modes: ["all", "addon"] });
  return requirePermission(actor, "submission.review", { seriesId, modes: seriesId ? ["all", "scope", "addon"] : ["all", "addon"] });
}

interface ViolationRow {
  id: string;
  user_id: string;
  content_id: string | null;
  content_title: string | null;
  category: string;
  redline: number;
  penalty: string;
  ban_until: number | null;
  reason: string;
  took_down: number;
  status: string;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
  appeal_id: string | null;
  appeal_status: string | null;
  appeal_body: string | null;
  appeal_reply: string | null;
  appeal_due_at: number | null;
  appeal_created_at: number | null;
  appeal_handled_at: number | null;
}

const VIOLATION_SELECT = `SELECT v.*, a.id AS appeal_id, a.status AS appeal_status, a.body_text AS appeal_body, a.reply AS appeal_reply,
       a.due_at AS appeal_due_at, a.created_at AS appeal_created_at, a.handled_at AS appeal_handled_at
  FROM fan_violations v LEFT JOIN fan_appeals a ON a.violation_id = v.id`;

function violationView(v: ViolationRow, now: number) {
  return {
    id: v.id,
    content_id: v.content_id,
    content_title: v.content_title,
    category: v.category,
    category_label: FAN_VIOLATION_LABEL[v.category] ?? v.category,
    redline: v.redline === 1,
    penalty: v.penalty,
    penalty_label: FAN_PENALTY_LABEL[v.penalty] ?? v.penalty,
    ban_until: iso(v.ban_until),
    ban_active: v.status === "active" && (v.penalty === "permanent" || (v.penalty === "suspend" && (v.ban_until ?? 0) > now)),
    reason: v.reason,
    took_down: v.took_down === 1,
    status: v.status,
    created_at: iso(v.created_at),
    revoked_at: iso(v.revoked_at),
    revoke_reason: v.revoke_reason,
    appeal: v.appeal_id
      ? { id: v.appeal_id, status: v.appeal_status, body_text: v.appeal_body, reply: v.appeal_reply, due_at: iso(v.appeal_due_at), created_at: iso(v.appeal_created_at), handled_at: iso(v.appeal_handled_at), overdue: v.appeal_status === "pending" && (v.appeal_due_at ?? 0) < now }
      : null,
    can_appeal: v.status === "active" && !v.appeal_id,
  };
}

// ── 会员：我的违规记录与申诉 ────────────────────────────────────
fanViolationRoutes.get("/me/fan-violations", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`${VIOLATION_SELECT} WHERE v.user_id = ?1 ORDER BY v.created_at DESC LIMIT 50`).bind(actor.userId).all<ViolationRow>();
  const now = nowMs();
  return ok(c, rows.results.map((v) => violationView(v, now)));
});

const AppealCreate = z.object({ body_text: z.string().trim().min(5, "请写明申诉理由（至少 5 个字）").max(1000) }).strict();
fanViolationRoutes.post("/me/fan-violations/:id/appeal", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, AppealCreate);
  const v = await db.prepare(`SELECT id, status, content_title FROM fan_violations WHERE id = ?1 AND user_id = ?2`).bind(c.req.param("id"), actor.userId).first<{ id: string; status: string; content_title: string | null }>();
  if (!v) throw new AppError("RESOURCE_NOT_FOUND");
  if (v.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "violation_revoked", user_message: "这条违规已撤销，不需要申诉" });
  const existing = await db.prepare(`SELECT 1 FROM fan_appeals WHERE violation_id = ?1`).bind(v.id).first();
  if (existing) throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_appealed", user_message: "每条违规只能申诉一次，你已经申诉过了" });
  const now = nowMs();
  const id = newId("fap");
  const due = now + FAN_APPEAL_REPLY_DAYS * DAY;
  await runBatch(db, [
    db.prepare(`INSERT INTO fan_appeals (id, violation_id, user_id, body_text, status, due_at, created_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)`).bind(id, v.id, actor.userId, body.body_text, due, now),
    auditStmt(db, { actor, action: "fanwork.appeal_created", targetType: "fan_violation", targetId: v.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { appeal_id: id, status: "pending", due_at: iso(due), message: `已提交申诉，管理员会在 ${fmtCn(due)} 前回复` }, 201);
});

// ── 后台：记违规（下架 + 累进处罚） ───────────────────────────────
const ViolationCreate = z
  .object({
    category: z.enum(FAN_VIOLATION_KEYS),
    reason: z.string().trim().min(1, "请填写违规说明").max(500),
    /** 从举报处理过来时带上举报单号：同一作品的待处理举报一并标为已处理 */
    report_id: z.string().min(4).max(64).optional(),
  })
  .strict();

adminFanViolationRoutes.post("/fanworks/:id/violations", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const content = await loadContent(db, c.req.param("id"));
  if (content.kind !== "fan_work" || content.origin !== "fan") throw new AppError("RESOURCE_NOT_FOUND");
  requireFanModeration(actor, content.primary_series_id ?? undefined);
  const body = await parseJson(c, ViolationCreate);
  if (body.report_id) {
    const rp = await db.prepare(`SELECT 1 FROM reports rp JOIN interaction_targets t ON t.id = rp.target_id WHERE rp.id = ?1 AND t.content_id = ?2`).bind(body.report_id, content.id).first();
    if (!rp) throw new AppError("VALIDATION_FAILED", { reason: "report_not_for_content" });
  }
  if (content.created_by === actor.userId && !hasRole(actor, "owner")) throw new AppError("PERMISSION_DENIED", { reason: "self_violation" });
  const now = nowMs();
  const p = await decidePenalty(db, content.created_by, body.category, now);
  // 联合投稿：合作者也各记一次违规，按他自己的违规次数累进
  const coUser = await acceptedCollaborator(db, content.id);
  const pCo = coUser ? await decidePenalty(db, coUser, body.category, now) : null;
  const title = await db.prepare(`SELECT title FROM content_revisions WHERE content_id = ?1 ORDER BY revision_no DESC LIMIT 1`).bind(content.id).first<{ title: string }>();
  const takeDown = content.publication_status === "published" || content.publication_status === "scheduled";
  const id = newId("fvi");
  const penaltyText = p.penalty === "permanent" ? "永久禁止投稿" : p.penalty === "suspend" ? `禁止投稿至 ${fmtCn(p.ban_until!)}` : "警告一次（再次违规将禁止投稿 3 天）";
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO fan_violations (id, user_id, content_id, content_title, report_id, category, redline, penalty, ban_until, reason, took_down, status, created_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'active', ?12, ?13)`,
      )
      .bind(id, content.created_by, content.id, title?.title ?? null, body.report_id ?? null, body.category, p.redline ? 1 : 0, p.penalty, p.ban_until, body.reason, takeDown ? 1 : 0, actor.userId, now),
  ];
  if (coUser && pCo) {
    const coId = newId("fvi");
    const coText = pCo.penalty === "permanent" ? "永久禁止投稿" : pCo.penalty === "suspend" ? `禁止投稿至 ${fmtCn(pCo.ban_until!)}` : "警告一次（再次违规将禁止投稿 3 天）";
    stmts.push(
      db
        .prepare(
          `INSERT INTO fan_violations (id, user_id, content_id, content_title, report_id, category, redline, penalty, ban_until, reason, took_down, status, created_by, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'active', ?12, ?13)`,
        )
        .bind(coId, coUser, content.id, title?.title ?? null, body.report_id ?? null, body.category, pCo.redline ? 1 : 0, pCo.penalty, pCo.ban_until, body.reason, takeDown ? 1 : 0, actor.userId, now),
      db
        .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, '/me/submissions', ?5, ?6)`)
        .bind(newId("ntf"), coUser, `你参与联合投稿的二创《${title?.title ?? ""}》违反投稿规范${takeDown ? "，已下架" : ""}`, `违规类型：${FAN_VIOLATION_LABEL[body.category]}。说明：${body.reason}。处理：${coText}。如有异议，可在「我的投稿 › 违规记录」申诉一次。`, `violation:${coId}`, now),
    );
  }
  if (takeDown) {
    stmts.push(
      db.prepare(`UPDATE contents SET publication_status = 'suspended', featured_at = NULL, featured_by = NULL, pinned_at = NULL, version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status IN ('published','scheduled')`).bind(content.id, now),
      guardChanged(db, "VERSION_CONFLICT"),
      db.prepare(`UPDATE publication_jobs SET status = 'cancelled', updated_at = ?2 WHERE content_id = ?1 AND status = 'pending'`).bind(content.id, now),
      db.prepare(`UPDATE playback_sessions SET revoked_at = ?2, revoke_reason = 'content_suspended', updated_at = ?2 WHERE content_id = ?1 AND revoked_at IS NULL`).bind(content.id, now),
    );
  }
  stmts.push(
    // 还在审核中的版本一并退回，不会再被通过发布
    db.prepare(`UPDATE content_revisions SET review_status = 'rejected', updated_at = ?2 WHERE content_id = ?1 AND review_status IN ('submitted','in_review') AND pending_asset_id IS NULL`).bind(content.id, now),
    db.prepare(`UPDATE reports SET status = 'actioned', handled_by = ?2, handled_at = ?3, resolution = ?4 WHERE status = 'open' AND target_id = (SELECT id FROM interaction_targets WHERE content_id = ?1)`).bind(content.id, actor.userId, now, `违规：${FAN_VIOLATION_LABEL[body.category]}`),
    db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, event_key, created_at)
         SELECT 'ntf_' || lower(hex(randomblob(16))), reporter_id, 'report_handled', '你的举报已处理', '相关内容已处理', 'report:' || id, ?2
         FROM reports WHERE target_id = (SELECT id FROM interaction_targets WHERE content_id = ?1) AND status = 'actioned' AND handled_at = ?2 AND handled_by = ?3`,
      )
      .bind(content.id, now, actor.userId),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, '/me/submissions', ?5, ?6)`)
      .bind(
        newId("ntf"),
        content.created_by,
        `你的二创《${title?.title ?? ""}》违反投稿规范${takeDown ? "，已下架" : ""}`,
        `违规类型：${FAN_VIOLATION_LABEL[body.category]}。说明：${body.reason}。处理：${penaltyText}。如有异议，可在「我的投稿 › 违规记录」申诉一次。`,
        `violation:${id}`,
        now,
      ),
    auditStmt(db, { actor, action: "fanwork.violation", targetType: "content", targetId: content.id, before: { publication_status: content.publication_status }, after: { violation_id: id, category: body.category, penalty: p.penalty, ban_until: iso(p.ban_until), took_down: takeDown, prior_violations: p.prior }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  );
  await runBatch(db, stmts);
  return ok(c, { violation_id: id, penalty: p.penalty, ban_until: iso(p.ban_until), took_down: takeDown, prior_violations: p.prior, collaborator_penalty: pCo ? { penalty: pCo.penalty, ban_until: iso(pCo.ban_until) } : null }, 201);
});

// ── 后台：违规记录与申诉列表 ───────────────────────────────────
adminFanViolationRoutes.get("/fan-violations", async (c) => {
  const actor = requireStaff(c);
  requireFanModeration(actor);
  const view = c.req.query("view") ?? "appeals";
  if (!["appeals", "all"].includes(view)) throw new AppError("VALIDATION_FAILED");
  const rows = await c.env.DB.prepare(
    `SELECT x.*, u.login_name, pi.display_name, cu.login_name AS created_by_login, (SELECT COUNT(*) FROM fan_violations o WHERE o.user_id = x.user_id AND o.status = 'active') AS user_active_count
     FROM (${VIOLATION_SELECT}) x JOIN users u ON u.id = x.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
     LEFT JOIN users cu ON cu.id = x.created_by
     ${view === "appeals" ? "WHERE x.appeal_status = 'pending' ORDER BY x.appeal_due_at ASC" : "ORDER BY x.created_at DESC"} LIMIT 200`,
  ).all<ViolationRow & { login_name: string; display_name: string | null; created_by_login: string | null; user_active_count: number }>();
  const now = nowMs();
  return ok(c, rows.results.map((v) => ({ ...violationView(v, now), user_id: v.user_id, login_name: v.login_name, display_name: v.display_name, created_by_login: v.created_by_login, user_active_count: v.user_active_count })));
});

// ── 后台：回复申诉 ────────────────────────────────────────────
const AppealDecision = z.object({ decision: z.enum(["upheld", "overturned"]), reply: z.string().trim().min(1, "请填写回复").max(500) }).strict();
adminFanViolationRoutes.post("/fan-appeals/:id", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const body = await parseJson(c, AppealDecision);
  const a = await db
    .prepare(`SELECT a.id, a.status, a.user_id, v.id AS violation_id, v.created_by, v.took_down, v.content_id, v.content_title, v.status AS violation_status FROM fan_appeals a JOIN fan_violations v ON v.id = a.violation_id WHERE a.id = ?1`)
    .bind(c.req.param("id"))
    .first<{ id: string; status: string; user_id: string; violation_id: string; created_by: string; took_down: number; content_id: string | null; content_title: string | null; violation_status: string }>();
  if (!a) throw new AppError("RESOURCE_NOT_FOUND");
  const content = a.content_id ? await db.prepare(`SELECT primary_series_id FROM contents WHERE id = ?1`).bind(a.content_id).first<{ primary_series_id: string | null }>() : null;
  requireFanModeration(actor, content?.primary_series_id ?? undefined);
  if (a.status !== "pending") throw new AppError("INVALID_STATE_TRANSITION", { reason: "appeal_handled" });
  // 申诉由另一位工作人员复核；站主（单人运营）例外
  if (a.created_by === actor.userId && !hasRole(actor, "owner")) throw new AppError("PERMISSION_DENIED", { reason: "self_review_not_allowed", user_message: "这条违规是你记录的，请由其他管理员处理申诉" });
  if (a.user_id === actor.userId) throw new AppError("PERMISSION_DENIED", { reason: "own_appeal" });
  const now = nowMs();
  const overturn = body.decision === "overturned";
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE fan_appeals SET status = ?2, reply = ?3, handled_by = ?4, handled_at = ?5 WHERE id = ?1 AND status = 'pending'`).bind(a.id, body.decision, body.reply, actor.userId, now),
    guardChanged(db, "VERSION_CONFLICT"),
  ];
  let restored = false;
  if (overturn) {
    stmts.push(db.prepare(`UPDATE fan_violations SET status = 'revoked', revoked_by = ?2, revoked_at = ?3, revoke_reason = ?4 WHERE id = ?1 AND status = 'active'`).bind(a.violation_id, actor.userId, now, `申诉成立：${body.reply}`));
    if (a.took_down === 1 && a.content_id) {
      const ct = await db.prepare(`SELECT publication_status, published_revision_id FROM contents WHERE id = ?1`).bind(a.content_id).first<{ publication_status: string; published_revision_id: string | null }>();
      // 联合投稿：另一位作者的同一作品违规仍有效时，作品维持下架
      const other = await db.prepare(`SELECT 1 FROM fan_violations WHERE content_id = ?1 AND id != ?2 AND status = 'active' AND took_down = 1 LIMIT 1`).bind(a.content_id, a.violation_id).first();
      if (ct?.publication_status === "suspended" && ct.published_revision_id && !other) {
        restored = true;
        stmts.push(db.prepare(`UPDATE contents SET publication_status = 'published', version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'suspended'`).bind(a.content_id, now));
      }
    }
  }
  stmts.push(
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, '/me/submissions', ?5, ?6)`)
      .bind(
        newId("ntf"),
        a.user_id,
        overturn ? `申诉成立：《${a.content_title ?? ""}》的违规记录已撤销` : `申诉未成立：《${a.content_title ?? ""}》维持原处理`,
        `管理员回复：${body.reply}${overturn ? (restored ? "。作品已恢复上架。" : "。相关禁止投稿已解除。") : ""}`,
        `appeal:${a.id}`,
        now,
      ),
    auditStmt(db, { actor, action: overturn ? "fanwork.appeal_overturned" : "fanwork.appeal_upheld", targetType: "fan_violation", targetId: a.violation_id, after: { appeal_id: a.id, decision: body.decision, restored }, reason: body.reply, requestId: c.get("requestId"), at: now }),
  );
  await runBatch(db, stmts);
  return ok(c, { appeal_id: a.id, status: body.decision, restored });
});
