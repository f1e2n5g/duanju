import type { Env } from "../env";
import { businessDate, DAY, nowMs } from "../lib/time";
import { loadSettings } from "./settings";
import { grantActivityPoints } from "./engagement";

/**
 * 会员邀请好友（站主 2026-11-26 核准）：
 * - 每位会员一个个人邀请码（WK + 8 位），可分享链接 /register?invite=WK…；
 *   「邀请码」「邀请链接」注册方式下可直接当注册邀请码用（每人每月可让好友注册的人数有上限）。
 * - 好友完成邮箱验证后结算：邀请人 + 被邀请人各得积分；每人每月奖励人数有上限；
 *   与邀请人近 30 天登录过的网络（IP）相同的注册不奖励。
 */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const MEMBER_CODE = /^WK[A-Z0-9]{8}$/;

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = "WK";
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

/** 北京时间本月 1 日 0 点（UTC 毫秒） */
export function monthStartOf(ms: number): number {
  const [y, m] = businessDate(ms).split("-").map(Number) as [number, number];
  return Date.UTC(y, m - 1, 1) - 8 * 3600_000;
}

export async function getOrCreateMemberCode(db: D1Database, userId: string): Promise<string> {
  const cur = await db.prepare(`SELECT code FROM member_invite_codes WHERE user_id = ?1`).bind(userId).first<{ code: string }>();
  if (cur) return cur.code;
  for (let i = 0; i < 5; i++) {
    const code = randomCode();
    const r = await db.prepare(`INSERT OR IGNORE INTO member_invite_codes (user_id, code, created_at) VALUES (?1, ?2, ?3)`).bind(userId, code, nowMs()).run();
    if (r.meta.changes === 1) return code;
    const again = await db.prepare(`SELECT code FROM member_invite_codes WHERE user_id = ?1`).bind(userId).first<{ code: string }>();
    if (again) return again.code;
  }
  throw new Error("invite_code_generation_failed");
}

export interface MemberInvite { inviterUserId: string; code: string }

/**
 * 查找会员邀请码。forRegistration = true 时还检查后台开关与“本月可让几位好友注册”的上限；
 * 不可用时返回带原因的结果（调用方决定是否报错）。
 */
export async function findMemberInvite(db: D1Database, raw: string, forRegistration: boolean): Promise<{ ok: true; invite: MemberInvite } | { ok: false; reason: "not_member_code" | "disabled" | "inactive" | "monthly_limit" }> {
  const code = raw.toUpperCase().replace(/[\s-]+/g, "");
  if (!MEMBER_CODE.test(code)) return { ok: false, reason: "not_member_code" };
  const row = await db
    .prepare(`SELECT mic.user_id, u.status FROM member_invite_codes mic JOIN users u ON u.id = mic.user_id WHERE mic.code = ?1`)
    .bind(code)
    .first<{ user_id: string; status: string }>();
  if (!row) return { ok: false, reason: "not_member_code" };
  if (row.status !== "active") return { ok: false, reason: "inactive" };
  if (forRegistration) {
    const { values: s } = await loadSettings(db);
    if (!s["invite.member_codes_enabled"]) return { ok: false, reason: "disabled" };
    const n = await db
      .prepare(`SELECT COUNT(*) AS n FROM member_referrals WHERE inviter_user_id = ?1 AND created_at >= ?2`)
      .bind(row.user_id, monthStartOf(nowMs()))
      .first<{ n: number }>();
    if ((n?.n ?? 0) >= s["invite.member_registration_monthly_max"]) return { ok: false, reason: "monthly_limit" };
  }
  return { ok: true, invite: { inviterUserId: row.user_id, code } };
}

export function referralInsertStmt(db: D1Database, inviteeUserId: string, inv: MemberInvite, ip: string | null, now: number) {
  return db
    .prepare(`INSERT OR IGNORE INTO member_referrals (invitee_user_id, inviter_user_id, code, register_ip, created_at) SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?1 != ?2`)
    .bind(inviteeUserId, inv.inviterUserId, inv.code, ip, now);
}

/** 被邀请人邮箱验证完成后调用（注册时已验证、或之后绑定邮箱）；可重复调用 */
export async function settleReferral(env: Env, inviteeUserId: string): Promise<void> {
  const db = env.DB;
  const ref = await db
    .prepare(
      `SELECT r.inviter_user_id, r.register_ip, r.status, ie.status AS invitee_status, ie.email_verified_at, ie.email, ir.status AS inviter_status, ir.email AS inviter_email, ir.email_verified_at AS inviter_verified_at,
              (SELECT display_name FROM public_identities WHERE owner_user_id = r.invitee_user_id AND kind = 'personal' LIMIT 1) AS invitee_name
       FROM member_referrals r JOIN users ie ON ie.id = r.invitee_user_id JOIN users ir ON ir.id = r.inviter_user_id
       WHERE r.invitee_user_id = ?1`,
    )
    .bind(inviteeUserId)
    .first<{ inviter_user_id: string; register_ip: string | null; status: string; invitee_status: string; email_verified_at: number | null; email: string | null; inviter_status: string; inviter_email: string | null; inviter_verified_at: number | null; invitee_name: string | null }>();
  if (!ref || ref.status !== "pending" || !ref.email || !ref.email_verified_at) return;
  // 邀请人自己也要绑定并验证邮箱才发奖励；没绑定前保持「待结算」，邀请人绑定后自动补发（settleInviterPending）
  if (!ref.inviter_email || !ref.inviter_verified_at) return;
  const now = nowMs();
  const settle = (status: string) =>
    db.prepare(`UPDATE member_referrals SET status = ?2, settled_at = ?3 WHERE invitee_user_id = ?1 AND status = 'pending'`).bind(inviteeUserId, status, now).run();
  if (ref.invitee_status !== "active" || ref.inviter_status !== "active") return void (await settle("inactive"));
  if (ref.register_ip) {
    const same = await db
      .prepare(`SELECT 1 FROM login_events WHERE user_id = ?1 AND ip = ?2 AND created_at >= ?3 LIMIT 1`)
      .bind(ref.inviter_user_id, ref.register_ip, now - 30 * DAY)
      .first();
    if (same) return void (await settle("same_ip"));
  }
  const { values: s } = await loadSettings(db);
  const rewarded = await db
    .prepare(`SELECT COUNT(*) AS n FROM member_referrals WHERE inviter_user_id = ?1 AND status = 'rewarded' AND settled_at >= ?2`)
    .bind(ref.inviter_user_id, monthStartOf(now))
    .first<{ n: number }>();
  if ((rewarded?.n ?? 0) >= s["points.invite_monthly_max"]) return void (await settle("capped"));
  // 先占住结算状态，防止并发重复发放（来源键唯一也会兜底）
  const claim = await db
    .prepare(`UPDATE member_referrals SET status = 'rewarded', settled_at = ?2 WHERE invitee_user_id = ?1 AND status = 'pending'`)
    .bind(inviteeUserId, now)
    .run();
  if (claim.meta.changes !== 1) return;
  const name = ref.invitee_name ?? "好友";
  const always = { sql: `1 = 1 OR ?2 IS NULL`, params: [inviteeUserId] };
  await grantActivityPoints(env, {
    userId: ref.inviter_user_id,
    points: s["points.invite_inviter_reward"],
    sourceKey: `invite:inviter:${inviteeUserId}`,
    reason: `邀请好友「${name}」`,
    cap: always,
    notify: { title: `邀请奖励 +${s["points.invite_inviter_reward"]} 积分`, body: `你邀请的「${name}」完成了邮箱验证`, link: "/me/invite" },
  });
  await grantActivityPoints(env, {
    userId: inviteeUserId,
    points: s["points.invite_invitee_reward"],
    sourceKey: `invite:invitee:${inviteeUserId}`,
    reason: "受邀注册并完成邮箱验证",
    cap: always,
    notify: { title: `新人奖励 +${s["points.invite_invitee_reward"]} 积分`, body: "感谢接受好友邀请加入", link: "/rewards" },
  });
}

/** 邀请人自己完成邮箱验证后调用：把之前因邀请人未绑定邮箱而卡住的邀请逐一结算 */
export async function settleInviterPending(env: Env, inviterUserId: string): Promise<void> {
  const rows = (await env.DB.prepare(`SELECT invitee_user_id FROM member_referrals WHERE inviter_user_id = ?1 AND status = 'pending' LIMIT 200`).bind(inviterUserId).all<{ invitee_user_id: string }>()).results;
  for (const r of rows) await settleReferral(env, r.invitee_user_id);
}

/** 我的邀请：邀请码、本月进度、最近记录 */
export async function inviteSummary(env: Env, userId: string, origin: string) {
  const db = env.DB;
  const { values: s } = await loadSettings(db);
  const code = await getOrCreateMemberCode(db, userId);
  const month = monthStartOf(nowMs());
  const me = await db.prepare(`SELECT email, email_verified_at FROM users WHERE id = ?1`).bind(userId).first<{ email: string | null; email_verified_at: number | null }>();
  const [rows, monthRows] = await Promise.all([
    db
      .prepare(
        `SELECT r.status, r.created_at, r.settled_at, (SELECT email_verified_at IS NOT NULL AND email IS NOT NULL FROM users WHERE id = r.invitee_user_id) AS invitee_verified, (SELECT display_name FROM public_identities WHERE owner_user_id = r.invitee_user_id AND kind = 'personal' LIMIT 1) AS name
         FROM member_referrals r WHERE r.inviter_user_id = ?1 ORDER BY r.created_at DESC LIMIT 50`,
      )
      .bind(userId)
      .all<{ status: string; created_at: number; settled_at: number | null; name: string | null; invitee_verified: number | null }>(),
    db
      .prepare(`SELECT COUNT(*) AS registered, SUM(CASE WHEN status = 'rewarded' AND settled_at >= ?2 THEN 1 ELSE 0 END) AS rewarded FROM member_referrals WHERE inviter_user_id = ?1 AND created_at >= ?2`)
      .bind(userId, month)
      .first<{ registered: number; rewarded: number | null }>(),
  ]);
  return {
    enabled: s["invite.member_codes_enabled"],
    my_email_verified: !!me?.email && !!me?.email_verified_at,
    code,
    link: `${origin}/register?invite=${code}`,
    inviter_reward: s["points.invite_inviter_reward"],
    invitee_reward: s["points.invite_invitee_reward"],
    monthly_reward_max: s["points.invite_monthly_max"],
    monthly_register_max: s["invite.member_registration_monthly_max"],
    month_registered: monthRows?.registered ?? 0,
    month_rewarded: monthRows?.rewarded ?? 0,
    items: rows.results.map((r) => ({
      name: r.name ?? "会员",
      // pending 再细分：好友还没验证邮箱 / 好友已验证、等你绑定邮箱
      status: r.status === "pending" ? (r.invitee_verified ? "waiting_inviter_email" : "waiting_invitee_email") : r.status,
      created_at: new Date(r.created_at).toISOString(),
      settled_at: r.settled_at ? new Date(r.settled_at).toISOString() : null,
    })),
  };
}
