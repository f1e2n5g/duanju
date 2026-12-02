import { loadSettings } from "./settings";
import { newId } from "../lib/ids";
import { DAY } from "../lib/time";

/**
 * 聊天室积分（站主 2026-11-29）：有效发言、被认可、晒卡沾欧气、贴图连击、黄金时段倍率。
 * 每一笔都记进 chat_point_events（算上限 / 防互刷 / 积分雨资格），积分流水 source_key 以 chatpt: 开头，撤回时据此扣回。
 */
export type ChatPointSettings = Awaited<ReturnType<typeof loadSettings>>["values"];
const BJ = 8 * 3600_000;
export const bjDay = (t: number) => Math.floor((t + BJ) / DAY);
const bjHour = (t: number) => new Date(t + BJ).getUTCHours();

/** 去掉表情、标点、数字、空白后剩下的字 */
export function meaningful(body: string) {
  return body.replace(/[\p{P}\p{S}\p{N}\p{Z}\s\p{Extended_Pictographic}‍️]/gu, "");
}

export function inGoldenHour(s: ChatPointSettings, now: number) {
  const a = s["chatpts.golden_start_hour"], b = s["chatpts.golden_end_hour"];
  if (a === b) return false;
  const h = bjHour(now);
  return a < b ? h >= a && h < b : h >= a || h < b;
}

async function sumToday(db: D1Database, uid: string, kind: string, day: number) {
  return (await db.prepare(`SELECT COALESCE(SUM(points), 0) AS n FROM chat_point_events WHERE user_id = ?1 AND kind = ?2 AND day = ?3 AND revoked_at IS NULL`).bind(uid, kind, day).first<number>("n")) ?? 0;
}

function grantStmts(db: D1Database, o: { uid: string; kind: string; points: number; convId: string | null; messageId: string | null; from?: string | null; source: string; reason: string; now: number }) {
  const ev = newId("cpe");
  const stmts = [
    db.prepare(`INSERT INTO chat_point_events (id, user_id, kind, conv_id, message_id, from_user, points, day, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
      .bind(ev, o.uid, o.kind, o.convId, o.messageId, o.from ?? null, o.points, bjDay(o.now), o.now),
  ];
  if (o.points > 0) {
    stmts.push(
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(o.uid, o.now),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
        .bind(newId("pl"), o.uid, o.points, o.source, o.reason, o.now),
    );
  }
  return stmts;
}

/** 发消息后：判断有效发言并计分。回传 { valid, points } */
export async function awardMessage(db: D1Database, s: ChatPointSettings, o: { uid: string; convId: string; messageId: string; kind: string; body: string; now: number }) {
  if (!s["chatpts.enabled"] || o.kind !== "text") return { valid: false, points: 0 };
  const core = meaningful(o.body);
  if (core.length < s["chatpts.min_chars"]) return { valid: false, points: 0 };
  // 去重：和自己最近 5 条文字重复（去掉符号后相同）不算
  const recent = (await db.prepare(`SELECT body FROM chat_messages WHERE sender_id = ?1 AND kind = 'text' AND id != ?2 ORDER BY created_at DESC LIMIT 5`).bind(o.uid, o.messageId).all<{ body: string }>()).results;
  if (recent.some((r) => meaningful(r.body) === core)) return { valid: false, points: 0 };
  const day = bjDay(o.now);
  let points = 0;
  const last = await db.prepare(`SELECT MAX(created_at) AS t FROM chat_point_events WHERE user_id = ?1 AND kind = 'msg'`).bind(o.uid).first<number>("t");
  if (s["chatpts.msg_reward"] > 0 && (!last || o.now - last >= s["chatpts.cooldown_seconds"] * 1000)) {
    const left = s["chatpts.msg_daily_max"] - (await sumToday(db, o.uid, "msg", day));
    const want = Math.round(s["chatpts.msg_reward"] * (inGoldenHour(s, o.now) ? s["chatpts.golden_multiplier_pct"] : 100) / 100);
    points = Math.max(0, Math.min(left, want));
  }
  const stmts = grantStmts(db, { uid: o.uid, kind: "valid", points: 0, convId: o.convId, messageId: o.messageId, source: "", reason: "", now: o.now });
  if (points > 0) stmts.push(...grantStmts(db, { uid: o.uid, kind: "msg", points, convId: o.convId, messageId: o.messageId, source: `chatpt:msg:${o.messageId}`, reason: inGoldenHour(s, o.now) ? "聊天室有效发言（黄金热聊时段）" : "聊天室有效发言", now: o.now }));
  await db.batch(stmts);
  return { valid: true, points };
}

/** 消息被别人表情回应 / 引用回复：作者得分（同一人每条消息只算一次，同一对账号每天有上限） */
export async function awardRecognition(db: D1Database, s: ChatPointSettings, o: { authorUid: string | null; fromUid: string; convId: string; messageId: string; now: number }) {
  if (!s["chatpts.enabled"] || !o.authorUid || o.authorUid === o.fromUid || s["chatpts.recognized_reward"] <= 0) return 0;
  const day = bjDay(o.now);
  const dup = await db.prepare(`SELECT 1 FROM chat_point_events WHERE kind = 'recognized' AND message_id = ?1 AND from_user = ?2`).bind(o.messageId, o.fromUid).first();
  if (dup) return 0;
  const pair = (await db.prepare(`SELECT COUNT(*) AS n FROM chat_point_events WHERE user_id = ?1 AND from_user = ?2 AND kind IN ('recognized','showcase') AND day = ?3`).bind(o.authorUid, o.fromUid, day).first<number>("n")) ?? 0;
  if (pair >= s["chatpts.pair_daily_max"]) return 0;
  const points = Math.max(0, Math.min(s["chatpts.recognized_reward"], s["chatpts.recognized_daily_max"] - (await sumToday(db, o.authorUid, "recognized", day))));
  if (!points) return 0;
  try {
    await db.batch(grantStmts(db, { uid: o.authorUid, kind: "recognized", points, convId: o.convId, messageId: o.messageId, from: o.fromUid, source: `chatpt:rx:${o.messageId}:${o.fromUid}`, reason: "聊天消息被其他会员认可", now: o.now }));
  } catch { return 0; } // 并发重复
  return points;
}

/** 晒卡沾欧气：点的人和晒卡的人各得分。回传点的人拿到几分；重复点回 null */
export async function awardCheer(db: D1Database, s: ChatPointSettings, o: { sharerUid: string; fromUid: string; convId: string; messageId: string; now: number }) {
  const dup = await db.prepare(`SELECT 1 FROM chat_point_events WHERE kind = 'cheer' AND message_id = ?1 AND user_id = ?2`).bind(o.messageId, o.fromUid).first();
  if (dup) return null;
  const day = bjDay(o.now);
  const on = s["chatpts.enabled"];
  const mine = on ? Math.max(0, Math.min(s["chatpts.cheer_reward"], s["chatpts.cheer_daily_max"] - (await sumToday(db, o.fromUid, "cheer", day)))) : 0;
  const stmts = grantStmts(db, { uid: o.fromUid, kind: "cheer", points: mine, convId: o.convId, messageId: o.messageId, source: `chatpt:cheer:${o.messageId}:${o.fromUid}`, reason: "聊天室晒卡沾欧气", now: o.now });
  if (on) {
    const got = (await db.prepare(`SELECT COALESCE(SUM(points), 0) AS n FROM chat_point_events WHERE kind = 'showcase' AND message_id = ?1 AND revoked_at IS NULL`).bind(o.messageId).first<number>("n")) ?? 0;
    const pair = (await db.prepare(`SELECT COUNT(*) AS n FROM chat_point_events WHERE user_id = ?1 AND from_user = ?2 AND kind IN ('recognized','showcase') AND day = ?3`).bind(o.sharerUid, o.fromUid, day).first<number>("n")) ?? 0;
    if (got < s["chatpts.showcase_max"] && pair < s["chatpts.pair_daily_max"]) {
      stmts.push(...grantStmts(db, { uid: o.sharerUid, kind: "showcase", points: 1, convId: o.convId, messageId: o.messageId, from: o.fromUid, source: `chatpt:show:${o.messageId}:${o.fromUid}`, reason: "晒卡收到沾欧气", now: o.now }));
    }
  }
  try { await db.batch(stmts); } catch { return null; }
  return mine;
}

/** 消息被撤回 / 删除：扣回这条消息产生的所有聊天积分 */
export async function revokeMessagePoints(db: D1Database, messageId: string, now: number) {
  const evs = (await db.prepare(`SELECT id, user_id, points FROM chat_point_events WHERE message_id = ?1 AND revoked_at IS NULL AND points > 0 AND kind IN ('msg','recognized','showcase')`).bind(messageId).all<{ id: string; user_id: string; points: number }>()).results;
  if (!evs.length) return 0;
  const stmts: D1PreparedStatement[] = [];
  for (const e of evs) {
    stmts.push(
      db.prepare(`UPDATE chat_point_events SET revoked_at = ?2 WHERE id = ?1`).bind(e.id, now),
      db.prepare(`INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'reversal', ?4, '聊天消息已撤回，扣回积分', ?5)`)
        .bind(newId("pl"), e.user_id, -e.points, `chatpt:rev:${e.id}`, now),
    );
  }
  await db.batch(stmts);
  return evs.reduce((a, e) => a + e.points, 0);
}

/** 贴图连击：30 秒内 5 位不同会员连发同一套贴图。回传参与者 uid（没触发回空） */
export async function detectCombo(db: D1Database, s: ChatPointSettings, o: { convId: string; title: string; now: number }) {
  if (!s["chatpts.enabled"] || !o.title) return null;
  const rows = (await db.prepare(`SELECT DISTINCT sender_id FROM chat_messages WHERE conv_id = ?1 AND kind = 'sticker' AND recalled_at IS NULL AND created_at >= ?2
      AND json_extract(meta_json, '$.sticker.title') = ?3 AND sender_id IS NOT NULL`).bind(o.convId, o.now - 30_000, o.title).all<{ sender_id: string }>()).results;
  if (rows.length < 5) return null;
  // 同一个群 2 分钟内只触发一次
  const recent = await db.prepare(`SELECT 1 FROM chat_point_events WHERE conv_id = ?1 AND kind = 'combo' AND created_at >= ?2 LIMIT 1`).bind(o.convId, o.now - 120_000).first();
  if (recent) return null;
  return rows.map((r) => r.sender_id);
}

export async function awardCombo(db: D1Database, s: ChatPointSettings, o: { uids: string[]; convId: string; messageId: string; now: number }) {
  const day = bjDay(o.now);
  const stmts: D1PreparedStatement[] = [];
  for (const uid of o.uids) {
    const n = (await db.prepare(`SELECT COUNT(*) AS n FROM chat_point_events WHERE user_id = ?1 AND kind = 'combo' AND day = ?2`).bind(uid, day).first<number>("n")) ?? 0;
    const pts = n < s["chatpts.combo_daily_max"] ? s["chatpts.combo_reward"] : 0;
    stmts.push(...grantStmts(db, { uid, kind: "combo", points: pts, convId: o.convId, messageId: o.messageId, source: `chatpt:combo:${o.messageId}:${uid}`, reason: "聊天室贴图连击", now: o.now }));
  }
  if (stmts.length) await db.batch(stmts);
}

/** 官方群热度：本小时（上一场积分雨之后）累计有效发言数 */
export async function heatOf(db: D1Database, convId: string, now: number) {
  const lastRain = (await db.prepare(`SELECT MAX(created_at) AS t FROM chat_redpackets WHERE conv_id = ?1 AND rain = 1`).bind(convId).first<number>("t")) ?? 0;
  const since = Math.max(now - 3600_000, lastRain);
  return (await db.prepare(`SELECT COUNT(*) AS n FROM chat_point_events WHERE conv_id = ?1 AND kind = 'valid' AND created_at > ?2`).bind(convId, since).first<number>("n")) ?? 0;
}

export async function rainsToday(db: D1Database, convId: string, now: number) {
  const start = bjDay(now) * DAY - BJ;
  return (await db.prepare(`SELECT COUNT(*) AS n FROM chat_redpackets WHERE conv_id = ?1 AND rain = 1 AND created_at >= ?2`).bind(convId, start).first<number>("n")) ?? 0;
}

/** 积分雨资格：红包下来前 15 分钟内（到现在）在这个群有有效发言 */
export async function rainEligible(db: D1Database, uid: string, convId: string, rainAt: number) {
  return !!(await db.prepare(`SELECT 1 FROM chat_point_events WHERE user_id = ?1 AND conv_id = ?2 AND kind = 'valid' AND created_at >= ?3 LIMIT 1`).bind(uid, convId, rainAt - 15 * 60_000).first());
}
