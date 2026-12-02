import type { Env } from "../env";
import { guardSql, runBatch } from "../lib/http";
import { DAY, nextBusinessDayStartUtc, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { loadSettings } from "./settings";

/**
 * 贴吧互动（站主 2026-11-23 要求）：
 * 1) @提及：评论或帖子里写「@昵称」，内容公开时给对方发站内通知（待审内容在审核通过后才通知）。
 * 2) 互动积分：贴吧发帖、在别人的帖子下回复、帖子或回复被点赞可得积分，都有每日上限；
 *    来源键（tieba:post: / tieba:reply: / tieba:liked:，流水类型沿用 activity_reward）保证同一件事只奖励一次，取消再点赞也不会重复给分。
 * 积分发放是“尽力而为”：达到上限或已奖励过时静默跳过，不影响发帖、评论、点赞本身。
 */

const MAX_MENTIONS = 10;
const TOKEN = /@([^\s@#，。！？、,.!?:：；;（）()【】[\]"'“”‘’<>]{1,30})/gu;

export interface Mention { user_id: string; identity_id: string }

/** 找出正文里提到的会员（按昵称精确匹配；昵称含空格时按「@完整昵称」核对）。不含作者本人。 */
export async function resolveMentions(db: D1Database, text: string, authorUserId: string): Promise<Mention[]> {
  const tokens = [...new Set([...text.matchAll(TOKEN)].map((m) => m[1]!))].slice(0, MAX_MENTIONS);
  if (!tokens.length) return [];
  const out = new Map<string, Mention>();
  for (const t of tokens) {
    const rows = await db
      .prepare(
        `SELECT pi.id, pi.owner_user_id, pi.display_name FROM public_identities pi JOIN users u ON u.id = pi.owner_user_id
         WHERE pi.kind = 'personal' AND pi.status = 'active' AND u.status = 'active' AND (pi.display_name = ?1 OR pi.display_name LIKE ?2 ESCAPE '\\')
         LIMIT 5`,
      )
      .bind(t, `${t.replace(/[\\%_]/g, (ch) => `\\${ch}`)} %`)
      .all<{ id: string; owner_user_id: string; display_name: string }>();
    for (const r of rows.results) {
      if (r.owner_user_id === authorUserId || out.has(r.owner_user_id)) continue;
      if (!text.includes(`@${r.display_name}`)) continue;
      out.set(r.owner_user_id, { user_id: r.owner_user_id, identity_id: r.id });
      if (out.size >= MAX_MENTIONS) break;
    }
    if (out.size >= MAX_MENTIONS) break;
  }
  return [...out.values()];
}

export function mentionInsertStmts(db: D1Database, type: "comment" | "post", sourceId: string, mentions: Mention[], now: number) {
  return mentions.map((m) =>
    db.prepare(`INSERT OR IGNORE INTO mentions (source_type, source_id, user_id, identity_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(type, sourceId, m.user_id, m.identity_id, now),
  );
}

/** 评论公开时：给被 @ 的人发通知（与“回复通知”同一类，重复调用不会重复发） */
export function commentMentionNotifyStmt(db: D1Database, commentId: string, now: number) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
       SELECT 'ntf_' || lower(hex(randomblob(12))), m.user_id, 'comment_reply', pi.display_name || ' 在评论里 @ 了你', substr(cm.body_text, 1, 80),
              COALESCE((SELECT '/watch/' || e.id FROM episodes e WHERE e.content_id = cm.content_id), (SELECT '/community/p/' || c.id FROM contents c WHERE c.id = cm.content_id AND c.kind = 'post'), '/posts/' || cm.content_id),
              'mention:' || cm.id, ?2
       FROM mentions m JOIN comments cm ON cm.id = m.source_id JOIN public_identities pi ON pi.id = cm.author_identity_id
       WHERE m.source_type = 'comment' AND m.source_id = ?1 AND cm.status = 'published'`,
    )
    .bind(commentId, now);
}

/** 帖子公开时：给被 @ 的人发通知 */
export function postMentionNotifyStmt(db: D1Database, postId: string, now: number) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
       SELECT 'ntf_' || lower(hex(randomblob(12))), m.user_id, 'comment_reply', pi.display_name || ' 在帖子里 @ 了你', '《' || r.title || '》',
              '/community/p/' || c.id, 'mention:' || c.id, ?2
       FROM mentions m JOIN contents c ON c.id = m.source_id JOIN content_revisions r ON r.id = c.published_revision_id JOIN public_identities pi ON pi.id = c.author_identity_id
       WHERE m.source_type = 'post' AND m.source_id = ?1 AND c.publication_status = 'published'`,
    )
    .bind(postId, now);
}

// ── 互动积分 ─────────────────────────────────────────────────────
async function grant(env: Env, a: { userId: string; points: number; sourceKey: string; reason: string; cap: { sql: string; params: unknown[] }; notify?: { title: string; body: string; link: string } }) {
  if (a.points <= 0) return false;
  const db = env.DB;
  const now = nowMs();
  try {
    await runBatch(db, [
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(a.userId, now),
      guardSql(db, "INVALID_STATE_TRANSITION", a.cap.sql, ...a.cap.params),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`).bind(newId("pl"), a.userId, a.points, a.sourceKey, a.reason, now),
      ...(a.notify
        ? [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, ?5, ?6, ?7)`).bind(newId("ntf"), a.userId, a.notify.title, a.notify.body, a.notify.link, a.sourceKey, now)]
        : []),
    ]);
    return true;
  } catch {
    return false; // 已奖励过 / 今日已达上限 / 账户冻结
  }
}

const dayStartOf = (now: number) => nextBusinessDayStartUtc(now) - DAY;
/** 今天某类奖励已发几次（?1 用户 ?2 来源键前缀 ?3 当天开始 ?4 上限） */
const COUNT_CAP = `(SELECT COUNT(*) FROM points_ledger WHERE user_id = ?2 AND event_type = 'activity_reward' AND source_key LIKE ?3 AND created_at >= ?4) < ?5`;

/** 会员帖子第一次公开（直接发布或审核通过） */
export async function awardPostPublished(env: Env, postId: string) {
  const { values: s } = await loadSettings(env.DB);
  const p = await env.DB
    .prepare(`SELECT c.created_by, r.title FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id WHERE c.id = ?1 AND c.kind = 'post' AND c.origin = 'fan' AND c.publication_status = 'published'`)
    .bind(postId)
    .first<{ created_by: string; title: string }>();
  if (!p) return false;
  const pts = s["points.post_reward"];
  return grant(env, {
    userId: p.created_by,
    points: pts,
    sourceKey: `tieba:post:${postId}`,
    reason: `贴吧发帖《${p.title}》`,
    cap: { sql: COUNT_CAP, params: [p.created_by, "tieba:post:%", dayStartOf(nowMs()), s["points.post_reward_daily_max"]] },
    notify: { title: `发帖奖励 +${pts} 积分`, body: `你的帖子《${p.title}》已公开，积分可在商城兑换`, link: "/rewards" },
  });
}

/** 贴吧回复公开：回复别人的帖子、至少 5 个字 */
export async function awardPostReply(env: Env, commentId: string) {
  const { values: s } = await loadSettings(env.DB);
  const cm = await env.DB
    .prepare(
      `SELECT cm.user_id, cm.body_text, c.created_by AS post_author FROM comments cm JOIN contents c ON c.id = cm.content_id
       WHERE cm.id = ?1 AND cm.status = 'published' AND c.kind = 'post' AND c.publication_status = 'published'`,
    )
    .bind(commentId)
    .first<{ user_id: string; body_text: string; post_author: string }>();
  if (!cm || cm.user_id === cm.post_author || [...cm.body_text.replace(/\s|@[^\s]+/gu, "")].length < 5) return false;
  return grant(env, {
    userId: cm.user_id,
    points: s["points.comment_reward"],
    sourceKey: `tieba:reply:${commentId}`,
    reason: "贴吧回帖",
    cap: { sql: COUNT_CAP, params: [cm.user_id, "tieba:reply:%", dayStartOf(nowMs()), s["points.comment_reward_daily_max"]] },
  });
}

/** 帖子或贴吧回复被别人点赞（同一位点赞者对同一目标只算一次） */
export async function awardLikeReceived(env: Env, type: "content" | "comment", targetId: string, likerId: string) {
  const db = env.DB;
  const owner =
    type === "content"
      ? await db.prepare(`SELECT created_by AS user_id FROM contents WHERE id = ?1 AND kind = 'post' AND origin = 'fan' AND publication_status = 'published'`).bind(targetId).first<{ user_id: string }>()
      : await db
          .prepare(`SELECT cm.user_id FROM comments cm JOIN contents c ON c.id = cm.content_id WHERE cm.id = ?1 AND cm.status = 'published' AND c.kind = 'post'`)
          .bind(targetId)
          .first<{ user_id: string }>();
  if (!owner || owner.user_id === likerId) return false;
  const { values: s } = await loadSettings(db);
  const pts = s["points.like_received_reward"];
  return grant(env, {
    userId: owner.user_id,
    points: pts,
    sourceKey: `tieba:liked:${targetId}:${likerId}`,
    reason: type === "content" ? "帖子被点赞" : "贴吧回复被点赞",
    cap: {
      sql: `(SELECT COALESCE(SUM(delta), 0) FROM points_ledger WHERE user_id = ?2 AND event_type = 'activity_reward' AND source_key LIKE 'tieba:liked:%' AND created_at >= ?3) + ?4 <= ?5`,
      params: [owner.user_id, dayStartOf(nowMs()), pts, s["points.like_received_daily_cap"]],
    },
  });
}

// 供小说积分任务、邀请奖励共用
export { grant as grantActivityPoints, dayStartOf, COUNT_CAP };
