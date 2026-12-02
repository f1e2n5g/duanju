/**
 * 联合投稿：主投稿人邀请一位会员合作者 → 对方在「我的投稿」接受 / 拒绝。
 * - 作品发布过之后不能再更换或移除合作者（积分已按两人分配）。
 * - 合作者接受前（或拒绝后）不能送审；送审检查在 submissions.ts。
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requireUser } from "../auth/session";
import { iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { loadContent } from "../services/content";
import { loadCollaborator } from "../services/collab";

export const collabRoutes = new Hono<AppBindings>();

/** 主投稿人自己的二创，且从未发布过、最新版本还能修改 */
async function editableOwnFan(db: D1Database, userId: string, contentId: string) {
  const content = await loadContent(db, contentId);
  if (content.kind !== "fan_work" || content.created_by !== userId) throw new AppError("RESOURCE_NOT_FOUND");
  if (content.published_at || content.publication_status === "archived") throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_published", user_message: "作品发布过之后不能再更换合作者" });
  const latest = await db.prepare(`SELECT title, review_status FROM content_revisions WHERE content_id = ?1 ORDER BY revision_no DESC LIMIT 1`).bind(contentId).first<{ title: string; review_status: string }>();
  if (!latest || !["draft", "changes_requested", "rejected"].includes(latest.review_status)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "in_review", user_message: "审核中的作品不能更换合作者" });
  return { content, title: latest.title };
}

const Invite = z.object({ name: z.string().trim().min(1, "请填写合作者的账号或昵称").max(60) }).strict();

collabRoutes.put("/submissions/:id/collaborator", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { content, title } = await editableOwnFan(db, actor.userId, c.req.param("id"));
  const body = await parseJson(c, Invite);
  const name = body.name.replace(/^@/, "");
  // 先按登录账号找，找不到再按昵称（昵称必须唯一）
  let target = await db.prepare(`SELECT id, status FROM users WHERE login_name = ?1 COLLATE NOCASE`).bind(name).first<{ id: string; status: string }>();
  if (!target) {
    const byName = await db
      .prepare(`SELECT u.id, u.status FROM public_identities pi JOIN users u ON u.default_identity_id = pi.id WHERE pi.display_name = ?1 LIMIT 2`)
      .bind(name)
      .all<{ id: string; status: string }>();
    if (byName.results.length > 1) throw new AppError("VALIDATION_FAILED", [{ path: "name", message: "有多位会员使用这个昵称，请改填对方的登录账号", code: "ambiguous" }]);
    target = byName.results[0] ?? null;
  }
  if (!target || target.status !== "active") throw new AppError("VALIDATION_FAILED", [{ path: "name", message: "找不到这位会员，请确认对方的登录账号或昵称", code: "not_found" }]);
  if (target.id === actor.userId) throw new AppError("VALIDATION_FAILED", [{ path: "name", message: "不能邀请自己", code: "self" }]);
  const now = nowMs();
  const me = actor.identityId ? await db.prepare(`SELECT display_name FROM public_identities WHERE id = ?1`).bind(actor.identityId).first<{ display_name: string }>() : null;
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO fan_collaborators (content_id, user_id, invited_by, status, created_at, responded_at) VALUES (?1, ?2, ?3, 'pending', ?4, NULL)
         ON CONFLICT (content_id) DO UPDATE SET user_id = excluded.user_id, invited_by = excluded.invited_by, status = 'pending', created_at = excluded.created_at, responded_at = NULL`,
      )
      .bind(content.id, target.id, actor.userId, now),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, '/me/submissions#collab', ?5, ?6)`)
      .bind(newId("ntf"), target.id, `${me?.display_name ?? "有会员"}邀请你联合投稿`, `二创《${title}》想和你共同署名，作品的积分奖励两人平分。到「我的投稿」接受或拒绝。`, `collab:${content.id}:${target.id}:${now}`, now),
    auditStmt(db, { actor, action: "submission.collab_invite", targetType: "content", targetId: content.id, after: { user_id: target.id }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { collaborator: await loadCollaborator(db, content.id) });
});

collabRoutes.delete("/submissions/:id/collaborator", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { content } = await editableOwnFan(db, actor.userId, c.req.param("id"));
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`DELETE FROM fan_collaborators WHERE content_id = ?1`).bind(content.id),
    auditStmt(db, { actor, action: "submission.collab_remove", targetType: "content", targetId: content.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { collaborator: null });
});

// ── 合作者：收到的邀请与参与的作品 ───────────────────────────────
collabRoutes.get("/me/collab-invites", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(
    `SELECT fc.content_id, fc.status, fc.created_at, fc.responded_at, c.publication_status,
            (SELECT r.title FROM content_revisions r WHERE r.content_id = c.id ORDER BY r.revision_no DESC LIMIT 1) AS title,
            pi.display_name AS inviter
     FROM fan_collaborators fc JOIN contents c ON c.id = fc.content_id
     JOIN users u ON u.id = fc.invited_by LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
     WHERE fc.user_id = ?1 AND c.publication_status != 'archived' ORDER BY fc.created_at DESC LIMIT 50`,
  )
    .bind(actor.userId)
    .all<{ content_id: string; status: string; created_at: number; responded_at: number | null; publication_status: string; title: string; inviter: string | null }>();
  return ok(c, rows.results.map((r) => ({ ...r, created_at: iso(r.created_at), responded_at: iso(r.responded_at) })));
});

const Respond = z.object({ accept: z.boolean() }).strict();
collabRoutes.post("/me/collab-invites/:contentId", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, Respond);
  const id = c.req.param("contentId");
  const row = await db.prepare(`SELECT fc.invited_by, (SELECT r.title FROM content_revisions r WHERE r.content_id = fc.content_id ORDER BY r.revision_no DESC LIMIT 1) AS title FROM fan_collaborators fc WHERE fc.content_id = ?1 AND fc.user_id = ?2 AND fc.status = 'pending'`).bind(id, actor.userId).first<{ invited_by: string; title: string }>();
  if (!row) throw new AppError("INVALID_STATE_TRANSITION", { reason: "no_pending_invite", user_message: "这个邀请已失效或已处理" });
  const now = nowMs();
  const me = actor.identityId ? await db.prepare(`SELECT display_name FROM public_identities WHERE id = ?1`).bind(actor.identityId).first<{ display_name: string }>() : null;
  await runBatch(db, [
    db.prepare(`UPDATE fan_collaborators SET status = ?3, responded_at = ?4 WHERE content_id = ?1 AND user_id = ?2 AND status = 'pending'`).bind(id, actor.userId, body.accept ? "accepted" : "declined", now),
    guardChanged(db, "VERSION_CONFLICT"),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
      .bind(newId("ntf"), row.invited_by, `${me?.display_name ?? "合作者"}${body.accept ? "接受" : "拒绝"}了联合投稿邀请`, body.accept ? `二创《${row.title}》现在可以送审了。` : `二创《${row.title}》需要移除或更换合作者后才能送审。`, `/me/submissions/${id}`, `collab-reply:${id}:${now}`, now),
    auditStmt(db, { actor, action: body.accept ? "submission.collab_accept" : "submission.collab_decline", targetType: "content", targetId: id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { content_id: id, status: body.accept ? "accepted" : "declined" });
});
