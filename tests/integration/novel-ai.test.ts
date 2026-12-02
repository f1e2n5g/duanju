import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { awardNovelActivity } from "../../src/worker/services/novel-points";
import { settleReferral, settleInviterPending } from "../../src/worker/services/member-invites";
import SYSTEM_TEMPLATE from "../../src/worker/prompts/novel-continue-system.txt?raw";

// 0050：小说积分任务、会员邀请好友、小说 AI 续写
let owner: Client;
let alice: Client;
let bob: Client;
let aliceId: string;
let bobId: string;
let novelId: string;
const E = env as unknown as Parameters<typeof awardNovelActivity>[0];

async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `nai-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  expect(r.status).toBe(201);
  return c;
}
const uid = async (login: string) => (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>())!.id;
const balance = async (id: string) => (await db().prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(id).first<{ balance: number }>())?.balance ?? 0;
const verifyEmail = (id: string, email: string) => db().prepare(`UPDATE users SET email = ?2, email_verified_at = ?3 WHERE id = ?1`).bind(id, email, Date.now()).run();

/** 模拟 DeepSeek 流式应答 */
function mockDeepSeek(reply: { text?: string; status?: number; finish?: string }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://api.deepseek.com/")) throw new Error(`unexpected fetch ${url}`);
    if (reply.status && reply.status !== 200) return new Response(JSON.stringify({ error: { message: "x" } }), { status: reply.status });
    const t = reply.text ?? "";
    const parts = [t.slice(0, Math.ceil(t.length / 2)), t.slice(Math.ceil(t.length / 2))].filter(Boolean);
    const lines = [
      ...parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p }, finish_reason: null }], usage: null })}\n\n`),
      `data: ${JSON.stringify({ choices: [{ delta: { content: "" }, finish_reason: reply.finish ?? "stop" }], usage: { prompt_tokens: 4000, completion_tokens: 1000, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 3000 } })}\n\n`,
      "data: [DONE]\n\n",
    ];
    return new Response(new ReadableStream({ start(ctrl) { for (const l of lines) ctrl.enqueue(new TextEncoder().encode(l)); ctrl.close(); } }), { headers: { "Content-Type": "text/event-stream" } });
  });
}

function sseEvents(text: string) {
  return text.split("\n\n").filter(Boolean).map((b) => {
    const ev = /event: (\w+)/.exec(b)?.[1];
    const data = /data: (.*)/.exec(b)?.[1];
    return { ev, data: data ? JSON.parse(data) : null };
  });
}

beforeAll(async () => {
  startClock();
  // 小说积分只奖励上线后的新内容：把虚拟时钟推到上线时间之后
  advance(Date.UTC(2026, 10, 27, 2, 0, 0) - Date.now());
  owner = await makeOwner("owner_nai");
  await db().prepare(`UPDATE site_settings SET value_json = '"post_moderation"' WHERE key IN ('community.comment_review_mode','novels.review_mode')`).run();
  alice = await member("alice_nai");
  bob = await member("bob_nai");
  aliceId = await uid("alice_nai");
  bobId = await uid("bob_nai");
  const created = await owner.post("/api/v1/admin/novels", { title: "测试正传", author_pen_name: "官方", category: "official_lore", synopsis: "测试用", tags: [], submit: true });
  expect(created.status).toBe(201);
  novelId = created.json.data.id;
  const batch = await owner.post(`/api/v1/admin/novels/${novelId}/chapters/batch`, {
    chapters: [1, 2, 3].map((i) => ({ title: `第${i}章`, body_text: `第${i}章正文。`.repeat(50), author_note: "" })),
    submit: true,
  });
  expect(batch.status).toBe(201);
});

afterEach(() => vi.restoreAllMocks());

describe("小说积分任务", () => {
  it("每天读满 3 章（打开满 30 秒、读到 80%）奖励一次；太快读完不算", async () => {
    // 第 1 章：刚打开就报 90%，不算
    expect((await alice.get(`/api/v1/novels/${novelId}/chapters/1`)).status).toBe(200);
    const fast = await alice.put(`/api/v1/me/novels/${novelId}/progress`, { chapter_no: 1, scroll_ratio: 0.9 });
    expect(fast.json.data.read_reward).toBe(0);
    const rewards: number[] = [];
    for (const no of [1, 2, 3]) {
      await alice.get(`/api/v1/novels/${novelId}/chapters/${no}`);
      advance(31_000);
      rewards.push((await alice.put(`/api/v1/me/novels/${novelId}/progress`, { chapter_no: no, scroll_ratio: 0.85 })).json.data.read_reward);
    }
    expect(rewards).toEqual([0, 0, 2]);
    expect(await balance(aliceId)).toBe(2);
    // 同一天不再重复给
    await alice.get(`/api/v1/novels/${novelId}/chapters/2`);
    advance(31_000);
    expect((await alice.put(`/api/v1/me/novels/${novelId}/progress`, { chapter_no: 2, scroll_ratio: 1 })).json.data.read_reward).toBe(0);
  });

  it("书评至少 10 个字才奖励，每天最多 3 条", async () => {
    expect((await alice.post(`/api/v1/novels/${novelId}/comments`, { body_text: "好看", chapter_no: 1, is_spoiler: false, parent_id: null })).status).toBe(201);
    for (let i = 0; i < 4; i++) {
      advance(11_000);
      const r = await alice.post(`/api/v1/novels/${novelId}/comments`, { body_text: `第${i}条认真写的书评，剧情很抓人`, chapter_no: 1, is_spoiler: false, parent_id: null });
      expect(r.status).toBe(201);
    }
    await awardNovelActivity(E);
    const n = await db().prepare(`SELECT COUNT(*) AS n, SUM(delta) AS s FROM points_ledger WHERE user_id = ?1 AND source_key LIKE 'novel:comment:%'`).bind(aliceId).first<{ n: number; s: number }>();
    expect(n).toEqual({ n: 3, s: 3 });
  });

  it("同人小说章节公开后奖励作者（字数达标才算），官方作品不奖励", async () => {
    const cr = await bob.post("/api/v1/me/novels", { title: "同人测试", category: "sweet", submit: true });
    expect(cr.status).toBe(201);
    const fid = cr.json.data.id;
    const b = await bob.post(`/api/v1/me/novels/${fid}/chapters/batch`, {
      chapters: [
        { title: "长章", body_text: "长".repeat(1200), author_note: "" },
        { title: "短章", body_text: "短".repeat(200), author_note: "" },
      ],
      submit: true,
    });
    expect(b.status).toBe(201);
    await awardNovelActivity(E);
    const rows = await db().prepare(`SELECT delta FROM points_ledger WHERE user_id = ?1 AND source_key LIKE 'novel:chapter:%'`).bind(bobId).all<{ delta: number }>();
    expect(rows.results.map((r) => r.delta)).toEqual([10]);
    const official = await db().prepare(`SELECT COUNT(*) AS n FROM points_ledger WHERE source_key LIKE 'novel:chapter:%' AND user_id != ?1`).bind(bobId).first<{ n: number }>();
    expect(official!.n).toBe(0);
  });
});

describe("邀请好友", () => {
  it("会员邀请码可在「邀请码注册」模式下注册；验证邮箱后结算，同一网络不计奖励", async () => {
    await db().prepare(`UPDATE site_settings SET value_json = '"invite_code"' WHERE key = 'site.registration_mode'`).run();
    const inv = await bob.get("/api/v1/me/invite");
    expect(inv.status).toBe(200);
    const code: string = inv.json.data.code;
    expect(code).toMatch(/^WK[A-Z0-9]{8}$/);
    expect((await new Client().get(`/api/v1/auth/registration-invites/check?invite=${code}`)).json.data).toMatchObject({ valid: true, member: true });

    const reg = async (login: string) => {
      const c = new Client();
      const r = await c.post("/api/v1/auth/registrations", { invite: code.toLowerCase(), login_name: login, display_name: login, password: PASSWORD });
      expect(r.status).toBe(201);
      return uid(login);
    };
    // 第一位：与邀请人同一网络（测试里所有请求同一 IP）→ 不奖励
    const f1 = await reg("friend1_nai");
    await verifyEmail(f1, "friend1@example.com");
    await settleReferral(E, f1);
    // 邀请人自己还没绑定邮箱：先不结算，等邀请人绑定后由 settleInviterPending 补结算
    expect((await db().prepare(`SELECT status FROM member_referrals WHERE invitee_user_id = ?1`).bind(f1).first<{ status: string }>())!.status).toBe("pending");
    expect((await bob.get("/api/v1/me/invite")).json.data).toMatchObject({ my_email_verified: false, items: [expect.objectContaining({ status: "waiting_inviter_email" })] });
    await verifyEmail(bobId, "bob_inviter@example.com");
    await settleInviterPending(E, bobId);
    expect((await db().prepare(`SELECT status FROM member_referrals WHERE invitee_user_id = ?1`).bind(f1).first<{ status: string }>())!.status).toBe("same_ip");
    // 第二位：不同网络 → 双方各得积分；重复结算不重复发
    const f2 = await reg("friend2_nai");
    await db().prepare(`UPDATE member_referrals SET register_ip = '203.0.113.9' WHERE invitee_user_id = ?1`).bind(f2).run();
    await settleReferral(E, f2); // 还没验证邮箱：不结算
    expect((await db().prepare(`SELECT status FROM member_referrals WHERE invitee_user_id = ?1`).bind(f2).first<{ status: string }>())!.status).toBe("pending");
    const before = await balance(bobId);
    await verifyEmail(f2, "friend2@example.com");
    await settleReferral(E, f2);
    await settleReferral(E, f2);
    expect(await balance(bobId)).toBe(before + 30);
    expect(await balance(f2)).toBe(10);
    const s = (await bob.get("/api/v1/me/invite")).json.data;
    expect(s.month_registered).toBe(2);
    expect(s.month_rewarded).toBe(1);
    // 无效的 WK 码被拒
    const bad = await new Client().post("/api/v1/auth/registrations", { invite: "WK00000000", login_name: "badref_nai", display_name: "x", password: PASSWORD });
    expect(bad.status).toBe(409);

    // 后台会员邀请统计：汇总、排行、明细、按邀请人筛选；一般会员无权查看
    const st = await owner.get("/api/v1/admin/member-referrals/stats?days=7");
    expect(st.status).toBe(200);
    expect(st.json.data.totals).toMatchObject({ registered: 2, inviters: 1, rewarded: 1, same_ip: 1, today: 2, inviter_points: 30, invitee_points: 10 });
    expect(st.json.data.days).toHaveLength(7);
    expect(st.json.data.days.reduce((a: number, x: { registered: number }) => a + x.registered, 0)).toBe(2);
    expect(st.json.data.top[0]).toMatchObject({ login_name: "bob_nai", registered: 2, rewarded: 1, same_ip: 1, points: 30 });
    const f2row = st.json.data.items.find((x: { invitee_login: string }) => x.invitee_login === "friend2_nai");
    expect(f2row).toMatchObject({ inviter_login: "bob_nai", status: "rewarded", inviter_points: 30, invitee_points: 10, invitee_email_verified: true });
    const filtered = await owner.get("/api/v1/admin/member-referrals/stats?status=same_ip&inviter=@BOB_NAI");
    expect(filtered.json.data.total).toBe(1);
    expect(filtered.json.data.items[0].invitee_login).toBe("friend1_nai");
    expect((await owner.get("/api/v1/admin/member-referrals/stats?inviter=nobody")).json.data.total).toBe(0);
    expect((await bob.get("/api/v1/admin/member-referrals/stats")).status).toBe(403);
  });
});

describe("AI 续写", () => {
  const start = (c: Client, body: Record<string, unknown>) => c.post(`/api/v1/novels/${novelId}/continuations`, { chapter_no: 3, length: "short", direction: "", parent_id: null, ...body });

  it("未验证邮箱不能用；方向里有网址直接拒绝且不扣分", async () => {
    const r = await start(alice, { expected_price: 0 });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    await verifyEmail(aliceId, "alice_nai@example.com");
    const bad = await start(alice, { expected_price: 0, direction: "看 https://x.com" });
    expect(bad.status).toBe(422);
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM ai_continuations`).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("第一次免费；之后扣分；写不到一半全退；不满意第一次重写半价；失败全退", async () => {
    const q = (await alice.get(`/api/v1/novels/${novelId}/continuations/quote?chapter_no=3`)).json.data;
    expect(q.options.short).toMatchObject({ price: 0, pricing: "free_first" });
    expect(q.configured).toBe(true);

    let spy = mockDeepSeek({ text: "续".repeat(1600) });
    const free = await start(alice, { expected_price: 0 });
    expect(free.status).toBe(200);
    const ev = sseEvents(free.text);
    expect(ev[0]!.ev).toBe("meta");
    expect(ev.filter((e) => e.ev === "t").map((e) => e.data.t).join("")).toBe("续".repeat(1600));
    expect(ev.at(-1)).toMatchObject({ ev: "done", data: { status: "done", charged: 0, chars: 1600 } });
    const body = JSON.parse((spy.mock.calls[0]![1] as RequestInit).body as string);
    expect(body).toMatchObject({ model: "deepseek-flash", stream: true, thinking: { type: "disabled" } });
    expect(body.messages[1].content).toContain("第3章正文");
    // 站主的固定 system prompt 模板原样放在最前面，平台规则接在后面
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content.startsWith(SYSTEM_TEMPLATE.trim())).toBe(true);
    expect(body.messages[0].content).toContain("【平台固定要求】");
    const firstId = ev[0]!.data.id;
    spy.mockRestore();

    // 价格变动保护：报价已变成 10，按 0 提交被拒
    expect((await start(alice, { expected_price: 0 })).json.error.details.reason).toBe("price_changed");
    // 积分不够（目前 5 分）
    expect(await balance(aliceId)).toBe(5);
    expect((await start(alice, { expected_price: 10 })).json.error.code).toBe("INSUFFICIENT_POINTS");
    await owner.reauth(PASSWORD);
    expect((await owner.post(`/api/v1/admin/users/${aliceId}/points`, { delta: 95, reason: "测试发分" })).status).toBe(200);

    // 写不到一半：全退，内容保留
    spy = mockDeepSeek({ text: "短".repeat(300) });
    const short = sseEvents((await start(alice, { expected_price: 10 })).text).at(-1)!;
    expect(short.data).toMatchObject({ status: "done", charged: 0, refunded: 10 });
    expect(await balance(aliceId)).toBe(100);
    spy.mockRestore();

    // 正常：扣 10
    spy = mockDeepSeek({ text: "正".repeat(1500) });
    const full = sseEvents((await start(alice, { expected_price: 10 })).text);
    expect(full.at(-1)!.data).toMatchObject({ status: "done", charged: 10 });
    expect(await balance(aliceId)).toBe(90);
    const parent = full[0]!.data.id;
    const tid = full[0]!.data.thread_id;
    expect(tid).toMatch(/^ait_/);

    // 重写：第一次半价 5，第二次全价
    const q2 = (await alice.get(`/api/v1/novels/${novelId}/continuations/quote?thread_id=${tid}&parent_id=${parent}`)).json.data;
    expect(q2.options.short).toMatchObject({ price: 5, pricing: "rewrite_half" });
    expect(sseEvents((await start(alice, { expected_price: 5, parent_id: parent, thread_id: tid })).text).at(-1)!.data.charged).toBe(5);
    expect((await alice.get(`/api/v1/novels/${novelId}/continuations/quote?chapter_no=3&parent_id=${parent}`)).json.data.options.short.price).toBe(10);
    spy.mockRestore();

    // 每分钟最多 6 次
    const limited = await start(alice, { expected_price: 10 });
    expect(limited.json.error.details.reason).toBe("ai_rate");
    advance(61_000);
    // 上游失败：全退
    spy = mockDeepSeek({ status: 503 });
    const fail = sseEvents((await start(alice, { expected_price: 10 })).text).at(-1)!;
    expect(fail).toMatchObject({ ev: "error", data: { status: "failed", charged: 0, refunded: 10 } });
    expect(await balance(aliceId)).toBe(85);

    // 重写后旧版本不再出现在对话里
    const th = (await alice.get(`/api/v1/me/ai-threads/${tid}`)).json.data;
    expect(th.turns).toHaveLength(1);
    expect(th.turns[0].parent_id).toBe(parent);
    expect(th.thread.turn_count).toBe(1);

    // 我的续写 + 后台报表
    const mine = (await alice.get("/api/v1/me/ai-continuations")).json.data.items;
    expect(mine).toHaveLength(5);
    expect((await alice.get(`/api/v1/me/ai-continuations/${firstId}`)).json.data.output_text).toBe("续".repeat(1600));
    expect((await bob.get(`/api/v1/me/ai-continuations/${firstId}`)).status).toBe(404);
    const st = (await owner.get("/api/v1/admin/ai-continuations/stats")).json.data;
    expect(st.days[0].calls).toBe(5);
    expect(st.days[0].cost_usd_micros).toBeGreaterThan(0);
    // 图表数据：补齐日期、汇总、24 小时、占比、排行
    const ch = (await owner.get("/api/v1/admin/ai-continuations/stats?days=7")).json.data;
    expect(ch.range_days).toBe(7);
    expect(ch.series).toHaveLength(7);
    expect(ch.series[6].day).toBe(ch.today);
    expect(ch.series.reduce((a: number, x: { calls: number }) => a + x.calls, 0)).toBe(ch.totals.calls);
    expect(ch.totals.calls).toBe(5);
    expect(ch.totals.cost_usd_micros).toBe(st.days[0].cost_usd_micros);
    expect(ch.today_cost_usd_micros).toBe(ch.totals.cost_usd_micros);
    expect(ch.hours).toHaveLength(24);
    expect(ch.hours.reduce((a: number, x: { calls: number }) => a + x.calls, 0)).toBe(5);
    for (const k of ["length", "pricing", "status", "model"]) expect(ch.breakdown[k].reduce((a: number, x: { calls: number }) => a + x.calls, 0)).toBe(5);
    expect(ch.top_novels[0]).toMatchObject({ id: novelId, calls: 5 });
    expect(ch.top_members.reduce((a: number, x: { calls: number }) => a + x.calls, 0)).toBe(5);
    expect((await alice.get("/api/v1/admin/ai-continuations/stats")).status).toBe(403);
  });

  it("对话：接着写会带上之前的续写当上下文；只能重写最后一段；对话可删除", async () => {
    advance(61_000);
    let spy = mockDeepSeek({ text: "甲".repeat(1500) });
    const t1 = sseEvents((await start(alice, { expected_price: 10, direction: "让他们和好" })).text);
    const tid = t1[0]!.data.thread_id;
    const turn1 = t1[0]!.data.id;
    spy.mockRestore();
    spy = mockDeepSeek({ text: "乙".repeat(1500) });
    const t2 = sseEvents((await start(alice, { expected_price: 10, thread_id: tid, chapter_no: undefined, direction: "再甜一点" })).text);
    expect(t2[0]!.data.thread_id).toBe(tid);
    const msgs = JSON.parse((spy.mock.calls[0]![1] as RequestInit).body as string).messages;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(msgs[1].content).toContain("让他们和好");
    expect(msgs[2].content).toBe("甲".repeat(1500));
    expect(msgs[3].content).toContain("再甜一点");
    spy.mockRestore();
    // 不能重写第一段（已经不是最后一段）
    expect((await start(alice, { expected_price: 5, thread_id: tid, parent_id: turn1 })).json.error.details.reason).toBe("rewrite_last_only");
    const list = (await alice.get(`/api/v1/me/ai-threads?novel_id=${novelId}`)).json.data.items;
    expect(list[0]).toMatchObject({ id: tid, turn_count: 2, total_chars: 3000 });
    expect(list[0].title).toContain("让他们和好");
    expect((await bob.get(`/api/v1/me/ai-threads/${tid}`)).status).toBe(404);
    expect((await alice.del(`/api/v1/me/ai-threads/${tid}`)).status).toBe(200);
    expect((await alice.get(`/api/v1/me/ai-threads/${tid}`)).status).toBe(404);
  });

  it("后台可搜索、查看全文（记审计）并隐藏会员的续写对话；普通会员无权访问", async () => {
    expect((await alice.get("/api/v1/admin/ai-threads")).status).toBe(403);
    const list = (await owner.get(`/api/v1/admin/ai-threads?q=${encodeURIComponent("正正正")}`)).json.data;
    expect(list.total).toBeGreaterThan(0);
    const t = list.items[0];
    expect(t.login_name).toBe("alice_nai");
    const one = (await owner.get(`/api/v1/admin/ai-threads/${t.id}`)).json.data;
    expect(one.turns.some((x: { superseded: number }) => x.superseded === 1)).toBe(true); // 后台也能看到被重写替换的旧版本
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'ai_thread.viewed' AND target_id = ?1`).bind(t.id).first<{ n: number }>()).toEqual({ n: 1 });
    expect((await owner.post(`/api/v1/admin/ai-threads/${t.id}/hide`, { hidden: true, reason: "测试隐藏" })).status).toBe(200);
    expect((await alice.get(`/api/v1/me/ai-threads/${t.id}`)).status).toBe(404);
    expect((await owner.get("/api/v1/admin/ai-threads?status=hidden")).json.data.items.map((x: { id: string }) => x.id)).toContain(t.id);
    expect((await owner.post(`/api/v1/admin/ai-threads/${t.id}/hide`, { hidden: false, reason: "测试恢复" })).status).toBe(200);
    expect((await alice.get(`/api/v1/me/ai-threads/${t.id}`)).status).toBe(200);
  });

  it("作者关闭本作 AI 续写后不能用；超时未结束的记录由定时任务退分", async () => {
    expect((await bob.put(`/api/v1/me/novels/${novelId}/ai-continue`, { enabled: false })).status).toBe(404); // 不是作者
    expect((await owner.put(`/api/v1/me/novels/${novelId}/ai-continue`, { enabled: false })).status).toBe(200);
    expect((await start(alice, { expected_price: 10 })).json.error.details.reason).toBe("novel_ai_off");
    expect((await owner.put(`/api/v1/me/novels/${novelId}/ai-continue`, { enabled: true })).status).toBe(200);

    const { finalizeStaleContinuations } = await import("../../src/worker/services/ai-continue");
    const before = await balance(aliceId);
    await db().prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES ('pl_stale_test_000001', ?1, -10, 'redemption', 'ai:aic_staletest000001', 't', ?2)`).bind(aliceId, Date.now()).run();
    await db()
      .prepare(`INSERT INTO ai_continuations (id, user_id, novel_id, chapter_id, chapter_no, length, price, pricing, charged, ledger_id, status, target_chars, model, created_at) SELECT 'aic_staletest000001', ?1, ?2, id, 3, 'short', 10, 'full', 10, 'pl_stale_test_000001', 'running', 1500, 'deepseek-flash', ?3 FROM novel_chapters WHERE novel_id = ?2 AND chapter_no = 3`)
      .bind(aliceId, novelId, Date.now())
      .run();
    expect(await finalizeStaleContinuations(E)).toBe(0);
    advance(11 * 60_000);
    expect(await finalizeStaleContinuations(E)).toBe(1);
    expect(await balance(aliceId)).toBe(before);
  });
});
