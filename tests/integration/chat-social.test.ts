import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { refundExpiredRedpackets } from "../../src/worker/routes/chat-social";

// 聊天室对标微信 / QQ / Line（站主 2026-11-29）：回应、引用、收藏、转发、置顶、搜索、禁言、审核、拍一拍、积分红包
let owner: Client;
let alice: Client;
let bob: Client;
let carol: Client;
const ids: Record<string, { uid: string; pid: string }> = {};

async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `chats-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `${login}昵称` });
  expect(r.status).toBe(201);
  const u = await db().prepare(`SELECT id, default_identity_id AS pid FROM users WHERE login_name = ?1`).bind(login).first<{ id: string; pid: string }>();
  ids[login] = { uid: u!.id, pid: u!.pid };
  return c;
}
const send = (c: Client, conv: string, body: Record<string, unknown>) => c.post(`/api/v1/chat/conversations/${conv}/messages`, body);
const balance = async (login: string) => (await db().prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(ids[login]!.uid).first<number>("balance")) ?? 0;
async function grant(login: string, pts: number) {
  const now = Date.now();
  await db().prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(ids[login]!.uid, now).run();
  await db().prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'adjustment', ?4, '测试', ?5)`)
    .bind(`pl_test${login}${now}`, ids[login]!.uid, pts, `test:${login}:${now}`, now).run();
}

let group = "";
let dm = "";
beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_chats");
  alice = await member("alice_cs");
  bob = await member("bob_cs");
  carol = await member("carol_cs");
  const g = await alice.post("/api/v1/chat/groups", { title: "社交测试群", members: [ids.bob_cs!.pid, ids.carol_cs!.pid] });
  expect(g.status).toBe(201);
  group = g.json.data.id;
  dm = (await alice.post("/api/v1/chat/dm", { to: ids.bob_cs!.pid })).json.data.id;
});

describe("消息互动", () => {
  it("表情回应、引用回复、收藏、仅自己删除", async () => {
    const m = (await send(alice, group, { kind: "text", body: "今晚九点开卖" })).json.data;
    expect((await bob.put(`/api/v1/chat/messages/${m.id}/reactions/heart`, undefined)).status).toBe(200);
    const r2 = await carol.put(`/api/v1/chat/messages/${m.id}/reactions/heart`, undefined);
    expect(r2.json.data.reactions).toEqual([{ emoji: "heart", count: 2, mine: true }]);
    expect((await bob.put(`/api/v1/chat/messages/${m.id}/reactions/poop`, undefined)).status).toBe(422);

    const rep = await send(bob, group, { kind: "text", body: "收到", reply_to: m.id });
    expect(rep.json.data.reply).toMatchObject({ id: m.id, preview: "今晚九点开卖" });

    expect((await bob.put(`/api/v1/chat/messages/${m.id}/favorite`, undefined)).status).toBe(200);
    expect((await bob.get("/api/v1/chat/favorites")).json.data.map((x: { id: string }) => x.id)).toContain(m.id);

    await bob.post(`/api/v1/chat/messages/${m.id}/hide`);
    const bobMsgs = (await bob.get(`/api/v1/chat/conversations/${group}/messages`)).json.data.messages.map((x: { id: string }) => x.id);
    expect(bobMsgs).not.toContain(m.id);
    expect((await bob.get("/api/v1/chat/favorites")).json.data.map((x: { id: string }) => x.id)).not.toContain(m.id);
    const aliceMsgs = (await alice.get(`/api/v1/chat/conversations/${group}/messages`)).json.data.messages.map((x: { id: string }) => x.id);
    expect(aliceMsgs).toContain(m.id);
  });

  it("转发、置顶（只限管理）、搜索", async () => {
    const m = (await send(bob, group, { kind: "text", body: "第三弹卡包组合规则" })).json.data;
    const f = await bob.post(`/api/v1/chat/messages/${m.id}/forward`, { to: [dm] });
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    const last = (await alice.get(`/api/v1/chat/conversations/${dm}/messages`)).json.data.messages.at(-1);
    expect(last).toMatchObject({ body: "第三弹卡包组合规则", forwarded: true });
    // carol 不在私信里：转不过去
    expect((await carol.post(`/api/v1/chat/messages/${m.id}/forward`, { to: [dm] })).status).toBe(403);

    expect((await bob.post(`/api/v1/chat/conversations/${group}/pin-message`, { message_id: m.id })).status).toBe(403);
    expect((await alice.post(`/api/v1/chat/conversations/${group}/pin-message`, { message_id: m.id })).status).toBe(200);
    expect((await carol.get(`/api/v1/chat/conversations/${group}`)).json.data.pinned_message.id).toBe(m.id);

    expect((await carol.get(`/api/v1/chat/conversations/${group}/search?q=${encodeURIComponent("卡包")}`)).json.data.map((x: { id: string }) => x.id)).toContain(m.id);
    const all = (await alice.get(`/api/v1/chat/search?q=${encodeURIComponent("卡包组合")}`)).json.data;
    expect(all.length).toBeGreaterThanOrEqual(2);
  });

  it("私信已读：对方读到哪里", async () => {
    const m = (await send(alice, dm, { kind: "text", body: "看到了吗" })).json.data;
    expect((await alice.get(`/api/v1/chat/conversations/${dm}/messages`)).json.data.peer_read_seq).toBeLessThan(m.seq);
    await bob.post(`/api/v1/chat/conversations/${dm}/read`, { seq: m.seq });
    expect((await alice.get(`/api/v1/chat/conversations/${dm}/messages`)).json.data.peer_read_seq).toBe(m.seq);
  });
});

describe("群管理与拍一拍", () => {
  it("禁言成员后发不出消息；解除后恢复", async () => {
    expect((await bob.post(`/api/v1/chat/conversations/${group}/members/${ids.carol_cs!.pid}/mute`, { minutes: 10 })).status).toBe(403);
    expect((await alice.post(`/api/v1/chat/conversations/${group}/members/${ids.carol_cs!.pid}/mute`, { minutes: 10 })).status).toBe(200);
    expect((await send(carol, group, { kind: "text", body: "hi" })).status).toBe(403);
    await alice.post(`/api/v1/chat/conversations/${group}/members/${ids.carol_cs!.pid}/mute`, { minutes: 0 });
    expect((await send(carol, group, { kind: "text", body: "hi" })).status).toBe(201);
  });

  it("拍一拍产生系统消息；群昵称", async () => {
    expect((await bob.post(`/api/v1/chat/conversations/${group}/pat`, { to: ids.alice_cs!.pid })).status).toBe(200);
    const last = (await alice.get(`/api/v1/chat/conversations/${group}/messages`)).json.data.messages.at(-1);
    expect(last.kind).toBe("system");
    expect(last.body).toBe("bob_cs昵称 拍了拍 alice_cs昵称");
    expect((await bob.put(`/api/v1/chat/conversations/${group}/nickname`, { nickname: "小波" })).status).toBe(200);
    const me = (await alice.get(`/api/v1/chat/conversations/${group}`)).json.data.members.find((x: { profile_id: string }) => x.profile_id === ids.bob_cs!.pid);
    expect(me.nickname).toBe("小波");
  });
});

describe("积分红包", () => {
  it("拼手气：扣积分、每人领一次、总数不超发、领完不能再领", async () => {
    await grant("alice_cs", 500);
    const before = await balance("alice_cs");
    const rp = await alice.post(`/api/v1/chat/conversations/${group}/redpackets`, { mode: "lucky", total: 100, count: 2, greeting: "开卖快乐" });
    expect(rp.status, JSON.stringify(rp.json)).toBe(201);
    expect(await balance("alice_cs")).toBe(before - 100);
    const b1 = await bob.post(`/api/v1/chat/redpackets/${rp.json.data.id}/open`);
    expect(b1.json.data.my_points).toBeGreaterThan(0);
    const again = await bob.post(`/api/v1/chat/redpackets/${rp.json.data.id}/open`);
    expect(again.json.data.my_points).toBe(b1.json.data.my_points);
    const c1 = await carol.post(`/api/v1/chat/redpackets/${rp.json.data.id}/open`);
    expect(b1.json.data.my_points + c1.json.data.my_points).toBe(100);
    expect(c1.json.data.remaining_count).toBe(0);
    const late = await alice.post(`/api/v1/chat/redpackets/${rp.json.data.id}/open`);
    expect(late.json.data.my_points).toBeNull();
    // 「某某领取了某某的红包」只有领的人和发红包的人看得到（跟微信一样）；红包详情里的明细大家都能看
    const notes = async (who: typeof alice) => ((await who.get(`/api/v1/chat/conversations/${group}/messages`)).json.data.messages as { kind: string; body: string }[])
      .filter((m) => m.kind === "system" && m.body.includes("领取了")).map((m) => m.body);
    const forAlice = await notes(alice), forBob = await notes(bob), forCarol = await notes(carol);
    expect(forAlice).toHaveLength(2);
    expect(forBob).toHaveLength(1);
    expect(forCarol).toHaveLength(1);
    expect(forBob[0]).not.toBe(forCarol[0]);
  });

  it("积分不够发不了；过期没领完的退回", async () => {
    expect((await carol.post(`/api/v1/chat/conversations/${group}/redpackets`, { mode: "equal", total: 999, count: 1 })).status).not.toBe(201);
    const before = await balance("alice_cs");
    const rp = await alice.post(`/api/v1/chat/conversations/${group}/redpackets`, { mode: "equal", total: 10, count: 3 });
    expect(rp.status).toBe(201);
    expect(await balance("alice_cs")).toBe(before - 30);
    await bob.post(`/api/v1/chat/redpackets/${rp.json.data.id}/open`);
    await db().prepare(`UPDATE chat_redpackets SET expires_at = 1 WHERE id = ?1`).bind(rp.json.data.id).run();
    expect(await refundExpiredRedpackets(env as never, Date.now())).toBeGreaterThanOrEqual(1);
    expect(await balance("alice_cs")).toBe(before - 10);
    expect(await refundExpiredRedpackets(env as never, Date.now())).toBe(0);
  });
});