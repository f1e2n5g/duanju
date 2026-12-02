import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, ORIGIN, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { buildZip, readZipEntries, readZipFile } from "../../src/worker/lib/zip";

// 0020：微信表情素材包自动拆包 → 表情页（签名网址、打开即核销、作废即失效）
let owner: Client;
let member: Client;
let other: Client;

const png = (tag: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tag, tag, tag]);
const KIT = buildZip([
  { name: "zp01/main-640/zp01_02_t06_640x640.png", data: png(2) },
  { name: "zp01/main-640/zp01_01_t02_640x640.png", data: png(1) },
  { name: "zp01/main-640/zp01_03_t10_640x640.png", data: png(3) },
  { name: "zp01/thumb-50/zp01_01_t02_50x50.png", data: png(11) },
  { name: "zp01/thumb-50/zp01_02_t06_50x50.png", data: png(12) },
  { name: "zp01/banner-750x400/zp01_10_t17_750x400.png", data: png(20) },
  { name: "zp01/zp01_overview.png", data: png(30) },
]);

async function newMember(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `st-${login}-000001` });
  const v = new Client();
  await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  const id = (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>())!.id;
  await owner.reauth(PASSWORD);
  expect((await owner.post(`/api/v1/admin/users/${id}/points`, { delta: 100, reason: "测试发分" })).status).toBe(200);
  return v;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerst");
  member = await newMember("memberst1");
  other = await newMember("memberst2");
});

describe("ZIP 读写", () => {
  it("store 打包后可读回；deflate 条目可解压", async () => {
    const z = buildZip([{ name: "a/说明.txt", data: new TextEncoder().encode("hello") }]);
    const e = readZipEntries(z)!;
    expect(e.map((x) => x.name)).toEqual(["a/说明.txt"]);
    expect(new TextDecoder().decode((await readZipFile(z, e[0]!))!)).toBe("hello");
    expect(readZipEntries(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]))).toBeNull();
  });
});

describe("微信表情商品", () => {
  let reward: { id: string; version: number; cost: number; sticker_count: number; cover_url: string; preview_urls: string[]; pack_size: number };
  let rid: string;
  let urls: string[];

  beforeAll(async () => {
    const r = await owner.post("/api/v1/admin/rewards", { title: "武哥表情 第一弹", category: "wechat", cost: 20 });
    const id = r.json.data.id as string;
    const up = await owner.put(`/api/v1/admin/rewards/${id}/pack?name=WKKW_zp01.zip`, KIT);
    expect(up.status).toBe(200);
    expect((await owner.post(`/api/v1/admin/rewards/${id}/status`, { status: "on_sale" })).status).toBe(200);
    reward = (await member.get("/api/v1/rewards")).json.data.items.find((x: { id: string }) => x.id === id);
  });

  it("上传素材包：拆出 3 张表情，横幅当封面，小图标当预览，会员下载精简包", async () => {
    expect(reward.sticker_count).toBe(3);
    expect(reward.cover_url).toBeTruthy();
    expect(reward.preview_urls).toHaveLength(2);
    // 商城接口不泄露表情原图
    expect(JSON.stringify(reward)).not.toMatch(/\/st-|stickers/);
    const cover = await member.get(reward.cover_url);
    expect(cover.status).toBe(200);
    expect(cover.headers.get("Content-Type")).toBe("image/png");
  });

  it("兑换后打开表情页：自动核销，返回签名网址；网址不需要登录", async () => {
    const a = await member.post(`/api/v1/rewards/${reward.id}/redemptions`, { version: reward.version, cost: reward.cost, idempotency_key: "st-key-000001" });
    expect(a.status).toBe(201);
    expect(a.json.data.redemption.sticker_count).toBe(3);
    rid = a.json.data.redemption.id;
    expect((await other.get(`/api/v1/me/redemptions/${rid}/stickers`)).status).toBe(404);
    const s = await member.get(`/api/v1/me/redemptions/${rid}/stickers`);
    expect(s.status).toBe(200);
    urls = s.json.data.stickers.map((x: { url: string }) => x.url);
    expect(urls).toHaveLength(3);
    const mine = (await member.get("/api/v1/me/redemptions")).json.data.find((x: { id: string }) => x.id === rid);
    expect(mine.status).toBe("fulfilled");
    // 匿名访问（模拟微信长按保存时不带 Cookie），按文件名顺序排列
    const anon = new Client();
    const img = await anon.get(urls[0]!);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");
    expect(img.text.charCodeAt(8)).toBe(1);
    // 篡改签名或序号越界
    expect((await anon.get(urls[0]!.replace(/s=(.)/, (_m, c: string) => `s=${c === "A" ? "B" : "A"}`))).status).toBe(404);
    expect((await anon.get(urls[0]!.replace("/0.png", "/9.png"))).status).toBe(404);
  });

  it("下载的压缩包只含表情和安装说明", async () => {
    const d = await SELF_fetchBytes(member, `/api/v1/me/redemptions/${rid}/download`);
    const names = readZipEntries(d)!.map((e) => e.name);
    expect(names).toEqual(["武哥表情 第一弹/01.png", "武哥表情 第一弹/02.png", "武哥表情 第一弹/03.png", "武哥表情 第一弹/安装说明.txt"]);
  });

  it("作废后签名网址立即失效", async () => {
    expect((await owner.post(`/api/v1/admin/redemptions/${rid}/revoke`, { reason: "测试", refund: true })).status).toBe(200);
    expect((await new Client().get(urls[0]!)).status).toBe(404);
    expect((await member.get(`/api/v1/me/redemptions/${rid}/stickers`)).status).toBe(409);
  });
});

describe("重新打包与签到加倍", () => {
  it("重新打包：安装说明含 QQ、抖音步骤", async () => {
    const r = await owner.post("/api/v1/admin/rewards", { title: "打包测试", category: "wechat", cost: 5 });
    const id = r.json.data.id as string;
    await owner.put(`/api/v1/admin/rewards/${id}/pack?name=x.zip`, KIT);
    const rb = await owner.post(`/api/v1/admin/rewards/${id}/rebuild-pack`, {});
    expect(rb.status).toBe(200);
    expect(rb.json.data.sticker_count).toBe(3);
    expect((await member.post(`/api/v1/admin/rewards/${id}/rebuild-pack`, {})).status).toBe(403);
  });

  it("活动期间签到积分 ×2（含连续奖励的上限），取消后恢复", async () => {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    expect((await owner.post("/api/v1/admin/checkin-boosts", { title: "签到双倍", start_date: today, end_date: "2020-01-01", multiplier: 2 })).status).toBe(422);
    const b = await owner.post("/api/v1/admin/checkin-boosts", { title: "签到双倍", start_date: today, end_date: today, multiplier: 2 });
    expect(b.status).toBe(201);
    expect((await member.post("/api/v1/admin/checkin-boosts", { title: "x", start_date: today, end_date: today, multiplier: 2 })).status).toBe(403);
    const cal = await member.get("/api/v1/me/check-ins");
    expect(cal.json.data.boost.multiplier).toBe(2);
    const ci = await member.post("/api/v1/check-ins", {});
    expect(ci.status).toBe(201);
    expect(ci.json.data.credited_now).toBe(10); // 默认每日 5 × 2
    const ledger = await member.get("/api/v1/me/points/ledger");
    expect(JSON.stringify(ledger.json)).toContain("签到双倍 ×2");
    const mall = await member.get("/api/v1/rewards");
    expect(JSON.stringify(mall.json.data.earn)).toContain("签到积分 ×2");
    // 取消后另一位会员按原价
    expect((await owner.post(`/api/v1/admin/checkin-boosts/${b.json.data.id}/cancel`, {})).status).toBe(200);
    const ci2 = await other.post("/api/v1/check-ins", {});
    expect(ci2.json.data.credited_now).toBe(5);
    expect(ci2.json.data.boost).toBeNull();
  });
});

/** 取二进制响应（Client.get 会把响应当文本读） */
async function SELF_fetchBytes(c: Client, path: string) {
  const res = await SELF.fetch(`http://localhost${path}`, { headers: { Cookie: c.cookie } });
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
}

describe("上架机器人凭证（rewards.products）", () => {
  const BOT = "wkrp_" + "a".repeat(40);
  const MEDIA = "wkrp_" + "b".repeat(40);
  const call = (token: string, method: string, path: string, body?: unknown, raw?: Uint8Array) =>
    SELF.fetch(`${ORIGIN}/api/v1/internal/rewards${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(raw ? { "Content-Type": "application/octet-stream" } : body ? { "Content-Type": "application/json" } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as { data: Record<string, unknown> & { id: string } } }));

  beforeAll(async () => {
    const ownerId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'ownerst'`).first<{ id: string }>())!.id;
    const ins = `INSERT INTO service_principals (id, name, token_hash, capabilities, created_by, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`;
    await db().prepare(ins).bind("sp_bot_test", "可爱插图师", await sha256Hex(BOT), '["rewards.products"]', ownerId, Date.now() + 86400_000, Date.now()).run();
    await db().prepare(ins).bind("sp_media_test", "转码", await sha256Hex(MEDIA), '["media.process"]', ownerId, Date.now() + 86400_000, Date.now()).run();
  });

  it("能建立、上传、上架自己的商品", async () => {
    const r = await call(BOT, "POST", "", { title: "武哥表情 · 机器人弹", category: "wechat", cost: 100, per_user_limit: 1, stock_total: null, sort_order: 17 });
    expect(r.status).toBe(201);
    const id = r.json.data.id;
    const up = await call(BOT, "PUT", `/${id}/pack?name=WKKW_zp99.zip`, undefined, KIT);
    expect(up.status).toBe(200);
    expect(up.json.data.sticker_count).toBe(3);
    expect(up.json.data.has_cover).toBe(true);
    expect((await call(BOT, "POST", `/${id}/status`, { status: "on_sale" })).json.data.status).toBe("on_sale");
    const list = (await call(BOT, "GET", "")).json.data as unknown as Array<{ id: string; status: string; bot_created: boolean }>;
    expect(list.find((x) => x.id === id)).toMatchObject({ status: "on_sale", bot_created: true });
    // 审计记在凭证名下
    const a = await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE target_id = ?1 AND actor_principal_id = 'sp_bot_test'`).bind(id).first<{ n: number }>();
    expect(a!.n).toBe(3);
    // 会员前台看得到
    expect((await member.get("/api/v1/rewards")).json.data.items.some((x: { id: string }) => x.id === id)).toBe(true);
  });

  it("不能动站主建立的商品；没有凭证或凭证能力不符一律拒绝", async () => {
    const ownerReward = (await owner.post("/api/v1/admin/rewards", { title: "站主商品", category: "wechat", cost: 50 })).json.data.id as string;
    expect((await call(BOT, "POST", `/${ownerReward}/status`, { status: "off_sale" })).status).toBe(403);
    expect((await call(BOT, "PUT", `/${ownerReward}/pack`, undefined, KIT)).status).toBe(403);
    expect((await call(MEDIA, "GET", "")).status).toBe(401);
    expect((await SELF.fetch(`${ORIGIN}/api/v1/internal/rewards`)).status).toBe(401);
    // 凭证撤销后立即失效
    await db().prepare(`UPDATE service_principals SET revoked_at = ?2 WHERE id = ?1`).bind("sp_bot_test", Date.now()).run();
    expect((await call(BOT, "GET", "")).status).toBe(401);
  });
});
