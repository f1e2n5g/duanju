import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { drawPlan } from "../../src/worker/routes/quiz";
import { QUIZ_EVENT, QUIZ_EVENT_1 } from "../../src/shared/quiz-event";

// 0056 答题一番赏：服务器抽题与计时、全对发奖一次、每天 3 次、一番赏签箱与保底、贴图券
let owner: Client;
let m: Client;
let mid: string;

async function newMember(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `qz-${login}-000001` });
  const v = new Client();
  await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `测试${login}` });
  return v;
}
/** 读服务器存的这一局，算出当前题正确答案在第几个位置（测试专用） */
async function rightPos(attemptId: string, idx: number) {
  const a = (await db().prepare(`SELECT plan_json FROM quiz_attempts WHERE id = ?1`).bind(attemptId).first<{ plan_json: string }>())!;
  const p = (JSON.parse(a.plan_json) as { q: string; o: string[] }[])[idx]!;
  const ans = (await db().prepare(`SELECT answer_option_id FROM quiz_questions WHERE id = ?1`).bind(p.q).first<{ answer_option_id: string }>())!.answer_option_id;
  return p.o.indexOf(ans);
}
const balance = async (c: Client) => (await db().prepare(`SELECT balance FROM points_accounts pa JOIN users u ON u.id = pa.user_id WHERE u.login_name = ?1`).bind(c === m ? "quizfan" : "x").first<number>("balance")) ?? 0;

beforeAll(async () => {
  // 这组测试按第一届（文字题、公开）验证；第二届站主预览另测
  Object.assign(QUIZ_EVENT, QUIZ_EVENT_1);
  // 第二届才有的设定（四赏、不补箱、过关门槛、彩票、参加资格）不要带进第一届的测试
  for (const k of ["refill", "fallbackTier", "prizes", "passCorrect", "lottery", "requireVerifiedBefore"] as const) delete (QUIZ_EVENT as Partial<typeof QUIZ_EVENT>)[k];
  startClock();
  advance(8 * 24 * 3600_000 + 110 * 60_000); // → 北京时间 11/27 11:50（活动前 10 分钟）
  owner = await makeOwner("ownerqz");
  m = await newMember("quizfan");
  mid = (await db().prepare(`SELECT id FROM users WHERE login_name = 'quizfan'`).first<{ id: string }>())!.id;
});

describe("抽题", () => {
  it("每局 20 题不重复；同一排除组最多 1 题（10,000 次）", async () => {
    const rows = (await db().prepare(`SELECT id, excl_group, options_json FROM quiz_questions`).all<{ id: string; excl_group: string | null; options_json: string }>()).results;
    expect(rows.length).toBe(60);
    for (let i = 0; i < 10000; i++) {
      const p = drawPlan(rows, 20);
      expect(p.length).toBe(20);
      expect(new Set(p.map((x) => x.q)).size).toBe(20);
      const g = p.map((x) => rows.find((r) => r.id === x.q)!.excl_group).filter(Boolean);
      expect(new Set(g).size).toBe(g.length);
      if (i < 50) for (const x of p) expect(x.o.length).toBe(4);
    }
  });
});

describe("答题一番赏", () => {
  it("活动开始前不能开局", async () => {
    const st = (await m.get("/api/v1/quiz")).json.data;
    expect(st.event.phase).toBe("before");
    const r = await m.post("/api/v1/quiz/attempts", {});
    expect(r.status).toBe(409);
    expect(r.json.error.details.reason).toBe("event_before");
  });

  it("全对：+50 积分 + 5 张签纸；发给前端的题目不含答案；重复交卷不重复判", async () => {
    advance(20 * 60_000); // → 北京时间 11/27 12:10
    expect((await m.get("/api/v1/quiz")).json.data.event.phase).toBe("live");
    const s = await m.post("/api/v1/quiz/attempts", {});
    expect(s.status).toBe(201);
    const id = s.json.data.attempt_id as string;
    let q = s.json.data.question;
    expect(JSON.stringify(q)).not.toMatch(/answer|explanation|b\dq\d\d/);
    expect(q.options.length).toBe(4);
    const before = await balance(m);
    let res = null;
    for (let i = 0; i < 20; i++) {
      expect(q.idx).toBe(i);
      advance(3000);
      const r = await m.post(`/api/v1/quiz/attempts/${id}/answer`, { idx: i, pos: await rightPos(id, i) });
      expect(r.status).toBe(200);
      expect(r.json.data.correct).toBe(true);
      if (i === 0) {
        const again = await m.post(`/api/v1/quiz/attempts/${id}/answer`, { idx: 0, pos: (await rightPos(id, 0) + 1) % 4 });
        expect(again.json.data.replay).toBe(true);
        expect(again.json.data.correct).toBe(true);
      }
      q = r.json.data.next;
      res = r.json.data.result;
    }
    expect(res.passed).toBe(true);
    expect(res.rewarded).toBe(true);
    expect(res.points).toBe(50);
    expect(await balance(m)).toBe(before + 50);
    // 届次勋章：全对自动获得，出现在「我的」勋章
    const badges = (await m.get("/api/v1/me/ticket")).json.data;
    expect(JSON.stringify(badges)).toContain("答题赏·第一届全对");
    const st = (await m.get("/api/v1/quiz")).json.data;
    expect(st.me.tickets_unused).toBe(5);
    expect(st.me.passed).toBe(true);
    expect(st.me.attempts_left).toBe(2);
    // 后台统计（工作人员闲置太久会登出，所以在这里先看）
    expect((await owner.get("/api/v1/admin/quiz")).json.data.stats.passed).toBe(1);
    expect((await m.get("/api/v1/admin/quiz")).status).toBe(403);
  });

  it("超时算答错（服务器计时）；再次全对不再发奖；每天 3 次", async () => {
    const s = await m.post("/api/v1/quiz/attempts", {});
    const id = s.json.data.attempt_id as string;
    advance(32_000); // 倒数 2.4 秒 + 超过 20/25 秒 + 2 秒宽限
    const r = await m.post(`/api/v1/quiz/attempts/${id}/answer`, { idx: 0, pos: await rightPos(id, 0) });
    expect(r.json.data.timed_out).toBe(true);
    expect(r.json.data.correct).toBe(false);
    // 离开很久：剩下的题全部自动判超时，这一局结束
    advance(20 * 30_000);
    const cur = (await m.get("/api/v1/quiz/attempts/current")).json.data;
    expect(cur.attempt_id).toBeNull();
    const fin = await db().prepare(`SELECT status, correct FROM quiz_attempts WHERE id = ?1`).bind(id).first<{ status: string; correct: number }>();
    expect(fin).toEqual({ status: "finished", correct: 0 });
    // 第 3 局全对：只显示成绩，不发奖
    const s3 = await m.post("/api/v1/quiz/attempts", {});
    const id3 = s3.json.data.attempt_id as string;
    let res = null;
    for (let i = 0; i < 20; i++) {
      advance(2000);
      res = (await m.post(`/api/v1/quiz/attempts/${id3}/answer`, { idx: i, pos: await rightPos(id3, i) })).json.data.result;
    }
    expect(res.passed).toBe(true);
    expect(res.rewarded).toBe(false);
    expect(res.already_rewarded).toBe(true);
    expect(res.attempts_left).toBe(0);
    const no4 = await m.post("/api/v1/quiz/attempts", {});
    expect(no4.status).toBe(429);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM ichiban_tickets WHERE user_id = ?1`).bind(mid).first<number>("n"))).toBe(5);
  });

  it("一番赏：按顺序撕；扣签箱；前 4 张都是 C，第 5 张保底 B 以上；箱子撕完自动开新箱", async () => {
    await db().prepare(`UPDATE ichiban_boxes SET a_left = 0, b_left = 0, c_left = 4 WHERE box_no = 1`).run();
    const before = await balance(m);
    for (let i = 1; i <= 4; i++) {
      const r = await m.post("/api/v1/quiz/tickets/tear", {});
      expect(r.status).toBe(200);
      expect(r.json.data.ticket.seq).toBe(i);
      expect(r.json.data.ticket.tier).toBe("C");
      expect(r.json.data.ticket.grant_status).toBe("已到账");
    }
    expect(await balance(m)).toBe(before + 40);
    const fifth = await m.post("/api/v1/quiz/tickets/tear", {});
    expect(fifth.status).toBe(200);
    const t5 = fifth.json.data.ticket;
    expect(["A", "B"]).toContain(t5.tier);
    expect(t5.pity).toBe(true);
    expect(fifth.json.data.box.box_no).toBe(2);
    if (t5.tier === "B") expect(fifth.json.data.cards.length).toBe(5);
    const box2 = await db().prepare(`SELECT a_left + b_left + c_left AS n FROM ichiban_boxes WHERE box_no = 2`).first<number>("n");
    expect(box2).toBe(199);
    expect((await m.post("/api/v1/quiz/tickets/tear", {})).status).toBe(409);
    // 中奖墙：昵称打码
    const feed = (await new Client().get("/api/v1/quiz")).json.data.feed;
    expect(feed[0].name).toBe("测***n");
  });

  it("B 赏：送第二弹卡包 1 包，积分账目两清；A 赏贴图券能免积分兑换一套贴图且只能用一次", async () => {
    await db().prepare(`UPDATE ichiban_boxes SET a_left = 0, b_left = 1, c_left = 0 WHERE box_no = 2`).run();
    await db().prepare(`INSERT INTO ichiban_tickets (id, event_id, user_id, batch_id, seq, status, expires_at, created_at) VALUES ('ibt_testb00001', 'quiz-ichiban-2611', ?1, 'ib_testb', 1, 'unused', 1796562000000, 1)`).bind(mid).run();
    const before = await balance(m);
    const b = await m.post("/api/v1/quiz/tickets/tear", {});
    expect(b.json.data.ticket.tier).toBe("B");
    expect(b.json.data.cards.length).toBe(5);
    expect(await balance(m)).toBe(before);
    expect(b.json.data.box.box_no).toBe(3); // 第 2 箱撕完，自动开第 3 箱
    // A 赏
    await db().prepare(`INSERT INTO rewards (id, title, category, cost, status, pack_key, created_at, updated_at) VALUES ('rw_quiztest00001', '测试表情', 'wechat', 100, 'on_sale', 'k', 1, 1)`).run();
    await db().prepare(`INSERT INTO ichiban_tickets (id, event_id, user_id, batch_id, seq, status, expires_at, tier, voucher_status, torn_at, created_at) VALUES ('ibt_testa00001', 'quiz-ichiban-2611', ?1, 'ib_testa', 1, 'torn', 1796562000000, 'A', 'unused', 2, 2)`).bind(mid).run();
    const opts = (await m.get("/api/v1/quiz/vouchers/options")).json.data;
    expect(opts.some((o: { id: string }) => o.id === "rw_quiztest00001")).toBe(true);
    const bal = await balance(m);
    const v = await m.post("/api/v1/quiz/tickets/ibt_testa00001/voucher", { reward_id: "rw_quiztest00001" });
    expect(v.status).toBe(200);
    expect(await balance(m)).toBe(bal);
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM reward_redemptions WHERE user_id = ?1 AND reward_id = 'rw_quiztest00001'`).bind(mid).first<number>("n")).toBe(1);
    expect((await m.post("/api/v1/quiz/tickets/ibt_testa00001/voucher", { reward_id: "rw_quiztest00001" })).status).toBe(409);
    const mine = (await m.get("/api/v1/quiz")).json.data.me.tickets.find((t: { id: string }) => t.id === "ibt_testa00001");
    expect(mine.grant_status).toBe("已兑换");
  });

  it("答案在活动结束后才公开；结束后不能开局", async () => {
    expect((await m.get("/api/v1/quiz/answers")).status).toBe(409);
    advance(3 * 24 * 3600_000);
    expect((await m.get("/api/v1/quiz/answers")).json.data.length).toBe(60);
    const r = await m.post("/api/v1/quiz/attempts", {});
    expect(r.json.error.details.reason).toBe("event_ended");
  });
});
