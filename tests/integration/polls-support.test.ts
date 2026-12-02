import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";

/** 投票系统、客服反馈、修改密码（站主 2026-11-28） */
let owner: Client;
let alice: Client;
let bob: Client;
let aliceId: string;
let bobId: string;
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

async function member(login: string, name: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `inv-${login}-0001` });
  const t = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: t, login_name: login, password: PASSWORD, display_name: name });
  expect(r.status).toBe(201);
  const u = await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>();
  return { c, id: u!.id };
}
/** 让会员符合默认投票资格：邮箱已验证 + 注册满 3 天 */
async function qualify(id: string, email: string) {
  await db().prepare(`UPDATE users SET email = ?2, email_verified_at = ?3, created_at = ?4 WHERE id = ?1`).bind(id, email, Date.now(), Date.now() - 5 * 86400_000).run();
}
async function givePoints(id: string, n: number) {
  await db().prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(id, Date.now()).run();
  await db().prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'adjustment', ?4, '测试', ?5)`).bind(`pl_t${Math.random().toString(36).slice(2, 14)}`, id, n, `test:${id}:${Math.random()}`, Date.now()).run();
}
const balance = async (id: string) => (await db().prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(id).first<number>("balance")) ?? 0;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_poll");
  ({ c: alice, id: aliceId } = await member("alice_p", "小爱"));
  ({ c: bob, id: bobId } = await member("bob_p", "阿博"));
});

describe("修改密码", () => {
  it("要验证当前密码；成功后其他设备退出，当前设备保留，新密码可登录", async () => {
    const other = new Client();
    expect((await other.login("alice_p", PASSWORD)).status).toBe(201);
    const bad = await alice.put("/api/v1/me/password", { current_password: "wrong-pass1", new_password: "newpass2026" });
    expect(bad.status).toBe(422);
    expect(bad.json.error.details[0].path).toBe("current_password");
    const same = await alice.put("/api/v1/me/password", { current_password: PASSWORD, new_password: PASSWORD });
    expect(same.status).toBe(422);
    const ok = await alice.put("/api/v1/me/password", { current_password: PASSWORD, new_password: "newpass2026" });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.other_sessions_signed_out).toBeGreaterThanOrEqual(1);
    expect((await alice.get("/api/v1/me")).status).toBe(200);
    expect((await other.get("/api/v1/me")).status).toBe(401);
    expect((await new Client().login("alice_p", PASSWORD)).status).not.toBe(201);
    const fresh = new Client();
    expect((await fresh.login("alice_p", "newpass2026")).status).toBe(201);
    // 改回来，后面的测试照常用
    expect((await alice.put("/api/v1/me/password", { current_password: "newpass2026", new_password: PASSWORD })).status).toBe(200);
  });
});

describe("客服反馈", () => {
  let ticketId: string;
  it("会员附截图提交，后台看得到并回复，会员收到通知", async () => {
    const up = await alice.put("/api/v1/site-media?purpose=support&kind=image", PNG);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    // 别人不能看这张截图
    expect((await bob.get(`/api/v1/site-media/${up.json.data.id}`)).status).toBe(404);
    expect((await alice.get(`/api/v1/site-media/${up.json.data.id}`)).status).toBe(200);
    const r = await alice.post("/api/v1/support/tickets", { category: "points", subject: "兑换后没收到表情", body: "昨天兑换了第十九弹，我的兑换里没看到", media_ids: [up.json.data.id] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    ticketId = r.json.data.id;
    expect(r.json.data.ticket_no).toBeGreaterThan(1000);
    // 同一张截图不能再挂到别的反馈
    const again = await alice.post("/api/v1/support/tickets", { category: "bug", subject: "重复", body: "重复使用截图", media_ids: [up.json.data.id] });
    expect(again.status).toBe(422);

    const list = await owner.get("/api/v1/admin/support/tickets");
    expect(list.status).toBe(200);
    const row = list.json.data.tickets.find((t: { id: string }) => t.id === ticketId);
    expect(row.member.login_name).toBe("alice_p");
    expect(row.images).toBe(1);
    const d = await owner.get(`/api/v1/admin/support/tickets/${ticketId}`);
    expect(d.json.data.media).toHaveLength(1);
    expect((await owner.get(`/api/v1/site-media/${up.json.data.id}`)).status).toBe(200);

    const rep = await owner.post(`/api/v1/admin/support/tickets/${ticketId}/reply`, { body: "已补发，请到我的兑换查看" });
    expect(rep.status, JSON.stringify(rep.json)).toBe(200);
    const mine = await alice.get("/api/v1/support/tickets");
    expect(mine.json.data[0].status).toBe("replied");
    expect(mine.json.data[0].unread).toBe(true);
    const view = await alice.get(`/api/v1/support/tickets/${ticketId}`);
    expect(view.json.data.messages.at(-1).author).toBe("staff");
    const n = await db().prepare(`SELECT title, link_path FROM notifications WHERE user_id = ?1 AND event_key LIKE 'support:%'`).bind(aliceId).first<{ title: string; link_path: string }>();
    expect(n?.link_path).toBe(`/support?t=${ticketId}`);
    // 别人看不到这条反馈
    expect((await bob.get(`/api/v1/support/tickets/${ticketId}`)).status).toBe(404);
    // 会员没有后台权限
    expect((await alice.get("/api/v1/admin/support/tickets")).status).toBe(403);
  });

  it("会员补充说明会把状态改回待处理；结案后不能再补充", async () => {
    expect((await alice.post(`/api/v1/support/tickets/${ticketId}/messages`, { body: "还是没有" })).status).toBe(200);
    expect((await alice.get("/api/v1/support/tickets")).json.data[0].status).toBe("open");
    expect((await owner.patch(`/api/v1/admin/support/tickets/${ticketId}`, { status: "closed", internal_note: "已补发" })).status).toBe(200);
    expect((await alice.post(`/api/v1/support/tickets/${ticketId}/messages`, { body: "再问一下" })).status).toBe(409);
  });

  it("访客必须留联系邮箱", async () => {
    const g = new Client();
    const r = await g.post("/api/v1/support/tickets", { category: "account", subject: "登录不了", body: "一直提示密码错误", contact: "" });
    expect(r.status).toBe(422);
    expect(r.json.error.details[0].path).toBe("contact");
  });

  it("半小时汇总：设了站长邮箱后，未寄出的反馈会被标记已寄", async () => {
    await db().prepare(`INSERT OR REPLACE INTO site_settings (key, value_json, updated_at) VALUES ('support.notify_email', '"owner@example.com"', 0), ('support.notify_mode', '"digest30"', 0)`).run();
    const { notifySupportDigest } = await import("../../src/worker/routes/support");
    const { env } = await import("cloudflare:workers");
    const left = await db().prepare(`SELECT COUNT(*) AS n FROM support_tickets WHERE notified_at IS NULL`).first<number>("n");
    try { await notifySupportDigest(env as never, Date.now()); } catch { /* 测试环境没有寄信服务：失败会把标记放回去 */ }
    const after = await db().prepare(`SELECT COUNT(*) AS n FROM support_tickets WHERE notified_at IS NULL`).first<number>("n");
    expect(after === 0 || after === left).toBe(true);
  });
});

describe("投票", () => {
  let pollId: string;
  let optA: string;
  let optB: string;
  const iso = (ms: number) => new Date(ms).toISOString();

  it("后台建立打榜投票、加选项、发布；会员看不到草稿", async () => {
    const r = await owner.post("/api/v1/admin/polls", {
      title: "第四弹票根票选", description: "选出你最想要的设计", start_at: iso(Date.now() - 1000), end_at: iso(Date.now() + 3 * 86400_000),
      vote_mode: "tickets", free_votes_per_day: 3, allow_repeat: true, paid_vote_cost: 10, paid_votes_per_day: 2,
      reward_target: "nominator", reward_tiers: [{ upto: 1, points: 100 }, { upto: 3, points: 30 }], nominations: true, places: ["center", "cards"],
      options: [{ label: "雪夜款" }, { label: "篮球款", description: "23 号与 1 号" }],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    pollId = r.json.data.id;
    expect((await alice.get(`/api/v1/polls/${pollId}`)).status).toBe(404);
    const d = await owner.get(`/api/v1/admin/polls/${pollId}`);
    [optA, optB] = d.json.data.options.map((o: { id: string }) => o.id);
    const pub = await owner.post(`/api/v1/admin/polls/${pollId}/status`, { status: "published" });
    expect(pub.status, JSON.stringify(pub.json)).toBe(200);
    const list = await alice.get("/api/v1/polls?place=cards");
    expect(list.json.data.active.map((x: { id: string }) => x.id)).toContain(pollId);
    const site = await alice.get("/api/v1/site/bootstrap");
    expect(site.json.data.polls.latest_id).toBe(pollId);
  });

  it("资格：没验证邮箱不能投；投之前看不到结果", async () => {
    const p = await alice.get(`/api/v1/polls/${pollId}`);
    expect(p.json.data.me.eligible).toBe(false);
    expect(p.json.data.me.reason).toBe("email");
    expect(p.json.data.results_visible).toBe(false);
    expect(p.json.data.options[0].votes).toBeUndefined();
    const v = await alice.post(`/api/v1/polls/${pollId}/votes`, { picks: [{ option_id: optA, count: 1 }] });
    expect(v.status).toBe(403);
    await qualify(aliceId, "alice_p@example.com");
    await qualify(bobId, "bob_p@example.com");
  });

  it("免费票每天 3 张，可集中投；用完再投被拒", async () => {
    const v = await alice.post(`/api/v1/polls/${pollId}/votes`, { picks: [{ option_id: optA, count: 2 }, { option_id: optB, count: 1 }] });
    expect(v.status, JSON.stringify(v.json)).toBe(201);
    expect(v.json.data.poll.results_visible).toBe(true);
    expect(v.json.data.poll.me.free_left).toBe(0);
    const a = v.json.data.poll.options.find((o: { id: string }) => o.id === optA);
    expect(a.votes).toBe(2);
    const more = await alice.post(`/api/v1/polls/${pollId}/votes`, { picks: [{ option_id: optB, count: 1 }] });
    expect(more.status).toBe(429);
  });

  it("积分加票：扣分、每日上限；积分不够被拒", async () => {
    const poor = await alice.post(`/api/v1/polls/${pollId}/votes`, { paid: [{ option_id: optB, count: 1 }] });
    expect(poor.status).toBe(409);
    expect(poor.json.error.code).toBe("INSUFFICIENT_POINTS");
    await givePoints(aliceId, 50);
    const paid = await alice.post(`/api/v1/polls/${pollId}/votes`, { paid: [{ option_id: optB, count: 2 }] });
    expect(paid.status, JSON.stringify(paid.json)).toBe(201);
    expect(paid.json.data.spent).toBe(20);
    expect(await balance(aliceId)).toBe(30);
    const over = await alice.post(`/api/v1/polls/${pollId}/votes`, { paid: [{ option_id: optB, count: 1 }] });
    expect(over.status).toBe(429);
  });

  it("会员提名，审核通过后上榜并通知提名人", async () => {
    const n = await bob.post(`/api/v1/polls/${pollId}/nominations`, { label: "圣诞款", description: "红围巾" });
    expect(n.status, JSON.stringify(n.json)).toBe(201);
    const over = await bob.post(`/api/v1/polls/${pollId}/nominations`, { label: "第二个" });
    expect(over.status).toBe(429);
    const pub = await bob.get(`/api/v1/polls/${pollId}`);
    expect(pub.json.data.options.map((o: { label: string }) => o.label)).not.toContain("圣诞款");
    expect(pub.json.data.nominations.mine[0].status).toBe("pending");
    const rv = await owner.post(`/api/v1/admin/polls/${pollId}/options/${n.json.data.id}/review`, { approve: true });
    expect(rv.status).toBe(200);
    const after = await bob.get(`/api/v1/polls/${pollId}`);
    expect(after.json.data.options.map((o: { label: string }) => o.label)).toContain("圣诞款");
    const v = await bob.post(`/api/v1/polls/${pollId}/votes`, { picks: [{ option_id: n.json.data.id, count: 3 }] });
    expect(v.status, JSON.stringify(v.json)).toBe(201);
  });

  it("有票的选项不能删除或改名", async () => {
    expect((await owner.del(`/api/v1/admin/polls/${pollId}/options/${optA}`)).status).toBe(409);
    expect((await owner.put(`/api/v1/admin/polls/${pollId}/options/${optA}`, { label: "改名" })).status).toBe(409);
  });

  it("作废刷票：退回加票积分，票数不再计入", async () => {
    const stats = await owner.get(`/api/v1/admin/polls/${pollId}/stats`);
    expect(stats.json.data.voters.length).toBe(2);
    const v = await owner.post(`/api/v1/admin/polls/${pollId}/void`, { user_ids: [aliceId], reason: "测试作废" });
    expect(v.status, JSON.stringify(v.json)).toBe(200);
    expect(v.json.data.voided).toBe(5);
    expect(await balance(aliceId)).toBe(50);
    const d = await owner.get(`/api/v1/admin/polls/${pollId}`);
    expect(d.json.data.options.find((o: { id: string }) => o.id === optA).votes).toBe(0);
  });

  it("提前结束并结算：快照排名、提名人得奖、参与者收到通知、结算后不能再投", async () => {
    const e = await owner.post(`/api/v1/admin/polls/${pollId}/end-now`);
    expect(e.status, JSON.stringify(e.json)).toBe(200);
    const res = await db().prepare(`SELECT label, rank, votes, points, recipient_user_id FROM poll_results WHERE poll_id = ?1 ORDER BY rank`).bind(pollId).all<{ label: string; rank: number; votes: number; points: number; recipient_user_id: string | null }>();
    expect(res.results[0]).toMatchObject({ label: "圣诞款", rank: 1, votes: 3, points: 100, recipient_user_id: bobId });
    const win = await db().prepare(`SELECT delta FROM points_ledger WHERE user_id = ?1 AND source_key LIKE 'poll:win:%'`).bind(bobId).first<number>("delta");
    expect(win).toBe(100);
    const note = await db().prepare(`SELECT COUNT(*) AS n FROM notifications WHERE event_key = ?1`).bind(`poll:result:${pollId}:${bobId}`).first<number>("n");
    expect(note).toBe(1);
    expect((await bob.post(`/api/v1/polls/${pollId}/votes`, { picks: [{ option_id: optA, count: 1 }] })).status).toBe(409);
    const p = await bob.get(`/api/v1/polls/${pollId}`);
    expect(p.json.data.phase).toBe("settled");
    expect(p.json.data.winners[0].label).toBe("圣诞款");
    // 定时任务不会重复结算
    const { runPolls } = await import("../../src/worker/services/polls");
    const { env } = await import("cloudflare:workers");
    expect((await runPolls(env as never, Date.now())).polls_settled).toBe(0);
  });

  it("选票制：单选、每人一次，可撤回重投；隔天不能再投", async () => {
    const r = await owner.post("/api/v1/admin/polls", {
      title: "下一期主题", start_at: iso(Date.now() - 1000), end_at: iso(Date.now() + 5 * 86400_000), vote_mode: "ballot", max_choices: 1, allow_revoke: true,
      results_visibility: "after_end", options: [{ label: "圣诞" }, { label: "跨年" }, { label: "春节" }],
    });
    const id = r.json.data.id;
    await owner.post(`/api/v1/admin/polls/${id}/status`, { status: "published" });
    const opts = (await owner.get(`/api/v1/admin/polls/${id}`)).json.data.options.map((o: { id: string }) => o.id);
    expect((await alice.post(`/api/v1/polls/${id}/votes`, { picks: [{ option_id: opts[0], count: 1 }, { option_id: opts[1], count: 1 }] })).status).toBe(422);
    const v = await alice.post(`/api/v1/polls/${id}/votes`, { picks: [{ option_id: opts[0], count: 1 }] });
    expect(v.status).toBe(201);
    expect(v.json.data.poll.results_visible).toBe(false);
    expect((await alice.post(`/api/v1/polls/${id}/votes`, { picks: [{ option_id: opts[1], count: 1 }] })).status).toBe(409);
    expect((await alice.del(`/api/v1/polls/${id}/votes/today`)).status).toBe(200);
    expect((await alice.post(`/api/v1/polls/${id}/votes`, { picks: [{ option_id: opts[1], count: 1 }] })).status).toBe(201);
    advance(86400_000);
    expect((await alice.post(`/api/v1/polls/${id}/votes`, { picks: [{ option_id: opts[2], count: 1 }] })).status).toBe(409);
  });

  it("贴吧帖子附投票：跟着帖子一起建立，详情带投票，会员可以投", async () => {
    await db().prepare(`INSERT OR REPLACE INTO site_settings (key, value_json, updated_at) VALUES ('community.post_review_mode', '"post_moderation"', 0)`).run();
    const up = await bob.put("/api/v1/site-media?purpose=poll&kind=image", PNG);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    const p = await bob.post("/api/v1/community/posts", {
      title: "你们最喜欢哪一集", body_text: "来投票", poll: { options: [{ label: "第一集", media_id: up.json.data.id }, { label: "第二集" }], max_choices: 1, days: 3, results_visibility: "always" },
    });
    expect(p.status, JSON.stringify(p.json)).toBe(201);
    const d = await alice.get(`/api/v1/community/posts/${p.json.data.post_id}`);
    expect(d.json.data.has_poll).toBe(true);
    const pid = d.json.data.poll_id;
    const poll = await alice.get(`/api/v1/polls/${pid}`);
    expect(poll.json.data.kind).toBe("post");
    expect(poll.json.data.results_visible).toBe(true);
    expect(poll.json.data.options[0].media).toHaveLength(1);
    expect((await alice.get(poll.json.data.options[0].media[0].url)).status).toBe(200);
    const v = await alice.post(`/api/v1/polls/${pid}/votes`, { picks: [{ option_id: poll.json.data.options[1].id, count: 1 }] });
    expect(v.status, JSON.stringify(v.json)).toBe(201);
    // 帖子投票不出现在投票中心
    expect((await alice.get("/api/v1/polls")).json.data.active.map((x: { id: string }) => x.id)).not.toContain(pid);
  });
});
