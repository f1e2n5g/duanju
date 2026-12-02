import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { QUIZ_EVENT, lotteryPayouts } from "../../src/shared/quiz-event";
import { sha256hex } from "../../src/worker/routes/quiz";

// 第二届规则（站主 2026-11-30）：25 题；答对 20 题得一番赏、25 题全对得彩票（各限一次）；
// 签箱 A6/B24/C60/D110 抽完发 D 赏；活动前注册且邮箱已验证才能参加；周日 21:00 公开开奖
let owner: Client;
const members: Client[] = [];
let unverified: Client;

async function newMember(login: string, verified = true) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `qv2-${login}-000001` });
  const v = new Client();
  await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `测试${login}` });
  if (verified) await db().prepare(`UPDATE users SET email = ?2, email_verified_at = 1 WHERE login_name = ?1`).bind(login, `${login}@example.com`).run();
  return v;
}
const uid = async (login: string) => (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<string>("id"))!;
async function rightPos(attemptId: string, idx: number) {
  const a = (await db().prepare(`SELECT plan_json FROM quiz_attempts WHERE id = ?1`).bind(attemptId).first<{ plan_json: string }>())!;
  const p = (JSON.parse(a.plan_json) as { q: string; o: string[] }[])[idx]!;
  return p.o.indexOf("A");
}
/** 打一局：答对 n 题，其余答错 */
async function play(c: Client, n: number) {
  const prep = await c.get("/api/v1/quiz/prepare");
  expect(prep.status).toBe(200);
  const { payload, signature, images } = prep.json.data;
  expect(images.length).toBe(QUIZ_EVENT.questionCount * 8);
  const s = await c.post("/api/v1/quiz/attempts", { payload, signature });
  expect(s.status, JSON.stringify(s.json)).toBe(201);
  const id = s.json.data.attempt_id as string;
  const row = await db().prepare("SELECT plan_json FROM quiz_attempts WHERE id = ?1").bind(id).first<{ plan_json: string }>();
  expect(JSON.parse(row!.plan_json)).toEqual(JSON.parse(payload)[5]);
  let res = null;
  for (let i = 0; i < QUIZ_EVENT.questionCount; i++) {
    advance(2000);
    const right = await rightPos(id, i);
    const r = await c.post(`/api/v1/quiz/attempts/${id}/answer`, { idx: i, pos: i < n ? right : (right + 1) % 4 });
    expect(r.status).toBe(200);
    res = r.json.data.result;
  }
  return res;
}

beforeAll(async () => {
  QUIZ_EVENT.ownerOnly = false;
  startClock(); // 11/19
  advance(15 * 24 * 3600_000 + 130 * 60_000); // → 北京时间 12/4 12:10
  owner = await makeOwner("ownerv2");
  for (let i = 0; i < 6; i++) members.push(await newMember(`v2fan${i}`));
  unverified = await newMember("v2noemail", false);
  // 这几位是活动前注册的老会员
  await db().prepare(`UPDATE users SET created_at = ?1 WHERE login_name LIKE 'v2fan%' OR login_name = 'v2noemail'`).bind(Date.parse("2026-12-01T00:00:00+08:00")).run();
  const opts = ["A", "B", "C", "D"].map((L) => ({ id: L, text: `选项${L}` }));
  for (let n = 1; n <= 40; n++) {
    await db().prepare(`INSERT INTO quiz_questions (id, event_id, batch, no, kind, time_limit_sec, scope_label, stem, options_json, answer_option_id, explanation, excl_group) VALUES (?1, ?2, 1, ?3, 'single', 20, '第1集', '题目', ?4, 'A', '', NULL)`)
      .bind(`v2q${n}`, QUIZ_EVENT.id, n, JSON.stringify(opts)).run();
  }
});

describe("第二届：资格、过关、彩票", () => {
  it("开奖前就公布种子指纹；资格不符的账号不能开局，活动开始后注册的也不行", async () => {
    const st = (await members[0]!.get("/api/v1/quiz")).json.data;
    expect(st.event.phase).toBe("live");
    expect(st.event.pass_correct).toBe(20);
    expect(st.tiers).toEqual(["A", "B", "C", "D"]);
    expect(st.lottery.seed_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(st.lottery.seed).toBeNull();
    expect(st.lottery.pot).toBe(300);
    const r = await unverified.post("/api/v1/quiz/attempts", {});
    expect(r.status).toBe(403);
    const late = await newMember("v2late");
    expect((await late.post("/api/v1/quiz/attempts", {})).status).toBe(403);
  });

  it("答对 19 题什么都没有；20 题得一番赏 1 张；之后满分只得彩票；再满分什么都没有", async () => {
    const c = members[0]!;
    let r = await play(c, 19);
    expect(r.passed).toBe(false);
    expect(r.rewarded).toBe(false);
    r = await play(c, 20);
    expect(r.passed).toBe(true);
    expect(r.rewarded).toBe(true);
    expect(r.tickets).toBe(1);
    expect(r.lottery.serial).toBeNull();
    r = await play(c, 25);
    expect(r.rewarded).toBe(false);
    expect(r.lottery).toEqual({ serial: 1, new: true });
    advance(24 * 3600_000); // 隔天
    r = await play(c, 25);
    expect(r.rewarded).toBe(false);
    expect(r.lottery).toEqual({ serial: 1, new: false });
    const n = await db().prepare(`SELECT (SELECT COUNT(*) FROM ichiban_tickets WHERE user_id = ?1) t, (SELECT COUNT(*) FROM quiz_lottery_tickets WHERE user_id = ?1) l, (SELECT COUNT(*) FROM achievement_grants WHERE user_id = ?1 AND badge_id = ?2) b`)
      .bind(await uid("v2fan0"), QUIZ_EVENT.badgeId).first<{ t: number; l: number; b: number }>();
    expect(n).toEqual({ t: 1, l: 1, b: n!.b });
  });

  it("第一局就满分：一番赏和彩票同时拿到", async () => {
    const r = await play(members[1]!, 25);
    expect(r.rewarded).toBe(true);
    expect(r.lottery).toEqual({ serial: 2, new: true });
  });

  it("签箱抽完发 D 赏（不扣箱）；卡包任选券只能选指定的弹、只能用一次", async () => {
    const c = members[1]!;
    // 把签箱只留 1 张 B 赏，确认先抽到 B，下一张（另一位）抽到保底 D
    await db().prepare(`UPDATE ichiban_boxes SET a_left = 0, b_left = 1, c_left = 0, d_left = 0 WHERE event_id = ?1`).bind(QUIZ_EVENT.id).run();
    const t1 = await c.post("/api/v1/quiz/tickets/tear", {});
    expect(t1.status, JSON.stringify(t1.json)).toBe(200);
    expect(t1.json.data.ticket.tier).toBe("B");
    expect(t1.json.data.ticket.action).toBe("pack_choice");
    const tid = t1.json.data.ticket.id as string;
    expect((await c.post(`/api/v1/quiz/tickets/${tid}/pack`, { series: "s3" })).status).toBe(422);
    const pk = await c.post(`/api/v1/quiz/tickets/${tid}/pack`, { series: "s1" });
    expect(pk.status, JSON.stringify(pk.json)).toBe(200);
    expect(pk.json.data.cards.length).toBeGreaterThan(0);
    expect((await c.post(`/api/v1/quiz/tickets/${tid}/pack`, { series: "s2" })).status).toBe(409);

    const before = (await db().prepare(`SELECT COALESCE(balance, 0) AS b FROM points_accounts WHERE user_id = ?1`).bind(await uid("v2fan0")).first<number>("b")) ?? 0;
    const t2 = await members[0]!.post("/api/v1/quiz/tickets/tear", {});
    expect(t2.json.data.ticket.tier).toBe("D");
    expect(t2.json.data.ticket.box_no).toBeNull();
    const after = (await db().prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(await uid("v2fan0")).first<number>("balance"))!;
    expect(after - before).toBe(25);
  });

  it("截止后不能开局；21:00 开奖：奖池按张数累进、一人一个名次、可用公开的种子验证", async () => {
    for (const c of members.slice(2)) await play(c, 25);
    // → 12/6 20:31 截止后
    advance(Date.parse("2026-12-06T20:31:00+08:00") - Date.now());
    expect((await members[0]!.post("/api/v1/quiz/attempts", {})).status).toBe(409);
    expect((await members[0]!.get("/api/v1/quiz/lottery")).json.data.drawn).toBe(false);
    advance(Date.parse("2026-12-06T21:01:00+08:00") - Date.now());
    const lot = (await members[0]!.get("/api/v1/quiz/lottery")).json.data;
    expect(lot.drawn).toBe(true);
    expect(lot.tickets).toBe(6);
    const pay = lotteryPayouts(QUIZ_EVENT.lottery!, 6);
    expect(lot.pot).toBe(300 + 5 * 6);
    expect(lot.wins.map((w: { points: number }) => w.points)).toEqual(pay.ranks);
    expect(pay.ranks.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(lot.pot);
    expect(new Set(lot.wins.map((w: { serial: number }) => w.serial)).size).toBe(lot.wins.length);
    // 验证：种子指纹一致；名次 = SHA-256(种子:序号) 由小到大
    expect(await sha256hex(lot.seed)).toBe(lot.seed_hash);
    const keys = await Promise.all([1, 2, 3, 4, 5, 6].map(async (s) => ({ s, k: await sha256hex(`${lot.seed}:${s}`) })));
    expect(lot.order).toEqual(keys.sort((a, b) => (a.k < b.k ? -1 : 1)).map((x) => x.s));
    // 重复呼叫不会再开一次、不会重复发分
    await members[1]!.get("/api/v1/quiz");
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM points_ledger WHERE source_key LIKE 'quiz-lottery:%'`).first<number>("n"))).toBe(pay.winners);
  });
});
