import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";

// 0014：点数兑换商城 —— 商品、兑换（原子扣分 / 库存 / 限兑 / 幂等）、下载即核销、人工核销、作废退分、活动口令与名单发放
let owner: Client;
const viewers: Client[] = [];
let viewerId: string;

const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x3b]);

async function newViewer(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `l-${login}-000001` });
  const v = new Client();
  await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  return v;
}

async function grant(login: string, points: number) {
  const id = (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>())!.id;
  await owner.reauth(PASSWORD);
  const r = await owner.post(`/api/v1/admin/users/${id}/points`, { delta: points, reason: "测试发分" });
  expect(r.status).toBe(200);
  return id;
}

async function makeReward(body: Record<string, unknown>) {
  const r = await owner.post("/api/v1/admin/rewards", { title: "武凯凯武 GIF 第一弹", category: "gif", cost: 30, ...body });
  expect(r.status).toBe(201);
  const id = r.json.data.id as string;
  expect((await owner.post(`/api/v1/admin/rewards/${id}/status`, { status: "on_sale" })).status).toBe(409); // 没有压缩包不能上架
  expect((await owner.put(`/api/v1/admin/rewards/${id}/pack?name=${encodeURIComponent("武凯凯武表情.zip")}`, ZIP)).status).toBe(200);
  expect((await owner.put(`/api/v1/admin/rewards/${id}/previews`, GIF)).status).toBe(200);
  const on = await owner.post(`/api/v1/admin/rewards/${id}/status`, { status: "on_sale" });
  expect(on.status).toBe(200);
  return on.json.data as { id: string; version: number; cost: number; preview_urls: string[] };
}

const redeem = (c: Client, r: { id: string; version: number; cost: number }, key: string) => c.post(`/api/v1/rewards/${r.id}/redemptions`, { version: r.version, cost: r.cost, idempotency_key: key });

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerl");
  viewers.push(await newViewer("viewerl1"), await newViewer("viewerl2"));
  viewerId = await grant("viewerl1", 100);
});

describe("积分商城：上传与预览", () => {
  it("只接受真正的压缩包 / 图片（按文件头判断）", async () => {
    const r = await owner.post("/api/v1/admin/rewards", { title: "测试", category: "wechat", cost: 10 });
    const id = r.json.data.id;
    expect((await owner.put(`/api/v1/admin/rewards/${id}/pack`, new Uint8Array([1, 2, 3, 4, 5]))).status).toBe(415);
    expect((await owner.put(`/api/v1/admin/rewards/${id}/cover`, ZIP)).status).toBe(415);
    // 会员不能调用后台接口
    expect((await viewers[0]!.put(`/api/v1/admin/rewards/${id}/pack`, ZIP)).status).toBe(403);
  });

  it("在售商品出现在商城，预览图可看；草稿不可见", async () => {
    const r = await makeReward({ title: "预览测试" });
    const list = await viewers[0]!.get("/api/v1/rewards");
    expect(list.json.data.items.some((x: { id: string }) => x.id === r.id)).toBe(true);
    const img = await viewers[0]!.get(r.preview_urls[0]!);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/gif");
    await owner.post(`/api/v1/admin/rewards/${r.id}/status`, { status: "draft" });
    expect((await viewers[1]!.get(r.preview_urls[0]!)).status).toBe(404);
    // 存储路径不外露
    expect(JSON.stringify(list.json)).not.toMatch(/"rewards\/rw_|pack-[a-z0-9]+\.zip/);
  });
});

describe("积分商城：兑换", () => {
  it("扣分、生成核销码；同一次确认重复提交不重复扣分", async () => {
    const r = await makeReward({ cost: 30, per_user_limit: 2 });
    const a = await redeem(viewers[0]!, r, "key-aaaaaaaa");
    expect(a.status).toBe(201);
    expect(a.json.data.redemption.code).toMatch(/^WK[A-Z0-9]{2}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(a.json.data.balance).toBe(70);
    const again = await redeem(viewers[0]!, r, "key-aaaaaaaa");
    expect(again.json.data.replay).toBe(true);
    expect(again.json.data.balance).toBe(70);
    // 第二次（不同确认）可以；第三次超过每人限兑
    expect((await redeem(viewers[0]!, r, "key-bbbbbbbb")).status).toBe(201);
    const third = await redeem(viewers[0]!, r, "key-cccccccc");
    expect(third.status).toBe(409);
    expect(third.json.error.code).toBe("REDEMPTION_LIMIT");
    const bal = await viewers[0]!.get("/api/v1/me/points");
    expect(bal.json.data.available_points).toBe(40);
  });

  it("积分不足：不产生兑换单、不扣分", async () => {
    const r = await makeReward({ cost: 999 });
    const x = await redeem(viewers[1]!, r, "key-poor0001");
    expect(x.status).toBe(409);
    expect(x.json.error.code).toBe("INSUFFICIENT_POINTS");
    const n = await db().prepare(`SELECT COUNT(*) AS n FROM reward_redemptions WHERE reward_id = ?1`).bind(r.id).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("库存：并发兑换不超卖", async () => {
    const r = await makeReward({ cost: 1, stock_total: 3, per_user_limit: 100 });
    await grant("viewerl2", 50);
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => redeem(viewers[1]!, r, `key-stock-${String(i).padStart(4, "0")}`)));
    expect(res.filter((x) => x.status === 201).length).toBe(3);
    expect(res.filter((x) => x.json?.error?.code === "OUT_OF_STOCK").length).toBe(7);
    const row = await db().prepare(`SELECT redeemed_count FROM rewards WHERE id = ?1`).bind(r.id).first<{ redeemed_count: number }>();
    expect(row!.redeemed_count).toBe(3);
    const bal = await viewers[1]!.get("/api/v1/me/points");
    expect(bal.json.data.available_points).toBe(47);
  });

  it("改价后按旧价确认的兑换被拒绝", async () => {
    const r = await makeReward({ cost: 5 });
    await owner.patch(`/api/v1/admin/rewards/${r.id}`, { cost: 6 });
    const x = await redeem(viewers[0]!, r, "key-oldprice");
    expect(x.json.error.code).toBe("REWARD_UNAVAILABLE");
  });
});

describe("积分商城：下载、核销、作废", () => {
  let rid: string;
  let code: string;
  let reward: { id: string; version: number; cost: number };
  beforeAll(async () => {
    reward = await makeReward({ cost: 10 });
    const a = await redeem(viewers[0]!, reward, "key-dl-00001");
    rid = a.json.data.redemption.id;
    code = a.json.data.redemption.code;
  });

  it("只有本人可下载；首次下载自动核销", async () => {
    expect((await viewers[1]!.get(`/api/v1/me/redemptions/${rid}/download`)).status).toBe(404);
    const d = await viewers[0]!.get(`/api/v1/me/redemptions/${rid}/download`);
    expect(d.status).toBe(200);
    expect(d.headers.get("Content-Disposition")).toContain("attachment");
    expect(d.headers.get("Content-Disposition")).toContain(encodeURIComponent("武凯凯武表情.zip"));
    const mine = await viewers[0]!.get("/api/v1/me/redemptions");
    const row = mine.json.data.find((x: { id: string }) => x.id === rid);
    expect(row.status).toBe("fulfilled");
    expect(row.fulfill_method).toBe("download");
  });

  it("后台按核销码查询；人工核销；作废并退分、返还库存", async () => {
    const b = await redeem(viewers[0]!, { ...reward }, "key-dl-00002");
    expect(b.status).toBe(409); // 每人限兑 1
    const q = await owner.get(`/api/v1/admin/redemptions?q=${code.replace(/-/g, "").toLowerCase()}`);
    expect(q.json.data.map((x: { id: string }) => x.id)).toContain(rid);
    expect((await owner.post(`/api/v1/admin/redemptions/${rid}/fulfill`, {})).status).toBe(409); // 已下载核销过
    const before = (await viewers[0]!.get("/api/v1/me/points")).json.data.available_points;
    const v = await owner.post(`/api/v1/admin/redemptions/${rid}/revoke`, { reason: "测试作废", refund: true });
    expect(v.status).toBe(200);
    expect(v.json.data.refunded).toBe(true);
    const after = (await viewers[0]!.get("/api/v1/me/points")).json.data.available_points;
    expect(after).toBe(before + 10);
    expect((await viewers[0]!.get(`/api/v1/me/redemptions/${rid}/download`)).status).toBe(409);
    // 作废后名额释放，可以再兑换
    expect((await redeem(viewers[0]!, reward, "key-dl-00003")).status).toBe(201);
    // 兑换单不可删除
    await expect(db().prepare(`DELETE FROM reward_redemptions WHERE id = ?1`).bind(rid).run()).rejects.toThrow(/APPEND_ONLY/);
  });

  it("已有兑换的商品不能删除", async () => {
    expect((await owner.del(`/api/v1/admin/rewards/${reward.id}`)).status).toBe(409);
  });
});

describe("赚积分：活动", () => {
  it("口令领取每人一次；名额满即停", async () => {
    const cp = await owner.post("/api/v1/admin/campaigns", { title: "开播打卡", points: 15, code: "wkkw2026", max_claims: 1 });
    expect(cp.status).toBe(201);
    expect(cp.json.data.code).toBe("WKKW2026");
    const before = (await viewers[0]!.get("/api/v1/me/points")).json.data.available_points;
    const a = await viewers[0]!.post("/api/v1/campaigns/claim", { code: " wkkw2026 " });
    expect(a.status).toBe(201);
    expect(a.json.data.balance).toBe(before + 15);
    expect((await viewers[0]!.post("/api/v1/campaigns/claim", { code: "WKKW2026" })).json.error.code).toBe("ALREADY_CLAIMED");
    expect((await viewers[1]!.post("/api/v1/campaigns/claim", { code: "WKKW2026" })).json.error.code).toBe("CAMPAIGN_FULL");
    expect((await viewers[1]!.post("/api/v1/campaigns/claim", { code: "NOPE1234" })).json.error.code).toBe("CAMPAIGN_INVALID");
  });

  it("后台按登录名发放：已领跳过、不存在列出", async () => {
    const cp = await owner.post("/api/v1/admin/campaigns", { title: "评选获奖", points: 50 });
    const r = await owner.post(`/api/v1/admin/campaigns/${cp.json.data.id}/awards`, { login_names: ["viewerl1", "ViewerL2", "nobody"] });
    expect(r.status).toBe(200);
    expect(r.json.data.awarded.sort()).toEqual(["viewerl1", "viewerl2"]);
    expect(r.json.data.not_found).toEqual(["nobody"]);
    const again = await owner.post(`/api/v1/admin/campaigns/${cp.json.data.id}/awards`, { login_names: ["viewerl1"] });
    expect(again.json.data.skipped).toEqual(["viewerl1"]);
    const led = await db().prepare(`SELECT COUNT(*) AS n FROM points_ledger WHERE user_id = ?1 AND event_type = 'activity_reward'`).bind(viewerId).first<{ n: number }>();
    expect(led!.n).toBe(2);
  });

  it("活动口令一次发放积分和两张表情，商品无法用积分购买", async () => {
    const r = await makeReward({ title: "口令专享表情", category: "wechat" });
    const cp = await owner.post("/api/v1/admin/campaigns", { title: "番外活动", points: 100, code: "FLOWERTEST" });
    expect(cp.status).toBe(201);
    await db().prepare("UPDATE rewards SET sticker_keys = ?1 WHERE id = ?2")
      .bind(JSON.stringify(["first.gif", "second.gif"]), r.id).run();
    const { MEDIA_BUCKET } = env as unknown as { MEDIA_BUCKET: R2Bucket };
    await Promise.all(["first.gif", "second.gif"].map((key) => MEDIA_BUCKET.put(key, GIF, { httpMetadata: { contentType: "image/gif" } })));
    await db().prepare("INSERT INTO campaign_gifts (campaign_id, reward_id) VALUES (?1, ?2)").bind(cp.json.data.id, r.id).run();
    const buyer = viewers[0]!;
    const access = `/api/v1/me/campaign-gifts/${r.id}`;
    const mall = await new Client().get("/api/v1/rewards");
    expect(mall.json.data.items).toContainEqual(expect.objectContaining({ id: r.id, cost: 0, gift_points: 100, sticker_count: 2 }));
    expect((await buyer.get(`${access}/stickers`)).status).toBe(404);
    expect((await redeem(buyer, r, "paidgift-test-1")).json.error.code).toBe("REWARD_UNAVAILABLE");
    const before = (await buyer.get("/api/v1/me/points")).json.data.available_points;
    const claim = await buyer.post("/api/v1/campaigns/claim", { code: "FlOwErTeSt" });
    expect(claim.status).toBe(201);
    expect(claim.json.data).toMatchObject({ credited: 100, balance: before + 100, gift: { id: r.id, sticker_count: 2 } });
    expect((await buyer.post("/api/v1/campaigns/claim", { code: "flowerTEST" })).json.error.code).toBe("ALREADY_CLAIMED");
    expect((await buyer.get("/api/v1/rewards")).json.data.my_gifts).toContainEqual(expect.objectContaining({ id: r.id, sticker_count: 2 }));
    const stickers = (await buyer.get(`${access}/stickers`)).json.data.stickers as { url: string }[];
    expect(stickers).toHaveLength(2);
    for (const sticker of stickers) {
      const image = await new Client().get(sticker.url);
      expect(image.status).toBe(200);
      expect(image.headers.get("Content-Type")).toBe("image/gif");
    }
    expect((await buyer.get(`${access}/download`)).status).toBe(200);
    expect((await viewers[1]!.get(`${access}/stickers`)).status).toBe(404);
    expect((await owner.post(`/api/v1/admin/campaigns/${cp.json.data.id}/end`, {})).status).toBe(200);
    expect((await buyer.get(`${access}/stickers`)).status).toBe(200);
    expect((await viewers[1]!.post("/api/v1/campaigns/claim", { code: "FLOWERTEST" })).json.error.code).toBe("CAMPAIGN_INVALID");
  });
});
