import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, inviteStaff, makeOwner, startClock } from "./helpers";
import { processUpload } from "./media-fixtures";
import { executePublication } from "../../src/worker/services/publish";

// 0013：作品与集数管理 —— 批量改集数 / 调整顺序、正片 ↔ 花絮/预告/幕后、彻底删除
let owner: Client;
let seriesId: string;
let token: string;
const eps: string[] = []; // 第 1..4 集的 content_id
let n = 0;

async function publish(seriesId: string, body: Record<string, unknown>) {
  const ct = await owner.post("/api/v1/admin/contents", { series_id: seriesId, ...body });
  expect(ct.status).toBe(201);
  const id = ct.json.data.content_id as string;
  const rid = ct.json.data.revision_id as string;
  const r = await processUpload(owner, token, id);
  await owner.patch(`/api/v1/admin/contents/${id}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${id}/submit`, { revision_id: rid }, { "Idempotency-Key": `k-submit-${++n}-0000` });
  await owner.reauth(PASSWORD);
  const rv = await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  expect(rv.status).toBe(200);
  const p = await owner.post(`/api/v1/admin/contents/${id}/publications`, { revision_id: rid }, { "Idempotency-Key": `k-publish-${n}-000` });
  expect(p.status).toBe(201);
  return id;
}

const epNos = async () => {
  const r = await db().prepare(`SELECT content_id, episode_no FROM episodes WHERE series_id = ?1 ORDER BY episode_no`).bind(seriesId).all<{ content_id: string; episode_no: number }>();
  return r.results;
};

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerk");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw-k", title: "武凯凯武K" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "k" })).json.data.token;
  for (let i = 1; i <= 4; i++) eps.push(await publish(seriesId, { kind: "official_episode", episode_no: i, title: `第${i}集` }));
});

describe("全部剧集列表（追剧空页 / 官方剧集页）", () => {
  it("每部剧带第 1 集入口与封面", async () => {
    const r = await owner.get("/api/v1/home");
    expect(r.status).toBe(200);
    const s = (r.json.data.series as Array<{ slug: string; first_episode_id: string; first_content_id: string; published_count: number; follower_count: number }>).find((x) => x.slug === "wkkw-k");
    expect(s).toBeTruthy();
    expect(s!.first_content_id).toBe(eps[0]);
    const ep1 = await db().prepare(`SELECT id FROM episodes WHERE content_id = ?1`).bind(eps[0]).first<{ id: string }>();
    expect(s!.first_episode_id).toBe(ep1!.id);
    expect(s!.published_count).toBe(4);
    expect(s!.follower_count).toBe(0);
  });
});

describe("批量修改集数 / 调整顺序", () => {
  it("互换集数不会撞号；结果写入审计", async () => {
    const r = await owner.put(`/api/v1/admin/series/${seriesId}/episodes`, { items: [{ content_id: eps[0], episode_no: 2 }, { content_id: eps[1], episode_no: 1 }] });
    expect(r.status).toBe(200);
    expect(r.json.data.changed).toBe(2);
    expect((await epNos()).map((x) => x.content_id)).toEqual([eps[1], eps[0], eps[2], eps[3]]);
    const a = await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'series.episodes_renumber' AND target_id = ?1`).bind(seriesId).first<{ n: number }>();
    expect(a!.n).toBe(1);
    // 换回来
    await owner.put(`/api/v1/admin/series/${seriesId}/episodes`, { items: [{ content_id: eps[0], episode_no: 1 }, { content_id: eps[1], episode_no: 2 }] });
  });

  it("与未提交的集撞号、或不是本作品的正片，会被拒绝且不改动", async () => {
    const dup = await owner.put(`/api/v1/admin/series/${seriesId}/episodes`, { items: [{ content_id: eps[0], episode_no: 3 }] });
    expect(dup.status).toBe(422);
    const bad = await owner.put(`/api/v1/admin/series/${seriesId}/episodes`, { items: [{ content_id: "ct_notexist", episode_no: 9 }] });
    expect(bad.status).toBe(422);
    expect((await epNos()).map((x) => x.episode_no)).toEqual([1, 2, 3, 4]);
  });
});

describe("不能用旧版本覆盖线上较新的版本", () => {
  it("第 2 版上线后，再发布第 1 版会被拒绝（立即发布与排程执行都拦）", async () => {
    const id = eps[1]!;
    const v1 = (await db().prepare(`SELECT id FROM content_revisions WHERE content_id = ?1 AND revision_no = 1`).bind(id).first<{ id: string }>())!.id;
    const nr = await owner.post(`/api/v1/admin/contents/${id}/revisions`, { from_revision_id: v1 });
    expect(nr.status).toBe(201);
    const v2 = nr.json.data.revision_id as string;
    expect((await owner.patch(`/api/v1/admin/contents/${id}/revisions/${v2}`, { title: "第2集·新版", expected_version: 1 })).status).toBe(200);
    await owner.post(`/api/v1/admin/contents/${id}/submit`, { revision_id: v2 }, { "Idempotency-Key": "k-old-submit-v2-01" });
    await owner.reauth(PASSWORD);
    expect((await owner.post(`/api/v1/admin/revisions/${v2}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 })).status).toBe(200);
    expect((await owner.post(`/api/v1/admin/contents/${id}/publications`, { revision_id: v2 }, { "Idempotency-Key": "k-old-publish-v2-01" })).status).toBe(201);

    const old = await owner.post(`/api/v1/admin/contents/${id}/publications`, { revision_id: v1 }, { "Idempotency-Key": "k-old-publish-v1-01" });
    expect(old.json.error.code).toBe("INVALID_STATE_TRANSITION");
    expect(old.json.error.message).toContain("更旧");

    // 绕过接口直接塞一个到期的旧版本排程，执行时也会失败
    const ownerId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'ownerk'`).first<{ id: string }>())!.id;
    await db()
      .prepare(`INSERT INTO publication_jobs (id, content_id, revision_id, publish_at, status, idempotency_key, requested_by, reason, created_at, updated_at) VALUES ('pj_k_old', ?1, ?2, 0, 'pending', 'k-old', ?3, '测试', 0, 0)`)
      .bind(id, v1, ownerId)
      .run();
    const r = await executePublication(env as never, "pj_k_old", null, "test");
    expect(r).toEqual({ ok: false, code: "REVISION_OLDER_THAN_PUBLISHED" });
    const c = await db().prepare(`SELECT published_revision_id FROM contents WHERE id = ?1`).bind(id).first<{ published_revision_id: string }>();
    expect(c!.published_revision_id).toBe(v2);
  });
});

describe("修改类型", () => {
  it("正片改成预告：后面的集数往前补位，前台显示为预告", async () => {
    const r = await owner.patch(`/api/v1/admin/contents/${eps[2]}/type`, { kind: "official_extra", extra_type: "trailer" });
    expect(r.status).toBe(200);
    expect(await epNos()).toEqual([
      { content_id: eps[0], episode_no: 1 },
      { content_id: eps[1], episode_no: 2 },
      { content_id: eps[3], episode_no: 3 },
    ]);
    const c = await db().prepare(`SELECT kind, extra_type FROM contents WHERE id = ?1`).bind(eps[2]).first();
    expect(c).toEqual({ kind: "official_extra", extra_type: "trailer" });
    const feed = await owner.get(`/api/v1/feed?series_id=${seriesId}`);
    const item = feed.json.data.items.find((x: { content_id: string }) => x.content_id === eps[2]);
    expect(item).toMatchObject({ kind: "extra", extra_type: "trailer" });
    // 花絮类之间切换
    expect((await owner.patch(`/api/v1/admin/contents/${eps[2]}/type`, { kind: "official_extra", extra_type: "behind" })).status).toBe(200);
  });

  it("改回正片：集数被占用时需勾选顺延；顺延后插到指定位置", async () => {
    const taken = await owner.patch(`/api/v1/admin/contents/${eps[2]}/type`, { kind: "official_episode", episode_no: 1 });
    expect(taken.status).toBe(422);
    const r = await owner.patch(`/api/v1/admin/contents/${eps[2]}/type`, { kind: "official_episode", episode_no: 1, shift_following: true });
    expect(r.status).toBe(200);
    expect((await epNos()).map((x) => x.content_id)).toEqual([eps[2], eps[0], eps[1], eps[3]]);
    const c = await db().prepare(`SELECT kind, extra_type FROM contents WHERE id = ?1`).bind(eps[2]).first();
    expect(c).toEqual({ kind: "official_episode", extra_type: null });
    // 恢复成 1..4 原顺序
    await owner.put(`/api/v1/admin/series/${seriesId}/episodes`, { items: [{ content_id: eps[0], episode_no: 1 }, { content_id: eps[1], episode_no: 2 }, { content_id: eps[2], episode_no: 3 }, { content_id: eps[3], episode_no: 4 }] });
    expect((await epNos()).map((x) => x.content_id)).toEqual(eps);
  });

  it("新建时可直接选预告；二创、帖子的类型仍不能改", async () => {
    const ct = await owner.post("/api/v1/admin/contents", { kind: "official_extra", extra_type: "trailer", series_id: seriesId, title: "先导预告" });
    expect(ct.status).toBe(201);
    const row = await db().prepare(`SELECT extra_type FROM contents WHERE id = ?1`).bind(ct.json.data.content_id).first<{ extra_type: string }>();
    expect(row!.extra_type).toBe("trailer");
    await expect(db().prepare(`UPDATE contents SET kind = 'fan_work' WHERE id = ?1`).bind(ct.json.data.content_id).run()).rejects.toThrow();
  });
});

describe("彻底删除", () => {
  it("小编不能删除；站主需重新验证", async () => {
    const editor = await inviteStaff(owner, { role_key: "content_editor", scope_mode: "series", series_ids: [seriesId] }, "editork");
    const e = await editor.post(`/api/v1/admin/series/${seriesId}/contents/purge`, { content_ids: [eps[3]], confirm_count: 1 });
    expect(e.status).toBe(403);
    advance(6 * 60_000);
    const r = await owner.post(`/api/v1/admin/series/${seriesId}/contents/purge`, { content_ids: [eps[3]], confirm_count: 1 });
    expect(r.json.error.code).toBe("REAUTH_REQUIRED");
    expect((await epNos()).length).toBe(4);
  });

  it("删除一集：数据库记录、评论、审核记录与影片文件全部清除，只追加保护随后恢复", async () => {
    const target = eps[3]!;
    // 准备：会员评论 + 点赞 + 处置记录
    const list = await owner.get("/api/v1/admin/settings");
    const st = list.json.data.find((x: { key: string }) => x.key === "site.registration_mode");
    await owner.reauth(PASSWORD);
    expect((await owner.patch(`/api/v1/admin/settings/site.registration_mode`, { value: "open", expected_version: st.version, reason: "测试设置" })).status).toBe(200);
    const m = new Client();
    const reg = await m.post("/api/v1/auth/registrations", { login_name: "viewerk", display_name: "viewerk", password: PASSWORD });
    expect(reg.status, JSON.stringify(reg.json)).toBe(201);
    const li = await m.login("viewerk", PASSWORD);
    expect(li.status, JSON.stringify(li.json)).toBe(201);
    const cm = await m.post(`/api/v1/contents/${target}/comments`, { body_text: "好看" });
    expect(cm.status, JSON.stringify(cm.json)).toBe(201);
    await m.post(`/api/v1/contents/${target}/like`);
    const cid = (await db().prepare(`SELECT id FROM comments WHERE content_id = ?1`).bind(target).first<{ id: string }>())!.id;
    const ownerId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'ownerk'`).first<{ id: string }>())!.id;
    await db().prepare(`INSERT INTO moderation_actions (id, action, comment_id, reason, actor_id, created_at) VALUES ('ma_k1', 'pin_comment', ?1, '测试', ?2, 0)`).bind(cid, ownerId).run();
    const keys = await db()
      .prepare(`SELECT mr.storage_key FROM media_resources mr JOIN media_versions v ON v.id = mr.media_version_id JOIN media_assets a ON a.id = v.asset_id WHERE a.content_id = ?1`)
      .bind(target)
      .all<{ storage_key: string }>();
    expect(keys.results.length).toBeGreaterThan(0);
    const media = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    expect(await media.head(keys.results[0]!.storage_key)).not.toBeNull();

    await owner.reauth(PASSWORD);
    expect((await owner.post(`/api/v1/admin/series/${seriesId}/contents/purge`, { content_ids: [target], confirm_count: 2 })).status).toBe(422);
    const r = await owner.post(`/api/v1/admin/series/${seriesId}/contents/purge`, { content_ids: [target], confirm_count: 1, reason: "测试删除" });
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ contents: 1, r2_failed: 0 });
    expect(r.json.data.r2_objects).toBeGreaterThan(keys.results.length - 1);

    for (const [t, col] of [["contents", "id"], ["content_revisions", "content_id"], ["comments", "content_id"], ["episodes", "content_id"], ["media_assets", "content_id"], ["upload_sessions", "content_id"], ["publication_jobs", "content_id"], ["interaction_targets", "content_id"]] as const) {
      const c = await db().prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?1`).bind(target).first<{ n: number }>();
      expect(c!.n, t).toBe(0);
    }
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM moderation_actions WHERE id = 'ma_k1'`).first<{ n: number }>())!.n).toBe(0);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM purge_guard`).first<{ n: number }>())!.n).toBe(0);
    for (const k of keys.results) expect(await media.head(k.storage_key)).toBeNull();
    const audit = await db().prepare(`SELECT reason FROM audit_events WHERE action = 'content.purge' AND target_id = ?1`).bind(target).first<{ reason: string }>();
    expect(audit!.reason).toBe("测试删除");
    // 其余集数不受影响；只追加保护仍有效
    expect((await epNos()).map((x) => x.content_id)).toEqual(eps.slice(0, 3));
    await expect(db().prepare(`DELETE FROM review_records`).run()).rejects.toThrow();
    await expect(db().prepare(`DELETE FROM audit_events`).run()).rejects.toThrow();
  });

  it("删除整部作品：作品名须一致；作品、集数、范围授权一起删除", async () => {
    await owner.reauth(PASSWORD);
    const bad = await owner.post(`/api/v1/admin/series/${seriesId}/purge`, { confirm_title: "不对" });
    expect(bad.status).toBe(422);
    const r = await owner.post(`/api/v1/admin/series/${seriesId}/purge`, { confirm_title: "武凯凯武K" });
    expect(r.status).toBe(200);
    expect(r.json.data.contents).toBe(4); // 3 集正片 + 1 支预告
    expect(await db().prepare(`SELECT 1 FROM series WHERE id = ?1`).bind(seriesId).first()).toBeNull();
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM contents WHERE primary_series_id = ?1`).bind(seriesId).first<{ n: number }>())!.n).toBe(0);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM role_scopes WHERE series_id = ?1`).bind(seriesId).first<{ n: number }>())!.n).toBe(0);
    expect((await owner.get(`/api/v1/admin/series/${seriesId}`)).status).toBe(404);
    expect((await owner.get("/api/v1/admin/series")).json.data.some((s: { id: string }) => s.id === seriesId)).toBe(false);
  });
});
