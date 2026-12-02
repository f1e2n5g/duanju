import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";

// 0044：弹幕——发送、弹幕池、本人删除、禁言、刷屏限制、后台隐藏
let owner: Client;
let alice: Client;
let bob: Client;
let contentId: string;

async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `dm-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  expect(r.status).toBe(201);
  return c;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_dm");
  await db().prepare(`UPDATE site_settings SET value_json = '"post_moderation"' WHERE key IN ('community.comment_review_mode','community.post_review_mode')`).run();
  alice = await member("alice_dm");
  bob = await member("bob_dm");
  const p = await alice.post("/api/v1/community/posts", { title: "弹幕测试", body_text: "用来测试弹幕的内容", series_id: null, media_ids: [] });
  expect(p.status).toBe(201);
  contentId = p.json.data.post_id;
});

describe("弹幕", () => {
  let aliceDm: string;

  it("发送后进入弹幕池，按时间点排序，本人标记为 1；换行被清掉", async () => {
    const a = await alice.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 5000, text: "武哥\n好帅", mode: 0, color: 0xffffff });
    expect(a.status).toBe(201);
    aliceDm = a.json.data.item[0];
    expect(a.json.data.item[4]).toBe("武哥 好帅");
    // 彩色要先解锁「纯色」：没解锁被拒；发分后解锁再发
    const locked = await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1200, text: "前排", mode: 1, color: 0xfe0302 });
    expect(locked.status).toBe(403);
    expect(locked.json.error.details.reason).toBe("danmaku_color_locked");
    const bobId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'bob_dm'`).first<{ id: string }>())!.id;
    await owner.reauth(PASSWORD);
    expect((await owner.post(`/api/v1/admin/users/${bobId}/points`, { delta: 450, reason: "测试发分" })).status).toBe(200);
    expect((await bob.post("/api/v1/danmaku/unlocks", { feature: "danmaku_rainbow", cost: 300 })).json.error.details.reason).toBe("unlock_requires");
    expect((await bob.post("/api/v1/danmaku/unlocks", { feature: "danmaku_color", cost: 1 })).status).toBe(409);
    const un = await bob.post("/api/v1/danmaku/unlocks", { feature: "danmaku_color", cost: 100 });
    expect(un.status).toBe(201);
    expect(un.json.data.balance).toBe(350);
    expect((await bob.post("/api/v1/danmaku/unlocks", { feature: "danmaku_color", cost: 100 })).json.data.already).toBe(true);
    expect((await bob.get("/api/v1/danmaku/unlocks")).json.data.balance).toBe(350);
    const b = await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1200, text: "前排", mode: 1, color: 0xfe0302 });
    expect(b.status).toBe(201);
    const list = (await alice.get(`/api/v1/contents/${contentId}/danmaku`)).json.data.items as [string, number, number, number, string, number][];
    expect(list.map((x) => x[1])).toEqual([1200, 5000]);
    expect(list.find((x) => x[0] === aliceDm)![5]).toBe(1);
    expect(list.find((x) => x[4] === "前排")![5]).toBe(0);
  });

  it("校验：空白、超长、未解锁的颜色与七彩、未登录、同句 30 秒内重复", async () => {
    expect((await alice.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1, text: "   " })).status).toBe(422);
    expect((await alice.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1, text: "长".repeat(41) })).status).toBe(422);
    expect((await alice.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1, text: "颜色", color: 0x123456 })).status).toBe(403);
    expect((await alice.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1, text: "七彩", fx: 1 })).json.error.details.reason).toBe("danmaku_rainbow_locked");
    expect((await alice.post("/api/v1/danmaku/unlocks", { feature: "danmaku_color", cost: 100 })).status).toBe(409); // 积分不足
    expect((await new Client().post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 1, text: "游客" })).status).toBe(401);
    // 同一句 30 秒内再发：拒绝（上一用例里重新验证密码会推进测试时钟，所以这里现发一句）
    const first = await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 9000, text: "重复一下" });
    expect(first.status).toBe(201);
    expect((await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 9500, text: "重复一下" })).status).toBe(429);
    expect((await bob.del(`/api/v1/danmaku/${first.json.data.item[0]}`)).status).toBe(200);
    expect((await alice.post(`/api/v1/contents/ct_doesnotexist00000000/danmaku`, { t_ms: 1, text: "不存在" })).status).toBe(404);
  });

  it("只能删自己的；工作人员可隐藏任何人的，并写入审计", async () => {
    expect((await bob.del(`/api/v1/danmaku/${aliceDm}`)).status).toBe(403);
    const bobDm = ((await bob.get(`/api/v1/contents/${contentId}/danmaku`)).json.data.items as [string, number, number, number, string, number][]).find((x) => x[5] === 1)![0];
    expect((await bob.del(`/api/v1/danmaku/${bobDm}`)).status).toBe(200);
    const adm = await owner.get("/api/v1/admin/danmaku");
    expect(adm.status).toBe(200);
    expect(adm.json.data.items.map((x: { id: string }) => x.id)).toEqual([aliceDm]);
    expect((await owner.post(`/api/v1/admin/danmaku/${aliceDm}/hide`, { hidden: true, reason: "测试" })).status).toBe(200);
    expect((await alice.get(`/api/v1/contents/${contentId}/danmaku`)).json.data.items.length).toBe(0);
    const au = await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'danmaku.hidden' AND target_id = ?1`).bind(aliceDm).first<{ n: number }>();
    expect(au!.n).toBe(1);
    expect((await owner.post(`/api/v1/admin/danmaku/${aliceDm}/hide`, { hidden: false })).status).toBe(200);
    expect((await alice.get(`/api/v1/contents/${contentId}/danmaku`)).json.data.items.length).toBe(1);
    expect((await alice.get("/api/v1/admin/danmaku")).status).toBe(403);
  });

  it("被禁言或关闭评论时不能发弹幕", async () => {
    await db().prepare(`UPDATE users SET muted_until = ?1 WHERE login_name = 'bob_dm'`).bind(Date.now() + 86_400_000).run();
    expect((await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 3000, text: "禁言中" })).status).toBe(403);
    await db().prepare(`UPDATE site_settings SET value_json = 'false' WHERE key = 'community.comments_enabled'`).run();
    expect((await alice.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 3000, text: "关闭了" })).status).toBe(422);
    await db().prepare(`UPDATE site_settings SET value_json = 'true' WHERE key = 'community.comments_enabled'`).run();
  });

  it("解锁七彩后可发七彩动态弹幕（第 7 位为 1），自选颜色也可以", async () => {
    await db().prepare(`UPDATE users SET muted_until = NULL WHERE login_name = 'bob_dm'`).run();
    const r = await bob.post("/api/v1/danmaku/unlocks", { feature: "danmaku_rainbow", cost: 300 });
    expect(r.status).toBe(201);
    expect(r.json.data.balance).toBe(50);
    const fx = await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 4000, text: "七彩来了", fx: 1 });
    expect(fx.status).toBe(201);
    expect(fx.json.data.item[6]).toBe(1);
    expect((await bob.post(`/api/v1/contents/${contentId}/danmaku`, { t_ms: 4100, text: "自选色", color: 0x123456 })).status).toBe(201);
    const list = (await alice.get(`/api/v1/contents/${contentId}/danmaku`)).json.data.items as unknown[][];
    expect(list.find((x) => x[4] === "七彩来了")![6]).toBe(1);
    expect(list.find((x) => x[4] === "自选色")!.length).toBe(6);
    const led = await db().prepare(`SELECT SUM(delta) AS s FROM points_ledger WHERE source_key LIKE 'unlock:%'`).first<{ s: number }>();
    expect(led!.s).toBe(-400);
  });
});
