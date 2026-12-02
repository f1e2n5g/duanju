import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, guardChanged, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { requireUser } from "../auth/session";
import { iso, nowMs, nextBusinessDayStartUtc, DAY } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { avatarUrl } from "../../shared/avatars";
import { loadSettings } from "../services/settings";
import { RARITY_RANK, type CardRarity } from "../../shared/cards";
import type { FeedTopic } from "../../shared/chat-topics";
import { awardCheer, awardCombo, awardMessage, awardRecognition, detectCombo, heatOf, rainEligible, rainsToday } from "../services/chat-points";
import {
  MSG_SELECT, assertCanSpeak, resolveShare, identityOf, isModerator, loadConv, messageExtras, msgView, myMembership, push, requireMember, resolveUsers, systemStmts,
  type ConvRow, type MemberRow, type MsgRow,
} from "./chat";

/**
 * 聊天室社交功能（站主 2026-11-29，对标微信 / QQ / Line）：
 *   表情回应、收藏、仅自己删除、转发、群置顶消息、聊天记录搜索、群相册、在线状态、
 *   成员禁言、转让群主、入群审核、群昵称、拍一拍、积分红包。
 */
export const chatSocialRoutes = new Hono<AppBindings>();

const MSG_ID = /^cm_[a-z0-9]{10,40}$/;
const EMOJI = ["like", "heart", "laugh", "wow", "cry", "fire"] as const;
const isManager = (cv: ConvRow, m: MemberRow, a: Actor) => cv.kind !== "dm" && (m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(a)));

async function loadMsg(db: D1Database, id: string) {
  if (!MSG_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`SELECT id, conv_id, sender_id, kind, recalled_at FROM chat_messages WHERE id = ?1`).bind(id).first<{ id: string; conv_id: string; sender_id: string | null; kind: string; recalled_at: number | null }>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

/** 插入一条消息（与发消息同一套序号写法）；回传语句 */
export function insertMsgStmts(db: D1Database, convId: string, o: { id: string; sender: string | null; kind: string; body?: string; mediaId?: string | null; meta?: Record<string, unknown>; preview: string; now: number; keepPreview?: boolean }) {
  return [
    // 只给部分人看的提示（keepPreview）：不改会话列表的最后一句
    o.keepPreview
      ? db.prepare(`UPDATE chat_conversations SET last_seq = last_seq + 1, updated_at = ?2 WHERE id = ?1`).bind(convId, o.now)
      : db.prepare(`UPDATE chat_conversations SET last_seq = last_seq + 1, last_message_at = ?2, last_preview = ?3, updated_at = ?2 WHERE id = ?1`).bind(convId, o.now, o.preview.slice(0, 80)),
    db.prepare(`INSERT INTO chat_messages (id, conv_id, seq, sender_id, kind, body, media_id, meta_json, created_at) VALUES (?1, ?2, (SELECT last_seq FROM chat_conversations WHERE id = ?2), ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(o.id, convId, o.sender, o.kind, o.body ?? "", o.mediaId ?? null, JSON.stringify(o.meta ?? {}), o.now),
    db.prepare(`UPDATE chat_members SET hidden = 0 WHERE conv_id = ?1 AND hidden = 1`).bind(convId),
    ...(o.sender ? [db.prepare(`UPDATE chat_members SET last_read_seq = (SELECT last_seq FROM chat_conversations WHERE id = ?1) WHERE conv_id = ?1 AND user_id = ?2`).bind(convId, o.sender)] : []),
  ];
}
async function pushNew(c: Context<AppBindings>, convId: string, id: string, senderUid: string | null, to?: string[]) {
  const row = await c.env.DB.prepare(`${MSG_SELECT} WHERE m.id = ?1`).bind(id).first<MsgRow>();
  if (!row) return null;
  const view = msgView(row, senderUid ?? "");
  push(c, convId, { t: "msg", message: { ...view, mine: false, sender_uid: senderUid } }, to);
  return view;
}

// ── 表情回应 ─────────────────────────────────────────────────────
chatSocialRoutes.on(["PUT", "DELETE"], "/chat/messages/:id/reactions/:emoji", async (c) => {
  const actor = requireUser(c);
  const emoji = c.req.param("emoji") as (typeof EMOJI)[number];
  if (!EMOJI.includes(emoji)) throw new AppError("VALIDATION_FAILED", { reason: "bad_emoji" });
  const db = c.env.DB;
  const msg = await loadMsg(db, c.req.param("id"));
  if (msg.kind === "system" || msg.recalled_at) throw new AppError("RESOURCE_NOT_FOUND");
  await requireMember(db, msg.conv_id, actor);
  if (c.req.method === "PUT") {
    await rateLimit(db, `chat-react:${actor.userId}`, 60, 60_000, { reason: "react_rate", user_message: "操作太快了" });
    await db.prepare(`INSERT OR IGNORE INTO chat_reactions (message_id, user_id, emoji, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(msg.id, actor.userId, emoji, nowMs()).run();
    const { values: s } = await loadSettings(db);
    await awardRecognition(db, s, { authorUid: msg.sender_id, fromUid: actor.userId, convId: msg.conv_id, messageId: msg.id, now: nowMs() }).catch(() => 0);
  } else await db.prepare(`DELETE FROM chat_reactions WHERE message_id = ?1 AND user_id = ?2 AND emoji = ?3`).bind(msg.id, actor.userId, emoji).run();
  const { reactions } = await messageExtras(db, [msg.id], actor.userId);
  push(c, msg.conv_id, { t: "reactions", id: msg.id });
  return ok(c, { reactions: reactions.get(msg.id) ?? [] });
});

// ── 收藏 / 仅自己删除 ────────────────────────────────────────────
chatSocialRoutes.on(["PUT", "DELETE"], "/chat/messages/:id/favorite", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const msg = await loadMsg(db, c.req.param("id"));
  await requireMember(db, msg.conv_id, actor);
  if (c.req.method === "PUT") {
    if (msg.kind === "system" || msg.recalled_at) throw new AppError("VALIDATION_FAILED", { reason: "cannot_favorite", user_message: "这条消息不能收藏" });
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM chat_favorites WHERE user_id = ?1`).bind(actor.userId).first<number>("n");
    if ((n ?? 0) >= 500) throw new AppError("INVALID_STATE_TRANSITION", { reason: "fav_full", user_message: "最多收藏 500 条，先整理一下吧" });
    await db.prepare(`INSERT OR IGNORE INTO chat_favorites (user_id, message_id, created_at) VALUES (?1, ?2, ?3)`).bind(actor.userId, msg.id, nowMs()).run();
  } else await db.prepare(`DELETE FROM chat_favorites WHERE user_id = ?1 AND message_id = ?2`).bind(actor.userId, msg.id).run();
  return ok(c, { favorited: c.req.method === "PUT" });
});

chatSocialRoutes.get("/chat/favorites", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const rows = (await db.prepare(`${MSG_SELECT} JOIN chat_favorites f ON f.message_id = m.id AND f.user_id = ?1
      JOIN chat_members cm ON cm.conv_id = m.conv_id AND cm.user_id = ?1 AND cm.left_at IS NULL
      WHERE m.recalled_at IS NULL ORDER BY f.created_at DESC LIMIT 200`).bind(actor.userId).all<MsgRow & { conv_id: string }>()).results;
  const titles = new Map((await db.prepare(`SELECT cv.id, cv.kind, cv.title FROM chat_conversations cv WHERE cv.id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify([...new Set(rows.map((r) => r.conv_id))])).all<{ id: string; kind: string; title: string }>()).results.map((x) => [x.id, x.kind === "dm" ? "私信" : x.title]));
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.map((r) => ({ ...msgView(r, actor.userId), conv_id: r.conv_id, conv_title: titles.get(r.conv_id) ?? "" })));
});

chatSocialRoutes.post("/chat/messages/:id/hide", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const msg = await loadMsg(db, c.req.param("id"));
  await requireMember(db, msg.conv_id, actor);
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO chat_hidden_messages (user_id, message_id, created_at) VALUES (?1, ?2, ?3)`).bind(actor.userId, msg.id, nowMs()),
    db.prepare(`DELETE FROM chat_favorites WHERE user_id = ?1 AND message_id = ?2`).bind(actor.userId, msg.id),
  ]);
  return ok(c, { hidden: true });
});

// ── 转发（最多同时转给 9 个会话；图片 / 视频 / 语音复制附件记录，文件本身共用） ──
chatSocialRoutes.post("/chat/messages/:id/forward", async (c) => {
  const actor = requireUser(c);
  const { to } = await parseJson(c, z.object({ to: z.array(z.string().min(4).max(64)).min(1).max(9) }).strict());
  const db = c.env.DB;
  const src = await db.prepare(`SELECT * FROM chat_messages WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; conv_id: string; kind: string; body: string; media_id: string | null; meta_json: string; recalled_at: number | null }>();
  if (!src || !MSG_ID.test(src.id)) throw new AppError("RESOURCE_NOT_FOUND");
  await requireMember(db, src.conv_id, actor);
  if(src.conv_id==="cv_adult_verified" && to.some(id=>id!==src.conv_id))throw new AppError("PERMISSION_DENIED",{user_message:"成人房消息仅限房内查看"});
  if (src.recalled_at || src.kind === "system") throw new AppError("VALIDATION_FAILED", { reason: "cannot_forward", user_message: "这条消息不能转发" });
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(src.meta_json) as Record<string, unknown>; } catch { /* */ }
  if (meta.redpacket) throw new AppError("VALIDATION_FAILED", { reason: "cannot_forward", user_message: "红包不能转发" });
  await assertCanSpeak(db, actor);
  await rateLimit(db, `chat:${actor.userId}`, 30, 60_000, { reason: "chat_rate", user_message: "发得太快了，休息一下再发" });
  const me = await identityOf(db, actor.userId);
  const sent: string[] = [];
  for (const convId of [...new Set(to)]) {
    const cv = await db.prepare(`SELECT * FROM chat_conversations WHERE id = ?1`).bind(convId).first<ConvRow>();
    const m = cv ? await myMembership(db, convId, actor.userId) : null;
    if (!cv || !m || m.left_at || cv.status !== "active") continue;
    if (cv.mute_all && m.role === "member") continue;
    if (m.muted_until && m.muted_until > nowMs()) continue;
    const now = nowMs();
    const id = newId("cm");
    let mediaId: string | null = null;
    const stmts: D1PreparedStatement[] = [];
    if (src.media_id) {
      mediaId = newId("cmd");
      stmts.push(db.prepare(`INSERT INTO chat_media (id, conv_id, uploader_id, kind, mime, size_bytes, width, height, duration_ms, storage_key, created_at)
          SELECT ?1, ?2, ?3, kind, mime, size_bytes, width, height, duration_ms, storage_key, ?4 FROM chat_media WHERE id = ?5`).bind(mediaId, convId, actor.userId, now, src.media_id));
    }
    const fmeta = { ...meta, forwarded: true, mentions: undefined, mention_all: undefined, reply: undefined };
    const label = src.kind === "text" ? src.body.replace(/\s+/g, " ").slice(0, 40) : src.kind === "image" ? "[图片]" : src.kind === "video" ? "[视频]" : src.kind === "voice" ? "[语音]" : src.kind === "sticker" ? "[表情]" : "[分享]";
    stmts.push(...insertMsgStmts(db, convId, { id, sender: actor.userId, kind: src.kind, body: src.body, mediaId, meta: fmeta, preview: `${cv.kind === "dm" ? "" : `${me?.name ?? "会员"}：`}[转发] ${label}`, now }));
    try { await db.batch(stmts); }
    catch(e){
      if(!String(e).includes("showcase_daily_limit"))throw e;
      if(sent.length)break;
      throw new AppError("RATE_LIMITED",{user_message:"今天的晒卡额度已用完，明天再来吧"});
    }
    await pushNew(c, convId, id, actor.userId);
    sent.push(convId);
  }
  if (!sent.length) throw new AppError("PERMISSION_DENIED", { reason: "forward_none", user_message: "没有可以转发的会话（可能被禁言）" });
  return ok(c, { sent: sent.length });
});

// ── 群置顶消息 ───────────────────────────────────────────────────
chatSocialRoutes.post("/chat/conversations/:id/pin-message", async (c) => {
  const actor = requireUser(c);
  const { message_id } = await parseJson(c, z.object({ message_id: z.string().regex(MSG_ID).nullable() }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind !== "dm" && !isManager(cv, m, actor)) throw new AppError("PERMISSION_DENIED", { reason: "not_admin", user_message: "只有群主或管理员能置顶消息" });
  const now = nowMs();
  const who = (await identityOf(db, actor.userId))?.name ?? "管理员";
  if (message_id) {
    const msg = await db.prepare(`SELECT id, kind, recalled_at FROM chat_messages WHERE id = ?1 AND conv_id = ?2`).bind(message_id, cv.id).first<{ id: string; kind: string; recalled_at: number | null }>();
    if (!msg || msg.recalled_at || msg.kind === "system") throw new AppError("RESOURCE_NOT_FOUND");
  }
  await db.batch([
    db.prepare(`UPDATE chat_conversations SET pinned_message_id = ?2, updated_at = ?3 WHERE id = ?1`).bind(cv.id, message_id, now),
    ...(cv.kind !== "dm" ? systemStmts(db, cv.id, message_id ? `${who} 置顶了一条消息` : `${who} 取消了置顶消息`, now) : []),
  ]);
  push(c, cv.id, { t: "conv" });
  return ok(c, { pinned: message_id });
});

// ── 搜索聊天记录（本会话 / 全部会话）、群相册 ─────────────────────
const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, (x) => `\\${x}`)}%`;
chatSocialRoutes.get("/chat/conversations/:id/search", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  const q = (c.req.query("q") ?? "").trim().slice(0, 40);
  if (!q) return ok(c, []);
  const floor = cv.kind === "dm" ? 0 : m.join_seq;
  const rows = (await db.prepare(`${MSG_SELECT} WHERE m.conv_id = ?1 AND m.seq > ?2 AND m.recalled_at IS NULL AND m.kind IN ('text','share') AND m.body LIKE ?3 ESCAPE '\\'
      AND NOT EXISTS (SELECT 1 FROM chat_hidden_messages h WHERE h.message_id = m.id AND h.user_id = ?4) ORDER BY m.seq DESC LIMIT 50`).bind(cv.id, floor, likeOf(q), actor.userId).all<MsgRow>()).results;
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.map((r) => msgView(r, actor.userId)));
});

chatSocialRoutes.get("/chat/search", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const q = (c.req.query("q") ?? "").trim().slice(0, 40);
  if (!q) return ok(c, []);
  await rateLimit(db, `chat-search:${actor.userId}`, 30, 60_000, { reason: "search_rate", user_message: "搜索太频繁，请稍后再试" });
  const rows = (await db.prepare(`${MSG_SELECT} JOIN chat_members cm ON cm.conv_id = m.conv_id AND cm.user_id = ?1 AND cm.left_at IS NULL
      JOIN chat_conversations cv ON cv.id = m.conv_id
      WHERE m.recalled_at IS NULL AND m.kind IN ('text','share') AND m.body LIKE ?2 ESCAPE '\\' AND (cv.kind = 'dm' OR m.seq > cm.join_seq)
        AND NOT EXISTS (SELECT 1 FROM chat_hidden_messages h WHERE h.message_id = m.id AND h.user_id = ?1)
      ORDER BY m.created_at DESC LIMIT 60`).bind(actor.userId, likeOf(q)).all<MsgRow>()).results;
  const convs = new Map((await db.prepare(`SELECT cv.id, cv.kind, cv.title,
        (SELECT COALESCE(pi.display_name, u.login_name) FROM chat_members om JOIN users u ON u.id = om.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE om.conv_id = cv.id AND om.user_id != ?2 LIMIT 1) AS peer
      FROM chat_conversations cv WHERE cv.id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify([...new Set(rows.map((r) => r.conv_id))]), actor.userId)
    .all<{ id: string; kind: string; title: string; peer: string | null }>()).results.map((x) => [x.id, x.kind === "dm" ? x.peer ?? "私信" : x.title]));
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.map((r) => ({ ...msgView(r, actor.userId), conv_id: r.conv_id, conv_title: convs.get(r.conv_id) ?? "" })));
});

chatSocialRoutes.get("/chat/conversations/:id/gallery", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  const floor = cv.kind === "dm" ? 0 : m.join_seq;
  const rows = (await db.prepare(`${MSG_SELECT} WHERE m.conv_id = ?1 AND m.seq > ?2 AND m.recalled_at IS NULL AND m.kind IN ('image','video') ORDER BY m.seq DESC LIMIT 300`).bind(cv.id, floor).all<MsgRow>()).results;
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.map((r) => msgView(r, actor.userId)));
});

// ── 在线状态（谁正连着这个会话的实时通道） ─────────────────────────
chatSocialRoutes.get("/chat/conversations/:id/online", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv } = await requireMember(db, c.req.param("id"), actor);
  const ns = (c.env as unknown as { CHAT_ROOM?: DurableObjectNamespace }).CHAT_ROOM;
  let uids: string[] = [];
  if (ns) {
    try { uids = ((await (await ns.get(ns.idFromName(cv.id)).fetch("https://chat/online")).json()) as { uids: string[] }).uids ?? []; } catch { uids = []; }
  }
  const pids = uids.length
    ? (await db.prepare(`SELECT pi.id FROM users u JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(uids)).all<{ id: string }>()).results.map((x) => x.id)
    : [];
  c.header("Cache-Control", "private, no-store");
  return ok(c, { online: pids });
});

// ── 群管理：成员禁言、转让群主、入群审核、群昵称 ───────────────────
chatSocialRoutes.post("/chat/conversations/:id/members/:who/mute", async (c) => {
  const actor = requireUser(c);
  const { minutes } = await parseJson(c, z.object({ minutes: z.number().int().min(0).max(30 * 24 * 60) }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (!isManager(cv, m, actor)) throw new AppError("PERMISSION_DENIED", { reason: "not_admin", user_message: "只有群主或管理员能禁言成员" });
  const [target] = await resolveUsers(db, [c.req.param("who")]);
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  const tm = await myMembership(db, cv.id, target.user_id);
  if (!tm || tm.left_at) throw new AppError("RESOURCE_NOT_FOUND");
  if (tm.role === "owner" || (tm.role === "admin" && m.role !== "owner" && !isModerator(actor))) throw new AppError("PERMISSION_DENIED", { reason: "cannot_mute_admin", user_message: "不能禁言群主或管理员" });
  const now = nowMs();
  const until = minutes ? now + minutes * 60_000 : null;
  const who = (await identityOf(db, actor.userId))?.name ?? "管理员";
  const span = minutes >= 1440 ? `${Math.round(minutes / 1440)} 天` : minutes >= 60 ? `${Math.round(minutes / 60)} 小时` : `${minutes} 分钟`;
  await db.batch([
    db.prepare(`UPDATE chat_members SET muted_until = ?3 WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, target.user_id, until),
    ...systemStmts(db, cv.id, minutes ? `${target.name} 被 ${who} 禁言 ${span}` : `${who} 解除了 ${target.name} 的禁言`, now),
  ]);
  push(c, cv.id, { t: "members" });
  return ok(c, { muted_until: until ? iso(until) : null });
});

chatSocialRoutes.post("/chat/conversations/:id/transfer", async (c) => {
  const actor = requireUser(c);
  const { to } = await parseJson(c, z.object({ to: z.string().min(1).max(60) }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind !== "group" || m.role !== "owner") throw new AppError("PERMISSION_DENIED", { reason: "owner_only", user_message: "只有群主能转让群" });
  const [target] = await resolveUsers(db, [to]);
  const tm = target ? await myMembership(db, cv.id, target.user_id) : null;
  if (!target || !tm || tm.left_at || target.user_id === actor.userId) throw new AppError("RESOURCE_NOT_FOUND", { reason: "not_member", user_message: "对方不在群里" });
  const now = nowMs();
  const who = (await identityOf(db, actor.userId))?.name ?? "群主";
  await db.batch([
    db.prepare(`UPDATE chat_members SET role = 'admin' WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, actor.userId),
    db.prepare(`UPDATE chat_members SET role = 'owner', muted_until = NULL WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, target.user_id),
    db.prepare(`UPDATE chat_conversations SET owner_id = ?2, updated_at = ?3 WHERE id = ?1`).bind(cv.id, target.user_id, now),
    ...systemStmts(db, cv.id, `${who} 把群主转让给了 ${target.name}`, now),
  ]);
  push(c, cv.id, { t: "members" });
  return ok(c, { owner: to });
});

chatSocialRoutes.post("/chat/conversations/:id/approval", async (c) => {
  const actor = requireUser(c);
  const { on } = await parseJson(c, z.object({ on: z.boolean() }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (!isManager(cv, m, actor)) throw new AppError("PERMISSION_DENIED", { reason: "not_admin", user_message: "只有群主或管理员能设置" });
  const now = nowMs();
  const who = (await identityOf(db, actor.userId))?.name ?? "管理员";
  await db.batch([
    db.prepare(`UPDATE chat_conversations SET join_approval = ?2, updated_at = ?3 WHERE id = ?1`).bind(cv.id, on ? 1 : 0, now),
    ...systemStmts(db, cv.id, on ? `${who} 开启了入群审核` : `${who} 关闭了入群审核`, now),
  ]);
  push(c, cv.id, { t: "conv" });
  return ok(c, { join_approval: on });
});

chatSocialRoutes.get("/chat/conversations/:id/requests", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (!isManager(cv, m, actor)) throw new AppError("PERMISSION_DENIED", { reason: "not_admin" });
  const rows = (await db.prepare(`SELECT r.created_at, r.note, pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av
      FROM chat_join_requests r JOIN users u ON u.id = r.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
      WHERE r.conv_id = ?1 AND r.status = 'pending' ORDER BY r.created_at LIMIT 100`).bind(cv.id).all<{ created_at: number; note: string; pid: string | null; name: string; av: string | null }>()).results;
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.map((r) => ({ profile_id: r.pid, name: r.name, avatar_url: avatarUrl(r.av), note: r.note, created_at: iso(r.created_at) })));
});

chatSocialRoutes.post("/chat/conversations/:id/requests/:who", async (c) => {
  const actor = requireUser(c);
  const { approve } = await parseJson(c, z.object({ approve: z.boolean() }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (!isManager(cv, m, actor)) throw new AppError("PERMISSION_DENIED", { reason: "not_admin" });
  const [target] = await resolveUsers(db, [c.req.param("who")]);
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  const req = await db.prepare(`SELECT status FROM chat_join_requests WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, target.user_id).first<string>("status");
  if (req !== "pending") throw new AppError("RESOURCE_NOT_FOUND", { reason: "no_request", user_message: "申请已处理" });
  const now = nowMs();
  if (!approve) {
    await db.prepare(`UPDATE chat_join_requests SET status = 'rejected', handled_by = ?3, handled_at = ?4 WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, target.user_id, actor.userId, now).run();
    return ok(c, { approved: false });
  }
  const fresh = await loadConv(db, cv.id);
  if (fresh.member_count >= fresh.max_members) throw new AppError("INVALID_STATE_TRANSITION", { reason: "full", user_message: "群已满" });
  await db.batch([
    db.prepare(`UPDATE chat_join_requests SET status = 'approved', handled_by = ?3, handled_at = ?4 WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, target.user_id, actor.userId, now),
    db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at, last_read_seq, join_seq) VALUES (?1, ?2, 'member', ?3, ?4, ?4)
        ON CONFLICT(conv_id, user_id) DO UPDATE SET left_at = NULL, role = 'member', joined_at = ?3, last_read_seq = ?4, join_seq = ?4, hidden = 0, muted_until = NULL`).bind(cv.id, target.user_id, now, fresh.last_seq),
    db.prepare(`UPDATE chat_conversations SET member_count = (SELECT COUNT(*) FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL) WHERE id = ?1`).bind(cv.id),
    ...systemStmts(db, cv.id, `${target.name} 加入了群聊`, now + 1),
    db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, '', ?4, ?5, ?6)`)
      .bind(newId("ntf"), target.user_id, `你已加入群聊「${cv.title}」`, `/messages/${cv.id}`, `chat-join:${cv.id}:${target.user_id}:${now}`, now),
  ]);
  push(c, cv.id, { t: "members" });
  return ok(c, { approved: true });
});

chatSocialRoutes.put("/chat/conversations/:id/nickname", async (c) => {
  const actor = requireUser(c);
  const { nickname } = await parseJson(c, z.object({ nickname: z.string().trim().max(16) }).strict());
  const db = c.env.DB;
  const { c: cv } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind === "dm") throw new AppError("VALIDATION_FAILED", { reason: "not_group" });
  if (/[<>]/.test(nickname)) throw new AppError("VALIDATION_FAILED", [{ path: "nickname", message: "不能包含 < 或 >", code: "invalid" }]);
  await db.prepare(`UPDATE chat_members SET nickname = ?3 WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, actor.userId, nickname || null).run();
  push(c, cv.id, { t: "members" });
  return ok(c, { nickname: nickname || null });
});

// ── 拍一拍 ───────────────────────────────────────────────────────
chatSocialRoutes.post("/chat/conversations/:id/pat", async (c) => {
  const actor = requireUser(c);
  const { to } = await parseJson(c, z.object({ to: z.string().min(1).max(60) }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "dissolved" });
  await assertCanSpeak(db, actor);
  if (cv.mute_all && m.role === "member") throw new AppError("PERMISSION_DENIED", { reason: "mute_all", user_message: "群主开启了全员禁言" });
  if (m.muted_until && m.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "member_muted", user_message: "你在本群被禁言中" });
  const [target] = await resolveUsers(db, [to]);
  const tm = target ? await myMembership(db, cv.id, target.user_id) : null;
  if (!target || !tm || tm.left_at) throw new AppError("RESOURCE_NOT_FOUND");
  await rateLimit(db, `chat-pat:${actor.userId}:${cv.id}`, 6, 60_000, { reason: "pat_rate", user_message: "拍得太频繁啦，休息一下" });
  const me = (await identityOf(db, actor.userId))?.name ?? "会员";
  const self = target.user_id === actor.userId;
  const text = self ? `${me} 拍了拍自己` : `${me} 拍了拍 ${target.name}`;
  const now = nowMs();
  const id = newId("cm");
  await db.batch(insertMsgStmts(db, cv.id, { id, sender: null, kind: "system", body: text, meta: { pat: { from: me, to: self ? me : target.name, to_uid: target.user_id } }, preview: text, now }));
  await pushNew(c, cv.id, id, null);
  push(c, cv.id, { t: "pat", to: to });
  return ok(c, { patted: true });
});

// ── 积分红包 ─────────────────────────────────────────────────────
const RP_MAX_TOTAL = 1000;
const RP_DAILY_MAX = 2000;
const RP_TTL = DAY;
const RpBody = z.object({
  mode: z.enum(["lucky", "equal"]),
  total: z.number().int().min(1).max(RP_MAX_TOTAL),
  count: z.number().int().min(1).max(100),
  greeting: z.string().trim().max(30).default(""),
}).strict();

chatSocialRoutes.post("/chat/conversations/:id/redpackets", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, RpBody);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "dissolved" });
  await assertCanSpeak(db, actor);
  if (cv.mute_all && m.role === "member") throw new AppError("PERMISSION_DENIED", { reason: "mute_all", user_message: "群主开启了全员禁言" });
  if (m.muted_until && m.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "member_muted", user_message: "你在本群被禁言中" });
  if (cv.kind === "dm" && body.count !== 1) throw new AppError("VALIDATION_FAILED", [{ path: "count", message: "私信红包只能 1 个", code: "invalid" }]);
  if (cv.kind !== "dm" && body.count > cv.member_count) throw new AppError("VALIDATION_FAILED", [{ path: "count", message: `红包个数不能超过群人数（${cv.member_count}）`, code: "invalid" }]);
  const total = body.mode === "equal" ? body.total * body.count : body.total;
  const feePct = (await loadSettings(db)).values["chatpts.redpacket_fee_pct"];
  const fee = feePct > 0 ? Math.max(1, Math.ceil((total * feePct) / 100)) : 0;
  if (total > RP_MAX_TOTAL) throw new AppError("VALIDATION_FAILED", [{ path: "total", message: `一个红包最多 ${RP_MAX_TOTAL} 积分`, code: "invalid" }]);
  if (total < body.count) throw new AppError("VALIDATION_FAILED", [{ path: "total", message: "每个红包至少 1 积分", code: "invalid" }]);
  if (/[<>]/.test(body.greeting)) throw new AppError("VALIDATION_FAILED", [{ path: "greeting", message: "不能包含 < 或 >", code: "invalid" }]);
  await rateLimit(db, `chat-rp:${actor.userId}`, 10, 600_000, { reason: "rp_rate", user_message: "发红包太频繁了，稍后再发" });
  const now = nowMs();
  const dayStart = nextBusinessDayStartUtc(now) - DAY;
  const id = newId("rp");
  const msgId = newId("cm");
  const greeting = body.greeting || "恭喜发财，大吉大利";
  const me = (await identityOf(db, actor.userId))?.name ?? "会员";
  await runBatch(db, [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
    guardSql(db, "INSUFFICIENT_POINTS", `COALESCE((SELECT balance >= ?2 AND status = 'active' FROM points_accounts WHERE user_id = ?3), 0)`, total + fee, actor.userId),
    guardSql(db, "INVALID_STATE_TRANSITION", `COALESCE((SELECT -SUM(delta) FROM points_ledger WHERE user_id = ?2 AND source_key LIKE 'redpacket:%' AND delta < 0 AND created_at >= ?3), 0) + ?4 <= ?5`, actor.userId, dayStart, total, RP_DAILY_MAX),
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'adjustment', ?4, ?5, ?6)`)
      .bind(newId("pl"), actor.userId, -(total + fee), `redpacket:${id}`, fee ? `发聊天红包（${body.count} 个，含手续费 ${fee}）` : `发聊天红包（${body.count} 个）`, now),
    db.prepare(`INSERT INTO chat_redpackets (id, conv_id, message_id, sender_id, mode, total_points, count, remaining_points, remaining_count, greeting, expires_at, created_at, fee_points)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6, ?7, ?8, ?9, ?10, ?11)`).bind(id, cv.id, msgId, actor.userId, body.mode, total, body.count, greeting, now + RP_TTL, now, fee),
    ...insertMsgStmts(db, cv.id, { id: msgId, sender: actor.userId, kind: "share", body: "", meta: { redpacket: { id, greeting, mode: body.mode }, share: { type: "redpacket", title: greeting } },
      preview: `${cv.kind === "dm" ? "" : `${me}：`}[积分红包] ${greeting}`, now }),
  ]).catch((e) => {
    if (e instanceof AppError && e.code === "INVALID_STATE_TRANSITION") throw new AppError("INVALID_STATE_TRANSITION", { reason: "rp_daily", user_message: `每天发红包最多 ${RP_DAILY_MAX} 积分` });
    throw e;
  });
  await pushNew(c, cv.id, msgId, actor.userId);
  return ok(c, { id, message_id: msgId }, 201);
});

interface RpRow { id: string; conv_id: string; message_id: string; sender_id: string; mode: string; total_points: number; count: number; remaining_points: number; remaining_count: number; greeting: string; expires_at: number; refunded_at: number | null; created_at: number; rain?: number }

async function rpView(db: D1Database, rp: RpRow, me: string) {
  const claims = (await db.prepare(`SELECT k.points, k.created_at, k.user_id, pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av
      FROM chat_redpacket_claims k JOIN users u ON u.id = k.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE k.packet_id = ?1 ORDER BY k.created_at`).bind(rp.id)
    .all<{ points: number; created_at: number; user_id: string; pid: string | null; name: string; av: string | null }>()).results;
  const best = rp.remaining_count === 0 && rp.mode === "lucky" && claims.length > 1 ? claims.reduce((a, b) => (b.points > a.points ? b : a)).user_id : null;
  const sender = await identityOf(db, rp.sender_id);
  return {
    id: rp.id, mode: rp.mode, greeting: rp.greeting, total: rp.total_points, count: rp.count, remaining_count: rp.remaining_count,
    sender: rp.rain ? { name: "积分雨", avatar_url: null } : { name: sender?.name ?? "会员", avatar_url: avatarUrl(sender?.av ?? null) }, mine: !rp.rain && rp.sender_id === me, rain: !!rp.rain,
    expired: rp.expires_at <= nowMs(), refunded: !!rp.refunded_at,
    my_points: claims.find((x) => x.user_id === me)?.points ?? null,
    claims: claims.map((x) => ({ profile_id: x.pid, name: x.name, avatar_url: avatarUrl(x.av), points: x.points, at: iso(x.created_at), best: x.user_id === best })),
  };
}

chatSocialRoutes.get("/chat/redpackets/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const rp = await db.prepare(`SELECT * FROM chat_redpackets WHERE id = ?1`).bind(c.req.param("id")).first<RpRow>();
  if (!rp) throw new AppError("RESOURCE_NOT_FOUND");
  await requireMember(db, rp.conv_id, actor);
  c.header("Cache-Control", "private, no-store");
  return ok(c, await rpView(db, rp, actor.userId));
});

/** 领红包：拼手气在领取时随机（1 到 平均值×2），最后一个拿剩下的；用剩余数做乐观锁防止同时领超发 */
chatSocialRoutes.post("/chat/redpackets/:id/open", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  for (let attempt = 0; attempt < 4; attempt++) {
    const rp = await db.prepare(`SELECT * FROM chat_redpackets WHERE id = ?1`).bind(c.req.param("id")).first<RpRow>();
    if (!rp) throw new AppError("RESOURCE_NOT_FOUND");
    const { c: cv } = await requireMember(db, rp.conv_id, actor);
    const mine = await db.prepare(`SELECT points FROM chat_redpacket_claims WHERE packet_id = ?1 AND user_id = ?2`).bind(rp.id, actor.userId).first<number>("points");
    if (mine != null || rp.remaining_count === 0 || rp.refunded_at || rp.expires_at <= nowMs() || (cv.kind === "dm" && rp.sender_id === actor.userId)) {
      return ok(c, { ...(await rpView(db, rp, actor.userId)), got: null });
    }
    if (rp.rain && !(await rainEligible(db, actor.userId, rp.conv_id, rp.created_at))) {
      return ok(c, { ...(await rpView(db, rp, actor.userId)), got: null, need_speak: true });
    }
    const n = rp.remaining_count;
    const left = rp.remaining_points;
    const pts = n === 1 ? left : rp.mode === "equal" ? Math.floor(rp.total_points / rp.count)
      : Math.max(1, Math.min(left - (n - 1), 1 + Math.floor(Math.random() * Math.max(1, Math.floor((left / n) * 2) - 1))));
    const now = nowMs();
    try {
      await runBatch(db, [
        db.prepare(`UPDATE chat_redpackets SET remaining_points = remaining_points - ?2, remaining_count = remaining_count - 1 WHERE id = ?1 AND remaining_points = ?3 AND remaining_count = ?4 AND refunded_at IS NULL`).bind(rp.id, pts, left, n),
        guardChanged(db, "VERSION_CONFLICT"),
        db.prepare(`INSERT INTO chat_redpacket_claims (packet_id, user_id, points, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(rp.id, actor.userId, pts, now),
        db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
        db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
          .bind(newId("pl"), actor.userId, pts, `redpacket:${rp.id}:${actor.userId}`, `领取聊天红包：${rp.greeting}`, now),
      ]);
    } catch (e) {
      if (e instanceof AppError && e.code === "VERSION_CONFLICT") continue;
      if (/UNIQUE/i.test(String((e as Error).message))) continue;
      throw e;
    }
    if (n === 1 || rp.sender_id !== actor.userId) {
      const who = (await identityOf(db, actor.userId))?.name ?? "会员";
      const sender = (await identityOf(db, rp.sender_id))?.name ?? "会员";
      const text = rp.sender_id === actor.userId ? `${who} 领取了自己的红包` : `${who} 领取了 ${sender} 的红包${n === 1 && rp.count > 1 ? "，红包已被领完" : ""}`;
      const sid = newId("cm");
      // 跟微信一样：「某某领取了某某的红包」只有领的人和发红包的人看得到；红包详情里的领取明细大家照常能看
      const viewers = [...new Set([actor.userId, rp.sender_id])];
      await db.batch(insertMsgStmts(db, rp.conv_id, { id: sid, sender: null, kind: "system", body: text, meta: { visible_to: viewers }, preview: text, now: now + 1, keepPreview: true }));
      // 其他人的未读不因这条看不到的提示 +1
      await db.prepare(`UPDATE chat_members SET last_read_seq = last_read_seq + 1 WHERE conv_id = ?1 AND left_at IS NULL AND user_id NOT IN (SELECT value FROM json_each(?2))
          AND last_read_seq = (SELECT seq FROM chat_messages WHERE id = ?3) - 1`).bind(rp.conv_id, JSON.stringify(viewers), sid).run();
      await pushNew(c, rp.conv_id, sid, null, viewers);
    }
    const fresh = (await db.prepare(`SELECT * FROM chat_redpackets WHERE id = ?1`).bind(rp.id).first<RpRow>())!;
    push(c, rp.conv_id, { t: "redpacket", id: rp.id });
    return ok(c, { ...(await rpView(db, fresh, actor.userId)), got: pts });
  }
  throw new AppError("VERSION_CONFLICT", { reason: "rp_busy", user_message: "抢的人太多了，再点一次" });
});

/** 定时任务：过期没领完的红包退回发红包的人 */
export async function refundExpiredRedpackets(env: Env, now: number): Promise<number> {
  const db = env.DB;
  const rows = (await db.prepare(`SELECT * FROM chat_redpackets WHERE refunded_at IS NULL AND expires_at <= ?1 AND remaining_points > 0 AND rain = 0 LIMIT 50`).bind(now).all<RpRow>()).results;
  let n = 0;
  for (const rp of rows) {
    try {
      await runBatch(db, [
        db.prepare(`UPDATE chat_redpackets SET refunded_at = ?2 WHERE id = ?1 AND refunded_at IS NULL`).bind(rp.id, now),
        guardChanged(db, "VERSION_CONFLICT"),
        db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'reversal', ?4, ?5, ?6)`)
          .bind(newId("pl"), rp.sender_id, rp.remaining_points, `redpacket:${rp.id}:refund`, `聊天红包 24 小时未领完，退回 ${rp.remaining_points} 积分`, now),
        db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, ?5, ?6, ?7)`)
          .bind(newId("ntf"), rp.sender_id, `红包退回 +${rp.remaining_points} 积分`, `你发的红包「${rp.greeting}」24 小时内没被领完`, `/messages/${rp.conv_id}`, `rp-refund:${rp.id}`, now),
      ]);
      n++;
    } catch { /* 并发退过了 */ }
  }
  // 积分雨没人领完的直接作废（系统发的，不退给任何人）
  await db.prepare(`UPDATE chat_redpackets SET refunded_at = ?1 WHERE refunded_at IS NULL AND expires_at <= ?1 AND (remaining_points = 0 OR rain = 1)`).bind(now).run();
  return n;
}

// ── 聊天室积分：发消息后的处理（chat.ts 发消息成功后调用）────────────────
export async function afterSend(c: Context<AppBindings>, cv: ConvRow, o: { uid: string; messageId: string; kind: string; body: string; meta: Record<string, unknown>; now: number }) {
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  if (!s["chatpts.enabled"]) return 0;
  const r = await awardMessage(db, s, { uid: o.uid, convId: cv.id, messageId: o.messageId, kind: o.kind, body: o.body, now: o.now });
  // 引用回复：被引用的人得分
  const reply = o.meta.reply as { id?: string } | undefined;
  if (reply?.id) {
    const q = await db.prepare(`SELECT sender_id FROM chat_messages WHERE id = ?1`).bind(reply.id).first<string>("sender_id");
    await awardRecognition(db, s, { authorUid: q, fromUid: o.uid, convId: cv.id, messageId: reply.id, now: o.now });
  }
  // 贴图连击
  if (o.kind === "sticker" && cv.kind !== "dm") {
    const title = (o.meta.sticker as { title?: string } | undefined)?.title ?? "";
    const uids = await detectCombo(db, s, { convId: cv.id, title, now: o.now });
    if (uids) {
      const id = newId("cm");
      const text = `贴图连击！${uids.length} 位会员连发「${title}」${s["chatpts.combo_reward"] ? `，参与者各得 ${s["chatpts.combo_reward"]} 积分` : ""}`;
      await db.batch(insertMsgStmts(db, cv.id, { id, sender: null, kind: "system", body: text, meta: { combo: { title, count: uids.length } }, preview: text, now: o.now + 1 }));
      await awardCombo(db, s, { uids, convId: cv.id, messageId: id, now: o.now });
      await pushNew(c, cv.id, id, null);
      push(c, cv.id, { t: "combo", title });
    }
  }
  // 官方群热度条 + 积分雨
  if ((cv.kind === "official" || cv.id === "cv_adult_verified") && r.valid && s["chatpts.rain_enabled"]) {
    const heat = await heatOf(db, cv.id, o.now);
    push(c, cv.id, { t: "heat", count: heat, threshold: s["chatpts.rain_threshold"] });
    if (heat >= s["chatpts.rain_threshold"] && (await rainsToday(db, cv.id, o.now)) < s["chatpts.rain_daily_max"]) await startRain(c, cv, s["chatpts.rain_points"], s["chatpts.rain_count"], o.now + 2);
  }
  return r.points;
}

/** 积分雨：系统发的拼手气红包，不扣任何人积分；只有最近 15 分钟在群里有效发言的人能抢；1 小时后作废 */
export async function startRain(c: Context<AppBindings>, cv: ConvRow, total: number, count: number, now: number) {
  const db = c.env.DB;
  const ownerId = (cv as unknown as { owner_id?: string | null }).owner_id;
  const sender = ownerId ?? (await db.prepare(`SELECT user_id FROM chat_members WHERE conv_id = ?1 AND role = 'owner' LIMIT 1`).bind(cv.id).first<string>("user_id"));
  if (!sender) return null;
  const id = newId("rp");
  const msgId = newId("cm");
  const greeting = "热度满格，积分雨来啦！";
  const n = Math.max(1, Math.min(count, total));
  await db.batch([
    db.prepare(`INSERT INTO chat_redpackets (id, conv_id, message_id, sender_id, mode, total_points, count, remaining_points, remaining_count, greeting, expires_at, created_at, rain)
        VALUES (?1, ?2, ?3, ?4, 'lucky', ?5, ?6, ?5, ?6, ?7, ?8, ?9, 1)`).bind(id, cv.id, msgId, sender, total, n, greeting, now + 3600_000, now),
    ...insertMsgStmts(db, cv.id, { id: msgId, sender: null, kind: "share", body: "", meta: { redpacket: { id, greeting, mode: "lucky", rain: true }, share: { type: "redpacket", title: greeting } }, preview: `[积分雨] ${greeting}`, now }),
  ]);
  await pushNew(c, cv.id, msgId, null);
  push(c, cv.id, { t: "heat", count: 0, threshold: 0, rain: id });
  return id;
}

// ── 晒卡：分享自己拥有的 SR 以上票根卡 ────────────────────────────
export async function resolveCardShare(db: D1Database, uid: string, copyId: string) {
  const r = await db.prepare(`SELECT cc.id, cc.serial, c.id AS card_id, c.title, c.rarity, c.series_id, c.art_key, s.title AS series_title FROM card_copies cc JOIN cards c ON c.id = cc.card_id JOIN card_series s ON s.id = c.series_id
      WHERE cc.id = ?1 AND cc.owner_id = ?2 AND cc.status = 'owned'`).bind(copyId, uid).first<{ id: string; serial: number; card_id: string; title: string; rarity: CardRarity; series_id: string; art_key: string; series_title: string }>();
  if (!r) return null;
  if ((RARITY_RANK[r.rarity] ?? 0) < RARITY_RANK.SR) throw new AppError("VALIDATION_FAILED", { reason: "rarity_low", user_message: "SR 以上的卡才能晒到聊天室" });
  return { type: "card", id: r.id, card_id: r.card_id, title: r.title, rarity: r.rarity, serial: r.serial, cover: `/api/v1/cards/art/${r.series_id}/${r.art_key.split("/").pop()}`, url: "/cards", label: `${r.rarity} · ${r.series_title} · No.${r.serial}` };
}

chatSocialRoutes.post("/chat/messages/:id/cheer", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const msg = await db.prepare(`SELECT id, conv_id, sender_id, kind, meta_json, recalled_at FROM chat_messages WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; conv_id: string; sender_id: string | null; kind: string; meta_json: string; recalled_at: number | null }>();
  if (!msg || msg.recalled_at || msg.kind !== "share" || !MSG_ID.test(msg.id)) throw new AppError("RESOURCE_NOT_FOUND");
  let meta: { share?: { type?: string } } = {};
  try { meta = JSON.parse(msg.meta_json); } catch { /* */ }
  if (meta.share?.type !== "card") throw new AppError("VALIDATION_FAILED", { reason: "not_card" });
  await requireMember(db, msg.conv_id, actor);
  if (!msg.sender_id || msg.sender_id === actor.userId) throw new AppError("VALIDATION_FAILED", { reason: "own_card", user_message: "不能给自己沾欧气" });
  await rateLimit(db, `chat-cheer:${actor.userId}`, 30, 60_000, { reason: "cheer_rate", user_message: "操作太快了" });
  const { values: s } = await loadSettings(db);
  const got = await awardCheer(db, s, { sharerUid: msg.sender_id, fromUid: actor.userId, convId: msg.conv_id, messageId: msg.id, now: nowMs() });
  const count = (await db.prepare(`SELECT COUNT(*) AS n FROM chat_point_events WHERE kind = 'cheer' AND message_id = ?1`).bind(msg.id).first<number>("n")) ?? 0;
  push(c, msg.conv_id, { t: "cheer", id: msg.id, count });
  return ok(c, { cheered: true, count, got: got ?? 0, already: got === null });
});

/** 官方群热度（进群时显示热度条） */
chatSocialRoutes.get("/chat/conversations/:id/heat", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv } = await requireMember(db, c.req.param("id"), actor);
  const { values: s } = await loadSettings(db);
  if ((cv.kind !== "official" && cv.id !== "cv_adult_verified") || !s["chatpts.enabled"] || !s["chatpts.rain_enabled"]) return ok(c, null);
  const now = nowMs();
  return ok(c, { count: await heatOf(db, cv.id, now), threshold: s["chatpts.rain_threshold"], rains_today: await rainsToday(db, cv.id, now), rain_daily_max: s["chatpts.rain_daily_max"] });
});

/** 我今天的聊天积分进度 */
chatSocialRoutes.get("/chat/points/today", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const day = Math.floor((nowMs() + 8 * 3600_000) / DAY);
  const rows = (await db.prepare(`SELECT kind, COALESCE(SUM(points), 0) AS n FROM chat_point_events WHERE user_id = ?1 AND day = ?2 AND revoked_at IS NULL GROUP BY kind`).bind(actor.userId, day).all<{ kind: string; n: number }>()).results;
  const got = (k: string) => rows.find((r) => r.kind === k)?.n ?? 0;
  c.header("Cache-Control", "private, no-store");
  return ok(c, {
    enabled: s["chatpts.enabled"],
    msg: { got: got("msg"), max: s["chatpts.msg_daily_max"] }, recognized: { got: got("recognized"), max: s["chatpts.recognized_daily_max"] },
    cheer: { got: got("cheer"), max: s["chatpts.cheer_daily_max"] }, other: got("showcase") + got("combo"),
    golden: { start: s["chatpts.golden_start_hour"], end: s["chatpts.golden_end_hour"], pct: s["chatpts.golden_multiplier_pct"] },
    min_chars: s["chatpts.min_chars"],
  });
});
// ── 新内容推送到官方群（每 5 分钟排程），按群的分类推：正片→正片群、二创→二创群…；「综合」群全部都推，「闲话家常」群不推 ─────────
/** 分享卡片属于哪一类 */
export function topicOfShare(card: { type: string; label?: string }): FeedTopic {
  if (card.type === "podcast") return "podcast";
  if (card.type === "novel") return "novel";
  if (card.type === "post") return "post";
  if (card.type === "reward") return "card";
  if (card.type === "content") return card.label === "二创" ? "fanwork" : "episode";
  return "episode";
}
/** 该收到这一类新作品提醒的官方群 */
export async function feedGroups(db: D1Database, topic: FeedTopic) {
  return (await db.prepare(`SELECT id FROM chat_conversations WHERE kind = 'official' AND status = 'active' AND feed_topic IN ('all', ?1) LIMIT 20`).bind(topic).all<{ id: string }>()).results;
}

export async function postContentFeed(env: Env, now: number) {
  const db = env.DB;
  const { values: s } = await loadSettings(db);
  if (!s["chatpts.feed_enabled"]) return 0;
  const st = await db.prepare(`SELECT last_at FROM chat_feed_state WHERE id = 'official'`).first<number>("last_at");
  if (st == null) { await db.prepare(`INSERT OR IGNORE INTO chat_feed_state (id, last_at) VALUES ('official', ?1)`).bind(now).run(); return 0; } // 第一次只记起点，不补发旧内容
  // 已排程发布的作品由排程那边推送，这里跳过，避免推两次
  const notScheduled = (type: string, col: string) => `NOT EXISTS (SELECT 1 FROM scheduled_releases sr WHERE sr.target_type = '${type}' AND sr.target_id = ${col})`;
  const pick = async (sql: string, type: string, text: string) =>
    (await db.prepare(sql).bind(st, now).all<{ id: string }>().catch(() => ({ results: [] as { id: string }[] }))).results.map((r) => ({ type, id: r.id, text }));
  const items = [
    ...(await pick(`SELECT id FROM podcasts WHERE status = 'published' AND created_at > ?1 AND created_at <= ?2 AND ${notScheduled("podcast", "podcasts.id")} ORDER BY created_at LIMIT 5`, "podcast", "新播客上线")),
    ...(await pick(`SELECT id FROM contents WHERE kind = 'fan_work' AND publication_status = 'published' AND published_at > ?1 AND published_at <= ?2 ORDER BY published_at LIMIT 5`, "content", "新二创上架")),
    ...(await pick(`SELECT id FROM contents WHERE kind IN ('official_episode','official_extra') AND publication_status = 'published' AND published_at > ?1 AND published_at <= ?2 ORDER BY published_at LIMIT 5`, "content", "新正片上线")),
    ...(await pick(`SELECT id FROM novels WHERE publication_status = 'published' AND published_at > ?1 AND published_at <= ?2 AND ${notScheduled("novel", "novels.id")} ORDER BY published_at LIMIT 5`, "novel", "新小说上架")),
    ...(await pick(`SELECT id FROM contents WHERE kind = 'post' AND publication_status = 'published' AND published_at > ?1 AND published_at <= ?2 ORDER BY published_at LIMIT 5`, "post", "贴吧新帖")),
  ];
  let n = 0;
  let t = now;
  for (const item of items) {
    const card = await resolveShare(db, item.type, item.id);
    if (!card) continue;
    const groups = await feedGroups(db, topicOfShare(card));
    for (const g of groups) {
      const id = newId("cm");
      await db.batch(insertMsgStmts(db, g.id, { id, sender: null, kind: "share", body: `${item.text}，来聊聊吧`, meta: { share: card, feed: true }, preview: `[${item.text}] ${card.title}`, now: t++ }));
      n++;
    }
  }
  await db.prepare(`UPDATE chat_feed_state SET last_at = ?1 WHERE id = 'official'`).bind(now).run();
  return n;
}