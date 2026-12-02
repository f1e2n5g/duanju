import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { meaningful } from "../../src/worker/services/chat-points";

// 聊天室积分（站主 2026-11-29）：有效发言、冷却与上限、被认可、防互刷、撤回扣回、积分雨资格、贴图连击
let owner: Client;
let alice: Client;
let bob: Client;
const ids: Record<string, { uid: string; pid: string }> = {};
async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `chpt-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `${login}昵称` });
  expect(r.status).toBe(201);
  const u = await db().prepare(`SELECT id, default_identity_id AS pid FROM users WHERE login_name = ?1`).bind(login).first<{ id: string; pid: string }>();
  ids[login] = { uid: u!.id, pid: u!.pid };
  return c;
}
const send = (c: Client, conv: string, body: Record<string, unknown>) => c.post(`/api/v1/chat/conversations/${conv}/messages`, body);
const chatPts = async (login: string) => (await db().prepare(`SELECT COALESCE(SUM(delta), 0) AS n FROM points_ledger WHERE user_id = ?1 AND source_key LIKE 'chatpt:%'`).bind(ids[login]!.uid).first<number>("n")) ?? 0;
async function setting(key: string, value: unknown) {
  await db().prepare(`INSERT INTO site_settings (key, value_json, updated_at) VALUES (?1, ?2, 0) ON CONFLICT(key) DO UPDATE SET value_json = ?2`).bind(key, JSON.stringify(value)).run();
}

let group = "";
beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_chpt");
  alice = await member("alice_pt");
  bob = await member("bob_pt");
  group = (await alice.post("/api/v1/chat/groups", { title: "积分测试群", members: [ids.bob_pt!.pid] })).json.data.id;
  await setting("chatpts.golden_start_hour", 0);
  await setting("chatpts.golden_end_hour", 0); // 关掉黄金时段，避免测试时间影响倍率
});

describe("有效发言", () => {
  it("去掉表情标点数字后计字数", () => {
    expect(meaningful("哈哈😂😂!!! 123")).toBe("哈哈");
    expect(meaningful("今晚一起开卡包")).toHaveLength(7);
  });

  it("太短、纯表情不算；有效发言得分；冷却内不再得分；重复内容不算", async () => {
    const a = await send(alice, group, { kind: "text", body: "哈哈😂😂😂" });
    expect(a.json.data.points_awarded).toBe(0);
    const b = await send(alice, group, { kind: "text", body: "今晚九点一起开卡包吧" });
    expect(b.json.data.points_awarded).toBe(1);
    const c = await send(alice, group, { kind: "text", body: "我想抽到那张金色的卡" });
    expect(c.json.data.points_awarded).toBe(0); // 60 秒冷却
    await setting("chatpts.cooldown_seconds", 0);
    const d = await send(alice, group, { kind: "text", body: "今晚九点一起开卡包吧！！" });
    expect(d.json.data.points_awarded).toBe(0); // 和自己最近的重复
    const e = await send(alice, group, { kind: "text", body: "大家都准备好积分了吗" });
    expect(e.json.data.points_awarded).toBe(1);
  });

  it("每日上限", async () => {
    await setting("chatpts.msg_daily_max", 3);
    const r = await send(bob, group, { kind: "text", body: "第一条有效的发言内容" });
    expect(r.json.data.points_awarded).toBe(1);
    await send(bob, group, { kind: "text", body: "第二条有效的发言内容啊" });
    await send(bob, group, { kind: "text", body: "第三条有效的发言内容呀" });
    const over = await send(bob, group, { kind: "text", body: "第四条有效的发言内容哦" });
    expect(over.json.data.points_awarded).toBe(0);
  });
});

describe("被认可与撤回", () => {
  it("被回应得分，同一人对同一条只算一次，同一对账号每天有上限", async () => {
    const before = await chatPts("alice_pt");
    const m1 = (await send(alice, group, { kind: "text", body: "这一条是用来被点赞的" })).json.data;
    await bob.put(`/api/v1/chat/messages/${m1.id}/reactions/heart`, undefined);
    await bob.put(`/api/v1/chat/messages/${m1.id}/reactions/like`, undefined);
    const after1 = await chatPts("alice_pt");
    expect(after1 - before).toBe(1 + m1.points_awarded);
    const m2 = (await send(alice, group, { kind: "text", body: "再来一条被引用的消息" })).json.data;
    await send(bob, group, { kind: "text", body: "回复你一下下", reply_to: m2.id });
    const m3 = (await send(alice, group, { kind: "text", body: "第三条给同一个人点的" })).json.data;
    await bob.put(`/api/v1/chat/messages/${m3.id}/reactions/fire`, undefined);
    const after = await chatPts("alice_pt");
    // 同一对账号每天最多 2 次
    expect(after - after1).toBe(1 + m2.points_awarded + m3.points_awarded);
  });

  it("撤回扣回这条消息产生的积分", async () => {
    await setting("chatpts.msg_daily_max", 50);
    const before = await chatPts("alice_pt");
    const m = (await send(alice, group, { kind: "text", body: "这条马上就要撤回啦" })).json.data;
    expect(m.points_awarded).toBe(1);
    expect(await chatPts("alice_pt")).toBe(before + 1);
    await alice.post(`/api/v1/chat/messages/${m.id}/recall`);
    expect(await chatPts("alice_pt")).toBe(before);
  });
});

describe("今日进度", () => {
  it("回传上限与已得", async () => {
    const r = await alice.get("/api/v1/chat/points/today");
    expect(r.json.data.enabled).toBe(true);
    expect(r.json.data.msg.max).toBe(50);
  });
});
describe("积分雨、贴图连击、手续费", () => {
  it("红包手续费另外扣", async () => {
    await setting("chatpts.redpacket_fee_pct", 10);
    await db().prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, 0)`).bind(ids.alice_pt!.uid).run();
    await db().prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES ('pl_feetest01', ?1, 300, 'adjustment', 'test:fee', '测试', ?2)`).bind(ids.alice_pt!.uid, Date.now()).run();
    const bal = async () => (await db().prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(ids.alice_pt!.uid).first<number>("balance"))!;
    const before = await bal();
    expect((await alice.post(`/api/v1/chat/conversations/${group}/redpackets`, { mode: "lucky", total: 100, count: 2 })).status).toBe(201);
    expect(await bal()).toBe(before - 110);
    await setting("chatpts.redpacket_fee_pct", 0);
  });

  it("积分雨只给最近 15 分钟有效发言的人", async () => {
    const official = "cv_officialtest01";
    await db().prepare(`INSERT INTO chat_conversations (id, kind, title, owner_id, member_count, max_members, created_at, updated_at) VALUES (?1, 'official', '官方测试群', ?2, 0, 500, 0, 0)`).bind(official, ids.alice_pt!.uid).run();
    await alice.post(`/api/v1/chat/conversations/${official}/join`, {});
    await bob.post(`/api/v1/chat/conversations/${official}/join`, {});
    await setting("chatpts.rain_threshold", 5);
    await setting("chatpts.cooldown_seconds", 0);
    for (let i = 0; i < 5; i++) await send(alice, official, { kind: "text", body: `官方群有效发言第${"一二三四五"[i]}条哦` });
    const rp = await db().prepare(`SELECT id FROM chat_redpackets WHERE conv_id = ?1 AND rain = 1`).bind(official).first<string>("id");
    expect(rp).toBeTruthy();
    const b = await bob.post(`/api/v1/chat/redpackets/${rp}/open`);
    expect(b.json.data.need_speak).toBe(true);
    const a = await alice.post(`/api/v1/chat/redpackets/${rp}/open`);
    expect(a.json.data.my_points).toBeGreaterThan(0);
  });
});