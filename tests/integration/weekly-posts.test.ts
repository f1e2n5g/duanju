import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { runWeekly } from "../../src/worker/services/weekly";

/** 每周必看 · 贴吧热帖榜（2026-11-27）：按统计期内点赞或评论的会员人数排名，与二创榜同时结算；往期可补结算 */
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
let owner: Client;
const m: Record<string, { c: Client; id: string }> = {};

async function member(login: string, name: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `inv-${login}-0001` });
  const t = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: t, login_name: login, password: PASSWORD, display_name: name });
  expect(r.status).toBe(201);
  const u = await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>();
  return { c, id: u!.id };
}
const ledger = (key: string) => db().prepare(`SELECT user_id, delta, reason FROM points_ledger WHERE source_key = ?1`).bind(key).all<{ user_id: string; delta: number; reason: string }>();

let p1: string;
let p2: string;
let issueId: string;
let start: number;
let end: number;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_wp");
  await db().prepare(`UPDATE site_settings SET value_json = '"post_moderation"' WHERE key IN ('community.comment_review_mode','community.post_review_mode')`).run();
  for (const [k, n] of [["alice", "小爱"], ["bob", "阿博"], ["carol", "小卡"], ["dave", "大卫"]] as const) m[k] = await member(`${k}_wp`, n);
});

describe("贴吧热帖榜", () => {
  it("排期预览按互动人数排名：作者本人不计、同一人点赞加评论只算一次、未达门槛不上榜", async () => {
    start = Date.now() - H;
    end = Date.now() + 48 * H;
    const plan = await owner.post("/api/v1/admin/weekly", { theme_title: "", theme_only: false, start_at: iso(start), end_at: iso(end) });
    expect(plan.status, JSON.stringify(plan.json)).toBe(201);
    issueId = plan.json.data.id;
    p1 = (await m.alice!.c.post("/api/v1/community/posts", { title: "第一集好好看", body_text: "大家来聊", series_id: null, media_ids: [] })).json.data.post_id;
    p2 = (await m.bob!.c.post("/api/v1/community/posts", { title: "冷门帖", body_text: "没人看", series_id: null, media_ids: [] })).json.data.post_id;
    for (const k of ["alice", "bob", "carol", "dave"]) expect((await m[k]!.c.put(`/api/v1/contents/${p1}/like`, {})).status).toBe(200);
    expect((await m.carol!.c.post(`/api/v1/contents/${p1}/comments`, { body_text: "同感，剧情太好哭了", is_spoiler: false, parent_id: null })).status).toBe(201);
    expect((await m.alice!.c.post(`/api/v1/contents/${p1}/comments`, { body_text: "谢谢大家来看我的帖子", is_spoiler: false, parent_id: null })).status).toBe(201);
    expect((await m.alice!.c.put(`/api/v1/contents/${p2}/like`, {})).status).toBe(200);

    const d = (await owner.get(`/api/v1/admin/weekly/${issueId}`)).json.data;
    expect(d.post_pending).toBe(true);
    // bob、carol、dave 三人（alice 是作者不计）；评论只计 carol 的
    expect(d.post_items).toEqual([expect.objectContaining({ content_id: p1, rank: 1, engaged: 3, likes: 3, comments: 1, points: 100 })]);
    expect((await owner.get("/api/v1/admin/weekly")).json.data.rules.posts).toMatchObject({ enabled: true, size: 10, min_engaged: 3, max_per_author: 2 });
  });

  it("结算前可移出帖子；到点与二创榜一起结算、发积分与通知，重复执行不重复发", async () => {
    expect((await owner.post(`/api/v1/admin/weekly/${issueId}/exclusions`, { content_id: p1, reason: "疑似刷赞" })).status).toBe(200);
    expect((await owner.get(`/api/v1/admin/weekly/${issueId}`)).json.data.post_items).toEqual([]);
    expect((await owner.del(`/api/v1/admin/weekly/${issueId}/exclusions/${p1}`)).status).toBe(200);

    advance(49 * H);
    await owner.login("owner_wp", PASSWORD);
    await m.alice!.c.login("alice_wp", PASSWORD);
    // 结算之后的互动不计入本期
    expect((await m.bob!.c.post(`/api/v1/contents/${p1}/comments`, { body_text: "结算后才来评论的", is_spoiler: false, parent_id: null })).status).toBe(201);
    const due = (await db().prepare(`SELECT COUNT(*) AS n FROM weekly_issues WHERE status = 'planned' AND publish_at <= ?1`).bind(Date.now()).first<{ n: number }>())!.n;
    const r1 = await runWeekly(env as any, Date.now());
    expect(r1.weekly_settled).toBe(due);
    expect((await runWeekly(env as any, Date.now() + 60_000)).weekly_settled).toBe(0);

    const led = await ledger(`weekly:${issueId}:${p1}`);
    expect(led.results).toEqual([expect.objectContaining({ user_id: m.alice!.id, delta: 100 })]);
    expect(led.results[0]!.reason).toContain("贴吧热帖榜第 1 名：《第一集好好看》");
    const notes = (await m.alice!.c.get("/api/v1/notifications")).json.data as Array<{ title: string; link_path: string }>;
    expect(notes).toContainEqual(expect.objectContaining({ title: expect.stringMatching(/^上榜「每周必看」第 \d+ 期贴吧热帖榜 \+100 积分$/), link_path: `/weekly/${issueId}?tab=posts` }));

    const pub = (await m.dave!.c.get(`/api/v1/weekly/${issueId}`)).json.data;
    expect(pub.issue).toMatchObject({ status: "published", post_item_count: 1 });
    expect(pub.issue.post_settled_at).not.toBeNull();
    expect(pub.post_items).toEqual([expect.objectContaining({ content_id: p1, rank: 1, engaged: 3, comments: 1, points: 100, available: true, image_ids: [], image_count: 0 })]);
    expect(pub.items).toEqual([]);
    // 已结算：不能补结算、不能再改名单
    expect((await owner.post(`/api/v1/admin/weekly/${issueId}/settle-posts`, { reason: "再来一次" })).status).toBe(409);
    expect((await owner.post(`/api/v1/admin/weekly/${issueId}/exclusions`, { content_id: p1, reason: "x" })).status).toBe(409);
  });

  it("贴吧榜上线前已公布的期：后台看预览、可移出帖子，补结算一次并发积分", async () => {
    // 模拟功能上线前公布的一期（二创榜已结算，贴吧榜未结算），统计区间与上一期相同
    const old = "wk_oldissue0000000001";
    await db()
      .prepare(
        `INSERT INTO weekly_issues (id, issue_no, status, theme_title, theme_desc, theme_only, start_at, publish_at, period_start, period_end, settled_at, published_at, item_count)
         VALUES (?1, 900, 'published', '', '', 0, ?2, ?3, '2000-01-01', '2000-01-02', ?3, ?3, 0)`,
      )
      .bind(old, start, end)
      .run();
    const d = (await owner.get(`/api/v1/admin/weekly/${old}`)).json.data;
    expect(d.post_pending).toBe(true);
    expect(d.post_items).toEqual([expect.objectContaining({ content_id: p1, engaged: 3, points: 100 })]);
    // 只能移出帖子；会员不能补结算
    expect((await m.bob!.c.post(`/api/v1/admin/weekly/${old}/settle-posts`, { reason: "x" })).status).toBe(403);
    expect((await owner.post(`/api/v1/admin/weekly/${old}/exclusions`, { content_id: p1, reason: "核对中" })).status).toBe(200);
    expect((await owner.get(`/api/v1/admin/weekly/${old}`)).json.data.post_items).toEqual([]);
    expect((await owner.del(`/api/v1/admin/weekly/${old}/exclusions/${p1}`)).status).toBe(200);

    const r = await owner.post(`/api/v1/admin/weekly/${old}/settle-posts`, { reason: "贴吧热帖榜上线，补结算" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.data).toEqual({ items: 1, rewarded: 1 });
    expect((await ledger(`weekly:${old}:${p1}`)).results).toEqual([expect.objectContaining({ user_id: m.alice!.id, delta: 100 })]);
    expect((await owner.post(`/api/v1/admin/weekly/${old}/settle-posts`, { reason: "重复" })).status).toBe(409);
    const after = (await owner.get(`/api/v1/admin/weekly/${old}`)).json.data;
    expect(after.post_pending).toBe(false);
    expect(after.post_items).toEqual([expect.objectContaining({ content_id: p1, rank: 1, points: 100 })]);
    const audit = await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'weekly.posts_settled' AND target_id = ?1`).bind(old).first<{ n: number }>();
    expect(audit!.n).toBe(1);
  });

  it("帖子报名：设「贴吧只统计报名帖子」的期只算报名的帖子；发帖时可报名，作者可更换或退出；别人不能代报", async () => {
    const now = Date.now();
    const plan = await owner.post("/api/v1/admin/weekly", { theme_title: "", theme_only: false, post_entry_only: true, start_at: iso(now - H), end_at: iso(now + 24 * H) });
    expect(plan.status, JSON.stringify(plan.json)).toBe(201);
    const id = plan.json.data.id;
    expect((await owner.get("/api/v1/admin/weekly")).json.data.issues.find((i: { id: string }) => i.id === id)).toMatchObject({ post_entry_only: true });
    // 无主题的期：帖子可以报名
    const opts = (await m.carol!.c.get("/api/v1/weekly/post-issues")).json.data.items as Array<{ id: string; theme_only: boolean }>;
    expect(opts).toContainEqual(expect.objectContaining({ id, theme_only: true }));
    const p3 = (await m.carol!.c.post("/api/v1/community/posts", { title: "报名的帖子", body_text: "参加本期", series_id: null, media_ids: [], weekly_issue_id: id })).json.data.post_id as string;
    advance(10 * 60_000);
    const p4 = (await m.carol!.c.post("/api/v1/community/posts", { title: "没报名的帖子", body_text: "不参加", series_id: null, media_ids: [] })).json.data.post_id as string;
    for (const k of ["alice", "bob", "dave"]) { await m[k]!.c.put(`/api/v1/contents/${p3}/like`, {}); await m[k]!.c.put(`/api/v1/contents/${p4}/like`, {}); }
    const ids = async () => ((await owner.get(`/api/v1/admin/weekly/${id}`)).json.data.post_items as Array<{ content_id: string }>).map((x) => x.content_id);
    expect(await ids()).toEqual([p3]);
    expect((await m.carol!.c.get(`/api/v1/community/posts/${p3}/weekly`)).json.data.current).toMatchObject({ id, status: "planned", post_entry_only: true });
    // 别人不能替作者报名；作者补报名、退出
    expect((await m.bob!.c.put(`/api/v1/community/posts/${p4}/weekly`, { weekly_issue_id: id })).status).toBe(404);
    expect((await m.carol!.c.put(`/api/v1/community/posts/${p4}/weekly`, { weekly_issue_id: id })).status).toBe(200);
    expect((await ids()).sort()).toEqual([p3, p4].sort());
    expect((await m.carol!.c.put(`/api/v1/community/posts/${p3}/weekly`, { weekly_issue_id: null })).status).toBe(200);
    expect(await ids()).toEqual([p4]);
    expect((await m.carol!.c.put(`/api/v1/community/posts/${p3}/weekly`, { weekly_issue_id: "wk_doesnotexist000" })).status).toBe(422);
    // 二创只能报名有主题的期
    expect((await m.carol!.c.get("/api/v1/weekly/themes")).json.data.items.some((t: { id: string }) => t.id === id)).toBe(false);
    // 取消这期，免得影响后面的用例
    expect((await owner.del(`/api/v1/admin/weekly/${id}`)).status).toBe(200);
  });

  it("关闭贴吧榜后结算不统计帖子（之后仍可补结算）；可设定不统计工作人员的帖子", async () => {
    await db().prepare(`UPDATE site_settings SET value_json = 'false' WHERE key = 'weekly.posts_enabled'`).run();
    const now = Date.now();
    const plan = await owner.post("/api/v1/admin/weekly", { theme_title: "", theme_only: false, start_at: iso(now - H), end_at: iso(now + 2 * H) });
    const id = plan.json.data.id;
    for (const k of ["bob", "carol", "dave"]) await m[k]!.c.put(`/api/v1/contents/${p2}/like`, {});
    // alice 的点赞在上一期，这一期只算她的新评论
    expect((await m.alice!.c.post(`/api/v1/contents/${p2}/comments`, { body_text: "这帖其实挺有意思的", is_spoiler: false, parent_id: null })).status).toBe(201);
    advance(3 * H);
    await owner.login("owner_wp", PASSWORD);
    await runWeekly(env as any, Date.now());
    const row = await db().prepare(`SELECT status, post_settled_at FROM weekly_issues WHERE id = ?1`).bind(id).first<{ status: string; post_settled_at: number | null }>();
    expect(row).toEqual({ status: "published", post_settled_at: null });
    await db().prepare(`UPDATE site_settings SET value_json = 'true' WHERE key = 'weekly.posts_enabled'`).run();
    // bob 改为工作人员后，开启「不统计工作人员」时他的帖子不上榜
    await db().prepare(`INSERT INTO staff_memberships (id, user_id, status, joined_at, created_at, updated_at) VALUES ('sm_wp_bob', ?1, 'active', 0, 0, 0)`).bind(m.bob!.id).run();
    await db().prepare(`UPDATE site_settings SET value_json = 'true' WHERE key = 'weekly.post_exclude_staff'`).run();
    const p2Row = async () => ((await owner.get(`/api/v1/admin/weekly/${id}`)).json.data.post_items as Array<{ content_id: string; engaged: number }>).find((x) => x.content_id === p2);
    expect(await p2Row()).toBeUndefined();
    await db().prepare(`UPDATE site_settings SET value_json = 'false' WHERE key = 'weekly.post_exclude_staff'`).run();
    // bob 是作者不计 → alice（评论）、carol、dave 三人
    expect(await p2Row()).toMatchObject({ content_id: p2, engaged: 3 });
  });
});
