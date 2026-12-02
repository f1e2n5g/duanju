import { beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { Client, ORIGIN, PASSWORD, db, makeOwner, startClock } from "./helpers";

// 私信与群聊（站主 2026-11-28）
let owner: Client;
let alice: Client;
let bob: Client;
let carol: Client;

async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `chat-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `${login}昵称` });
  expect(r.status).toBe(201);
  return c;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_chat");
  alice = await member("alice_chat");
  bob = await member("bob_chat");
  carol = await member("carol_chat");
});

const send = (c: Client, conv: string, body: Record<string, unknown>) => c.post(`/api/v1/chat/conversations/${conv}/messages`, body);

describe("私信", () => {
  let dm = "";
  it("任何会员都能私信；对方看到未读，读完清零；同一对只有一个会话", async () => {
    const r = await alice.post("/api/v1/chat/dm", { to: "bob_chat" });
    expect(r.status).toBeLessThan(300);
    dm = r.json.data.id;
    expect((await bob.post("/api/v1/chat/dm", { to: "alice_chat" })).json.data.id).toBe(dm);
    // 还没发消息：对方列表里看不到
    expect((await bob.get("/api/v1/chat/conversations")).json.data).toEqual([]);
    const m1 = await send(alice, dm, { kind: "text", body: "  你好呀 😀  ", client_id: "abcdefgh1234" });
    expect(m1.status).toBe(201);
    expect(m1.json.data).toMatchObject({ kind: "text", body: "你好呀 😀", mine: true, seq: 1 });
    // 网络重试：同一个 client_id 不重复
    expect((await send(alice, dm, { kind: "text", body: "你好呀 😀", client_id: "abcdefgh1234" })).json.data.id).toBe(m1.json.data.id);
    expect((await bob.get("/api/v1/chat/unread")).json.data.unread).toBe(1);
    expect((await alice.get("/api/v1/chat/unread")).json.data.unread).toBe(0);
    const list = (await bob.get("/api/v1/chat/conversations")).json.data;
    expect(list[0]).toMatchObject({ id: dm, kind: "dm", title: "alice_chat昵称", unread: 1, last_preview: "你好呀 😀" });
    const msgs = (await bob.get(`/api/v1/chat/conversations/${dm}/messages`)).json.data;
    expect(msgs.messages.map((x: { body: string }) => x.body)).toEqual(["你好呀 😀"]);
    expect(msgs.messages[0].mine).toBe(false);
    await bob.post(`/api/v1/chat/conversations/${dm}/read`, { seq: 1 });
    expect((await bob.get("/api/v1/chat/unread")).json.data.unread).toBe(0);
    // 外人看不到
    expect((await carol.get(`/api/v1/chat/conversations/${dm}/messages`)).status).toBe(404);
  });

  it("撤回只限 2 分钟内自己的消息；举报后工作人员可撤回并禁言", async () => {
    const m = (await send(bob, dm, { kind: "text", body: "广告：加我微信" })).json.data;
    expect((await alice.post(`/api/v1/chat/messages/${m.id}/recall`)).status).toBe(403);
    expect((await alice.post(`/api/v1/chat/messages/${m.id}/report`, { reason: "spam", detail: "发广告" })).status).toBe(201);
    const ov = (await owner.get("/api/v1/admin/chat/overview")).json.data;
    const rep = ov.reports.find((r: { message_id: string }) => r.message_id === m.id);
    expect(rep).toMatchObject({ body: "广告：加我微信", status: "open", sender_login: "bob_chat" });
    expect((await alice.get("/api/v1/admin/chat/overview")).status).toBe(403);
    expect((await owner.post(`/api/v1/admin/chat/reports/${rep.id}/resolve`, { action: "recall_mute", mute_days: 3 })).status).toBe(200);
    const after = (await alice.get(`/api/v1/chat/conversations/${dm}/messages`)).json.data.messages.at(-1);
    expect(after).toMatchObject({ id: m.id, recalled: true, body: "" });
    const muted = await send(bob, dm, { kind: "text", body: "我又来了" });
    expect(muted.status).toBe(403);
    await db().prepare(`UPDATE users SET muted_until = NULL WHERE login_name = 'bob_chat'`).run();
  });

  it("拉黑后对方发不出去；解除后恢复", async () => {
    expect((await bob.post("/api/v1/chat/blocks", { to: "alice_chat" })).status).toBe(200);
    const r = await send(alice, dm, { kind: "text", body: "在吗" });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.json)).toContain("对方已拒收");
    expect((await send(bob, dm, { kind: "text", body: "hi" })).status).toBe(403);
    expect((await bob.get("/api/v1/chat/blocks")).json.data[0].name).toBe("alice_chat昵称");
    await bob.del("/api/v1/chat/blocks/alice_chat");
    expect((await send(alice, dm, { kind: "text", body: "在吗" })).status).toBe(201);
  });

  it("图片 / 语音只有会话成员能看；分享卡片由服务器查标题", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
    const up = await alice.put(`/api/v1/chat/conversations/${dm}/media?kind=image`, png, { "X-Width": "1", "X-Height": "1" });
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    const msg = (await send(alice, dm, { kind: "image", media_id: up.json.data.id })).json.data;
    expect(msg.media.url).toBe(`/api/v1/chat/media/${up.json.data.id}`);
    expect((await bob.req("GET", msg.media.url)).status).toBe(200);
    expect((await carol.req("GET", msg.media.url)).status).toBe(404);
    // 别人的附件不能拿来发
    expect((await send(bob, dm, { kind: "image", media_id: up.json.data.id })).status).toBe(422);
    const voice = await alice.put(`/api/v1/chat/conversations/${dm}/media?kind=voice`, new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xfb]), { "X-Duration-Ms": "3200" });
    expect(voice.status, JSON.stringify(voice.json)).toBe(201);
    expect((await send(alice, dm, { kind: "voice", media_id: voice.json.data.id })).json.data.media.duration_ms).toBe(3200);
    expect((await send(alice, dm, { kind: "share", share: { type: "novel", id: "nv_doesnotexist0000" } })).status).toBe(404);
    expect((await bob.get("/api/v1/chat/conversations")).json.data[0].last_preview).toBe("[语音]");
  });
});

describe("群聊", () => {
  let g = "";
  it("会员建小群并邀请好友；新成员入群；群主可改名、全员禁言；成员退群", async () => {
    const r = await alice.post("/api/v1/chat/groups", { title: "凯哥后援会", members: ["bob_chat"] });
    expect(r.status).toBe(201);
    g = r.json.data.id;
    const d = (await bob.get(`/api/v1/chat/conversations/${g}`)).json.data;
    expect(d).toMatchObject({ kind: "group", title: "凯哥后援会", member_count: 2, max_members: 50 });
    expect(d.me.role).toBe("member");
    const first = (await bob.get(`/api/v1/chat/conversations/${g}/messages`)).json.data.messages;
    expect(first[0]).toMatchObject({ kind: "system" });
    expect(first[0].body).toContain("创建了群聊");
    // 普通成员也能邀请（与微信一致）
    expect((await bob.post(`/api/v1/chat/conversations/${g}/members`, { members: ["carol_chat"] })).json.data.added).toBe(1);
    expect((await send(carol, g, { kind: "text", body: "大家好" })).status).toBe(201);
    expect((await alice.get("/api/v1/chat/conversations")).json.data.find((x: { id: string }) => x.id === g).last_preview).toBe("carol_chat昵称：大家好");
    // 改名 / 全员禁言只能群主或管理员
    expect((await bob.patch(`/api/v1/chat/conversations/${g}`, { title: "改名" })).status).toBe(403);
    expect((await alice.patch(`/api/v1/chat/conversations/${g}`, { title: "武凯后援会", mute_all: true })).status).toBe(200);
    expect((await send(carol, g, { kind: "text", body: "还能说话吗" })).status).toBe(403);
    expect((await send(alice, g, { kind: "text", body: "群主可以" })).status).toBe(201);
    await alice.patch(`/api/v1/chat/conversations/${g}`, { mute_all: false });
    // 移出 / 退群
    expect((await bob.del(`/api/v1/chat/conversations/${g}/members/carol_chat`)).status).toBe(403);
    expect((await alice.del(`/api/v1/chat/conversations/${g}/members/carol_chat`)).status).toBe(200);
    expect((await carol.get(`/api/v1/chat/conversations/${g}/messages`)).status).toBe(404);
    expect((await bob.del(`/api/v1/chat/conversations/${g}/members/me`)).status).toBe(200);
    expect((await alice.get(`/api/v1/chat/conversations/${g}`)).json.data.member_count).toBe(1);
  });

  it("官方群：后台建立，会员自由加入，入群前的消息看不到", async () => {
    const r = await owner.post("/api/v1/admin/chat/groups", { title: "武凯凯武官方群", announcement: "欢迎" });
    expect(r.status).toBe(201);
    const og = r.json.data.id;
    await send(owner, og, { kind: "text", body: "早期消息" });
    const list = (await alice.get("/api/v1/chat/groups/official")).json.data;
    expect(list.find((x: { id: string }) => x.id === og)).toMatchObject({ title: "武凯凯武官方群", joined: false });
    expect((await alice.post(`/api/v1/chat/conversations/${og}/join`)).status).toBe(200);
    expect((await alice.get(`/api/v1/chat/conversations/${og}/messages`)).json.data.messages.some((m: { body: string }) => m.body === "早期消息")).toBe(false);
    expect((await send(alice, og, { kind: "text", body: "我来了" })).status).toBe(201);
    // 会员小群不能自行加入
    expect((await carol.post(`/api/v1/chat/conversations/${g}/join`)).status).toBe(403);
    // 官方群全员禁言（后台）
    expect((await owner.patch(`/api/v1/admin/chat/groups/${og}`, { mute_all: true })).status).toBe(200);
    expect((await send(alice, og, { kind: "text", body: "禁言中" })).status).toBe(403);
  });

  it("实时连接：成员可升级 WebSocket，外人不行", async () => {
    const dmId = (await alice.post("/api/v1/chat/dm", { to: "bob_chat" })).json.data.id;
    const ok = await SELF.fetch(`${ORIGIN}/api/v1/chat/conversations/${dmId}/ws`, { headers: { Upgrade: "websocket", Cookie: alice.cookie, Origin: ORIGIN } });
    expect(ok.status).toBe(101);
    ok.webSocket?.accept();
    ok.webSocket?.close();
    const no = await SELF.fetch(`${ORIGIN}/api/v1/chat/conversations/${dmId}/ws`, { headers: { Upgrade: "websocket", Cookie: carol.cookie, Origin: ORIGIN } });
    expect(no.status).toBe(404);
  });
});
it("成人限定聊天室与放行接口已移除",async()=>{
  const uid=(await alice.get("/api/v1/me")).json.data.user_id;
  for(const path of ["/api/v1/adult-chat","/api/v1/adult-chat/verification"]) expect((await alice.get(path)).status).toBe(404);
  expect((await alice.post("/api/v1/adult-chat/enter",{})).status).toBe(404);
  expect((await owner.post("/api/v1/admin/night/chat-access/"+uid,{verified:true})).status).toBe(404);
  expect((await owner.post("/api/v1/admin/night/access/"+uid,{allowed:true})).status).toBe(404);
  expect((await alice.get("/api/v1/night/posts")).status).toBe(404);
});
it("三条不同消息触发三天禁言，同一消息重复举报只计一次，站长可解除", async()=>{
  const room=(await carol.post("/api/v1/chat/dm",{to:"alice_chat"})).json.data.id;
  for(let i=0;i<3;i++){
    const sent=await send(carol,room,{kind:"text",body:"巡查测试"+i});
    expect(sent.status).toBe(201);
    const path="/api/v1/chat/messages/"+sent.json.data.id+"/report";
    expect((await alice.post(path,{reason:"spam"})).status).toBe(201);
    expect((await alice.post(path,{reason:"spam"})).status).toBe(201);
    const last=(await alice.get("/api/v1/chat/conversations/"+room+"/messages")).json.data.messages.at(-1);
    expect(last).toMatchObject({recalled:true,body:"",report_notice:"alice_chat昵称"});
  }
  expect((await send(carol,room,{kind:"text",body:"禁言中"})).status).toBe(403);
  const uid=(await carol.get("/api/v1/me")).json.data.user_id;
  const row=await db().prepare("SELECT until_ms-(SELECT MAX(created) FROM chat_report_strikes WHERE sender=?1) AS duration FROM chat_report_mutes WHERE sender=?1").bind(uid).first<{duration:number}>();
  expect(row?.duration).toBe(3*86400000);
  expect((await owner.post("/api/v1/admin/chat/patrol",{action:"unmute",id:uid})).status).toBe(200);
  expect((await send(carol,room,{kind:"text",body:"恢复发言"})).status).toBe(201);
});
it("站长关键词巡查可去重和处罚",async()=>{
  const room=(await carol.post("/api/v1/chat/dm",{to:"alice_chat"})).json.data.id;
  await send(carol,room,{kind:"text",body:"巡查样本甲"});
  const path="/api/v1/admin/chat/patrol",query={term:"巡查样本甲",hours:24};
  expect((await carol.post(path+"/scan",query)).status).toBe(403);
  expect((await owner.post(path+"/scan",query)).json.data.added).toBe(1);
  expect((await owner.post(path+"/scan",query)).json.data.added).toBe(0);
  const item=(await owner.get(path)).json.data.cases[0];
  expect((await owner.post(path+"/"+item.id+"/mute",{days:2})).status).toBe(200);
  expect((await send(carol,room,{kind:"text",body:"不可发送"})).status).toBe(403);
});
it("晒卡每天三张，私信与群聊共享，转发计数且撤回不返还",async()=>{
  const uid=(await owner.get("/api/v1/me")).json.data.user_id;
  const copy="cc_testshowcase00000001";
  await db().prepare("INSERT INTO card_copies(id,card_id,serial,owner_id,obtained_via,obtained_at,created_at) SELECT ?,id,1,?,'staff',1,1 FROM cards WHERE rarity='SR' LIMIT 1").bind(copy,uid).run();
  const dm=(await owner.post("/api/v1/chat/dm",{to:"alice_chat"})).json.data.id;
  const group=(await owner.post("/api/v1/chat/groups",{title:"晒卡群",members:["alice_chat"]})).json.data.id;
  const share={kind:"share",share:{type:"card",id:copy}};
  const first=await send(owner,dm,{...share,client_id:"showcase-0000001"});
  expect(first.status).toBe(201);
  await send(owner,dm,{...share,client_id:"showcase-0000001"});
  expect((await owner.post("/api/v1/chat/messages/"+first.json.data.id+"/forward",{to:[group]})).status).toBe(200);
  await owner.post("/api/v1/chat/messages/"+first.json.data.id+"/recall",{});
  expect((await owner.get("/api/v1/chat/showcase-quota")).json.data.remaining).toBe(1);
  expect((await send(owner,dm,share)).status).toBe(201);
  expect((await send(owner,group,share)).status).toBe(429);
  expect((await owner.get("/api/v1/chat/showcase-quota")).json.data.remaining).toBe(0);
  expect((await alice.get("/api/v1/chat/showcase-quota")).json.data.remaining).toBe(3);
});
