import { AppError } from "../lib/http";
import { FAN_REDLINE, FAN_SUSPEND_DAYS } from "../../shared/fanwork";

const DAY = 86_400_000;

export interface SubmissionBan {
  violation_id: string;
  permanent: boolean;
  until: number | null;
}

/** 当前生效的禁止投稿（永久优先，其次结束最晚的一条） */
export async function activeSubmissionBan(db: D1Database, userId: string, now: number): Promise<SubmissionBan | null> {
  const r = await db
    .prepare(
      `SELECT id, penalty, ban_until FROM fan_violations
       WHERE user_id = ?1 AND status = 'active' AND (penalty = 'permanent' OR (penalty = 'suspend' AND ban_until > ?2))
       ORDER BY penalty = 'permanent' DESC, ban_until DESC LIMIT 1`,
    )
    .bind(userId, now)
    .first<{ id: string; penalty: string; ban_until: number | null }>();
  if (!r) return null;
  return { violation_id: r.id, permanent: r.penalty === "permanent", until: r.penalty === "permanent" ? null : r.ban_until };
}

export function banMessage(b: SubmissionBan): string {
  if (b.permanent) return "你的账号因违反二创投稿规范已被永久禁止投稿。如有异议，可在「我的投稿 › 违规记录」申诉一次。";
  const t = new Date(b.until!).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return `你的账号因违反二创投稿规范被禁止投稿，${t} 后恢复。如有异议，可在「我的投稿 › 违规记录」申诉一次。`;
}

/** 投稿入口统一检查：新建、送审、修改后重投 */
export async function requireNotBanned(db: D1Database, userId: string, now: number): Promise<void> {
  const b = await activeSubmissionBan(db, userId, now);
  if (b) throw new AppError("PERMISSION_DENIED", { reason: "submission_banned", permanent: b.permanent, until: b.until ? new Date(b.until).toISOString() : null, user_message: banMessage(b) });
}

/**
 * 第 23 条：红线直接永久禁止投稿；其余违规按此前仍有效（未被申诉撤销）的违规次数累进：
 * 第一次下架并警告，第二次起每次禁止投稿 3 天（从现在或尚未结束的禁投期之后起算）。
 */
export async function decidePenalty(db: D1Database, userId: string, category: string, now: number): Promise<{ redline: boolean; penalty: "warning" | "suspend" | "permanent"; ban_until: number | null; prior: number }> {
  const prior = await db.prepare(`SELECT COUNT(*) AS n FROM fan_violations WHERE user_id = ?1 AND status = 'active'`).bind(userId).first<{ n: number }>();
  const n = prior?.n ?? 0;
  if (FAN_REDLINE.has(category)) return { redline: true, penalty: "permanent", ban_until: null, prior: n };
  if (n === 0) return { redline: false, penalty: "warning", ban_until: null, prior: n };
  const cur = await activeSubmissionBan(db, userId, now);
  const from = cur && !cur.permanent && cur.until ? cur.until : now;
  return { redline: false, penalty: "suspend", ban_until: from + FAN_SUSPEND_DAYS * DAY, prior: n };
}
