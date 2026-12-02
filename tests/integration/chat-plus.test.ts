import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";

// 聊天室加强：@ 提及、群号 + 入群密码、积分商城贴图、短视频（站主 2026-11-28）
let owner: Client;
let alice: Client;
let bob: Client;
let carol: Client;
const ids: Record<string, { uid: string; pid: string }> = {};

async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `chatp-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `${login}昵称` });
  expect(r.status).toBe(201);
  const u = await db().prepare(`SELECT id, default_identity_id AS pid FROM users WHERE login_name = ?1`).bind(login).first<{ id: string; pid: string }>();
  ids[login] = { uid: u!.id, pid: u!.pid };
  return c;
}
const send = (c: Client, conv: string, body: Record<string, unknown>) => c.post(`/api/v1/chat/conversations/${conv}/messages`, body);

let group = "";
beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_chatp");
  alice = await member("alice_cp");
  bob = await member("bob_cp");
  carol = await member("carol_cp");
  const g = await alice.post("/api/v1/chat/groups", { title: "测试小群", members: [ids.bob_cp!.pid] });
  expect(g.status).toBe(201);
  group = g.json.data.id;
});

describe("@ 提到某人", () => {
  it("只能 @ 群里的人；被 @ 的人列表显示「有人@我」，读完消失", async () => {
    const m = await send(alice, group, { kind: "text", body: "@bob_cp昵称 @carol_cp昵称 来看", mentions: [ids.bob_cp!.pid, ids.carol_cp!.pid] });
    expect(m.status, JSON.stringify(m.json)).toBe(201);
    // carol 不在群里，不会被记进提及
    expect(m.json.data.mentions.map((x: { name: string }) => x.name)).toEqual(["bob_cp昵称"]);
    const list = (await bob.get("/api/v1/chat/conversations")).json.data.find((c: { id: string }) => c.id === group);
    expect(list.mentioned).toBe(true);
    const msgs = (await bob.get(`/api/v1/chat/conversations/${group}/messages`)).json.data.messages;
    const last = msgs.at(-1);
    expect(last.mentions_me).toBe(true);
    await bob.post(`/api/v1/chat/conversations/${group}/read`, { seq: last.seq });
    expect((await bob.get("/api/v1/chat/conversations")).json.data.find((c: { id: string }) => c.id === group).mentioned).toBe(false);
  });

  it("@所有人 只限群主 / 管理员", async () => {
    const byMember = await send(bob, group, { kind: "text", body: "@所有人 开会", mentions: ["all"] });
    expect(byMember.json.data.mention_all).toBe(false);
    const byOwner = await send(alice, group, { kind: "text", body: "@所有人 开会", mentions: ["all"] });
    expect(byOwner.json.data.mention_all).toBe(true);
    expect((await bob.get("/api/v1/chat/conversations")).json.data.find((c: { id: string }) => c.id === group).mentioned).toBe(true);
  });
});

describe("群号 + 入群密码", () => {
  it("没设密码只能被邀请；设了密码后输入群号和密码就能加入；密码错误被拒", async () => {
    const d = await alice.get(`/api/v1/chat/conversations/${group}`);
    const no = d.json.data.group_no;
    expect(no).toBeGreaterThan(100000);
    expect(d.json.data.has_password).toBe(false);
    const look = await carol.get(`/api/v1/chat/groups/lookup?no=${no}`);
    expect(look.json.data).toMatchObject({ id: group, has_password: false, joinable: false, joined: false });
    expect((await carol.post(`/api/v1/chat/conversations/${group}/join`, {})).status).toBe(403);
    // 普通成员不能设密码
    expect((await bob.patch(`/api/v1/chat/conversations/${group}`, { join_password: "1234" })).status).toBe(403);
    expect((await alice.patch(`/api/v1/chat/conversations/${group}`, { join_password: "wkkw2026" })).status).toBe(200);
    expect((await carol.get(`/api/v1/chat/groups/lookup?no=${no}`)).json.data).toMatchObject({ has_password: true, joinable: true });
    const bad = await carol.post(`/api/v1/chat/conversations/${group}/join`, { password: "wrong-pw" });
    expect(bad.status).toBe(422);
    const ok = await carol.post(`/api/v1/chat/conversations/${group}/join`, { password: "wkkw2026" });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const after = await carol.get(`/api/v1/chat/conversations/${group}`);
    expect(after.status).toBe(200);
    expect(after.json.data.member_count).toBe(3);
    // 取消密码后又只能邀请
    expect((await alice.patch(`/api/v1/chat/conversations/${group}`, { join_password: "" })).status).toBe(200);
    expect((await owner.get(`/api/v1/chat/groups/lookup?no=${no}`)).json.data.joinable).toBe(false);
  });
});

describe("贴图", () => {
  it("兑换过的表情可以发；没兑换的不能发；群成员看得到发出的贴图", async () => {
    const now = Date.now();
    await db().prepare(`INSERT INTO rewards (id, title, category, cost, status, pack_key, sticker_keys, version, created_at, updated_at) VALUES ('rw_chatsticker001', '测试表情', 'wechat', 100, 'on_sale', 'k', '["rewards/test/01.gif","rewards/test/02.png"]', 1, ?1, ?1)`).bind(now).run();
    await (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET.put("rewards/test/01.gif", new Uint8Array([71, 73, 70, 56, 57, 97]), { httpMetadata: { contentType: "image/gif" } });
    // 预设表情：人人免费可用，也能发
    const pre = (await alice.get("/api/v1/chat/stickers")).json.data;
    expect(pre.map((p: { pack: string }) => p.pack)).toEqual(["df_duo1", "df_duo2"]);
    expect(pre[0].stickers).toHaveLength(12);
    expect(pre[1].stickers).toHaveLength(10);
    await (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET.put("chat-stickers/default/duo1/01.png", new Uint8Array([137, 80, 78, 71]), { httpMetadata: { contentType: "image/png" } });
    expect((await bob.get(pre[0].stickers[0].url)).status).toBe(200);
    const d = await send(bob, group, { kind: "sticker", sticker: { pack: "df_duo1", n: 0 } });
    expect(d.status, JSON.stringify(d.json)).toBe(201);
    const no = await send(alice, group, { kind: "sticker", sticker: { pack: "rd_notmine00000001", n: 0 } });
    expect(no.status).toBe(403);
    await db().prepare(`INSERT INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2) ON CONFLICT DO NOTHING`).bind(ids.alice_cp!.uid, now).run();
    await db().prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES ('pl_chatsticker001', ?1, 100, 'adjustment', 'test:chat', '测试', ?2)`).bind(ids.alice_cp!.uid, now).run();
    await db().prepare(`INSERT INTO reward_redemptions (id, reward_id, user_id, reward_version, title_snapshot, cost, code, status, idempotency_key, ledger_id, created_at) VALUES ('rd_chatsticker0001', 'rw_chatsticker001', ?1, 1, '测试表情', 100, 'CHATSTK1', 'fulfilled', 'chatstk', 'pl_chatsticker001', ?2)`).bind(ids.alice_cp!.uid, now).run();
    const packs = (await alice.get("/api/v1/chat/stickers")).json.data;
    expect(packs).toHaveLength(3);
    packs.splice(0, 2);
    expect(packs[0].stickers[0].animated).toBe(true);
    expect((await alice.get(packs[0].stickers[0].url)).status).toBe(200);
    // 别人不能直接读她的贴图面板
    expect((await bob.get(packs[0].stickers[0].url)).status).toBe(404);
    const s = await send(alice, group, { kind: "sticker", sticker: { pack: "rd_chatsticker0001", n: 0 } });
    expect(s.status, JSON.stringify(s.json)).toBe(201);
    expect(s.json.data.sticker.animated).toBe(true);
    // 群里的 bob 没兑换过，也看得到发出来的贴图；群外的人看不到
    expect((await bob.get(s.json.data.sticker.url)).status).toBe(200);
    expect((await owner.get(s.json.data.sticker.url)).status).toBe(404);
    expect((await bob.get("/api/v1/chat/conversations")).json.data.find((c: { id: string }) => c.id === group).last_preview).toContain("[表情]");
  });
});

describe("短视频", () => {
  it("60 秒内的 MP4 可以发；超过 60 秒或不是视频被拒", async () => {
    const mp4 = new Uint8Array(64);
    mp4.set([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109], 0); // ....ftypisom
    const up = await alice.put(`/api/v1/chat/conversations/${group}/media?kind=video`, mp4, { "X-Duration-Ms": "12000", "X-Width": "720", "X-Height": "1280" });
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    const v = await send(alice, group, { kind: "video", media_id: up.json.data.id });
    expect(v.status).toBe(201);
    expect(v.json.data.media.kind).toBe("video");
    expect((await bob.get(v.json.data.media.url)).status).toBe(200);
    expect((await alice.put(`/api/v1/chat/conversations/${group}/media?kind=video`, mp4, { "X-Duration-Ms": "90000" })).status).toBe(422);
    expect((await alice.put(`/api/v1/chat/conversations/${group}/media?kind=video`, new Uint8Array(64).fill(7), { "X-Duration-Ms": "5000" })).status).toBe(415);
  });
});
