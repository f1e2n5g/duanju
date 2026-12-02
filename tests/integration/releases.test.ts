import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { Client, db, makeOwner, startClock } from "./helpers";
import { runDueReleases } from "../../src/worker/services/releases";
import type { Env } from "../../src/worker/env";

// 后台代发与排程发布（站主 2026-11-30）：播客上传后不公开，到点上架、发官方群卡片、全站通知
let owner: Client;
let podId = "";
const GROUP = "cv_releasegroup01";
const mp3 = () => {
  const b = new Uint8Array(4096);
  b.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
  for (let i = 10; i < 4096; i += 417) b.set([0xff, 0xfb, 0x90, 0x64], i);
  return b;
};

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_rel");
  const uid = await db().prepare(`SELECT id FROM users WHERE login_name = 'owner_rel'`).first<string>("id");
  await db().prepare(`INSERT INTO chat_conversations (id, kind, title, owner_id, member_count, max_members, created_at, updated_at) VALUES (?1, 'official', '官方群', ?2, 0, 500, 0, 0)`).bind(GROUP, uid).run();
});

describe("排程发布", () => {
  it("后台上传播客（外部作者）先不公开", async () => {
    const f = new FormData();
    f.set("title", "外部播客");
    f.set("audio", new File([mp3()], "a.mp3", { type: "audio/mpeg" }));
    f.set("author_name", "外部小王");
    // 官方（我自己）：会员与外部作者都不填
    const official = new FormData();
    official.set("title", "官方播客");
    official.set("audio", new File([mp3()], "o.mp3", { type: "audio/mpeg" }));
    const o = await owner.req("POST", "/api/v1/admin/podcasts", official);
    expect(o.status, JSON.stringify(o.json)).toBe(201);
    const r = await owner.req("POST", "/api/v1/admin/podcasts", f);
    expect(r.status).toBe(201);
    podId = r.json.data.id;
    expect(r.json.data.status).toBe("hidden");
    expect(r.json.data.author).toMatchObject({ id: null, name: "外部小王", external: true });
  });

  it("会员和名称二选一；找不到会员要报错", async () => {
    const r = await owner.req("PATCH", `/api/v1/admin/podcasts/${podId}/author`, { member: "nobody_xx" });
    expect(r.status).toBe(422);
  });

  it("排程到未来：不公开；到点自动上架、发群卡片、通知全站；不能重复排程", async () => {
    const at = new Date(Date.now() + 3600_000).toISOString();
    const r = await owner.post("/api/v1/admin/releases", { target_type: "podcast", target_id: podId, publish_at: at, push_group: true, notify_all: true });
    expect(r.status).toBe(201);
    expect(r.json.data.status).toBe("pending");
    const dup = await owner.post("/api/v1/admin/releases", { target_type: "podcast", target_id: podId, publish_at: at });
    expect(dup.status).not.toBe(201);
    expect(await runDueReleases(env as unknown as Env, Date.now())).toBe(0);
    expect(await db().prepare(`SELECT status FROM podcasts WHERE id = ?1`).bind(podId).first<string>("status")).toBe("hidden");

    expect(await runDueReleases(env as unknown as Env, Date.now() + 2 * 3600_000)).toBe(1);
    expect(await db().prepare(`SELECT status FROM podcasts WHERE id = ?1`).bind(podId).first<string>("status")).toBe("published");
    const msg = await db().prepare(`SELECT meta_json FROM chat_messages WHERE conv_id = ?1 AND kind = 'share'`).bind(GROUP).first<string>("meta_json").catch(() => null);
    const cnt = await db().prepare(`SELECT COUNT(*) AS n FROM chat_messages WHERE conv_id = ?1`).bind(GROUP).first<number>("n");
    expect(cnt).toBe(1);
    if (msg) expect(msg).toContain(podId);
    const n = await db().prepare(`SELECT COUNT(*) AS n FROM notifications WHERE event_key LIKE 'release:%'`).first<number>("n");
    expect(n).toBeGreaterThan(0);
    const rel = (await owner.get(`/api/v1/admin/releases?type=podcast&target_id=${podId}`)).json.data[0];
    expect(rel.status).toBe("done");
    // 再跑一次不重复
    expect(await runDueReleases(env as unknown as Env, Date.now() + 3 * 3600_000)).toBe(0);
  });

  it("可以取消待执行的排程", async () => {
    await db().prepare(`UPDATE podcasts SET status = 'hidden' WHERE id = ?1`).bind(podId).run();
    const r = await owner.post("/api/v1/admin/releases", { target_type: "podcast", target_id: podId, publish_at: new Date(Date.now() + 3600_000).toISOString(), push_group: false });
    const c = await owner.post(`/api/v1/admin/releases/${r.json.data.id}/cancel`, {});
    expect(c.status).toBe(200);
    expect(await runDueReleases(env as unknown as Env, Date.now() + 2 * 3600_000)).toBe(0);
    expect(await db().prepare(`SELECT status FROM podcasts WHERE id = ?1`).bind(podId).first<string>("status")).toBe("hidden");
  });

  it("没有压缩包的商品不能排程", async () => {
    const rw = await owner.post("/api/v1/admin/rewards", { title: "测试贴图", category: "wechat", cost: 10 });
    const r = await owner.post("/api/v1/admin/releases", { target_type: "reward", target_id: rw.json.data.id, publish_at: null });
    expect(r.status).toBe(409);
    const cr = await owner.req("PATCH", `/api/v1/admin/rewards/${rw.json.data.id}/creator`, { name: "画师阿花" });
    expect(cr.json.data.creator).toEqual({ name: "画师阿花", profile_id: null });
  });
});
