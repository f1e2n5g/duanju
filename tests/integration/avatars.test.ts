import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { AVATAR_TEMPLATES } from "../../src/shared/avatars";

/** 会员头像：上传裁剪图、规格检查、换图删旧图、模板、恢复默认、后台重置、上传开关、每日上限 */
let owner: Client;
let fan: Client;
let fanId: string;
let fanIdentity: string;

/** 只带文件头的 PNG（服务端只读 IHDR 判断尺寸） */
const png = (w: number, h: number, size = 512) => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
  b.set([(w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, (h >>> 24) & 255, (h >>> 16) & 255, (h >>> 8) & 255, h & 255], 16);
  return b;
};
const webpVp8x = (w: number, h: number, animated = false) => {
  const b = new Uint8Array(400);
  const enc = new TextEncoder();
  b.set(enc.encode("RIFF"), 0);
  b.set(enc.encode("WEBPVP8X"), 8);
  b[20] = animated ? 0x02 : 0;
  const W = w - 1, H = h - 1;
  b.set([W & 255, (W >> 8) & 255, (W >> 16) & 255, H & 255, (H >> 8) & 255, (H >> 16) & 255], 24);
  return b;
};
const upload = (c: Client, body: Uint8Array) => c.put("/api/v1/me/avatar/image", body);

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owneravatar");
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "avatar-fan-0001" });
  fan = new Client();
  await fan.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "avatarfan", password: PASSWORD, display_name: "头像粉丝" });
  const me = await fan.get("/api/v1/me");
  fanId = me.json.data.user_id;
  fanIdentity = me.json.data.identity.id;
});

describe("会员头像", () => {
  let firstUrl: string;

  it("默认没有头像，可以上传", async () => {
    const r = await fan.get("/api/v1/me/avatar");
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ asset_id: null, url: null, kind: "default", upload_enabled: true });
    expect((await fan.get("/api/v1/me")).json.data.identity.avatar_url).toBeNull();
  });

  it("上传 256×256 PNG：立即生效，任何人都能读取，个人页带头像", async () => {
    const r = await upload(fan, png(256, 256));
    expect(r.status).toBe(201);
    firstUrl = r.json.data.url;
    expect(firstUrl).toMatch(/^\/api\/v1\/avatars\/av_/);
    expect((await fan.get("/api/v1/me")).json.data.identity.avatar_url).toBe(firstUrl);
    const anon = new Client();
    const img = await anon.get(firstUrl);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");
    expect((await owner.get(`/api/v1/people/${fanIdentity}`)).json.data.avatar_url).toBe(firstUrl);
  });

  it("规格不符被拒绝：非正方形、太大、太小、GIF、WebP 动图、超过 300 KB", async () => {
    expect((await upload(fan, png(256, 200))).status).toBe(422);
    expect((await upload(fan, png(1024, 1024))).status).toBe(422);
    expect((await upload(fan, png(32, 32))).status).toBe(422);
    const gif = new Uint8Array(200);
    gif.set(new TextEncoder().encode("GIF89a"), 0);
    expect((await upload(fan, gif)).status).toBe(415);
    expect((await upload(fan, webpVp8x(256, 256, true))).status).toBe(422);
    expect((await upload(fan, png(256, 256, 301 * 1024))).status).toBe(413);
    // 被拒绝的上传不影响现在的头像
    expect((await fan.get("/api/v1/me")).json.data.identity.avatar_url).toBe(firstUrl);
  });

  it("换头像时旧图立即删除，只保留一张", async () => {
    const r = await upload(fan, webpVp8x(512, 512));
    expect(r.status).toBe(201);
    expect((await new Client().get(firstUrl)).status).toBe(404);
    const rows = await db().prepare(`SELECT storage_key FROM member_avatars WHERE user_id = ?1`).bind(fanId).all<{ storage_key: string }>();
    expect(rows.results).toHaveLength(1);
    const old = firstUrl.split("/").pop()!;
    expect(await env.MEDIA_BUCKET.head(`avatars/${fanId}/${old}`)).toBeNull();
    firstUrl = r.json.data.url;
  });

  it("不存在的模板被拒绝", async () => {
    expect((await fan.put("/api/v1/me/avatar", { template: "../../etc" })).status).toBe(422);
  });

  it.skipIf(AVATAR_TEMPLATES.length === 0)("选用表情模板：换成模板后删除上传图", async () => {
    const t = AVATAR_TEMPLATES[0]!;
    const r = await fan.put("/api/v1/me/avatar", { template: t.key });
    expect(r.status).toBe(200);
    expect(r.json.data.url).toContain(`/art/avatars/${t.key}.webp`);
    expect((await new Client().get(firstUrl)).status).toBe(404);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM member_avatars WHERE user_id = ?1`).bind(fanId).first<{ n: number }>())!.n).toBe(0);
    expect((await fan.get("/api/v1/me/avatar")).json.data.templates.length).toBe(AVATAR_TEMPLATES.length);
  });

  it("恢复默认", async () => {
    await upload(fan, png(128, 128));
    const r = await fan.del("/api/v1/me/avatar");
    expect(r.status).toBe(200);
    expect((await fan.get("/api/v1/me")).json.data.identity.avatar_url).toBeNull();
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM member_avatars WHERE user_id = ?1`).bind(fanId).first<{ n: number }>())!.n).toBe(0);
  });

  it("工作人员重置违规头像：图片失效、通知会员、写审计；会员不能调用", async () => {
    const up = await upload(fan, png(256, 256));
    const url = up.json.data.url as string;
    expect((await fan.post(`/api/v1/admin/users/${fanId}/avatar/reset`, { reason: "x" })).status).toBe(403);
    const detail = await owner.get(`/api/v1/admin/users/${fanId}`);
    expect(detail.json.data.avatar_kind).toBe("upload");
    const r = await owner.post(`/api/v1/admin/users/${fanId}/avatar/reset`, { reason: "头像含广告" });
    expect(r.status).toBe(200);
    expect(r.json.data.changed).toBe(true);
    expect((await new Client().get(url)).status).toBe(404);
    expect((await fan.get("/api/v1/me")).json.data.identity.avatar_url).toBeNull();
    const n = await db().prepare(`SELECT body FROM notifications WHERE user_id = ?1 AND title = '你的头像已被重置'`).bind(fanId).first<{ body: string }>();
    expect(n?.body).toContain("头像含广告");
    const a = await db().prepare(`SELECT reason FROM audit_events WHERE action = 'user.avatar_reset' AND target_id = ?1`).bind(fanId).first<{ reason: string }>();
    expect(a?.reason).toBe("头像含广告");
  });

  it("后台关闭上传后会员只能选模板，工作人员不受限", async () => {
    expect((await setSetting("profile.avatar_upload_enabled", false)).status).toBe(200);
    expect((await fan.get("/api/v1/me/avatar")).json.data.upload_enabled).toBe(false);
    const r = await upload(fan, png(256, 256));
    expect(r.status).not.toBe(201);
    expect(r.json.error.details.reason).toBe("avatar_upload_disabled");
    expect((await upload(owner, png(256, 256))).status).toBe(201);
    expect((await setSetting("profile.avatar_upload_enabled", true)).status).toBe(200);
  });

  it("每天最多上传 10 次", async () => {
    advance(24 * 3600_000);
    for (let i = 0; i < 10; i++) expect((await upload(fan, png(256, 256))).status).toBe(201);
    const r = await upload(fan, png(256, 256));
    expect(r.status).toBe(429);
    expect(r.json.error.details.reason).toBe("avatar_daily_limit");
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM member_avatars WHERE user_id = ?1`).bind(fanId).first<{ n: number }>())!.n).toBe(1);
  });
});
