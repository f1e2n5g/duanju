import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { drawPack } from "../../src/worker/services/card-draw";
import { RARITY_RANK, type CardRarity } from "../../src/shared/cards";

// 0043：票根盲盒——开包扣分、限量编号、保底、分解、转赠、卡面权限
let owner: Client;
let a: Client;
let b: Client;
const bucket = () => (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;

async function newMember(login: string, points: number) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `cd-${login}-000001` });
  const v = new Client();
  await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  const id = (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>())!.id;
  await owner.reauth(PASSWORD);
  expect((await owner.post(`/api/v1/admin/users/${id}/points`, { delta: points, reason: "测试发分" })).status).toBe(200);
  return v;
}
const balance = async (c: Client) => (await c.get("/api/v1/cards")).json.data.balance as number;
let k = 0;
const open = (c: Client, s: { id: string; version: number; pack_cost: number }) =>
  c.post("/api/v1/cards/packs", { series_id: s.id, version: s.version, cost: s.pack_cost, idempotency_key: `pack-key-${++k}-xxxx` });

beforeAll(async () => {
  startClock();
  // 0053 第三弹以「预告」状态上架；前面的用例按只有第一、二弹来测，第三弹最后单独测
  await db().prepare(`UPDATE card_series SET status = 'draft' WHERE id = 's3'`).run();
  owner = await makeOwner("ownercd");
  a = await newMember("cardfan1", 2000);
  b = await newMember("cardfan2", 100);
  const art = (await db().prepare(`SELECT art_key, teaser_key FROM cards WHERE id = 's1-n01'`).first<{ art_key: string; teaser_key: string }>())!;
  await bucket().put(art.art_key, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "image/webp" } });
  await bucket().put(art.teaser_key, new Uint8Array([4, 5]), { httpMetadata: { contentType: "image/webp" } });
});

describe("抽卡算法", () => {
  const pool = [
    { id: "n", rarity: "N" as CardRarity, remaining: 1000 },
    { id: "r", rarity: "R" as CardRarity, remaining: 1000 },
    { id: "ssr", rarity: "SSR" as CardRarity, remaining: 5 },
  ];
  it("最后一张至少 R；保底包最后一张至少 SSR；按稀有度升序", () => {
    for (let i = 0; i < 200; i++) {
      const p = drawPack(pool, 5, { pity: false })!;
      expect(RARITY_RANK[pool.find((x) => x.id === p[4])!.rarity]).toBeGreaterThanOrEqual(1);
      const q = drawPack(pool, 5, { pity: true })!;
      expect(q[4]).toBe("ssr");
    }
  });
  it("不超发：剩余不足一包返回 null；单款剩 1 张只会出 1 次", () => {
    expect(drawPack([{ id: "x", rarity: "N", remaining: 4 }], 5, { pity: false })).toBeNull();
    const p = drawPack([{ id: "u", rarity: "UR", remaining: 1 }, { id: "n", rarity: "N", remaining: 10 }], 5, { pity: true, rand: () => 0.999 })!;
    expect(p.filter((x) => x === "u").length).toBe(1);
  });
});

describe("票根盲盒", () => {
  let series: { id: string; version: number; pack_cost: number; status: string };

  it("未开售：会员看不到；工作人员可预览；开售后会员可见", async () => {
    expect((await a.get("/api/v1/cards")).status).toBe(422);
    const r = await owner.get("/api/v1/cards");
    expect(r.status).toBe(200);
    expect(r.json.data.cards.length).toBe(41);
    series = r.json.data.series;
    expect(series.status).toBe("draft");
    const p = await owner.patch(`/api/v1/admin/cards/series/${series.id}`, { version: series.version, status: "on_sale" });
    expect(p.status).toBe(200);
    const m = await a.get("/api/v1/cards");
    expect(m.status).toBe(200);
    series = m.json.data.series;
    // 未拥有：只有标题和模糊图，没有剧情文案与原图
    const c = m.json.data.cards.find((x: { id: string }) => x.id === "s1-n01");
    expect(c.title).toBe("三句话踩雷");
    expect(c.story).toBeNull();
    expect(c.art_url).toBeNull();
  });

  it("开包：扣 50 分、发 5 张递增编号、第 5 张至少 R；同一幂等键不重复扣分", async () => {
    const before = await balance(a);
    const key = "same-key-0001";
    const r = await a.post("/api/v1/cards/packs", { series_id: series.id, version: series.version, cost: series.pack_cost, idempotency_key: key });
    expect(r.status).toBe(201);
    const cards = r.json.data.pack.cards as { serial: number; rarity: CardRarity; card_id: string; is_new: boolean; story: string }[];
    expect(cards.length).toBe(5);
    expect(RARITY_RANK[cards[4]!.rarity]).toBeGreaterThanOrEqual(1);
    expect(cards.every((c) => c.serial >= 1 && c.story)).toBe(true);
    expect(r.json.data.balance).toBe(before - 50);
    const again = await a.post("/api/v1/cards/packs", { series_id: series.id, version: series.version, cost: series.pack_cost, idempotency_key: key });
    expect(again.json.data.replay).toBe(true);
    expect(await balance(a)).toBe(before - 50);
    const issued = await db().prepare(`SELECT SUM(issued_count) AS n FROM cards`).first<{ n: number }>();
    expect(issued!.n).toBe(5);
  });

  it("积分不足不能开包；价格变动需刷新", async () => {
    const cheap = await newMember("cardfan3", 10);
    expect((await open(cheap, series)).status).toBe(409);
    expect((await cheap.post("/api/v1/cards/packs", { series_id: series.id, version: series.version, cost: 1, idempotency_key: "price-old-0001" })).status).toBe(409);
  });

  it("保底：连续 10 包没出 SSR 以上，第 11 包必出", async () => {
    // 把 SSR/UR 设成“不会自然抽中”的极端情况：直接用数据库让前 10 包不含 SSR（has_ssr = 0），再看下一包
    for (let i = 0; i < 10; i++) {
      const r = await open(a, series);
      expect(r.status).toBe(201);
    }
    await db().prepare(`UPDATE card_packs SET has_ssr = 0`).run();
    const cat = (await a.get("/api/v1/cards")).json.data;
    expect(cat.pity.next_is_pity).toBe(true);
    const r = await open(a, series);
    expect(r.json.data.pack.pity_used).toBe(true);
    expect(RARITY_RANK[(r.json.data.pack.cards as { rarity: CardRarity }[])[4]!.rarity]).toBeGreaterThanOrEqual(3);
    expect((await a.get("/api/v1/cards")).json.data.pity.packs_since_ssr).toBe(0);
  });

  it("保底：SSR/UR 全部发完时暂停，不显示必出、不记保底，进度保留，补卡后恢复", async () => {
    for (let i = 0; i < 10; i++) expect((await open(a, series)).status).toBe(201);
    // 开完 10 包后再记录，避免这 10 包里抽到的 SSR/UR 编号被还原成旧值
    const saved = (await db().prepare(`SELECT id, issued_count FROM cards WHERE rarity IN ('SSR','UR')`).all<{ id: string; issued_count: number }>()).results;
    await db().prepare(`UPDATE card_packs SET has_ssr = 0`).run();
    await db().prepare(`UPDATE cards SET issued_count = supply WHERE rarity IN ('SSR','UR')`).run();
    const cat = (await a.get("/api/v1/cards")).json.data;
    expect(cat.series.pity_available).toBe(false);
    expect(cat.pity.available).toBe(false);
    expect(cat.pity.next_is_pity).toBe(false);
    const since = cat.pity.packs_since_ssr as number;
    expect(since).toBeGreaterThanOrEqual(10);
    const r = await open(a, series);
    expect(r.status).toBe(201);
    expect(r.json.data.pack.pity_used).toBe(false);
    expect((r.json.data.pack.cards as { rarity: CardRarity }[]).every((c) => RARITY_RANK[c.rarity] < RARITY_RANK.SSR)).toBe(true);
    for (const s of saved) await db().prepare(`UPDATE cards SET issued_count = ?2 WHERE id = ?1`).bind(s.id, s.issued_count).run();
    const back = (await a.get("/api/v1/cards")).json.data;
    expect(back.pity.available).toBe(true);
    expect(back.pity.packs_since_ssr).toBe(since + 1);
    expect(back.pity.next_is_pity).toBe(true);
  });

  it("发行量：编号不会超过限量，售罄后该款不再出现", async () => {
    // 把 N 全部卖光（只剩 R 以上），再开包也不会出 N
    await db().prepare(`UPDATE cards SET issued_count = supply WHERE rarity = 'N'`).run();
    const r = await open(a, series);
    expect(r.status).toBe(201);
    expect((r.json.data.pack.cards as { rarity: string }[]).every((c) => c.rarity !== "N")).toBe(true);
    await expect(db().prepare(`UPDATE cards SET issued_count = supply + 1 WHERE id = 's1-n01'`).run()).rejects.toThrow(/OUT_OF_STOCK/);
  });

  it("卡面：持有者能看原图，未持有者不能；模糊图公开", async () => {
    const id = (await db().prepare(`SELECT id FROM users WHERE login_name = 'cardfan1'`).first<{ id: string }>())!.id;
    await db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES ('cc_testcopy00000000001', 's1-n01', 9999, ?1, 'staff', 1, 1)`).bind(id).run().catch(() => null);
    // 编号 9999 超过 500 被触发器拒绝；改为合法编号
    await db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES ('cc_testcopy00000000001', 's1-n01', 500, ?1, 'staff', 1, 1)`).bind(id).run();
    const cat = (await a.get("/api/v1/cards")).json.data;
    const c = cat.cards.find((x: { id: string }) => x.id === "s1-n01");
    expect(c.art_url).toBeTruthy();
    expect((await a.get(c.art_url)).status).toBe(200);
    expect((await b.get(c.art_url)).status).toBe(404);
    expect((await new Client().get(c.teaser_url)).status).toBe(200);
  });

  it("转赠规则：未验证邮箱不能送；只能送重复卡", async () => {
    const uid = async (l: string) => (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(l).first<{ id: string }>())!.id;
    const [ida, idb] = [await uid("cardfan1"), await uid("cardfan2")];
    // A 再拿一张 s1-n01，使 001 成为重复卡
    await db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES ('cc_testcopy00000000003', 's1-n01', 499, ?1, 'staff', 1, 1)`).bind(ida).run();
    await db().prepare(`UPDATE users SET email = NULL, email_verified_at = NULL WHERE id = ?1`).bind(ida).run();
    const noEmail = await a.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000001", to_login: "cardfan2" });
    expect(noEmail.status).toBe(403);
    expect(noEmail.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(noEmail.json.error.details.action).toBe("card");
    await db().prepare(`UPDATE users SET email = login_name || '@example.test', email_verified_at = 1 WHERE id IN (?1, ?2)`).bind(ida, idb).run();
    // 已取消“注册满 7 天”：刚注册的账号验证邮箱后即可送重复卡（下一个用例实际送出）
    // B 只有一张 s1-n02：不能送
    await db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES ('cc_testcopy00000000002', 's1-n02', 500, ?1, 'staff', 1, 1)`).bind(idb).run();
    const single = await b.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000002", to_login: "cardfan1" });
    expect(single.status).toBe(409);
    expect(single.json.error.details.reason).toBe("transfer_not_duplicate");
  });

  it("转赠：送给对方后归对方所有，原主人不能再看原图；不能送给自己", async () => {
    expect((await a.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000001", to_login: "cardfan1" })).status).toBe(422);
    expect((await a.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000001", to_login: "nobody-x" })).status).toBe(404);
    const r = await a.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000001", to_login: "@CardFan2", message: "送你" });
    expect(r.status).toBe(200);
    const mineB = (await b.get("/api/v1/me/cards")).json.data as { id: string; obtained_via: string; art_url: string; gift_from: { login_name: string; message: string } | null }[];
    const got = mineB.find((x) => x.id === "cc_testcopy00000000001");
    expect(got?.obtained_via).toBe("transfer");
    expect(got?.gift_from?.login_name.toLowerCase()).toBe("cardfan1");
    expect(got?.gift_from?.message).toBe("送你");
    expect((await b.get(got!.art_url)).status).toBe(200);
    expect((await a.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000001", to_login: "cardfan2" })).status).toBe(409);
    const log = (await b.get("/api/v1/me/cards/transfers")).json.data;
    expect(log[0].direction).toBe("in");
    expect(log[0].other_login.toLowerCase()).toBe("cardfan1");
    const n = await db().prepare(`SELECT COUNT(*) AS n, MAX(title) AS title, MAX(link_path) AS link FROM notifications WHERE event_key LIKE 'cardgift:%'`).first<{ n: number; title: string; link: string }>();
    expect(n!.n).toBe(1);
    expect(n!.title.toLowerCase()).toContain("@cardfan1");
    expect(n!.link.toLowerCase()).toBe("/cards/log?reply=cardfan1");
    // 回赠：B 再拿一张 s1-n02 变成重复卡，送回 A（A、B 今天各 2 次）
    const idb = (await db().prepare(`SELECT id FROM users WHERE login_name = 'cardfan2'`).first<{ id: string }>())!.id;
    await db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES ('cc_testcopy00000000004', 's1-n02', 499, ?1, 'staff', 1, 1)`).bind(idb).run();
    expect((await b.post("/api/v1/me/cards/transfer", { copy_id: "cc_testcopy00000000004", to_login: got!.gift_from!.login_name })).status).toBe(200);
  });

  it("转卡次数：每人每天送出 3 次、收到 3 次，分开计算", async () => {
    const uid = async (l: string) => (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(l).first<{ id: string }>())!.id;
    const ida = await uid("cardfan1");
    const c = await newMember("cardfan4", 1);
    const idc = await uid("cardfan4");
    await db().prepare(`UPDATE users SET email = 'cardfan4@example.test', email_verified_at = 1 WHERE id = ?1`).bind(idc).run();
    const idb = await uid("cardfan2");
    const put = (id: string, card: string, serial: number, owner: string) =>
      db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES (?1, ?2, ?3, ?4, 'staff', 1, 1)`).bind(id, card, serial, owner).run();
    // C：s1-n03 三张、s1-n04 三张，都是重复卡
    for (const [id, card, serial] of [["cc_testcopy00000000005", "s1-n03", 500], ["cc_testcopy00000000006", "s1-n03", 499], ["cc_testcopy00000000010", "s1-n03", 498],
      ["cc_testcopy00000000007", "s1-n04", 500], ["cc_testcopy00000000008", "s1-n04", 499], ["cc_testcopy00000000009", "s1-n04", 498]] as const)
      await put(id, card, serial, idc);
    const send = (who: typeof c, copy: string, to: string) => who.post("/api/v1/me/cards/transfer", { copy_id: copy, to_login: to });
    // 前一个用例后：A 送 1 收 1、B 送 1 收 1。C→B 两次，B 收满 3 次
    expect((await send(c, "cc_testcopy00000000005", "cardfan2")).status).toBe(200);
    expect((await send(c, "cc_testcopy00000000007", "cardfan2")).status).toBe(200);
    const full = await send(c, "cc_testcopy00000000008", "cardfan2");
    expect(full.status).toBe(429);
    expect(full.json.error.details.reason).toBe("transfer_daily_recipient");
    // C 的第 3 次送出（被拒的不算），第 4 次被拒
    expect((await send(c, "cc_testcopy00000000008", "cardfan1")).status).toBe(200);
    const over = await send(c, "cc_testcopy00000000006", "cardfan1");
    expect(over.status).toBe(429);
    expect(over.json.error.details.reason).toBe("transfer_daily");
    // B 已收满 3 次，但只送出 1 次，仍可再送（不再合计）
    await put("cc_testcopy00000000011", "s1-n03", 497, idb);
    expect((await send(b, "cc_testcopy00000000005", "cardfan1")).status).toBe(200);
    const recvA = await db().prepare(`SELECT COUNT(*) AS n FROM card_transfers WHERE to_user = ?1`).bind(ida).first<{ n: number }>();
    expect(recvA!.n).toBe(3);
  });

  it("交换所：单张也能挂单、同等级交换；挂单锁定不能转赠分解；成交后两张对调；可撤下", async () => {
    const d = await newMember("cardfan5", 1);
    const e = await newMember("cardfan6", 1);
    const uid = async (l: string) => (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(l).first<{ id: string }>())!.id;
    const [idd, ide] = [await uid("cardfan5"), await uid("cardfan6")];
    await db().prepare(`UPDATE users SET email = login_name || '@example.test', email_verified_at = 1 WHERE id IN (?1, ?2)`).bind(idd, ide).run();
    const put = (id: string, card: string, serial: number, owner: string) =>
      db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, obtained_via, obtained_at, created_at) VALUES (?1, ?2, ?3, ?4, 'staff', 1, 1)`).bind(id, card, serial, owner).run();
    await put("cc_tradetest000001", "s1-r01", 200, idd);
    await put("cc_tradetest000002", "s1-r01", 199, idd);
    await put("cc_tradetest000003", "s1-r03", 200, idd);
    await put("cc_tradetest000004", "s1-r02", 200, ide);
    await put("cc_tradetest000005", "s1-r02", 199, ide);
    await put("cc_tradetest000006", "s1-sr01", 80, ide);
    await put("cc_tradetest000007", "s1-sr01", 79, ide);
    const list = (c: Client, copy: string, wanted: string[]) => c.post("/api/v1/me/cards/trades", { copy_id: copy, wanted, note: "求换" });
    // 只有一张也能挂（交换不要求重复卡），挂上后可撤下
    const single = await list(d, "cc_tradetest000003", []);
    expect(single.status).toBe(201);
    expect((await d.del(`/api/v1/me/cards/trades/${single.json.data.id}`)).status).toBe(200);
    expect((await list(d, "cc_tradetest000001", ["s1-sr01"])).json.error.details.reason).toBe("trade_rarity");
    const made = await list(d, "cc_tradetest000001", ["s1-r02"]);
    expect(made.status).toBe(201);
    const tradeId = made.json.data.id as string;
    // 挂单中：不能转赠、分解、重复挂；同款剩下那张（唯一可动用的）也能另外挂
    expect((await d.post("/api/v1/me/cards/transfer", { copy_id: "cc_tradetest000001", to_login: "cardfan6" })).json.error.details.reason).toBe("copy_listed");
    expect((await d.post("/api/v1/me/cards/dismantle", { copy_ids: ["cc_tradetest000001"] })).status).toBe(409);
    expect((await list(d, "cc_tradetest000001", [])).json.error.details.reason).toBe("copy_listed");
    const second = await list(d, "cc_tradetest000002", []);
    expect(second.status).toBe(201);
    expect((await d.del(`/api/v1/me/cards/trades/${second.json.data.id}`)).status).toBe(200);
    const market = (await e.get("/api/v1/cards/trades")).json.data;
    const t = market.trades.find((x: { id: string }) => x.id === tradeId);
    expect(t.can_give).toEqual(["s1-r02"]);
    expect(t.owner.login_name.toLowerCase()).toBe("cardfan5");
    expect((await d.post(`/api/v1/cards/trades/${tradeId}/accept`, { copy_id: "cc_tradetest000002" })).json.error.details.reason).toBe("self_trade");
    expect((await e.post(`/api/v1/cards/trades/${tradeId}/accept`, { copy_id: "cc_tradetest000006" })).json.error.details.reason).toBe("trade_not_wanted");
    const done = await e.post(`/api/v1/cards/trades/${tradeId}/accept`, { copy_id: "cc_tradetest000004" });
    expect(done.status).toBe(200);
    expect(done.json.data.got.card_id).toBe("s1-r01");
    const owners = (await db().prepare(`SELECT id, owner_id FROM card_copies WHERE id IN ('cc_tradetest000001','cc_tradetest000004')`).all<{ id: string; owner_id: string }>()).results;
    expect(owners.find((x) => x.id === "cc_tradetest000001")!.owner_id).toBe(ide);
    expect(owners.find((x) => x.id === "cc_tradetest000004")!.owner_id).toBe(idd);
    expect((await e.post(`/api/v1/cards/trades/${tradeId}/accept`, { copy_id: "cc_tradetest000005" })).status).toBe(409);
    const n = await db().prepare(`SELECT title FROM notifications WHERE event_key = ?1`).bind(`cardtrade:${tradeId}`).first<{ title: string }>();
    expect(n!.title.toLowerCase()).toContain("@cardfan6");
    expect((await d.get("/api/v1/cards/trades")).json.data.today).toBe(1);
    // 撤下
    await put("cc_tradetest000008", "s1-r01", 198, idd);
    const again = await list(d, "cc_tradetest000008", []);
    expect(again.status).toBe(201);
    expect((await e.del(`/api/v1/me/cards/trades/${again.json.data.id}`)).status).toBe(404);
    expect((await d.del(`/api/v1/me/cards/trades/${again.json.data.id}`)).status).toBe(200);
    expect((await d.del(`/api/v1/me/cards/trades/${again.json.data.id}`)).status).toBe(409);
    expect((await d.post("/api/v1/me/cards/dismantle", { copy_ids: ["cc_tradetest000008"] })).status).toBe(200);
  });

  it("分解：按稀有度得纸星星（积分不变），编号作废不能再分解或转赠", async () => {
    const mine = (await a.get("/api/v1/me/cards")).json.data as { id: string; rarity: CardRarity; dismantle_points: number }[];
    const pick = mine.slice(0, 3);
    const before = await balance(a);
    const starsBefore = (await a.get("/api/v1/me/stars")).json.data.balance as number;
    const r = await a.post("/api/v1/me/cards/dismantle", { copy_ids: pick.map((x) => x.id) });
    expect(r.status).toBe(200);
    expect(r.json.data.credited).toBe(pick.reduce((s, x) => s + x.dismantle_points, 0));
    expect(r.json.data.balance).toBe(before);
    expect(r.json.data.stars).toBe(starsBefore + r.json.data.credited);
    expect((await a.get("/api/v1/me/stars")).json.data.ledger[0].kind).toBe("dismantle");
    expect((await a.post("/api/v1/me/cards/dismantle", { copy_ids: [pick[0]!.id] })).status).toBe(409);
    expect((await a.post("/api/v1/me/cards/transfer", { copy_id: pick[0]!.id, to_login: "cardfan2" })).status).toBe(409);
    expect((await b.post("/api/v1/me/cards/dismantle", { copy_ids: [mine[5]!.id] })).status).toBe(409);
    const st = await db().prepare(`SELECT status FROM card_copies WHERE id = ?1`).bind(pick[0]!.id).first<{ status: string }>();
    expect(st!.status).toBe("dismantled");
  });

  it("纸星星合成：只能合成 N/R；材料须同弹且不高于目标；星星不足整批不动；成功后材料作废、发新编号", async () => {
    const uid = (await db().prepare(`SELECT id FROM users WHERE login_name = 'cardfan1'`).first<{ id: string }>())!.id;
    const now = Date.now();
    // 准备 4 张 s1 的 N 材料（直接发给 cardfan1）
    await db().prepare(`UPDATE cards SET supply = issued_count + 10, active = 1 WHERE id IN (SELECT id FROM cards WHERE series_id = 's1' AND rarity = 'N' ORDER BY sort_order LIMIT 5)`).run();
    const nAll = (await db().prepare(`SELECT id FROM cards WHERE series_id = 's1' AND rarity = 'N' AND active = 1 AND supply - issued_count >= 3 ORDER BY sort_order`).all<{ id: string }>()).results.map((x) => x.id);
    const target = nAll[nAll.length - 1]!;
    const nIds = nAll.slice(0, 4);
    for (const [i, cid] of nIds.entries()) {
      await db().batch([
        db().prepare(`UPDATE cards SET issued_count = issued_count + 1 WHERE id = ?1`).bind(cid),
        db().prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, status, obtained_via, obtained_at, created_at) SELECT ?1, id, issued_count, ?2, 'owned', 'staff', ?3, ?3 FROM cards WHERE id = ?4`).bind(`cc_craftmat0000${i}`, uid, now, cid),
      ]);
    }
    const mats = nIds.slice(0, 3).map((_, i) => `cc_craftmat0000${i}`);
    // SR 不能合成
    expect((await a.post("/api/v1/me/cards/craft", { card_id: "s1-sr01", material_ids: mats })).status).toBe(422);
    // 张数不对
    expect((await a.post("/api/v1/me/cards/craft", { card_id: target, material_ids: mats.slice(0, 2) })).status).toBe(422);
    // 星星不足（先清空）
    const bal = (await a.get("/api/v1/me/stars")).json.data.balance as number;
    if (bal > 0) await db().prepare(`INSERT INTO star_ledger (id, user_id, delta, kind, source_key, reason, created_at) VALUES ('sl_t1', ?1, ?2, 'staff', 'test:zero', '清零', ?3)`).bind(uid, -bal, now).run();
    const poor = await a.post("/api/v1/me/cards/craft", { card_id: target, material_ids: mats });
    expect(poor.status).toBe(409);
    expect((await db().prepare(`SELECT status FROM card_copies WHERE id = ?1`).bind(mats[0]).first<{ status: string }>())!.status).toBe("owned");
    // 发 20 颗后合成成功
    await db().prepare(`INSERT INTO star_ledger (id, user_id, delta, kind, source_key, reason, created_at) VALUES ('sl_t2', ?1, 20, 'staff', 'test:give', '测试', ?2)`).bind(uid, now).run();
    const issuedBefore = (await db().prepare(`SELECT issued_count FROM cards WHERE id = ?1`).bind(target).first<{ issued_count: number }>())!.issued_count;
    const ok = await a.post("/api/v1/me/cards/craft", { card_id: target, material_ids: mats });
    expect(ok.status).toBe(201);
    expect(ok.json.data.card.card_id).toBe(target);
    expect(ok.json.data.card.serial).toBe(issuedBefore + 1);
    expect(ok.json.data.stars).toBe(15);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM card_copies WHERE id IN (?1, ?2, ?3) AND status = 'dismantled'`).bind(...mats).first<{ n: number }>())!.n).toBe(3);
    const mine = (await a.get("/api/v1/me/cards")).json.data as { id: string; source: string }[];
    expect(mine.find((x) => x.id === ok.json.data.card.id)!.source).toBe("craft");
    // 已用掉的材料不能再用
    expect((await a.post("/api/v1/me/cards/craft", { card_id: target, material_ids: [...mats.slice(1), "cc_craftmat00003"] })).status).toBe(409);
  });

  it("星星商店：只能上架 N/R；兑换扣星星、发新编号；每人限换；下架后不能兑换", async () => {
    await db().prepare(`UPDATE cards SET supply = issued_count + 10, active = 1 WHERE id = (SELECT id FROM cards WHERE series_id = 's1' AND rarity = 'R' ORDER BY sort_order DESC LIMIT 1)`).run();
    const rId = (await db().prepare(`SELECT id FROM cards WHERE series_id = 's1' AND rarity = 'R' AND active = 1 AND supply - issued_count >= 3 ORDER BY sort_order DESC LIMIT 1`).first<{ id: string }>())!.id;
    expect((await owner.post("/api/v1/admin/cards/star-offers", { card_id: "s1-ssr01", price: 10 })).status).toBe(422);
    const cr = await owner.post("/api/v1/admin/cards/star-offers", { card_id: rId, price: 10, per_user_limit: 1 });
    expect(cr.status).toBe(201);
    expect((await owner.post("/api/v1/admin/cards/star-offers", { card_id: rId, price: 10 })).status).toBe(422);
    const shop = (await a.get("/api/v1/cards/star-shop")).json.data;
    const o = shop.offers.find((x: { id: string }) => x.id === cr.json.data.id);
    expect(o.price).toBe(10);
    const buy = await a.post(`/api/v1/cards/star-shop/${o.id}/buy`, { version: o.version, price: o.price });
    expect(buy.status).toBe(201);
    expect(buy.json.data.card.card_id).toBe(rId);
    expect(buy.json.data.stars).toBe(5);
    expect((await a.post(`/api/v1/cards/star-shop/${o.id}/buy`, { version: o.version, price: o.price })).status).toBe(409);
    // b 没有星星
    expect((await b.post(`/api/v1/cards/star-shop/${o.id}/buy`, { version: o.version, price: o.price })).status).toBe(409);
    const adm = (await owner.get("/api/v1/admin/cards/star-offers")).json.data;
    const row = adm.offers.find((x: { id: string }) => x.id === o.id);
    expect(row.sold_count).toBe(1);
    expect((await owner.patch(`/api/v1/admin/cards/star-offers/${o.id}`, { version: row.version, status: "off_sale" })).status).toBe(200);
    expect((await a.get("/api/v1/cards/star-shop")).json.data.offers.some((x: { id: string }) => x.id === o.id)).toBe(false);
  });

  it("后台：改单张概率（合计须 100%）、分解返还；改文案与限量；新增卡款、上传卡面后启用；统计", async () => {
    let adm = (await owner.get("/api/v1/admin/cards")).json.data;
    const sid = adm.series.id as string;
    // 概率合计不对 → 拒绝
    const bad = await owner.patch(`/api/v1/admin/cards/series/${sid}`, { version: adm.series.version, odds_bp: { N: 7000, R: 2000, SR: 650, SSR: 130, UR: 20 } });
    expect(bad.json.error.details.reason).toBe("odds_sum");
    const okp = await owner.patch(`/api/v1/admin/cards/series/${sid}`, { version: adm.series.version, odds_bp: { N: 6000, R: 3000, SR: 700, SSR: 250, UR: 50 }, dismantle: { N: 2, R: 5, SR: 15, SSR: 40, UR: 120 } });
    expect(okp.status).toBe(200);
    expect(okp.json.data.odds.UR).toBeCloseTo(0.005);
    const cat = (await a.get("/api/v1/cards")).json.data;
    expect(cat.odds.N).toBeCloseTo(0.6);
    expect(cat.dismantle_points.UR).toBe(120);
    expect(((await a.get("/api/v1/me/cards")).json.data as { rarity: string; dismantle_points: number }[]).find((x) => x.rarity === "N")!.dismantle_points).toBe(2);
    // 限量不能低于已发行
    const n01 = adm.cards.find((x: { id: string }) => x.id === "s1-n01");
    expect((await owner.patch("/api/v1/admin/cards/s1-n01", { supply: n01.issued - 1 })).json.error.details.reason).toBe("supply_below_issued");
    expect((await owner.patch("/api/v1/admin/cards/s1-n01", { title: "三句话踩雷（改）", supply: n01.issued + 100 })).status).toBe(200);
    // 新增：暂停状态，会员看不到；没卡面不能启用
    const made = await owner.post("/api/v1/admin/cards", { rarity: "SR", title: "新卡测试", episode: "第19集", quote: "测试台词", story: "测试剧情", supply: 50 });
    expect(made.status).toBe(201);
    expect(made.json.data.code).toBe("sr08");
    expect((await a.get("/api/v1/cards")).json.data.cards.some((x: { id: string }) => x.id === "s1-sr08")).toBe(false);
    expect((await owner.patch("/api/v1/admin/cards/s1-sr08", { active: true })).json.error.details.reason).toBe("art_missing");
    const webp = (n: number) => new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, n, n, n, n]);
    expect((await owner.req("PUT", "/api/v1/admin/cards/s1-sr08/art", new Uint8Array([1, 2, 3, 4]))).status).toBe(415);
    expect((await owner.req("PUT", "/api/v1/admin/cards/s1-sr08/art", webp(1))).status).toBe(200);
    expect((await owner.patch("/api/v1/admin/cards/s1-sr08", { active: true })).json.error.details.reason).toBe("art_missing");
    const up = await owner.req("PUT", "/api/v1/admin/cards/s1-sr08/teaser", webp(2));
    expect(up.status).toBe(200);
    expect((await owner.patch("/api/v1/admin/cards/s1-sr08", { active: true })).status).toBe(200);
    const shown = (await a.get("/api/v1/cards")).json.data.cards.find((x: { id: string }) => x.id === "s1-sr08");
    expect(shown.title).toBe("新卡测试");
    expect((await new Client().get(shown.teaser_url)).status).toBe(200);
    expect((await a.post("/api/v1/admin/cards", { rarity: "N", title: "x", supply: 1 })).status).toBe(403);
    // 统计
    const st = (await owner.get("/api/v1/admin/cards/stats?days=7")).json.data;
    expect(st.daily.length).toBe(7);
    expect(st.distribution.normal.cards).toBeGreaterThan(0);
    expect(st.top[0].packs).toBeGreaterThan(0);
    expect(st.totals.transfers).toBeGreaterThan(0);
    adm = (await owner.get("/api/v1/admin/cards")).json.data;
    // 恢复默认概率
    expect((await owner.patch(`/api/v1/admin/cards/series/${sid}`, { version: adm.series.version, odds_bp: null, dismantle: null })).json.data.odds.N).toBeCloseTo(0.7);
  });

  it("活动限量：总包数卖满即售完、每人每天限量；剩余包数只在后台显示", async () => {
    await owner.reauth(PASSWORD);
    const aid = (await db().prepare(`SELECT id FROM users WHERE login_name = 'cardfan1'`).first<{ id: string }>())!.id;
    await owner.post(`/api/v1/admin/users/${aid}/points`, { delta: 1000, reason: "限量测试" });
    let adm = (await owner.get("/api/v1/admin/cards")).json.data;
    const sid = adm.series.id;
    expect(adm.stock.sold).toBe(adm.totals.packs);
    expect(adm.stock.max_packs).toBe(Math.floor(adm.stock.remaining_cards / adm.series.pack_size));
    expect(adm.stock.tiers.map((t: { rarity: string }) => t.rarity)).toEqual(["N", "R", "SR", "SSR", "UR"]);
    const pub0 = (await a.get("/api/v1/cards")).json.data.series;
    expect(pub0.remaining_total).toBeUndefined();
    expect(JSON.stringify(pub0)).not.toContain("max_packs");
    // 总量：只剩 1 包
    expect((await owner.patch(`/api/v1/admin/cards/series/${sid}`, { version: adm.series.version, pack_limit: adm.stock.sold + 1 })).status).toBe(200);
    adm = (await owner.get("/api/v1/admin/cards")).json.data;
    expect(adm.stock.max_packs).toBe(1);
    let s = (await a.get("/api/v1/cards")).json.data.series;
    expect((await open(a, s)).status).toBe(201);
    const over = await open(a, s);
    expect(over.status).toBe(409);
    expect(over.json.error.details.reason).toBe("pack_limit_reached");
    expect((await a.get("/api/v1/cards")).json.data.series.sold_out).toBe(true);
    // 每人每天：今天已经开过，限 1 包就不能再开
    expect((await owner.patch(`/api/v1/admin/cards/series/${sid}`, { version: adm.series.version, pack_limit: null, daily_user_limit: 1 })).status).toBe(200);
    s = (await a.get("/api/v1/cards")).json.data.series;
    expect(s.sold_out).toBe(false);
    const daily = await open(a, s);
    expect(daily.status).toBe(429);
    expect(daily.json.error.details.reason).toBe("daily_user_limit");
    adm = (await owner.get("/api/v1/admin/cards")).json.data;
    expect((await owner.patch(`/api/v1/admin/cards/series/${sid}`, { version: adm.series.version, daily_user_limit: null })).status).toBe(200);
    s = (await a.get("/api/v1/cards")).json.data.series;
    expect((await open(a, s)).status).toBe(201);
  });

  it("暂停发售后不能开包；后台能看到统计", async () => {
    const adm = (await owner.get("/api/v1/admin/cards")).json.data;
    expect(adm.totals.packs).toBeGreaterThan(10);
    expect(adm.recent.length).toBeGreaterThan(0);
    expect((await a.get("/api/v1/admin/cards")).status).toBe(403);
    expect((await owner.patch(`/api/v1/admin/cards/series/${adm.series.id}`, { version: adm.series.version, status: "off_sale" })).status).toBe(200);
    const s = (await a.get("/api/v1/cards")).json.data.series;
    expect((await open(a, s)).status).toBe(409);
  });

  it("多弹并存：第二弹草稿只给工作人员看，开售后会员可切换、交换所按弹分开", async () => {
    const pub = (await a.get("/api/v1/cards")).json.data;
    expect(pub.series.id).toBe("s1");
    expect(pub.series_list.map((x: { id: string }) => x.id)).toEqual(["s1"]);
    expect((await a.get("/api/v1/cards?series=s2")).status).toBe(404);
    const adm2 = (await owner.get("/api/v1/admin/cards?series=s2")).json.data;
    expect(adm2.series.id).toBe("s2");
    expect(adm2.cards.length).toBe(40);
    expect(adm2.series_list.length).toBe(3); // 工作人员看得到全部（含草稿中的第三弹）
    expect((await owner.patch(`/api/v1/admin/cards/series/s2`, { version: adm2.series.version, status: "on_sale" })).status).toBe(200);
    const def = (await a.get("/api/v1/cards")).json.data;
    expect(def.series.id).toBe("s2"); // s1 已暂停，默认显示在售的第二弹
    expect(def.cards.filter((c: { rarity: string }) => c.rarity === "UR").length).toBe(2);
    expect((await a.get("/api/v1/cards?series=s1")).json.data.series.id).toBe("s1");
    const tr = (await a.get("/api/v1/cards/trades?series=s2")).json.data;
    expect(tr.series.id).toBe("s2");
    expect(tr.trades.every((t: { offer: { id: string } | null }) => t.offer?.id.startsWith("s2-"))).toBe(true);

    // 跨弹同等级交换（站主 2026-11-28）：第一弹的票根可以挂单换第二弹同等级卡款，第二弹大厅看得到
    const mine = (await a.get("/api/v1/me/cards")).json.data as { id: string; card_id: string; rarity: string; listed_trade?: unknown }[];
    const s1copy = mine.find((x) => x.card_id.startsWith("s1-") && !x.listed_trade)!;
    const s2cards = tr.cards as { id: string; rarity: string; series: string }[];
    const same = s2cards.find((c) => c.series === "s2" && c.rarity === s1copy.rarity)!;
    const other = s2cards.find((c) => c.series === "s2" && c.rarity !== s1copy.rarity)!;
    const bad = await a.post("/api/v1/me/cards/trades", { copy_id: s1copy.id, wanted: [other.id] });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.json)).toContain("只能换同一等级");
    const cross = await a.post("/api/v1/me/cards/trades", { copy_id: s1copy.id, wanted: [same.id], note: "跨弹" });
    expect(cross.status, JSON.stringify(cross.json)).toBe(201);
    const hall2 = (await owner.get("/api/v1/cards/trades?series=s2")).json.data;
    const t = hall2.trades.find((x: { id: string }) => x.id === cross.json.data.id);
    expect(t.offer.series).toBe("s1");
    expect(t.wanted.map((w: { id: string }) => w.id)).toEqual([same.id]);
    expect((await a.del(`/api/v1/me/cards/trades/${cross.json.data.id}`)).status).toBe(200);
  });
it("第三弹：预告期看得到买不了；开卖后只能买组合包（第一次固定第十九弹表情，之后搭配没拿过的表情，买满为止）", async () => {
    const now = Date.now();
    const ins = (id: string, title: string, cost: number, sort: number) => db().prepare(`INSERT INTO rewards (id, title, category, cost, per_user_limit, status, pack_key, pack_name, sort_order, version, created_at, updated_at)
      VALUES (?1, ?2, 'wechat', ?3, 1, 'on_sale', 'rewards/x.zip', 'x.zip', ?4, 1, ?5, ?5)`).bind(id, title, cost, sort, now).run();
    await ins("rw_bundle19testaaaa", "WKKW 表情 · 第十九弹", 100, 21);
    await ins("rw_sticker02testaaa", "WKKW 表情 · 第二弹", 50, 2);
    await db().prepare(`UPDATE rewards SET bundle_series_id = 's3' WHERE id = 'rw_bundle19testaaaa'`).run();
    await db().prepare(`UPDATE card_series SET status = 'on_sale', bundle_reward_id = 'rw_bundle19testaaaa', unlocked_pack_cost = 50, sale_starts_at = ?1 WHERE id = 's3'`).bind(now + 86_400_000).run();
    const m = await newMember("cardfan9", 1000);

    // 预告期：默认仍是在卖的第二弹；第三弹标「预告」，看得到 32 款，买不了
    const def = (await m.get("/api/v1/cards")).json.data;
    expect(def.series.id).toBe("s2");
    expect(def.series_list.find((x: { id: string }) => x.id === "s3").preview).toBe(true);
    let s3 = (await m.get("/api/v1/cards?series=s3")).json.data;
    expect(s3.series.preview).toBe(true);
    expect(s3.cards.length).toBe(32);
    expect(s3.cards.filter((c: { rarity: string }) => c.rarity === "UR").length).toBe(6);
    expect(s3.bundle.unlocked).toBe(false);
    expect(s3.bundle.options.map((o: { id: string }) => o.id)).toEqual(["rw_bundle19testaaaa"]);
    const buy = (rid?: string, cost?: number) => m.post("/api/v1/cards/packs", { series_id: "s3", version: s3.series.version, cost: cost ?? s3.series.pack_cost, idempotency_key: `s3-key-${++k}-xxxx`, ...(rid ? { reward_id: rid } : {}) });
    const pre = await buy("rw_bundle19testaaaa");
    expect(pre.status).toBe(409);
    expect(pre.json.error.message ?? JSON.stringify(pre.json)).toContain("开售");
    // 积分商城：第十九弹显示为组合包，不能单独兑换
    const shop = (await m.get("/api/v1/rewards")).json.data.items.find((x: { id: string }) => x.id === "rw_bundle19testaaaa");
    expect(shop.bundle).toMatchObject({ series_id: "s3", cost: 100, preview: true });
    expect((await m.post("/api/v1/rewards/rw_bundle19testaaaa/redemptions", { version: 1, cost: 100, idempotency_key: "bundle-solo-0001" })).status).toBe(409);

    advance(86_400_000 + 1000); // 到开卖时间
    expect((await m.get("/api/v1/cards")).json.data.series.id).toBe("s3");
    s3 = (await m.get("/api/v1/cards?series=s3")).json.data;
    expect(s3.series.preview).toBe(false);
    expect((await buy(undefined, 50)).status).toBe(409); // 没买组合包不能单买卡包
    expect((await buy("rw_sticker02testaaa")).status).toBe(409); // 第一次只能搭第十九弹
    const first = await buy("rw_bundle19testaaaa");
    expect(first.status).toBe(201);
    expect(first.json.data.pack.cards.length).toBe(5);
    expect(first.json.data.pack.cards.every((c: { card_id: string }) => c.card_id.startsWith("s3-"))).toBe(true);
    expect(first.json.data.sticker.id).toBe("rw_bundle19testaaaa");
    expect(first.json.data.balance).toBe(900);
    const rd = await db().prepare(`SELECT COUNT(*) AS n FROM reward_redemptions WHERE reward_id = 'rw_bundle19testaaaa' AND status = 'issued'`).first<number>("n");
    expect(rd).toBe(1);

    // 解锁后：不再搭配表情，卡包 50 积分单买，不限数量
    s3 = (await m.get("/api/v1/cards?series=s3")).json.data;
    expect(s3.bundle.unlocked).toBe(true);
    expect(s3.bundle.unlocked_cost).toBe(50);
    expect(s3.bundle.options).toEqual([]);
    expect((await buy("rw_sticker02testaaa", 50)).status).toBe(422); // 解锁后不带表情
    expect((await buy(undefined, 100)).status).toBe(409); // 价格不对
    for (let i = 0; i < 3; i++) expect((await buy(undefined, 50)).status).toBe(201);
    expect(await balance(m)).toBe(750);
    const solo = await db().prepare(`SELECT COUNT(*) AS n FROM reward_redemptions WHERE user_id = (SELECT user_id FROM card_packs ORDER BY created_at DESC LIMIT 1)`).first<number>("n");
    expect(solo).toBe(1); // 只有组合包那一套表情
  });
});

