/**
 * 联合投稿：一件二创最多一位合作者；对方接受后共同署名，作品的积分奖励平分。
 * 平分：主投稿人拿 ceil(总数/2)，合作者拿 floor(总数/2)（奇数多的 1 分给主投稿人）。
 * 积分流水来源键：主投稿人沿用原来的键，合作者在后面加 ":co"（来源键全站唯一，保证各自只发一次）。
 */
import { newId } from "../lib/ids";

export interface Collaborator {
  user_id: string;
  invited_by: string;
  status: "pending" | "accepted" | "declined";
  display_name: string | null;
  identity_id: string | null;
  login_name: string;
}

export async function loadCollaborator(db: D1Database, contentId: string): Promise<Collaborator | null> {
  return db
    .prepare(
      `SELECT fc.user_id, fc.invited_by, fc.status, pi.display_name, pi.id AS identity_id, u.login_name
       FROM fan_collaborators fc JOIN users u ON u.id = fc.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
       WHERE fc.content_id = ?1`,
    )
    .bind(contentId)
    .first<Collaborator>();
}

/** 已接受的合作者（用于分积分、违规） */
export async function acceptedCollaborator(db: D1Database, contentId: string): Promise<string | null> {
  const r = await db.prepare(`SELECT user_id FROM fan_collaborators WHERE content_id = ?1 AND status = 'accepted'`).bind(contentId).first<{ user_id: string }>();
  return r?.user_id ?? null;
}

export function splitPoints(total: number, hasCo: boolean): { main: number; co: number } {
  if (!hasCo) return { main: total, co: 0 };
  const co = Math.floor(total / 2);
  return { main: total - co, co };
}

/** 给合作者记一笔积分并通知（co <= 0 时不产生任何语句） */
export function coCreditStmts(
  db: D1Database,
  a: { userId: string; points: number; eventType: string; sourceKey: string; reason: string; title: string; body: string; link: string; now: number },
): D1PreparedStatement[] {
  if (a.points <= 0) return [];
  return [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(a.userId, a.now),
    db
      .prepare(`INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
      .bind(newId("pl"), a.userId, a.points, a.eventType, a.sourceKey, a.reason, a.now),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, ?5, ?6, ?7)`)
      .bind(newId("ntf"), a.userId, a.title, a.body, a.link, a.sourceKey, a.now),
  ];
}
