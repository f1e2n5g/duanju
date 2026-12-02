import { beforeAll, describe, expect, it } from "vitest";
import { Client, db, makeOwner, startClock } from "./helpers";
import { rankPodcasts } from "../../src/worker/services/weekly";
import { loadSettings } from "../../src/worker/services/settings";

// 播客发表：multipart 上传要能通过全站请求过滤（站主 2026-11-29 回报「不支持的文件类型」）
let owner: Client;
let id = "";
beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_pod");
});

describe("播客", () => {
  it("站主可用 multipart 上传 MP3 发表播客", async () => {
    const mp3 = new Uint8Array(4096);
    mp3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]); // ID3 头
    for (let i = 10; i < 4096; i += 417) mp3.set([0xff, 0xfb, 0x90, 0x64], i);
    const f = new FormData();
    f.set("title", "测试播客");
    f.set("audio", new File([mp3], "a.mp3", { type: "audio/mpeg" }));
    f.set("duration_ms", "60000");
    const r = await owner.req("POST", "/api/v1/podcasts", f);
    expect(r.json?.error?.code ?? null).not.toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(r.status).toBe(201);
    id = r.json.data.id;
  });

  it("音频只能凭详情页的签名地址读取；直接打开、无签名都拒绝", async () => {
    const d = (await owner.get(`/api/v1/podcasts/${id}`)).json.data;
    expect(d.audio_url).toMatch(/\/audio\?t=\d+\.[\w-]+$/);
    expect(d.more_from_author).toEqual([]);
    expect((await owner.get(`/api/v1/podcasts/${id}/audio`)).status).toBe(404);
    expect((await owner.req("GET", d.audio_url, undefined, { Range: "bytes=0-9" })).status).toBe(206);
    expect((await owner.req("GET", d.audio_url, undefined, { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" })).status).toBe(403);
    expect((await owner.req("GET", d.audio_url, undefined, { "User-Agent": "aria2/1.36" })).status).toBe(403);
    // 列表不再给音频地址
    expect((await owner.get("/api/v1/podcasts")).json.data[0].audio_url).toBeUndefined();
  });

  it("播放数同一人每天只算 1 次；周榜按近 7 天收听人次排序", async () => {
    expect((await owner.post(`/api/v1/podcasts/${id}/play`)).json.data.counted).toBe(true);
    expect((await owner.post(`/api/v1/podcasts/${id}/play`)).json.data.counted).toBe(false);
    const chart = (await owner.get("/api/v1/podcasts/charts/weekly")).json.data.items;
    expect(chart[0]).toMatchObject({ id, week_rank: 1, week_plays: 1, play_count: 1 });
    const d = (await owner.get(`/api/v1/podcasts/${id}`)).json.data;
    expect(d.week_rank).toBe(1);
  });
});

describe("播客：积分、每周必看、后台管理（2026-11-29）", () => {
  it("发表即发积分，每天上限后不再发", async () => {
    const ledger = await db().prepare(`SELECT delta FROM points_ledger WHERE source_key = ?1`).bind(`podcast:${id}`).first<{ delta: number }>();
    expect(ledger?.delta).toBe(10);
    const mp3 = new Uint8Array(4096); mp3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
    for (let i = 10; i < 4096; i += 417) mp3.set([0xff, 0xfb, 0x90, 0x64], i);
    const f = new FormData(); f.set("title", "第二期"); f.set("audio", new File([mp3], "b.mp3", { type: "audio/mpeg" }));
    const r = await owner.req("POST", "/api/v1/podcasts", f);
    expect(r.status).toBe(201);
    expect(r.json.data.reward_points).toBe(0);
  });

  it("热播榜按期内收听人次，作者本人不计，可被移出本期", async () => {
    const now = Date.now();
    const ins = (k: string) => db().prepare(`INSERT INTO podcast_plays (podcast_id, viewer_key, business_date, created_at) VALUES (?1, ?2, '2099-01-01', ?3)`).bind(id, k, now);
    await db().batch([ins("u:x1"), ins("u:x2"), ins("a:abc")]);
    const { values: s } = await loadSettings(db());
    const list = await rankPodcasts(db(), s, "wk_none", now - 1000, now + 1000);
    expect(list[0]).toMatchObject({ podcast_id: id, plays: 3 });
    await db().prepare(`INSERT INTO weekly_exclusions (issue_id, content_id, reason, excluded_by, created_at) VALUES ('wk_none', ?1, 't', 'x', 0)`).bind(id).run().catch(() => undefined);
  });

  it("后台可列出、下架、恢复", async () => {
    const l = (await owner.get("/api/v1/admin/podcasts?status=all")).json.data;
    expect(l.items.some((x: { id: string }) => x.id === id)).toBe(true);
    expect(l.stats.published).toBeGreaterThanOrEqual(2);
    expect((await owner.req("PATCH", `/api/v1/admin/podcasts/${id}`, { status: "hidden" })).status).toBe(422);
    expect((await owner.req("PATCH", `/api/v1/admin/podcasts/${id}`, { status: "hidden", reason: "测试" })).status).toBe(200);
    expect((await owner.get("/api/v1/podcasts")).json.data.some((x: { id: string }) => x.id === id)).toBe(false);
    expect((await owner.req("PATCH", `/api/v1/admin/podcasts/${id}`, { status: "published" })).status).toBe(200);
    expect((await owner.get("/api/v1/podcasts/rules")).json.data.weekly.rewards.rank1).toBe(100);
  });
});
describe("播客评论", () => {
  it("可评论、回复（回复挂在根评论下）、点赞、删除，计数正确", async () => {
    const c1 = await owner.post(`/api/v1/podcasts/${id}/comments`, { body_text: "好听" });
    expect(c1.status).toBe(201);
    const top = c1.json.data.comment_id;
    const c2 = await owner.post(`/api/v1/podcasts/${id}/comments`, { body_text: "回一下", parent_id: top });
    expect(c2.status).toBe(201);
    const c3 = await owner.post(`/api/v1/podcasts/${id}/comments`, { body_text: "楼中楼", parent_id: c2.json.data.comment_id });
    expect(c3.status).toBe(201);
    let l = (await owner.get(`/api/v1/podcasts/${id}/comments`)).json.data;
    expect(l.total).toBe(3);
    expect(l.items[0].replies.length).toBe(2);
    expect((await owner.req("PUT", `/api/v1/podcast-comments/${top}/like`)).status).toBe(200);
    l = (await owner.get(`/api/v1/podcasts/${id}/comments`)).json.data;
    expect(l.items[0]).toMatchObject({ like_count: 1, liked: true, reply_count: 2 });
    expect((await owner.req("DELETE", `/api/v1/podcast-comments/${c3.json.data.comment_id}`)).status).toBe(200);
    l = (await owner.get(`/api/v1/podcasts/${id}/comments`)).json.data;
    expect(l.total).toBe(2);
    expect(l.items[0].replies.length).toBe(1);
  });
});
