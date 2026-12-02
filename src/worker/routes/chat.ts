import {SHOWCASE_LIMIT} from "../../shared/chat-showcase";
import { isSiteOwner } from "./novels";
import { FEED_TOPIC_KEYS } from "../../shared/chat-topics";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { dailyRateLimit, rateLimit } from "../lib/rate-limit";
import { requireRecentAuth, requireStaff, requireUser } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { avatarUrl } from "../../shared/avatars";
import { sniffAudio, sniffImage, sniffVideo, VIDEO_SNIFF_BYTES } from "../media/sniff";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { DEFAULT_STICKER_PACKS } from "../lib/default-stickers";
import { pushToUsers } from "./push";

/**
 * 私信与群聊（站主 2026-11-28）。
 * - 私信：任何会员都能发起（站主选择不设门槛）；被对方拉黑后发不出去；可举报
 * - 群聊：官方群（工作人员建，会员自由加入，上限 5000）+ 会员小群（上限 50，成员可邀请好友）
 * - 消息：文字/表情、图片、语音（60 秒内）、分享卡片（剧集、二创、帖子、小说、作品）、系统提示
 * - 实时：每个会话一个 Durable Object（ChatRoom），打开聊天页时连 WebSocket；推送失败时前端每几秒拉一次
 * - 隐私：工作人员只能看到被举报的那条消息，看不到私信全文
 */
import { afterSend, resolveCardShare } from "./chat-social";
import { revokeMessagePoints } from "../services/chat-points";

export const chatRoutes = new Hono<AppBindings>();
export const adminChatRoutes = new Hono<AppBindings>();

const GROUP_MAX = 50;
const OFFICIAL_MAX = 5000;
const RECALL_MS = 2 * 60_000;
const IMAGE_MAX = 10 * 1024 * 1024;
const VOICE_MAX = 3 * 1024 * 1024;
const VOICE_MAX_MS = 61_000;
const VIDEO_MAX = 50 * 1024 * 1024;
const VIDEO_MAX_MS = 61_000;

type Kind = "dm" | "group" | "official";
export interface ConvRow {
  id: string; kind: Kind; title: string; announcement: string; avatar_key: string | null; owner_id: string | null; dm_key: string | null;
  member_count: number; max_members: number; last_seq: number; last_message_at: number | null; last_preview: string; mute_all: number;
  status: "active" | "dissolved"; sort_order: number; created_at: number; updated_at: number;
  group_no: number | null; join_password_hash: string | null;
  pinned_message_id?: string | null; join_approval?: number;
}
export interface MemberRow { conv_id: string; user_id: string; role: "owner" | "admin" | "member"; last_read_seq: number; join_seq: number; muted: number; pinned: number; hidden: number; joined_at: number; left_at: number | null; mention_seq: number; muted_until?: number | null; nickname?: string | null }
export interface MsgRow {
  id: string; conv_id: string; seq: number; sender_id: string | null; kind: string; body: string; media_id: string | null; meta_json: string;
  report_notice?:string|null; recalled_at: number | null; created_at: number;
  sender_pid: string | null; sender_name: string | null; sender_avatar: string | null;
  m_kind: string | null; m_mime: string | null; m_w: number | null; m_h: number | null; m_dur: number | null;
}

export const isModerator = (a: Actor) => decide(a, "community.moderate").allowed;

// ── 小工具 ───────────────────────────────────────────────────────
export async function identityOf(db: D1Database, userId: string) {
  return db.prepare(`SELECT u.id AS user_id, u.login_name, pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av
      FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.id = ?1`).bind(userId)
    .first<{ user_id: string; login_name: string; pid: string | null; name: string; av: string | null }>();
}

/** 资料页 id（public_identities.id）或登录名 → 会员 */
export async function resolveUsers(db: D1Database, refs: string[]): Promise<{ user_id: string; name: string }[]> {
  const out: { user_id: string; name: string }[] = [];
  for (const ref of [...new Set(refs)].slice(0, 60)) {
    const r = await db.prepare(`SELECT u.id AS user_id, COALESCE(pi.display_name, u.login_name) AS name FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
        WHERE u.status = 'active' AND (u.default_identity_id = ?1 OR u.login_name_normalized = lower(?1)) LIMIT 1`).bind(ref).first<{ user_id: string; name: string }>();
    if (r) out.push(r);
  }
  return out;
}

export async function loadConv(db: D1Database, id: string) {
  const c = await db.prepare(`SELECT * FROM chat_conversations WHERE id = ?1`).bind(id).first<ConvRow>();
  if (!c) throw new AppError("RESOURCE_NOT_FOUND");
  return c;
}
export async function myMembership(db: D1Database, convId: string, userId: string) {
  return db.prepare(`SELECT * FROM chat_members WHERE conv_id = ?1 AND user_id = ?2`).bind(convId, userId).first<MemberRow>();
}
/** 必须是在群里的成员（私信双方 / 群成员）；工作人员管理官方群时也算 */
export async function requireMember(db: D1Database, convId: string, actor: Actor) {
  const c = await loadConv(db, convId);
  const m = await myMembership(db, convId, actor.userId);
  if (!m || m.left_at) throw new AppError("RESOURCE_NOT_FOUND", { reason: "not_member", user_message: "你不在这个聊天里" });
  return { c, m };
}

function room(env: Env, convId: string) {
  const ns = (env as unknown as { CHAT_ROOM?: DurableObjectNamespace }).CHAT_ROOM;
  return ns ? ns.get(ns.idFromName(convId)) : null;
}
/** 推送给在线成员（失败不影响发送；前端会定时拉取补上） */
/** 只给部分人看的消息（meta.visible_to）：例如「某某领取了某某的红包」只有领的人和发的人看得到 */
export function visibleTo(metaJson: string | null | undefined, uid: string) {
  if (!metaJson || !metaJson.includes("visible_to")) return true;
  try { const v = (JSON.parse(metaJson) as { visible_to?: string[] }).visible_to; return !Array.isArray(v) || v.includes(uid); } catch { return true; }
}
export function push(c: Context<AppBindings>, convId: string, event: Record<string, unknown>, to?: string[]) {
  const stub = room(c.env, convId);
  if (!stub) return;
  const p = stub.fetch(`https://chat/broadcast${to?.length ? `?to=${encodeURIComponent(to.join(","))}` : ""}`, { method: "POST", body: JSON.stringify(event) }).then(() => undefined).catch(() => undefined);
  try { c.executionCtx.waitUntil(p); } catch { void p; }
}
export function kick(c: Context<AppBindings>, convId: string, userId: string) {
  const stub = room(c.env, convId);
  if (!stub) return;
  const p = stub.fetch(`https://chat/kick?uid=${encodeURIComponent(userId)}`, { method: "POST" }).then(() => undefined).catch(() => undefined);
  try { c.executionCtx.waitUntil(p); } catch { void p; }
}

export const MSG_SELECT = `SELECT m.*, pi.id AS sender_pid, COALESCE(pi.display_name, u.login_name) AS sender_name, pi.avatar_asset_id AS sender_avatar,
    md.kind AS m_kind, md.mime AS m_mime, md.width AS m_w, md.height AS m_h, md.duration_ms AS m_dur
  FROM chat_messages m LEFT JOIN users u ON u.id = m.sender_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
  LEFT JOIN chat_media md ON md.id = m.media_id`;

interface MentionMeta { uid: string; pid: string | null; name: string }
export function msgView(r: MsgRow, me: string) {
  const recalled = !!r.recalled_at;
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(r.meta_json) as Record<string, unknown>; } catch { meta = {}; }
  const mentions = (Array.isArray(meta.mentions) ? meta.mentions : []) as MentionMeta[];
  const sticker = meta.sticker as { animated?: boolean; title?: string } | undefined;
  return {
    id: r.id, seq: r.seq, kind: r.kind, created_at: iso(r.created_at), mine: r.sender_id === me, recalled, report_notice:r.report_notice,
    body: recalled ? "" : r.body,
    sender: r.sender_id ? { profile_id: r.sender_pid, name: r.sender_name ?? "会员", avatar_url: avatarUrl(r.sender_avatar) } : null,
    media: !recalled && r.media_id ? { url: `/api/v1/chat/media/${r.media_id}`, kind: r.m_kind, width: r.m_w, height: r.m_h, duration_ms: r.m_dur } : null,
    share: !recalled && r.kind === "share" ? fixShareUrl(meta.share ?? null) : null,
    sticker: !recalled && r.kind === "sticker" && sticker ? { url: `/api/v1/chat/stickers/${r.id}`, animated: !!sticker.animated, title: sticker.title ?? "" } : null,
    mentions: recalled ? [] : mentions.map((m) => ({ profile_id: m.pid, name: m.name })),
    mention_all: !recalled && meta.mention_all === true,
    mentions_me: !recalled && r.sender_id !== me && (meta.mention_all === true || mentions.some((m) => m.uid === me)),
    reply: !recalled && meta.reply ? meta.reply as { id: string; name: string; preview: string } : null,
    forwarded: !recalled && meta.forwarded === true,
    pat: r.kind === "system" && meta.pat ? meta.pat as { from: string; to: string } : null,
    redpacket: !recalled && meta.redpacket ? meta.redpacket as { id: string; greeting: string; mode: string } : null,
  };
}

function previewOf(kind: string, body: string, share?: { title?: string } | null) {
  if (kind === "image") return "[图片]";
  if (kind === "voice") return "[语音]";
  if (kind === "video") return "[视频]";
  if (kind === "sticker") return "[表情]";
  if (kind === "share" && (share as { type?: string } | null)?.type === "redpacket") return "[积分红包] " + (share?.title ?? "");
  if (kind === "share") return `[分享] ${share?.title ?? ""}`.slice(0, 60);
  return body.replace(/\s+/g, " ").slice(0, 60);
}

/** 写一条系统提示（入群、退群、改群名…） */
export function systemStmts(db: D1Database, convId: string, text: string, now: number): D1PreparedStatement[] {
  return [
    db.prepare(`UPDATE chat_conversations SET last_seq = last_seq + 1, last_message_at = ?2, last_preview = ?3, updated_at = ?2 WHERE id = ?1`).bind(convId, now, text.slice(0, 60)),
    db.prepare(`INSERT INTO chat_messages (id, conv_id, seq, sender_id, kind, body, created_at) VALUES (?1, ?2, (SELECT last_seq FROM chat_conversations WHERE id = ?2), NULL, 'system', ?3, ?4)`)
      .bind(newId("cm"), convId, text.slice(0, 500), now),
  ];
}

export async function assertCanSpeak(db: D1Database, actor: Actor) {
  const u = await db.prepare(`SELECT max(coalesce(muted_until,0),coalesce((SELECT until_ms FROM chat_report_mutes WHERE sender=?1),0)) AS muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until), user_message: "你已被禁言，暂时不能发送消息" });
}

/** 分享卡片：只收 id，标题、封面、链接由服务器查（不能伪造） */
// 旧消息里二创卡片存的是 /watch/{contentId}，打不开；读取时改指向二创页
function fixShareUrl<T>(share: T): T {
  const s = share as { type?: string; label?: string; id?: string; url?: string } | null;
  if (s && s.type === "content" && s.label === "二创" && s.id && s.url?.startsWith("/watch/")) return { ...s, url: `/posts/${s.id}` } as T;
  return share;
}

export function contentShareUrl(kind: string, id: string, episodeId: string | null) {
  if (kind === "fan_work") return `/posts/${id}`;
  return episodeId ? `/watch/${episodeId}` : `/watch/${id}`;
}

export async function resolveShare(db: D1Database, type: string, id: string) {
  if (type === "content" || type === "post") {
    const r = await db.prepare(`SELECT c.id, c.kind, r.title, (SELECT e.id FROM episodes e WHERE e.content_id = c.id LIMIT 1) AS episode_id FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id WHERE c.id = ?1 AND c.publication_status = 'published'`).bind(id).first<{ id: string; kind: string; title: string; episode_id: string | null }>();
    if (!r) return null;
    if (r.kind === "post") return { type: "post", id: r.id, title: r.title, cover: null, url: `/community/p/${r.id}`, label: "贴吧帖子" };
    return { type: "content", id: r.id, title: r.title, cover: `/api/v1/contents/${r.id}/poster`, url: contentShareUrl(r.kind, r.id, r.episode_id), label: r.kind === "fan_work" ? "二创" : r.kind === "official_extra" ? "花絮" : "正片" };
  }
  if (type === "novel") {
    const r = await db.prepare(`SELECT id, title, cover_key, author_pen_name FROM novels WHERE id = ?1 AND publication_status = 'published' AND visibility != 'owner_only'`).bind(id).first<{ id: string; title: string; cover_key: string | null; author_pen_name: string }>()
      .catch(async () => db.prepare(`SELECT id, title, cover_key, author_pen_name FROM novels WHERE id = ?1 AND publication_status = 'published'`).bind(id).first<{ id: string; title: string; cover_key: string | null; author_pen_name: string }>());
    if (!r) return null;
    return { type: "novel", id: r.id, title: r.title, cover: r.cover_key ? `/api/v1/novels/${r.id}/cover?v=${encodeURIComponent(r.cover_key.slice(-10))}` : null, url: `/novels/${r.id}`, label: "小说" };
  }
  if (type === "podcast") {
    const r = await db.prepare(`SELECT id, title, cover_key FROM podcasts WHERE id = ?1 AND status = 'published'`).bind(id).first<{ id: string; title: string; cover_key: string | null }>();
    if (!r) return null;
    return { type: "podcast", id: r.id, title: r.title, cover: r.cover_key ? `/api/v1/podcasts/${r.id}/cover` : null, url: `/podcasts/${r.id}`, label: "播客" };
  }
  if (type === "reward") {
    const r = await db.prepare(`SELECT id, title, cover_key, preview_keys, cost FROM rewards WHERE id = ?1 AND status = 'on_sale'`).bind(id).first<{ id: string; title: string; cover_key: string | null; preview_keys: string | null; cost: number }>();
    if (!r) return null;
    const cover = r.cover_key ?? (JSON.parse(r.preview_keys || "[]") as string[])[0];
    return { type: "reward", id: r.id, title: r.title, cover: cover ? `/api/v1/rewards/${r.id}/images/${cover.split("/").pop()}` : null, url: `/rewards?item=${r.id}`, label: `积分商城 · ${r.cost} 积分` };
  }
  if (type === "series") {
    const r = await db.prepare(`SELECT id, slug, title FROM series WHERE (id = ?1 OR slug = ?1) AND visibility = 'visible'`).bind(id).first<{ id: string; slug: string; title: string }>()
      .catch(() => null);
    if (!r) return null;
    return { type: "series", id: r.id, title: r.title, cover: null, url: `/series/${r.slug}`, label: "剧集" };
  }
  return null;
}

// ── 会话列表 / 未读 ──────────────────────────────────────────────
chatRoutes.get("/chat/unread", async (c) => {
  const actor = requireUser(c);
  const r = await c.env.DB.prepare(`SELECT COALESCE(SUM(MAX(cv.last_seq - m.last_read_seq, 0)), 0) AS n FROM chat_members m JOIN chat_conversations cv ON cv.id = m.conv_id
      WHERE m.user_id = ?1 AND m.left_at IS NULL AND m.muted = 0 AND m.hidden = 0 AND cv.status = 'active'`).bind(actor.userId).first<{ n: number }>();
  c.header("Cache-Control", "private, no-store");
  return ok(c, { unread: r?.n ?? 0 });
});

chatRoutes.get("/chat/conversations", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`SELECT cv.*, m.role, m.last_read_seq, m.muted, m.pinned, m.mention_seq,
        p.pid AS peer_pid, p.name AS peer_name, p.av AS peer_av, p.login AS peer_login
      FROM chat_members m JOIN chat_conversations cv ON cv.id = m.conv_id
      LEFT JOIN (SELECT om.conv_id, pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av, u.login_name AS login
                 FROM chat_members om JOIN users u ON u.id = om.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE om.user_id != ?1) p
        ON p.conv_id = cv.id AND cv.kind = 'dm'
      WHERE m.user_id = ?1 AND m.left_at IS NULL AND m.hidden = 0 AND (cv.kind != 'dm' OR cv.last_seq > 0)
      ORDER BY m.pinned DESC, COALESCE(cv.last_message_at, cv.created_at) DESC LIMIT 300`).bind(actor.userId)
    .all<ConvRow & { role: string; last_read_seq: number; muted: number; pinned: number; mention_seq: number; peer_pid: string | null; peer_name: string | null; peer_av: string | null; peer_login: string | null }>();
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.results.map((r) => ({
    id: r.id, kind: r.kind, status: r.status,
    title: r.kind === "dm" ? r.peer_name ?? "会员" : r.title,
    avatar_url: r.kind === "dm" ? avatarUrl(r.peer_av) : null,
    peer: r.kind === "dm" ? { profile_id: r.peer_pid, name: r.peer_name, login_name: r.peer_login } : null,
    member_count: r.member_count, last_preview: r.last_preview, last_message_at: iso(r.last_message_at ?? r.created_at),
    unread: Math.max(0, r.last_seq - r.last_read_seq), muted: !!r.muted, pinned: !!r.pinned, role: r.role,
    mentioned: r.mention_seq > r.last_read_seq,
  })));
});

// ── 发起私信 ─────────────────────────────────────────────────────
const DmBody = z.object({ to: z.string().trim().min(1).max(60) }).strict();
chatRoutes.post("/chat/dm", async (c) => {
  const actor = requireUser(c);
  const { to } = await parseJson(c, DmBody);
  const db = c.env.DB;
  const [peer] = await resolveUsers(db, [to]);
  if (!peer) throw new AppError("RESOURCE_NOT_FOUND", { reason: "user_not_found", user_message: "找不到这位会员" });
  if (peer.user_id === actor.userId) throw new AppError("VALIDATION_FAILED", { reason: "self_dm", user_message: "不能私信自己" });
  const key = [actor.userId, peer.user_id].sort().join(":");
  const now = nowMs();
  const existing = await db.prepare(`SELECT id FROM chat_conversations WHERE dm_key = ?1`).bind(key).first<{ id: string }>();
  if (existing) {
    await db.prepare(`UPDATE chat_members SET hidden = 0 WHERE conv_id = ?1 AND user_id = ?2`).bind(existing.id, actor.userId).run();
    return ok(c, { id: existing.id });
  }
  const id = newId("cv");
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO chat_conversations (id, kind, dm_key, member_count, max_members, created_at, updated_at) VALUES (?1, 'dm', ?2, 2, 2, ?3, ?3)`).bind(id, key, now),
    db.prepare(`INSERT OR IGNORE INTO chat_members (conv_id, user_id, role, joined_at) SELECT id, ?2, 'member', ?3 FROM chat_conversations WHERE dm_key = ?1`).bind(key, actor.userId, now),
    db.prepare(`INSERT OR IGNORE INTO chat_members (conv_id, user_id, role, joined_at) SELECT id, ?2, 'member', ?3 FROM chat_conversations WHERE dm_key = ?1`).bind(key, peer.user_id, now),
  ]);
  const row = await db.prepare(`SELECT id FROM chat_conversations WHERE dm_key = ?1`).bind(key).first<{ id: string }>();
  return ok(c, { id: row!.id }, 201);
});

// ── 会话详情 ─────────────────────────────────────────────────────
chatRoutes.get("/chat/conversations/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  const members = await db.prepare(`SELECT m.role, m.user_id, pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av, u.login_name, m.nickname, m.muted_until, m.last_read_seq
      FROM chat_members m JOIN users u ON u.id = m.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
      WHERE m.conv_id = ?1 AND m.left_at IS NULL ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.joined_at LIMIT 200`).bind(cv.id)
    .all<{ role: string; user_id: string; pid: string | null; name: string; av: string | null; login_name: string; nickname: string | null; muted_until: number | null; last_read_seq: number }>();
  const pinnedRow = cv.pinned_message_id ? await db.prepare(`${MSG_SELECT} WHERE m.id = ?1 AND m.conv_id = ?2 AND m.recalled_at IS NULL`).bind(cv.pinned_message_id, cv.id).first<MsgRow>() : null;
  const pendingRequests = cv.kind !== "dm" && (m.role === "owner" || m.role === "admin")
    ? (await db.prepare(`SELECT COUNT(*) AS n FROM chat_join_requests WHERE conv_id = ?1 AND status = 'pending'`).bind(cv.id).first<number>("n")) ?? 0 : 0;
  const nowT = nowMs();
  const peer = cv.kind === "dm" ? members.results.find((x) => x.user_id !== actor.userId) : null;
  const [blockedByMe, blockedMe] = peer ? await Promise.all([
    db.prepare(`SELECT 1 FROM chat_blocks WHERE user_id = ?1 AND blocked_id = ?2`).bind(actor.userId, peer.user_id).first(),
    db.prepare(`SELECT 1 FROM chat_blocks WHERE user_id = ?1 AND blocked_id = ?2`).bind(peer.user_id, actor.userId).first(),
  ]) : [null, null];
  const manage = cv.kind !== "dm" && (m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(actor)));
  c.header("Cache-Control", "private, no-store");
  return ok(c, {
    id: cv.id, kind: cv.kind, status: cv.status, title: cv.kind === "dm" ? peer?.name ?? "会员" : cv.title, announcement: cv.announcement,
    member_count: cv.member_count, max_members: cv.max_members, mute_all: !!cv.mute_all, last_seq: cv.last_seq,
    group_no: cv.kind === "dm" ? null : cv.group_no, has_password: !!cv.join_password_hash,
    me: { role: m.role, last_read_seq: m.last_read_seq, muted: !!m.muted, pinned: !!m.pinned, can_manage: manage, is_owner: m.role === "owner", mention_seq: m.mention_seq },
    peer: peer ? { profile_id: peer.pid, name: peer.name, login_name: peer.login_name, avatar_url: avatarUrl(peer.av), blocked_by_me: !!blockedByMe, blocked_me: !!blockedMe } : null,
    members: members.results.map((x) => ({ profile_id: x.pid, name: x.name, nickname: x.nickname, login_name: x.login_name, avatar_url: avatarUrl(x.av), role: x.role, me: x.user_id === actor.userId,
      muted_until: x.muted_until && x.muted_until > nowT ? iso(x.muted_until) : null })),
    pinned_message: pinnedRow ? msgView(pinnedRow, actor.userId) : null,
    join_approval: !!cv.join_approval, pending_requests: pendingRequests,
    peer_read_seq: peer ? members.results.find((x) => x.user_id === peer.user_id)?.last_read_seq ?? 0 : null,
    my_muted_until: m.muted_until && m.muted_until > nowT ? iso(m.muted_until) : null,
  });
});

/** 一页消息的附加信息：表情回应（按表情汇总、我是否点过）、我收藏的、我删掉的 */
export async function messageExtras(db: D1Database, ids: string[], me: string) {
  const reactions = new Map<string, { emoji: string; count: number; mine: boolean }[]>();
  const fav = new Set<string>();
  const hidden = new Set<string>();
  const cheers = new Map<string, { count: number; mine: boolean }>();
  if (!ids.length) return { reactions, fav, hidden, cheers };
  const j = JSON.stringify(ids);
  const [rx, fv, hd, ch] = await Promise.all([
    db.prepare(`SELECT message_id, emoji, COUNT(*) AS n, MAX(user_id = ?2) AS mine FROM chat_reactions WHERE message_id IN (SELECT value FROM json_each(?1)) GROUP BY message_id, emoji ORDER BY MIN(created_at)`).bind(j, me)
      .all<{ message_id: string; emoji: string; n: number; mine: number }>(),
    db.prepare(`SELECT message_id FROM chat_favorites WHERE user_id = ?2 AND message_id IN (SELECT value FROM json_each(?1))`).bind(j, me).all<{ message_id: string }>(),
    db.prepare(`SELECT message_id FROM chat_hidden_messages WHERE user_id = ?2 AND message_id IN (SELECT value FROM json_each(?1))`).bind(j, me).all<{ message_id: string }>(),
    db.prepare(`SELECT message_id, COUNT(*) AS n, MAX(user_id = ?2) AS mine FROM chat_point_events WHERE kind = 'cheer' AND message_id IN (SELECT value FROM json_each(?1)) GROUP BY message_id`).bind(j, me).all<{ message_id: string; n: number; mine: number }>(),
  ]);
  for (const r of ch.results) cheers.set(r.message_id, { count: r.n, mine: r.mine === 1 });
  for (const r of rx.results) reactions.set(r.message_id, [...(reactions.get(r.message_id) ?? []), { emoji: r.emoji, count: r.n, mine: r.mine === 1 }]);
  for (const r of fv.results) fav.add(r.message_id);
  for (const r of hd.results) hidden.add(r.message_id);
  return { reactions, fav, hidden, cheers };
}

// ── 消息列表（向前翻页 before / 增量 after）────────────────────────
chatRoutes.get("/chat/conversations/:id/messages", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  const limit = Math.min(80, Math.max(1, Number(c.req.query("limit") ?? 40) || 40));
  const before = Number(c.req.query("before") ?? 0) || 0;
  const after = Number(c.req.query("after") ?? -1);
  // 新入群的人看不到入群前的消息（与微信一致）；私信看全部
  const floor = cv.kind === "dm" ? 0 : m.join_seq;
  let rows: MsgRow[];
  if (after >= 0) {
    rows = (await db.prepare(`${MSG_SELECT} WHERE m.conv_id = ?1 AND m.seq > ?2 AND m.seq > ?3 ORDER BY m.seq LIMIT ?4`).bind(cv.id, after, floor, limit).all<MsgRow>()).results;
  } else {
    rows = (await db.prepare(`${MSG_SELECT} WHERE m.conv_id = ?1 AND m.seq > ?3 ${before ? "AND m.seq < ?2" : "AND ?2 = ?2"} ORDER BY m.seq DESC LIMIT ?4`).bind(cv.id, before, floor, limit).all<MsgRow>()).results.reverse();
  }
  c.header("Cache-Control", "private, no-store");
  const extra = await messageExtras(db, rows.map((r) => r.id), actor.userId);
  const peerRead = cv.kind === "dm"
    ? (await db.prepare(`SELECT last_read_seq FROM chat_members WHERE conv_id = ?1 AND user_id != ?2`).bind(cv.id, actor.userId).first<number>("last_read_seq")) ?? 0
    : null;
  return ok(c, {
    messages: rows.filter((r) => !extra.hidden.has(r.id) && visibleTo(r.meta_json, actor.userId)).map((r) => ({ ...msgView(r, actor.userId), reactions: extra.reactions.get(r.id) ?? [], favorited: extra.fav.has(r.id), cheers: extra.cheers.get(r.id) ?? null })),
    has_more: after < 0 && rows.length === limit && (rows[0]?.seq ?? 0) > floor + 1, last_seq: cv.last_seq, peer_read_seq: peerRead,
  });
});

// ── 发消息 ───────────────────────────────────────────────────────
const SendBody = z.object({
  kind: z.enum(["text", "image", "voice", "video", "sticker", "share"]),
  body: z.string().max(2000).default(""),
  media_id: z.string().regex(/^cmd_[a-z0-9]{10,40}$/).optional(),
  share: z.object({ type: z.enum(["content", "post", "novel", "series", "podcast", "reward", "card"]), id: z.string().min(1).max(60) }).optional(),
  /** 引用回复：被引用的消息 id */
  reply_to: z.string().regex(/^cm_[a-z0-9]{10,40}$/).optional(),
  /** 积分商城兑换过的表情：pack = 兑换单 rd_… 或活动赠品 rw_…，n = 第几张（从 0 起） */
  sticker: z.object({ pack: z.string().regex(/^(rd|rw|df)_[a-z0-9]{4,40}$/), n: z.number().int().min(0).max(99) }).optional(),
  /** @ 提到的成员（资料页 ID）；"all" = @所有人（只限群主 / 管理员） */
  mentions: z.array(z.string().min(1).max(60)).max(20).default([]),
  client_id: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/).optional(),
}).strict();

/** 我能用的表情包：兑换过（未作废）的表情商品 + 领过的活动赠品 */
async function myStickerPacks(db: D1Database, userId: string, allPacks = false) {
  const a = await db.prepare(`SELECT rd.id AS pack, COALESCE(rw.title, rd.title_snapshot) AS title, rw.sticker_keys FROM reward_redemptions rd JOIN rewards rw ON rw.id = rd.reward_id
      WHERE rd.user_id = ?1 AND rd.status != 'revoked' AND rw.sticker_keys IS NOT NULL AND rw.sticker_keys != '[]' ORDER BY rd.created_at DESC`).bind(userId)
    .all<{ pack: string; title: string; sticker_keys: string }>();
  const b = await db.prepare(`SELECT DISTINCT rw.id AS pack, rw.title, rw.sticker_keys FROM campaign_claims cc JOIN campaign_gifts g ON g.campaign_id = cc.campaign_id JOIN rewards rw ON rw.id = g.reward_id
      WHERE cc.user_id = ?1 AND rw.sticker_keys IS NOT NULL AND rw.sticker_keys != '[]'`).bind(userId)
    .all<{ pack: string; title: string; sticker_keys: string }>().catch(() => ({ results: [] as { pack: string; title: string; sticker_keys: string }[] }));
  // 站长：商城里所有表情包都能免费用（买过的照常显示，重复的按第一张图去重）
  const o = allPacks ? await db.prepare(`SELECT rw.id AS pack, rw.title, rw.sticker_keys FROM rewards rw WHERE rw.sticker_keys IS NOT NULL AND rw.sticker_keys != '[]' ORDER BY rw.created_at DESC`)
    .all<{ pack: string; title: string; sticker_keys: string }>().catch(() => ({ results: [] as { pack: string; title: string; sticker_keys: string }[] })) : { results: [] as { pack: string; title: string; sticker_keys: string }[] };
  const seen = new Set<string>();
  return [...DEFAULT_STICKER_PACKS.map((p) => ({ pack: p.pack, title: p.title, sticker_keys: JSON.stringify(p.keys) })), ...a.results, ...b.results, ...o.results].map((p) => ({ pack: p.pack, title: p.title, keys: JSON.parse(p.sticker_keys || "[]") as string[] }))
    .filter((p) => p.keys.length > 0 && !seen.has(p.keys[0]!) && !!seen.add(p.keys[0]!));
}
async function stickerKey(db: D1Database, userId: string, pack: string, n: number, allPacks = false) {
  const p = (await myStickerPacks(db, userId, allPacks)).find((x) => x.pack === pack);
  const key = p?.keys[n];
  return key && p ? { key, title: p.title, animated: key.toLowerCase().endsWith(".gif") } : null;
}

chatRoutes.post("/chat/conversations/:id/messages", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, SendBody);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "dissolved", user_message: "这个群已解散" });
  await assertCanSpeak(db, actor);
  if (cv.mute_all && m.role === "member" && !(cv.kind === "official" && isModerator(actor))) throw new AppError("PERMISSION_DENIED", { reason: "mute_all", user_message: "群主开启了全员禁言" });
  if (m.muted_until && m.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "member_muted", until: iso(m.muted_until), user_message: `你在本群被禁言到 ${new Date(m.muted_until + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ")}` });
  if (cv.kind === "dm") {
    const peer = await db.prepare(`SELECT user_id FROM chat_members WHERE conv_id = ?1 AND user_id != ?2`).bind(cv.id, actor.userId).first<{ user_id: string }>();
    if (peer) {
      if (await db.prepare(`SELECT 1 FROM chat_blocks WHERE user_id = ?1 AND blocked_id = ?2`).bind(actor.userId, peer.user_id).first()) throw new AppError("PERMISSION_DENIED", { reason: "you_blocked", user_message: "你已拉黑对方，解除拉黑后才能发送" });
      if (await db.prepare(`SELECT 1 FROM chat_blocks WHERE user_id = ?1 AND blocked_id = ?2`).bind(peer.user_id, actor.userId).first()) throw new AppError("PERMISSION_DENIED", { reason: "blocked", user_message: "对方已拒收你的消息" });
    }
  }
  if (body.client_id) {
    const dup = await db.prepare(`${MSG_SELECT} WHERE m.sender_id = ?1 AND m.client_id = ?2`).bind(actor.userId, body.client_id).first<MsgRow>();
    if (dup) return ok(c, msgView(dup, actor.userId));
  }
  await rateLimit(db, `chat:${actor.userId}`, 30, 60_000, { reason: "chat_rate", user_message: "发得太快了，休息一下再发" });
  await dailyRateLimit(db, `chat-day:${actor.userId}`, 3000, { reason: "chat_daily", user_message: "今天发送的消息太多了，明天再聊吧" });

  let text = body.body.replace(/\r/g, "");
  let meta: Record<string, unknown> = {};
  let mediaId: string | null = null;
  let shareCard: { title?: string } | null = null;
  if (body.kind === "text") {
    text = text.trim();
    if (!text) throw new AppError("VALIDATION_FAILED", { reason: "empty", user_message: "不能发送空消息" });
  } else if (body.kind === "image" || body.kind === "voice" || body.kind === "video") {
    if (!body.media_id) throw new AppError("VALIDATION_FAILED", { reason: "media_required" });
    const md = await db.prepare(`SELECT id, kind FROM chat_media WHERE id = ?1 AND conv_id = ?2 AND uploader_id = ?3`).bind(body.media_id, cv.id, actor.userId).first<{ id: string; kind: string }>();
    if (!md || md.kind !== body.kind) throw new AppError("VALIDATION_FAILED", { reason: "media_invalid", user_message: "附件已失效，请重新上传" });
    mediaId = md.id;
    text = "";
  } else if (body.kind === "sticker") {
    if (!body.sticker) throw new AppError("VALIDATION_FAILED", { reason: "sticker_required" });
    const st = await stickerKey(db, actor.userId, body.sticker.pack, body.sticker.n, isSiteOwner(actor));
    if (!st) throw new AppError("PERMISSION_DENIED", { reason: "sticker_not_owned", user_message: "这套表情还没兑换，去积分商城兑换后就能用" });
    meta = { sticker: { pack: body.sticker.pack, n: body.sticker.n, key: st.key, animated: st.animated, title: st.title } };
    text = "";
  } else {
    if (!body.share) throw new AppError("VALIDATION_FAILED", { reason: "share_required" });
    const card = body.share.type === "card" ? await resolveCardShare(db, actor.userId, body.share.id) : await resolveShare(db, body.share.type, body.share.id);
    if (!card) throw new AppError("RESOURCE_NOT_FOUND", { reason: "share_not_found", user_message: "分享的内容不存在或未公开" });
    meta = { share: card };
    shareCard = card;
    text = text.trim().slice(0, 200);
  }
  if (body.reply_to) {
    const q = await db.prepare(`${MSG_SELECT} WHERE m.id = ?1 AND m.conv_id = ?2`).bind(body.reply_to, cv.id).first<MsgRow>();
    if (q && !q.recalled_at && q.kind !== "system") meta.reply = { id: q.id, name: q.sender_name ?? "会员", preview: previewOf(q.kind, q.body, (JSON.parse(q.meta_json || "{}") as { share?: { title?: string } }).share ?? null).slice(0, 60) };
  }
  // @ 提及：只在群聊里有效，只能 @ 群里的人；@所有人 只限群主 / 管理员
  let mentionUids: string[] = [];
  let mentionAll = false;
  if (body.mentions.length && cv.kind !== "dm" && body.kind === "text") {
    const manage = m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(actor));
    mentionAll = body.mentions.includes("all") && manage;
    const pids = body.mentions.filter((x) => x !== "all");
    if (pids.length) {
      const r = await db.prepare(`SELECT m.user_id AS uid, pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name FROM chat_members m JOIN users u ON u.id = m.user_id
          LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
          WHERE m.conv_id = ?1 AND m.left_at IS NULL AND m.user_id != ?2 AND pi.id IN (SELECT value FROM json_each(?3))`).bind(cv.id, actor.userId, JSON.stringify(pids))
        .all<MentionMeta>();
      meta.mentions = r.results;
      mentionUids = r.results.map((x) => x.uid);
    }
    if (mentionAll) meta.mention_all = true;
  }
  const me = await identityOf(db, actor.userId);
  const preview = (cv.kind === "dm" ? "" : `${me?.name ?? "会员"}：`) + previewOf(body.kind, text, shareCard);
  const now = nowMs();
  const id = newId("cm");
  const mentionStmts = mentionAll
    ? [db.prepare(`UPDATE chat_members SET mention_seq = (SELECT last_seq FROM chat_conversations WHERE id = ?1) WHERE conv_id = ?1 AND user_id != ?2 AND left_at IS NULL`).bind(cv.id, actor.userId)]
    : mentionUids.length
      ? [db.prepare(`UPDATE chat_members SET mention_seq = (SELECT last_seq FROM chat_conversations WHERE id = ?1) WHERE conv_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))`).bind(cv.id, JSON.stringify(mentionUids))]
      : [];
  try {
    await db.batch([
      db.prepare(`UPDATE chat_conversations SET last_seq = last_seq + 1, last_message_at = ?2, last_preview = ?3, updated_at = ?2 WHERE id = ?1`).bind(cv.id, now, preview.slice(0, 80)),
      db.prepare(`INSERT INTO chat_messages (id, conv_id, seq, sender_id, kind, body, media_id, meta_json, client_id, created_at)
          VALUES (?1, ?2, (SELECT last_seq FROM chat_conversations WHERE id = ?2), ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
        .bind(id, cv.id, actor.userId, body.kind, text, mediaId, JSON.stringify(meta), body.client_id ?? null, now),
      db.prepare(`UPDATE chat_members SET last_read_seq = (SELECT last_seq FROM chat_conversations WHERE id = ?1) WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, actor.userId),
      // 私信：对方删过这个会话的话，有新消息时重新出现
      db.prepare(`UPDATE chat_members SET hidden = 0 WHERE conv_id = ?1 AND hidden = 1`).bind(cv.id),
      ...mentionStmts,
    ]);
  } catch (e) {
    const quotaHit=String(e).includes("showcase_daily_limit");
    if (body.client_id && (quotaHit || /UNIQUE/i.test(String(e)))) {
      const dup = await db.prepare(`${MSG_SELECT} WHERE m.sender_id = ?1 AND m.client_id = ?2`).bind(actor.userId, body.client_id).first<MsgRow>();
      if (dup) return ok(c, msgView(dup, actor.userId));
    }
    if(quotaHit)throw new AppError("RATE_LIMITED",{user_message:"今天的晒卡额度已用完，明天再来吧"});
    throw e;
  }
  const row = (await db.prepare(`${MSG_SELECT} WHERE m.id = ?1`).bind(id).first<MsgRow>())!;
  const view = msgView(row, actor.userId);
  push(c, cv.id, { t: "msg", message: { ...view, mine: false, sender_uid: actor.userId } });
  // 聊天室积分：有效发言、被引用的人得分、贴图连击、官方群热度与积分雨
  const points = await afterSend(c, cv, { uid: actor.userId, messageId: id, kind: body.kind, body: text, meta, now }).catch((e) => { console.error(JSON.stringify({ level: "error", job: "chat_points", message: String((e as Error)?.message ?? e).slice(0, 300) })); return 0; });
  // 浏览器推送：私信 / 小群的其他成员（免打扰除外）；官方群只推被 @ 的人
  {
    const targets = cv.kind === "official"
      ? (mentionAll ? [] : mentionUids)
      : (await db.prepare(`SELECT user_id FROM chat_members WHERE conv_id = ?1 AND user_id != ?2 AND left_at IS NULL AND muted = 0 LIMIT 60`).bind(cv.id, actor.userId).all<{ user_id: string }>()).results.map((r) => r.user_id);
    if (targets.length) {
      const title = cv.kind === "dm" ? (me?.name ?? "新私信") : `${(cv as { title?: string }).title ?? "群聊"}`;
      const p = pushToUsers(c.env, targets, { title, body: cv.id==="cv_adult_verified"?"你有一条群聊消息":preview.slice(0, 100), url: `/messages/${cv.id}`, tag: `chat-${cv.id}` }).catch(() => 0);
      try { c.executionCtx.waitUntil(p); } catch { void p; }
    }
  }
  return ok(c, { ...view, points_awarded: points }, 201);
});

// ── 已读 ─────────────────────────────────────────────────────────
chatRoutes.post("/chat/conversations/:id/read", async (c) => {
  const actor = requireUser(c);
  const { seq } = await parseJson(c, z.object({ seq: z.number().int().min(0) }).strict());
  const db = c.env.DB;
  await requireMember(db, c.req.param("id"), actor);
  await db.prepare(`UPDATE chat_members SET last_read_seq = MIN(MAX(last_read_seq, ?3), (SELECT last_seq FROM chat_conversations WHERE id = ?1)) WHERE conv_id = ?1 AND user_id = ?2`)
    .bind(c.req.param("id"), actor.userId, seq).run();
  push(c, c.req.param("id"), { t: "read", seq, uid: actor.userId });
  return ok(c, { read: true });
});

// ── 撤回 / 举报 ──────────────────────────────────────────────────
chatRoutes.post("/chat/messages/:id/recall", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const msg = await db.prepare(`SELECT id, conv_id, sender_id, seq, created_at, recalled_at, kind FROM chat_messages WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; conv_id: string; sender_id: string | null; seq: number; created_at: number; recalled_at: number | null; kind: string }>();
  if (!msg || msg.kind === "system") throw new AppError("RESOURCE_NOT_FOUND");
  const { c: cv, m } = await requireMember(db, msg.conv_id, actor);
  const own = msg.sender_id === actor.userId;
  const groupAdmin = cv.kind !== "dm" && (m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(actor)));
  if (!own && !groupAdmin) throw new AppError("PERMISSION_DENIED", { reason: "not_sender" });
  if (own && !groupAdmin && nowMs() - msg.created_at > RECALL_MS) throw new AppError("INVALID_STATE_TRANSITION", { reason: "recall_expired", user_message: "超过 2 分钟的消息不能撤回" });
  if (msg.recalled_at) return ok(c, { recalled: true });
  const now = nowMs();
  const who = (await identityOf(db, actor.userId))?.name ?? "会员";
  await db.batch([
    db.prepare(`UPDATE chat_messages SET recalled_at = ?2, recalled_by = ?3 WHERE id = ?1`).bind(msg.id, now, actor.userId),
    db.prepare(`UPDATE chat_conversations SET last_preview = ?3 WHERE id = ?1 AND last_seq = ?2`).bind(cv.id, msg.seq, own ? `${who} 撤回了一条消息` : "一条消息被撤回"),
  ]);
  await revokeMessagePoints(db, msg.id, now).catch(() => 0);
  push(c, cv.id, { t: "recall", id: msg.id });
  return ok(c, { recalled: true });
});

const ReportBody = z.object({ reason: z.enum(["harassment", "spam", "porn", "fraud", "other"]), detail: z.string().trim().max(300).default("") }).strict();
chatRoutes.post("/chat/messages/:id/report", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, ReportBody);
  const db = c.env.DB;
  const msg = await db.prepare(`SELECT id, conv_id, sender_id FROM chat_messages WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; conv_id: string; sender_id: string | null }>();
  if (!msg || !msg.sender_id) throw new AppError("RESOURCE_NOT_FOUND");
  await requireMember(db, msg.conv_id, actor);
  if (msg.sender_id === actor.userId) throw new AppError("VALIDATION_FAILED", { reason: "self_report", user_message: "不能举报自己的消息" });
  await rateLimit(db, `chat-report:${actor.userId}`, 20, 3600_000, { reason: "report_rate", user_message: "举报太频繁，请稍后再试" });
  await db.prepare(`INSERT OR IGNORE INTO chat_reports (id, message_id, conv_id, reporter_id, reason, detail, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
    .bind(newId("crp"), msg.id, msg.conv_id, actor.userId, body.reason, body.detail, nowMs()).run();
  const hidden=await db.prepare("SELECT report_notice FROM chat_messages WHERE id=?").bind(msg.id).first<{report_notice:string|null}>();
  if(hidden?.report_notice)push(c,msg.conv_id,{t:"recall",id:msg.id,report_notice:hidden.report_notice});
  return ok(c, { reported: true }, 201);
});

// ── 拉黑 ─────────────────────────────────────────────────────────
chatRoutes.get("/chat/blocks", async (c) => {
  const actor = requireUser(c);
  const r = await c.env.DB.prepare(`SELECT pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av, b.created_at FROM chat_blocks b JOIN users u ON u.id = b.blocked_id
      LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE b.user_id = ?1 ORDER BY b.created_at DESC`).bind(actor.userId)
    .all<{ pid: string | null; name: string; av: string | null; created_at: number }>();
  return ok(c, r.results.map((x) => ({ profile_id: x.pid, name: x.name, avatar_url: avatarUrl(x.av), created_at: iso(x.created_at) })));
});
chatRoutes.post("/chat/blocks", async (c) => {
  const actor = requireUser(c);
  const { to } = await parseJson(c, DmBody);
  const [u] = await resolveUsers(c.env.DB, [to]);
  if (!u || u.user_id === actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  await c.env.DB.prepare(`INSERT OR IGNORE INTO chat_blocks (user_id, blocked_id, created_at) VALUES (?1, ?2, ?3)`).bind(actor.userId, u.user_id, nowMs()).run();
  return ok(c, { blocked: true });
});
chatRoutes.delete("/chat/blocks/:to", async (c) => {
  const actor = requireUser(c);
  const [u] = await resolveUsers(c.env.DB, [c.req.param("to")]);
  if (u) await c.env.DB.prepare(`DELETE FROM chat_blocks WHERE user_id = ?1 AND blocked_id = ?2`).bind(actor.userId, u.user_id).run();
  return ok(c, { blocked: false });
});

// ── 找人（发起私信 / 邀请入群）───────────────────────────────────
chatRoutes.get("/chat/users", async (c) => {
  const actor = requireUser(c);
  const q = (c.req.query("q") ?? "").trim().slice(0, 30);
  if (q.length < 1) return ok(c, []);
  await rateLimit(c.env.DB, `chat-search:${actor.userId}`, 60, 60_000);
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const r = await c.env.DB.prepare(`SELECT pi.id AS pid, COALESCE(pi.display_name, u.login_name) AS name, pi.avatar_asset_id AS av, u.login_name
      FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
      WHERE u.status = 'active' AND u.id != ?1 AND pi.id IS NOT NULL AND (u.login_name_normalized = lower(?2) OR pi.display_name LIKE ?3 ESCAPE '\\' OR u.login_name LIKE ?3 ESCAPE '\\')
      ORDER BY (u.login_name_normalized = lower(?2)) DESC, length(pi.display_name) LIMIT 20`).bind(actor.userId, q, like)
    .all<{ pid: string; name: string; av: string | null; login_name: string }>();
  return ok(c, r.results.map((x) => ({ profile_id: x.pid, name: x.name, login_name: x.login_name, avatar_url: avatarUrl(x.av) })));
});

// ── 群聊 ─────────────────────────────────────────────────────────
const GroupCreate = z.object({ title: z.string().trim().min(1).max(30), members: z.array(z.string().min(1).max(60)).min(1).max(GROUP_MAX - 1) }).strict();
chatRoutes.post("/chat/groups", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, GroupCreate);
  const db = c.env.DB;
  await assertCanSpeak(db, actor);
  await rateLimit(db, `chat-group:${actor.userId}`, 5, 3600_000, { reason: "group_rate", user_message: "建群太频繁，请稍后再试" });
  const owned = await db.prepare(`SELECT COUNT(*) AS n FROM chat_conversations WHERE owner_id = ?1 AND kind = 'group' AND status = 'active'`).bind(actor.userId).first<{ n: number }>();
  if ((owned?.n ?? 0) >= 20) throw new AppError("RATE_LIMITED", { reason: "group_owned_max", user_message: "每人最多建 20 个群" });
  const users = (await resolveUsers(db, body.members)).filter((u) => u.user_id !== actor.userId);
  if (users.length === 0) throw new AppError("VALIDATION_FAILED", { reason: "no_members", user_message: "至少邀请一位会员" });
  const now = nowMs();
  const id = newId("cv");
  const me = await identityOf(db, actor.userId);
  const names = users.slice(0, 5).map((u) => u.name).join("、") + (users.length > 5 ? ` 等 ${users.length} 人` : "");
  await db.batch([
    db.prepare(`INSERT INTO chat_conversations (id, kind, title, owner_id, member_count, max_members, created_at, updated_at, group_no) VALUES (?1, 'group', ?2, ?3, ?4, ?5, ?6, ?6, (SELECT COALESCE(MAX(group_no), 100000) + 1 FROM chat_conversations))`).bind(id, body.title, actor.userId, users.length + 1, GROUP_MAX, now),
    db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at) VALUES (?1, ?2, 'owner', ?3)`).bind(id, actor.userId, now - 1),
    ...users.map((u) => db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at) VALUES (?1, ?2, 'member', ?3)`).bind(id, u.user_id, now - 1)),
    ...systemStmts(db, id, `${me?.name ?? "会员"} 创建了群聊，邀请了 ${names}`, now),
  ]);
  return ok(c, { id }, 201);
});

chatRoutes.get("/chat/groups/official", async (c) => {
  const actor = requireUser(c);
  const r = await c.env.DB.prepare(`SELECT cv.id, cv.title, cv.announcement, cv.member_count, cv.max_members,
        EXISTS (SELECT 1 FROM chat_members m WHERE m.conv_id = cv.id AND m.user_id = ?1 AND m.left_at IS NULL) AS joined
      FROM chat_conversations cv WHERE cv.kind = 'official' AND cv.status = 'active' ORDER BY cv.sort_order, cv.created_at`).bind(actor.userId)
    .all<{ id: string; title: string; announcement: string; member_count: number; max_members: number; joined: number }>();
  return ok(c, r.results.map((x) => ({ ...x, joined: !!x.joined })));
});

/** 按群号查群（输入群号 / 打开邀请链接时） */
chatRoutes.get("/chat/groups/lookup", async (c) => {
  const actor = requireUser(c);
  const no = Number(c.req.query("no"));
  if (!Number.isSafeInteger(no) || no < 1) throw new AppError("VALIDATION_FAILED", { reason: "bad_group_no", user_message: "请输入正确的群号" });
  await rateLimit(c.env.DB, `chat-lookup:${actor.userId}`, 30, 600_000, { reason: "lookup_rate", user_message: "查询太频繁，请稍后再试" });
  const cv = await c.env.DB.prepare(`SELECT * FROM chat_conversations WHERE group_no = ?1 AND kind != 'dm'`).bind(no).first<ConvRow>();
  if (!cv || cv.status !== "active") throw new AppError("RESOURCE_NOT_FOUND", { reason: "group_not_found", user_message: "找不到这个群，或群已解散" });
  const m = await myMembership(c.env.DB, cv.id, actor.userId);
  return ok(c, {
    id: cv.id, kind: cv.kind, title: cv.title, group_no: cv.group_no, member_count: cv.member_count, max_members: cv.max_members,
    has_password: !!cv.join_password_hash, joined: !!m && !m.left_at,
    // 没设密码的会员小群只能被邀请
    joinable: cv.kind === "official" || !!cv.join_password_hash,
  });
});

chatRoutes.post("/chat/conversations/:id/join", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { password } = await parseJson(c, z.object({ password: z.string().max(64).default("") }).strict());
  const cv = await loadConv(db, c.req.param("id"));
  if (cv.kind === "dm" || cv.status !== "active") throw new AppError("PERMISSION_DENIED", { reason: "not_open", user_message: "这个群需要邀请才能加入" });
  const m = await myMembership(db, cv.id, actor.userId);
  if (m && !m.left_at) return ok(c, { id: cv.id });
  if (cv.kind === "group" && !cv.join_password_hash) throw new AppError("PERMISSION_DENIED", { reason: "invite_only", user_message: "这个群需要群成员邀请才能加入" });
  if (cv.join_password_hash) {
    await rateLimit(db, `chat-join-pw:${actor.userId}:${cv.id}`, 8, 900_000, { reason: "password_rate", user_message: "密码输错太多次，请 15 分钟后再试" });
    if (!password) throw new AppError("VALIDATION_FAILED", [{ path: "password", message: "请输入入群密码", code: "password_required" }]);
    if (!(await verifyPassword(password, cv.join_password_hash))) throw new AppError("VALIDATION_FAILED", [{ path: "password", message: "入群密码不正确", code: "bad_password" }]);
  }
  await assertCanSpeak(db, actor);
  if (cv.member_count >= cv.max_members) throw new AppError("INVALID_STATE_TRANSITION", { reason: "full", user_message: "群已满" });
  const now = nowMs();
  // 开了入群审核：先送申请，群主 / 管理员同意后才进群
  if (cv.join_approval) {
    await db.prepare(`INSERT INTO chat_join_requests (conv_id, user_id, status, created_at) VALUES (?1, ?2, 'pending', ?3)
        ON CONFLICT(conv_id, user_id) DO UPDATE SET status = 'pending', created_at = ?3, handled_by = NULL, handled_at = NULL`).bind(cv.id, actor.userId, now).run();
    push(c, cv.id, { t: "conv" });
    return ok(c, { id: cv.id, pending: true, message: "已送出入群申请，等群主或管理员同意" });
  }
  await db.batch([
    db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at, last_read_seq, join_seq) VALUES (?1, ?2, 'member', ?3, ?4, ?4)
        ON CONFLICT(conv_id, user_id) DO UPDATE SET left_at = NULL, role = 'member', joined_at = ?3, last_read_seq = ?4, join_seq = ?4, hidden = 0`).bind(cv.id, actor.userId, now, cv.last_seq),
    db.prepare(`UPDATE chat_conversations SET member_count = (SELECT COUNT(*) FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL), updated_at = ?2 WHERE id = ?1`).bind(cv.id, now),
    ...(cv.kind === "group" ? systemStmts(db, cv.id, `${(await identityOf(db, actor.userId))?.name ?? "会员"} 通过群号加入了群聊`, now + 1) : []),
  ]);
  if (cv.kind === "group") push(c, cv.id, { t: "members" });
  return ok(c, { id: cv.id });
});

// 邀请入群：会员小群任何成员都能邀请（与微信一致）；官方群只有管理员
const Invite = z.object({ members: z.array(z.string().min(1).max(60)).min(1).max(GROUP_MAX) }).strict();
chatRoutes.post("/chat/conversations/:id/members", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, Invite);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind === "dm" || cv.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_group" });
  if (cv.kind === "official" && m.role === "member" && !isModerator(actor)) throw new AppError("PERMISSION_DENIED", { reason: "official_invite" });
  if(cv.id==="cv_adult_verified")throw new AppError("PERMISSION_DENIED",{user_message:"请联系站长完成人工核验，再从消息页进入成人房。"});
  const users = await resolveUsers(db, body.members);
  const existing = new Set((await db.prepare(`SELECT user_id FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL`).bind(cv.id).all<{ user_id: string }>()).results.map((x) => x.user_id));
  const fresh = users.filter((u) => !existing.has(u.user_id));
  if (fresh.length === 0) return ok(c, { added: 0 });
  if (cv.member_count + fresh.length > cv.max_members) throw new AppError("INVALID_STATE_TRANSITION", { reason: "full", user_message: `群成员最多 ${cv.max_members} 人` });
  const now = nowMs();
  const me = await identityOf(db, actor.userId);
  await db.batch([
    ...fresh.map((u) => db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at, last_read_seq, join_seq) VALUES (?1, ?2, 'member', ?3, ?4, ?4)
        ON CONFLICT(conv_id, user_id) DO UPDATE SET left_at = NULL, role = 'member', joined_at = ?3, last_read_seq = ?4, join_seq = ?4, hidden = 0`).bind(cv.id, u.user_id, now, cv.last_seq)),
    db.prepare(`UPDATE chat_conversations SET member_count = (SELECT COUNT(*) FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL) WHERE id = ?1`).bind(cv.id),
    ...systemStmts(db, cv.id, `${me?.name ?? "会员"} 邀请 ${fresh.slice(0, 5).map((u) => u.name).join("、")}${fresh.length > 5 ? ` 等 ${fresh.length} 人` : ""} 加入了群聊`, now + 1),
  ]);
  push(c, cv.id, { t: "members" });
  return ok(c, { added: fresh.length });
});

/** 退群（me）或移出成员（群主 / 管理员） */
chatRoutes.delete("/chat/conversations/:id/members/:who", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind === "dm") throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_group" });
  const now = nowMs();
  const meName = (await identityOf(db, actor.userId))?.name ?? "会员";
  if (c.req.param("who") === "me") {
    const stmts: D1PreparedStatement[] = [db.prepare(`UPDATE chat_members SET left_at = ?3, role = 'member' WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, actor.userId, now)];
    if (m.role === "owner" && cv.kind === "group") {
      // 群主退群：转给最早入群的成员；没人了就解散
      const next = await db.prepare(`SELECT user_id FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL AND user_id != ?2 ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at LIMIT 1`).bind(cv.id, actor.userId).first<{ user_id: string }>();
      if (next) {
        stmts.push(db.prepare(`UPDATE chat_members SET role = 'owner' WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, next.user_id), db.prepare(`UPDATE chat_conversations SET owner_id = ?2 WHERE id = ?1`).bind(cv.id, next.user_id));
      } else stmts.push(db.prepare(`UPDATE chat_conversations SET status = 'dissolved' WHERE id = ?1`).bind(cv.id));
    }
    stmts.push(db.prepare(`UPDATE chat_conversations SET member_count = (SELECT COUNT(*) FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL) WHERE id = ?1`).bind(cv.id));
    if (cv.kind === "group") stmts.push(...systemStmts(db, cv.id, `${meName} 退出了群聊`, now));
    await db.batch(stmts);
    kick(c, cv.id, actor.userId);
    push(c, cv.id, { t: "members" });
    return ok(c, { left: true });
  }
  const canKick = m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(actor));
  if (!canKick) throw new AppError("PERMISSION_DENIED", { reason: "not_admin" });
  const [target] = await resolveUsers(db, [c.req.param("who")]);
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  const tm = await myMembership(db, cv.id, target.user_id);
  if (!tm || tm.left_at) return ok(c, { removed: false });
  if (tm.role === "owner" || (tm.role === "admin" && m.role !== "owner" && !isModerator(actor))) throw new AppError("PERMISSION_DENIED", { reason: "cannot_kick_admin", user_message: "不能移出群主或管理员" });
  await db.batch([
    db.prepare(`UPDATE chat_members SET left_at = ?3, role = 'member' WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, target.user_id, now),
    db.prepare(`UPDATE chat_conversations SET member_count = (SELECT COUNT(*) FROM chat_members WHERE conv_id = ?1 AND left_at IS NULL) WHERE id = ?1`).bind(cv.id),
    ...systemStmts(db, cv.id, `${target.name} 被移出了群聊`, now),
  ]);
  kick(c, cv.id, target.user_id);
  push(c, cv.id, { t: "members" });
  return ok(c, { removed: true });
});

/** 群主设 / 取消管理员 */
chatRoutes.post("/chat/conversations/:id/members/:who/role", async (c) => {
  const actor = requireUser(c);
  const { role } = await parseJson(c, z.object({ role: z.enum(["admin", "member"]) }).strict());
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind === "dm" || !(m.role === "owner" || (cv.kind === "official" && isModerator(actor)))) throw new AppError("PERMISSION_DENIED", { reason: "owner_only", user_message: "只有群主能设置管理员" });
  const [target] = await resolveUsers(db, [c.req.param("who")]);
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  await db.prepare(`UPDATE chat_members SET role = ?3 WHERE conv_id = ?1 AND user_id = ?2 AND left_at IS NULL AND role != 'owner'`).bind(cv.id, target.user_id, role).run();
  push(c, cv.id, { t: "members" });
  return ok(c, { role });
});

const Patch = z.object({
  title: z.string().trim().min(1).max(30).optional(),
  announcement: z.string().trim().max(500).optional(),
  mute_all: z.boolean().optional(),
  muted: z.boolean().optional(),
  pinned: z.boolean().optional(),
  /** 入群密码：4–32 位；空字串 = 取消密码（只有群主 / 管理员） */
  join_password: z.string().max(32).refine((v) => v === "" || v.length >= 4, "密码至少 4 位").optional(),
}).strict();
chatRoutes.patch("/chat/conversations/:id", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, Patch);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [];
  if (body.muted !== undefined || body.pinned !== undefined) {
    stmts.push(db.prepare(`UPDATE chat_members SET muted = COALESCE(?3, muted), pinned = COALESCE(?4, pinned) WHERE conv_id = ?1 AND user_id = ?2`)
      .bind(cv.id, actor.userId, body.muted === undefined ? null : Number(body.muted), body.pinned === undefined ? null : Number(body.pinned)));
  }
  if (body.join_password !== undefined) {
    const manage = cv.kind !== "dm" && (m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(actor)));
    if (!manage) throw new AppError("PERMISSION_DENIED", { reason: "not_admin", user_message: "只有群主或管理员能设置入群密码" });
    const meName = (await identityOf(db, actor.userId))?.name ?? "管理员";
    stmts.push(
      db.prepare(`UPDATE chat_conversations SET join_password_hash = ?2, updated_at = ?3 WHERE id = ?1`).bind(cv.id, body.join_password ? await hashPassword(body.join_password) : null, now),
      ...systemStmts(db, cv.id, body.join_password ? `${meName} 设置了入群密码，知道群号和密码的会员可以直接加入` : `${meName} 取消了入群密码`, now + 3),
    );
  }
  const groupEdit = body.title !== undefined || body.announcement !== undefined || body.mute_all !== undefined || body.join_password !== undefined;
  if (body.title !== undefined || body.announcement !== undefined || body.mute_all !== undefined) {
    const manage = cv.kind !== "dm" && (m.role === "owner" || m.role === "admin" || (cv.kind === "official" && isModerator(actor)));
    if (!manage) throw new AppError("PERMISSION_DENIED", { reason: "not_admin", user_message: "只有群主或管理员能修改" });
    const meName = (await identityOf(db, actor.userId))?.name ?? "管理员";
    stmts.push(db.prepare(`UPDATE chat_conversations SET title = COALESCE(?2, title), announcement = COALESCE(?3, announcement), mute_all = COALESCE(?4, mute_all), updated_at = ?5 WHERE id = ?1`)
      .bind(cv.id, body.title ?? null, body.announcement ?? null, body.mute_all === undefined ? null : Number(body.mute_all), now));
    if (body.title !== undefined && body.title !== cv.title) stmts.push(...systemStmts(db, cv.id, `${meName} 把群名改为「${body.title}」`, now));
    if (body.announcement !== undefined && body.announcement !== cv.announcement && body.announcement) stmts.push(...systemStmts(db, cv.id, `${meName} 更新了群公告`, now + 1));
    if (body.mute_all !== undefined && !!body.mute_all !== !!cv.mute_all) stmts.push(...systemStmts(db, cv.id, body.mute_all ? `${meName} 开启了全员禁言` : `${meName} 关闭了全员禁言`, now + 2));
  }
  if (stmts.length) await db.batch(stmts);
  if (groupEdit) push(c, cv.id, { t: "conv" });
  return ok(c, { updated: true });
});

/** 私信：从列表删除（只影响自己）；群：群主解散 */
chatRoutes.delete("/chat/conversations/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { c: cv, m } = await requireMember(db, c.req.param("id"), actor);
  if (cv.kind === "dm") {
    await db.prepare(`UPDATE chat_members SET hidden = 1, last_read_seq = (SELECT last_seq FROM chat_conversations WHERE id = ?1) WHERE conv_id = ?1 AND user_id = ?2`).bind(cv.id, actor.userId).run();
    return ok(c, { hidden: true });
  }
  if (!(m.role === "owner" || (cv.kind === "official" && isModerator(actor)))) throw new AppError("PERMISSION_DENIED", { reason: "owner_only", user_message: "只有群主能解散群" });
  const now = nowMs();
  await db.batch([
    ...systemStmts(db, cv.id, "群聊已解散", now),
    db.prepare(`UPDATE chat_conversations SET status = 'dissolved', updated_at = ?2 WHERE id = ?1`).bind(cv.id, now),
  ]);
  push(c, cv.id, { t: "conv" });
  return ok(c, { dissolved: true });
});

// ── 实时连接 ─────────────────────────────────────────────────────
chatRoutes.get("/chat/conversations/:id/ws", async (c) => {
  const actor = requireUser(c);
  if (c.req.header("Upgrade") !== "websocket") throw new AppError("VALIDATION_FAILED", { reason: "expected_websocket" });
  const site = c.req.header("Sec-Fetch-Site");
  if (site && site !== "same-origin") throw new AppError("PERMISSION_DENIED", { reason: "cross_site" });
  const db = c.env.DB;
  const { c: cv } = await requireMember(db, c.req.param("id"), actor);
  const stub = room(c.env, cv.id);
  if (!stub) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "chat_realtime" });
  const me = await identityOf(db, actor.userId);
  const url = `https://chat/ws?uid=${encodeURIComponent(actor.userId)}&name=${encodeURIComponent(me?.name ?? "")}`;
  return stub.fetch(new Request(url, c.req.raw));
});

// ── 图片 / 语音 ──────────────────────────────────────────────────
chatRoutes.put("/chat/conversations/:id/media", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const kind = c.req.query("kind");
  if (kind !== "image" && kind !== "voice" && kind !== "video") throw new AppError("VALIDATION_FAILED", { reason: "invalid_kind" });
  const { c: cv } = await requireMember(db, c.req.param("id"), actor);
  if (cv.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "dissolved" });
  await assertCanSpeak(db, actor);
  await rateLimit(db, `chat-media:${actor.userId}`, 30, 600_000, { reason: "media_rate", user_message: "上传太频繁，请稍后再试" });
  if (kind === "video") {
    // 短视频（站主 2026-11-28）：60 秒内、50 MB 内的 MP4 / WebM，不转档，原档直接播放；不读进内存，直接写进 R2
    await dailyRateLimit(db, `chat-video-day:${actor.userId}`, 30, { reason: "video_daily", user_message: "今天发的视频太多了，明天再发吧" });
    const size = Number(c.req.header("Content-Length") ?? 0);
    if (!Number.isSafeInteger(size) || size <= 0) throw new AppError("VALIDATION_FAILED", { reason: "length_required" });
    if (size > VIDEO_MAX) throw new AppError("FILE_TOO_LARGE", { max_bytes: VIDEO_MAX, user_message: "视频不能超过 50 MB" });
    const ms = Math.round(Number(c.req.header("X-Duration-Ms")));
    if (!Number.isFinite(ms) || ms <= 0 || ms > VIDEO_MAX_MS) throw new AppError("VALIDATION_FAILED", { reason: "video_duration", user_message: "视频最长 60 秒，请剪短后再发" });
    if (!c.req.raw.body) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });
    const reader = c.req.raw.clone().body!.getReader();
    const prefix = new Uint8Array(Math.min(VIDEO_SNIFF_BYTES, size));
    let filled = 0;
    try {
      while (filled < prefix.length) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = value.subarray(0, prefix.length - filled);
        prefix.set(part, filled);
        filled += part.length;
      }
    } finally { void reader.cancel().catch(() => undefined); }
    const v = sniffVideo(prefix);
    const mime = v === "video/mp4" || v === "video/webm" ? v : null;
    if (!mime) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason: "unsupported_format", user_message: "只支持 MP4 或 WebM 视频；iPhone 的 MOV 请用相册「导出」或选「兼容性最佳」" });
    const int = (h: string | undefined) => { const n = Math.round(Number(h)); return Number.isFinite(n) && n > 0 && n <= 20000 ? n : null; };
    const id = newId("cmd");
    const key = `chat/${cv.id}/${id}`;
    await c.env.MEDIA_BUCKET.put(key, c.req.raw.body, { httpMetadata: { contentType: mime } });
    await db.prepare(`INSERT INTO chat_media (id, conv_id, uploader_id, kind, mime, size_bytes, width, height, duration_ms, storage_key, created_at) VALUES (?1, ?2, ?3, 'video', ?4, ?5, ?6, ?7, ?8, ?9, ?10)`)
      .bind(id, cv.id, actor.userId, mime, size, int(c.req.header("X-Width")), int(c.req.header("X-Height")), ms, key, nowMs()).run();
    return ok(c, { id }, 201);
  }
  const max = kind === "image" ? IMAGE_MAX : VOICE_MAX;
  if (Number(c.req.header("Content-Length") ?? 0) > max) throw new AppError("FILE_TOO_LARGE", { max_bytes: max, user_message: kind === "image" ? "图片不能超过 10 MB" : "语音太长了" });
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (!buf.byteLength || buf.byteLength > max) throw new AppError("FILE_TOO_LARGE", { max_bytes: max, user_message: kind === "image" ? "图片不能超过 10 MB" : "语音太长了" });
  const mime = kind === "image" ? sniffImage(buf) : sniffAudio(buf);
  if (!mime) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason: "unsupported_format", user_message: kind === "image" ? "只支持 JPG、PNG、GIF、WebP 图片" : "这段语音格式不支持" });
  const int = (h: string | undefined, maxV: number) => { const n = Math.round(Number(h)); return Number.isFinite(n) && n > 0 && n <= maxV ? n : null; };
  const duration = kind === "voice" ? int(c.req.header("X-Duration-Ms"), VOICE_MAX_MS) : null;
  if (kind === "voice" && !duration) throw new AppError("VALIDATION_FAILED", { reason: "voice_duration", user_message: "语音最长 60 秒" });
  const id = newId("cmd");
  const key = `chat/${cv.id}/${id}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: mime } });
  await db.prepare(`INSERT INTO chat_media (id, conv_id, uploader_id, kind, mime, size_bytes, width, height, duration_ms, storage_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`)
    .bind(id, cv.id, actor.userId, kind, mime, buf.byteLength, kind === "image" ? int(c.req.header("X-Width"), 20000) : null, kind === "image" ? int(c.req.header("X-Height"), 20000) : null, duration, key, nowMs()).run();
  return ok(c, { id }, 201);
});

chatRoutes.get("/chat/media/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const md = await db.prepare(`SELECT * FROM chat_media WHERE id = ?1`).bind(c.req.param("id")).first<{ conv_id: string; mime: string; storage_key: string; size_bytes: number }>();
  if (!md) throw new AppError("RESOURCE_NOT_FOUND");
  const mem = await myMembership(db, md.conv_id, actor.userId);
  // 被举报的消息附件，工作人员可看
  const staffOk = md.conv_id!=="cv_adult_verified" && !mem && isModerator(actor) && !!(await db.prepare(`SELECT 1 FROM chat_reports r JOIN chat_messages m ON m.id = r.message_id WHERE m.media_id = ?1 LIMIT 1`).bind(c.req.param("id")).first());
  const review=c.req.query("review")==="1" && isSiteOwner(actor);
  if(review){
    requireRecentAuth(actor);
    await auditStmt(db,{actor,action:"chat.media.read",targetType:"chat_media",targetId:c.req.param("id"),requestId:c.get("requestId"),at:nowMs()}).run();
  }
  if ((!mem || mem.left_at) && !staffOk && !review) throw new AppError("RESOURCE_NOT_FOUND");
  if(!review && !staffOk && await db.prepare("SELECT 1 FROM chat_messages WHERE media_id=? AND report_notice IS NOT NULL LIMIT 1").bind(c.req.param("id")).first() && !isModerator(actor))throw new AppError("RESOURCE_NOT_FOUND");
  const obj = await c.env.MEDIA_BUCKET.get(md.storage_key, { range: c.req.raw.headers });
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  const h = new Headers({ "Content-Type": md.mime, "Cache-Control": review||md.conv_id==="cv_adult_verified"?"private, no-store":"private, max-age=86400", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin", "Accept-Ranges": "bytes" });
  const range = (obj as R2ObjectBody & { range?: { offset?: number; length?: number } }).range;
  if (range && c.req.header("Range") && typeof range.offset === "number") {
    const len = range.length ?? md.size_bytes - range.offset;
    h.set("Content-Range", `bytes ${range.offset}-${range.offset + len - 1}/${md.size_bytes}`);
    h.set("Content-Length", String(len));
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set("Content-Length", String(md.size_bytes));
  return new Response(obj.body, { headers: h });
});

// ── 贴图（积分商城兑换过的表情）────────────────────────────────────
/** 我的表情包（贴图面板用） */
chatRoutes.get("/chat/stickers", async (c) => {
  const actor = requireUser(c);
  const packs = await myStickerPacks(c.env.DB, actor.userId, isSiteOwner(actor));
  c.header("Cache-Control", "private, no-store");
  return ok(c, packs.map((p) => ({
    pack: p.pack, title: p.title,
    stickers: p.keys.map((k, n) => ({ n, animated: k.toLowerCase().endsWith(".gif"), url: `/api/v1/chat/sticker-file/${p.pack}/${n}` })),
  })));
});

async function stickerResponse(c: Context<AppBindings>, key: string) {
  const obj = await c.env.MEDIA_BUCKET.get(key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  return new Response(obj.body, {
    headers: { "Content-Type": obj.httpMetadata?.contentType ?? (key.endsWith(".gif") ? "image/gif" : "image/png"), "Content-Length": String(obj.size), "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" },
  });
}
/** 贴图面板里的图：只有兑换过的人看得到 */
chatRoutes.get("/chat/sticker-file/:pack/:n", async (c) => {
  const actor = requireUser(c);
  const n = Number(c.req.param("n"));
  if (!/^(rd|rw|df)_[a-z0-9]{4,40}$/.test(c.req.param("pack")) || !Number.isInteger(n) || n < 0 || n > 99) throw new AppError("RESOURCE_NOT_FOUND");
  const st = await stickerKey(c.env.DB, actor.userId, c.req.param("pack"), n, isSiteOwner(actor));
  if (!st) throw new AppError("RESOURCE_NOT_FOUND");
  return stickerResponse(c, st.key);
});
/** 聊天里发出的贴图：同一个聊天的成员都看得到（不需要自己兑换过） */
chatRoutes.get("/chat/stickers/:mid", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const msg = await db.prepare(`SELECT conv_id, kind, meta_json, recalled_at FROM chat_messages WHERE id = ?1`).bind(c.req.param("mid")).first<{ conv_id: string; kind: string; meta_json: string; recalled_at: number | null }>();
  if (!msg || msg.kind !== "sticker" || msg.recalled_at) throw new AppError("RESOURCE_NOT_FOUND");
  const mem = await myMembership(db, msg.conv_id, actor.userId);
  if (!mem || mem.left_at) throw new AppError("RESOURCE_NOT_FOUND");
  const key = (JSON.parse(msg.meta_json) as { sticker?: { key?: string } }).sticker?.key;
  if (!key) throw new AppError("RESOURCE_NOT_FOUND");
  return stickerResponse(c, key);
});

// ── 后台：官方群、举报 ───────────────────────────────────────────
function moderator(c: Context<AppBindings>) {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate");
  return actor;
}

adminChatRoutes.get("/chat/overview", async (c) => {
  const actor=moderator(c);
  const db = c.env.DB;
  const day = nowMs() - 86_400_000;
  const [stats, groups, reports] = await Promise.all([
    db.prepare(`SELECT (SELECT COUNT(*) FROM chat_conversations WHERE kind = 'dm' AND last_seq > 0) AS dms, (SELECT COUNT(*) FROM chat_conversations WHERE kind = 'group' AND status = 'active') AS groups,
        (SELECT COUNT(*) FROM chat_messages WHERE created_at > ?1) AS msgs_24h, (SELECT COUNT(DISTINCT sender_id) FROM chat_messages WHERE created_at > ?1) AS senders_24h,
        (SELECT COUNT(*) FROM chat_reports WHERE status = 'open') AS open_reports`).bind(day).first(),
    db.prepare(`SELECT id, title, announcement, member_count, max_members, mute_all, status, sort_order, feed_topic, last_message_at, created_at FROM chat_conversations WHERE kind = 'official' ORDER BY status, sort_order, created_at`).all(),
    db.prepare(`SELECT r.id, r.reason, r.detail, r.status, r.created_at, r.resolution, m.id AS message_id, m.kind, m.body, m.media_id, m.recalled_at, m.created_at AS sent_at, cv.kind AS conv_kind, cv.title AS conv_title,
        COALESCE(ps.display_name, us.login_name) AS sender_name, us.login_name AS sender_login, ps.id AS sender_pid, us.muted_until,
        COALESCE(pr.display_name, ur.login_name) AS reporter_name
      FROM chat_reports r JOIN chat_messages m ON m.id = r.message_id JOIN chat_conversations cv ON cv.id = r.conv_id
      LEFT JOIN users us ON us.id = m.sender_id LEFT JOIN public_identities ps ON ps.id = us.default_identity_id
      JOIN users ur ON ur.id = r.reporter_id LEFT JOIN public_identities pr ON pr.id = ur.default_identity_id
      ORDER BY r.status = 'open' DESC, r.created_at DESC LIMIT 100`).all<Record<string, unknown> & { created_at: number; sent_at: number; recalled_at: number | null; muted_until: number | null; media_id: string | null }>(),
  ]);
  return ok(c, {
    stats, owner_view:isSiteOwner(actor),
    groups: groups.results.map((g) => ({ ...g, last_message_at: iso((g as { last_message_at: number | null }).last_message_at), created_at: iso((g as { created_at: number }).created_at) })),
    reports: reports.results.map((r) => ({ ...r, created_at: iso(r.created_at), sent_at: iso(r.sent_at), recalled_at: iso(r.recalled_at), muted_until: iso(r.muted_until), media_url: r.media_id ? `/api/v1/chat/media/${r.media_id}` : null })),
  });
});

const OfficialCreate = z.object({ title: z.string().trim().min(1).max(30), announcement: z.string().trim().max(500).default(""), max_members: z.number().int().min(2).max(OFFICIAL_MAX).default(OFFICIAL_MAX), feed_topic: z.enum(FEED_TOPIC_KEYS).default("all") }).strict();
adminChatRoutes.post("/chat/groups", async (c) => {
  const actor = moderator(c);
  const body = await parseJson(c, OfficialCreate);
  const db = c.env.DB;
  const now = nowMs();
  const id = newId("cv");
  await db.batch([
    db.prepare(`INSERT INTO chat_conversations (id, kind, title, announcement, owner_id, member_count, max_members, created_at, updated_at, group_no, feed_topic) VALUES (?1, 'official', ?2, ?3, ?4, 1, ?5, ?6, ?6, (SELECT COALESCE(MAX(group_no), 100000) + 1 FROM chat_conversations), ?7)`).bind(id, body.title, body.announcement, actor.userId, body.max_members, now, body.feed_topic),
    db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at) VALUES (?1, ?2, 'owner', ?3)`).bind(id, actor.userId, now - 1),
    ...systemStmts(db, id, `官方群「${body.title}」成立啦，欢迎大家`, now),
    auditStmt(db, { actor, action: "chat.official_group_created", targetType: "chat_conversation", targetId: id, after: { title: body.title }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id }, 201);
});

const OfficialPatch = z.object({ title: z.string().trim().min(1).max(30).optional(), announcement: z.string().trim().max(500).optional(), mute_all: z.boolean().optional(), sort_order: z.number().int().min(-1000).max(1000).optional(), status: z.enum(["active", "dissolved"]).optional(), feed_topic: z.enum(FEED_TOPIC_KEYS).optional() }).strict();
adminChatRoutes.patch("/chat/groups/:id", async (c) => {
  const actor = moderator(c);
  const body = await parseJson(c, OfficialPatch);
  const db = c.env.DB;
  const cv = await loadConv(db, c.req.param("id"));
  if (cv.kind !== "official") throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  await db.batch([
    db.prepare(`UPDATE chat_conversations SET title = COALESCE(?2, title), announcement = COALESCE(?3, announcement), mute_all = COALESCE(?4, mute_all), sort_order = COALESCE(?5, sort_order), status = COALESCE(?6, status), feed_topic = COALESCE(?8, feed_topic), updated_at = ?7 WHERE id = ?1`)
      .bind(cv.id, body.title ?? null, body.announcement ?? null, body.mute_all === undefined ? null : Number(body.mute_all), body.sort_order ?? null, body.status ?? null, now, body.feed_topic ?? null),
    auditStmt(db, { actor, action: "chat.official_group_updated", targetType: "chat_conversation", targetId: cv.id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  // 工作人员进群管理：没在群里就加进去当管理员
  await db.prepare(`INSERT INTO chat_members (conv_id, user_id, role, joined_at, last_read_seq, join_seq) VALUES (?1, ?2, 'admin', ?3, ?4, 0) ON CONFLICT(conv_id, user_id) DO UPDATE SET left_at = NULL, join_seq = 0, role = CASE WHEN role = 'owner' THEN 'owner' ELSE 'admin' END`)
    .bind(cv.id, actor.userId, now, cv.last_seq).run();
  push(c, cv.id, { t: "conv" });
  return ok(c, { updated: true });
});

const Resolve = z.object({ action: z.enum(["dismiss", "recall", "recall_mute"]), mute_days: z.number().int().min(1).max(365).default(7), note: z.string().trim().max(200).default("") }).strict();
adminChatRoutes.post("/chat/reports/:id/resolve", async (c) => {
  const actor = moderator(c);
  const body = await parseJson(c, Resolve);
  const db = c.env.DB;
  const r = await db.prepare(`SELECT r.id, r.message_id, r.conv_id, m.sender_id FROM chat_reports r JOIN chat_messages m ON m.id = r.message_id WHERE r.id = ?1`).bind(c.req.param("id")).first<{ id: string; message_id: string; conv_id: string; sender_id: string | null }>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  const status = body.action === "dismiss" ? "dismissed" : "actioned";
  const resolution = body.action === "dismiss" ? `驳回${body.note ? `：${body.note}` : ""}` : body.action === "recall" ? `撤回消息${body.note ? `：${body.note}` : ""}` : `撤回并禁言 ${body.mute_days} 天${body.note ? `：${body.note}` : ""}`;
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE chat_reports SET status = ?2, resolution = ?3, handled_by = ?4, handled_at = ?5 WHERE message_id = (SELECT message_id FROM chat_reports WHERE id = ?1) AND status = 'open'`).bind(r.id, status, resolution, actor.userId, now),
  ];
  if(body.action==="dismiss")stmts.push(db.prepare("UPDATE chat_messages SET recalled_at=NULL,report_notice=NULL WHERE id=? AND report_notice IS NOT NULL AND recalled_by IS NULL").bind(r.message_id),db.prepare("DELETE FROM chat_report_strikes WHERE message_key=?").bind("chat:"+r.message_id));
  if (body.action !== "dismiss") stmts.push(db.prepare(`UPDATE chat_messages SET recalled_at = COALESCE(recalled_at, ?2), recalled_by = COALESCE(recalled_by, ?3) WHERE id = ?1`).bind(r.message_id, now, actor.userId));
  if (body.action === "recall_mute" && r.sender_id) stmts.push(db.prepare(`UPDATE users SET muted_until = MAX(COALESCE(muted_until, 0), ?2) WHERE id = ?1`).bind(r.sender_id, now + body.mute_days * 86_400_000));
  stmts.push(auditStmt(db, { actor, action: "chat.report_resolved", targetType: "chat_message", targetId: r.message_id, after: { action: body.action, mute_days: body.action === "recall_mute" ? body.mute_days : undefined }, requestId: c.get("requestId"), at: now }));
  await db.batch(stmts);
  if (body.action !== "dismiss") { await revokeMessagePoints(db, r.message_id, nowMs()).catch(() => 0); push(c, r.conv_id, { t: "recall", id: r.message_id }); }
  if(body.action==="dismiss")push(c,r.conv_id,{t:"reactions",id:r.message_id});
  return ok(c, { status });
});
adminChatRoutes.get("/chat/history", async c=>{
  const actor=requireStaff(c);
  if(!isSiteOwner(actor))throw new AppError("PERMISSION_DENIED");
  requireRecentAuth(actor);
  c.header("Cache-Control","private, no-store");
  const db=c.env.DB,room=c.req.query("room");
  const offset=z.coerce.number().int().nonnegative().safeParse(c.req.query("offset")??0);
  if(!offset.success)throw new AppError("VALIDATION_FAILED");
  const page=offset.data;
  const rows=!room?db.prepare(`SELECT c.id,COALESCE(NULLIF(c.title,''),(SELECT group_concat(u.login_name,'、') FROM chat_members m JOIN users u ON u.id=m.user_id WHERE m.conv_id=c.id),c.id) AS label,c.kind FROM chat_conversations c ORDER BY c.id LIMIT 50 OFFSET ?`).bind(page)
    :room==="adult"?db.prepare("SELECT seq,body,m.recalled_at,(SELECT group_concat(reason) FROM adult_chat_reports r WHERE r.seq=m.seq) AS reports,u.login_name AS name,m.created_at FROM adult_chat_messages m JOIN users u ON u.id=m.sender_id ORDER BY seq DESC LIMIT 50 OFFSET ?").bind(page)
    :db.prepare("SELECT seq,body,kind,m.created_at,media_id,recalled_at,COALESCE(u.login_name,'系统') AS name FROM chat_messages m LEFT JOIN users u ON u.id=m.sender_id WHERE conv_id=? ORDER BY seq DESC LIMIT 50 OFFSET ?").bind(room,page);
  const [result]=await db.batch([rows,auditStmt(db,{actor,action:"chat.history.read",targetType:"chat",targetId:room??null,after:{offset:page},requestId:c.get("requestId"),at:nowMs()})]);
  return ok(c,result!.results);
});

const policySchema=z.object({hide:z.boolean(),show_name:z.boolean(),threshold:z.number().int().min(0).max(100),days:z.number().int().min(1).max(365)}).strict();
adminChatRoutes.get("/chat/report-policy",async c=>{
  if(!isSiteOwner(requireStaff(c)))throw new AppError("PERMISSION_DENIED");
  return ok(c,await c.env.DB.prepare("SELECT hide,show_name,threshold,days FROM chat_report_policy WHERE id=1").first());
});
adminChatRoutes.post("/chat/report-policy",async c=>{
  const actor=requireStaff(c);
  if(!isSiteOwner(actor))throw new AppError("PERMISSION_DENIED");
  requireRecentAuth(actor);
  const p=await parseJson(c,policySchema);
  await c.env.DB.batch([c.env.DB.prepare("UPDATE chat_report_policy SET hide=?,show_name=?,threshold=?,days=? WHERE id=1").bind(+p.hide,+p.show_name,p.threshold,p.days),auditStmt(c.env.DB,{actor,action:"chat.report_policy",targetType:"chat",after:p,requestId:c.get("requestId"),at:nowMs()})]);
  return ok(c,p);
});

adminChatRoutes.get("/chat/patrol",async c=>{
  if(!isSiteOwner(requireStaff(c)))throw new AppError("PERMISSION_DENIED");
  const db=c.env.DB;
  const [cases,mutes]=await db.batch([db.prepare("SELECT * FROM chat_patrol_cases WHERE closed IS NULL ORDER BY created"),db.prepare("SELECT sender,u.login_name,until_ms FROM chat_report_mutes JOIN users u ON u.id=sender WHERE until_ms>? ORDER BY until_ms").bind(nowMs())]);
  c.header("Cache-Control","private, no-store");
  return ok(c,{cases:cases!.results,mutes:mutes!.results});
});
adminChatRoutes.post("/chat/patrol",async c=>{
  const actor=requireStaff(c);if(!isSiteOwner(actor))throw new AppError("PERMISSION_DENIED");requireRecentAuth(actor);
  const p=await parseJson(c,z.discriminatedUnion("action",[z.object({action:z.literal("flag"),room:z.string().max(100),seq:z.number().int().positive(),note:z.string().trim().min(1).max(300)}),z.object({action:z.enum(["close","unmute"]),id:z.string().max(100)})]));
  const db=c.env.DB,at=nowMs();
  const statement=p.action==="flag"?db.prepare("INSERT INTO chat_patrol_cases VALUES(?,?,?,?,?,NULL) ON CONFLICT(room,seq) DO UPDATE SET closed=NULL,note=excluded.note").bind(newId("case"),p.room,p.seq,p.note,at):p.action==="close"?db.prepare("UPDATE chat_patrol_cases SET closed=? WHERE id=?").bind(at,p.id):db.prepare("DELETE FROM chat_report_mutes WHERE sender=?").bind(p.id);
  await db.batch([statement,auditStmt(db,{actor,action:"chat.patrol."+p.action,targetType:"chat",after:p,requestId:c.get("requestId"),at})]);
  return ok(c,{saved:true});
});
adminChatRoutes.post("/chat/patrol/scan",async c=>{
  const actor=requireStaff(c);
  if(!isSiteOwner(actor))throw new AppError("PERMISSION_DENIED");
  requireRecentAuth(actor);
  const {term,hours}=await parseJson(c,z.object({term:z.string().trim().min(1).max(80),hours:z.number().int().min(1).max(168)}).strict());
  const db=c.env.DB,at=nowMs(),since=at-hours*3600000;
  const insert=db.prepare(`INSERT OR IGNORE INTO chat_patrol_cases(id,room,seq,note,created)
    SELECT lower(hex(randomblob(16))),room,seq,?,? FROM (
      SELECT conv_id AS room,seq FROM chat_messages WHERE created_at>=? AND kind='text' AND recalled_at IS NULL AND instr(lower(body),lower(?))>0
      UNION ALL SELECT 'adult',seq FROM adult_chat_messages WHERE created_at>=? AND recalled_at IS NULL AND instr(lower(body),lower(?))>0
    )`).bind("巡查命中："+term,at,since,term,since,term);
  const [r]=await db.batch([insert,auditStmt(db,{actor,action:"chat.patrol.scan",targetType:"chat",after:{hours,term},requestId:c.get("requestId"),at})]);
  return ok(c,{added:r!.meta.changes});
});
adminChatRoutes.post("/chat/patrol/:id/mute",async c=>{
  const actor=requireStaff(c);if(!isSiteOwner(actor))throw new AppError("PERMISSION_DENIED");requireRecentAuth(actor);
  const {days}=await parseJson(c,z.object({days:z.number().int().min(1).max(365)}).strict());
  const db=c.env.DB,id=c.req.param("id"),at=nowMs();
  const row=await db.prepare(`SELECT coalesce(m.sender_id,a.sender_id) AS sender FROM chat_patrol_cases p
    LEFT JOIN chat_messages m ON m.conv_id=p.room AND m.seq=p.seq
    LEFT JOIN adult_chat_messages a ON p.room='adult' AND a.seq=p.seq WHERE p.id=? AND p.closed IS NULL`).bind(id).first<{sender:string}>();
  if(!row?.sender)throw new AppError("RESOURCE_NOT_FOUND");
  await db.batch([db.prepare("INSERT INTO chat_report_mutes SELECT ?,? WHERE EXISTS(SELECT 1 FROM chat_patrol_cases WHERE id=? AND closed IS NULL) ON CONFLICT(sender) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)").bind(row.sender,at+days*86400000,id),db.prepare("UPDATE chat_patrol_cases SET closed=? WHERE id=? AND closed IS NULL").bind(at,id),auditStmt(db,{actor,action:"chat.patrol.mute",targetType:"user",targetId:row.sender,after:{id,days},requestId:c.get("requestId"),at})]);
  return ok(c,{saved:true});
});

adminChatRoutes.post("/chat/adult-group/:seq/recall", async c=>{
  const actor=requireStaff(c);if(!isSiteOwner(actor))throw new AppError("PERMISSION_DENIED");requireRecentAuth(actor);
  const db=c.env.DB,at=nowMs(),room="cv_adult_verified",seq=c.req.param("seq");
  const msg=await db.prepare("SELECT id FROM chat_messages WHERE conv_id=? AND seq=?").bind(room,seq).first<{id:string}>();
  if(!msg)throw new AppError("RESOURCE_NOT_FOUND");
  await db.batch([db.prepare("UPDATE chat_messages SET recalled_at=coalesce(recalled_at,?),recalled_by=? WHERE id=?").bind(at,actor.userId,msg.id),
    db.prepare("UPDATE chat_conversations SET last_preview='一条消息被撤回' WHERE id=? AND last_seq=?").bind(room,seq),
    auditStmt(db,{actor,action:"adult_chat.recall",targetType:"chat_message",targetId:msg.id,requestId:c.get("requestId"),at})]);
  push(c,room,{t:"recall",id:msg.id});
  await revokeMessagePoints(db,msg.id,at).catch(()=>0);
  return ok(c,{recalled:true});
});

chatRoutes.get("/chat/showcase-quota",async c=>{
  const actor=requireUser(c),day=86400000,offset=28800000;
  const start=Math.floor((nowMs()+offset)/day)*day-offset;
  const used=await c.env.DB.prepare("SELECT count(*) FROM chat_messages WHERE sender_id=? AND kind='share' AND json_extract(meta_json,'$.share.type')='card' AND created_at>=? AND created_at<?").bind(actor.userId,start,start+day).first<number>("count(*)");
  c.header("Cache-Control","private, no-store");
  return ok(c,{remaining:Math.max(0,SHOWCASE_LIMIT-(used??0)),reset_at:start+day});
});
