import { AppError, guardChanged } from "../lib/http";

export type InviteKind = "code" | "link";

export function inviteLink(origin: string, token: string): string {
  return `${origin}/register?invite=${encodeURIComponent(token)}`;
}

/**
 * 邀请码：大小写、全角/半角、空格与分隔符（- – — －、. 等）都不敏感，
 * 去掉分隔后是 12 位就还原成后台生成的 XXXX-XXXX-XXXX 格式；邀请链接令牌原样比对
 */
export function normalizeInvite(kind: InviteKind, raw: string): string {
  if (kind !== "code") return raw.trim();
  const s = raw.normalize("NFKC").toUpperCase().replace(/[^0-9A-Z]+/g, "");
  return s.length === 12 ? `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}` : s;
}

export interface InviteRow {
  id: string;
  kind: InviteKind;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  revoked_at: number | null;
}

export async function findInvite(db: D1Database, kind: InviteKind, raw: string): Promise<InviteRow | null> {
  const code = normalizeInvite(kind, raw);
  if (code.length < 8 || code.length > 64) return null;
  return db
    .prepare(`SELECT id, kind, max_uses, used_count, expires_at, revoked_at FROM registration_invites WHERE code = ?1 AND kind = ?2`)
    .bind(code, kind)
    .first<InviteRow>();
}

/** 不可用时抛出带具体原因的错误（只说明“无效 / 用完 / 过期”，不泄露其他信息） */
export function assertInviteUsable(inv: InviteRow | null, kind: InviteKind, now: number): InviteRow {
  const what = kind === "code" ? "邀请码" : "邀请链接";
  if (!inv || inv.revoked_at) throw new AppError("INVITATION_INVALID", { reason: "invalid", user_message: `${what}无效，请向邀请人确认` });
  if (inv.expires_at != null && inv.expires_at <= now) throw new AppError("INVITATION_INVALID", { reason: "expired", user_message: `${what}已过期` });
  if (inv.used_count >= inv.max_uses) throw new AppError("INVITATION_INVALID", { reason: "used_up", user_message: `${what}的使用次数已用完` });
  return inv;
}

/**
 * 原子占用一次名额：条件更新 + 守卫，并发注册时不会超过上限（名额用完则整个注册批次回滚）。
 * 使用记录需在用户行写入之后执行，见 inviteUseStmt。
 */
export function consumeInviteStmts(db: D1Database, inviteId: string, now: number): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE registration_invites SET used_count = used_count + 1
         WHERE id = ?1 AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > ?2)`,
      )
      .bind(inviteId, now),
    guardChanged(db, "INVITATION_INVALID"),
  ];
}

export function inviteUseStmt(db: D1Database, inviteId: string, userId: string, now: number): D1PreparedStatement {
  return db.prepare(`INSERT INTO registration_invite_uses (invite_id, user_id, used_at) VALUES (?1, ?2, ?3)`).bind(inviteId, userId, now);
}
