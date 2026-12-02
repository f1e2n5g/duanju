import { memberLevels } from "../../shared/member-levels";
import type { SiteSettings } from "./settings";

export const overrideSql = "(SELECT level FROM member_level_overrides WHERE user_id = pi.owner_user_id)";
export function dailySubmissions(settings: SiteSettings, level: number) {
  const caps = [settings["limits.submission_per_day"], settings["limits.submission_lv2"], settings["limits.submission_lv3"], settings["limits.submission_lv4"], settings["limits.submission_lv5"], settings["limits.submission_lv6"]];
  return caps[Math.min(level, caps.length) - 1]!;
}
// All three queries join the author's public identity as pi.
export const growthSql = `(
  COALESCE((SELECT MAX(0, MIN(365, (unixepoch() * 1000 - u.created_at) / 86400000)) FROM users u WHERE u.id = pi.owner_user_id), 0)
  + 20 * (SELECT COUNT(*) FROM contents fw WHERE fw.author_identity_id = pi.id AND fw.kind = 'fan_work' AND fw.publication_status = 'published')
  + 10 * (SELECT COUNT(*) FROM contents post WHERE post.author_identity_id = pi.id AND post.kind = 'post' AND post.publication_status = 'published')
  + 2 * (SELECT COUNT(*) FROM comments reply
    JOIN contents thread ON thread.id = reply.content_id AND thread.kind = 'post' AND thread.publication_status = 'published'
    JOIN interaction_targets target ON target.comment_id = reply.id
    JOIN likes vote ON vote.target_id = target.id AND vote.user_id != reply.user_id
    WHERE reply.author_identity_id = pi.id AND reply.status = 'published')
)`;

export function memberGrowth(points: number, override?: number | null) {
  const level = override ?? Math.max(1, memberLevels.filter(rank => points >= rank.points).length);
  return { points, level, badge: memberLevels[level - 1]!.title };
}

export async function levelBonus(db: D1Database, identityId: string | null) {
  const row = await db.prepare(`SELECT ${growthSql} AS points, ${overrideSql} AS level FROM public_identities pi WHERE pi.id = ?1`).bind(identityId).first<{ points: number; level: number | null }>();
  return memberGrowth(row?.points ?? 0, row?.level).level - 1;
}
