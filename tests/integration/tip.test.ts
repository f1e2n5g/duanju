import { beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { Client, ORIGIN, PASSWORD, makeOwner, startClock } from "./helpers";

/** 打赏支持：bootstrap 字段、设置校验、二维码上传 / 读取 / 恢复、权限 */
let owner: Client;
let fan: Client;

const png = (w: number, h: number, size = 512) => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
  b.set([(w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, (h >>> 24) & 255, (h >>> 16) & 255, (h >>> 8) & 255, h & 255], 16);
  return b;
};

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
}
const tipOf = async (c: Client) => (await c.get("/api/v1/site/bootstrap")).json.data.tip;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownertip");
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "tip-fan-0001" });
  fan = new Client();
  await fan.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "tipfan", password: PASSWORD, display_name: "打赏粉丝" });
});

describe("打赏支持", () => {
  it("默认开启三个位置，使用内置二维码；访客也拿得到", async () => {
    const t = await tipOf(new Client());
    expect(t).toMatchObject({ enabled: true, show_watch: true, show_home: true, show_me: true, qr_url: "/art/tip/qr-default.jpg", qr_custom: false, article_url: "" });
    expect(t.message).toContain("赞赏");
    const r = await SELF.fetch(`${ORIGIN}/api/v1/site/tip-qr`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/art/tip/qr-default.jpg");
  });

  it("设置：公众号名称、只接受公众号文章链接、关闭某个位置", async () => {
    expect((await setSetting("tip.account_name", "  武凯凯武  ")).status).toBe(200);
    const bad = await setSetting("tip.article_url", "https://example.com/pay");
    expect(bad.status).toBe(422);
    expect((await setSetting("tip.article_url", "http://mp.weixin.qq.com/s/abc")).status).toBe(422);
    expect((await setSetting("tip.article_url", "https://mp.weixin.qq.com/s/AbC123")).status).toBe(200);
    expect((await setSetting("tip.show_home", false)).status).toBe(200);
    const t = await tipOf(fan);
    expect(t).toMatchObject({ account_name: "武凯凯武", article_url: "https://mp.weixin.qq.com/s/AbC123", show_home: false, show_watch: true });
    // 总开关关掉，三个位置都不显示
    expect((await setSetting("tip.enabled", false)).status).toBe(200);
    expect(await tipOf(fan)).toMatchObject({ enabled: false, show_watch: false, show_home: false, show_me: false });
    await setSetting("tip.enabled", true);
    await setSetting("tip.show_home", true);
  });

  it("只有站主能上传 / 恢复二维码；上传后前台改用新图", async () => {
    expect((await fan.put("/api/v1/admin/tip/qr", png(400, 400))).status).toBe(403);
    await owner.reauth(PASSWORD);
    expect((await owner.put("/api/v1/admin/tip/qr", png(60, 60))).status).toBe(422);
    const gif = new TextEncoder().encode("GIF89a" + "x".repeat(200));
    expect((await owner.put("/api/v1/admin/tip/qr", gif)).status).toBe(415);
    const up = await owner.put("/api/v1/admin/tip/qr", png(400, 400));
    expect(up.status).toBe(200);
    const t = await tipOf(fan);
    expect(t.qr_custom).toBe(true);
    expect(t.qr_url).toMatch(/^\/api\/v1\/site\/tip-qr\?v=/);
    const img = await new Client().get(t.qr_url);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");

    expect((await fan.req("DELETE", "/api/v1/admin/tip/qr")).status).toBe(403);
    expect((await owner.req("DELETE", "/api/v1/admin/tip/qr")).status).toBe(200);
    expect(await tipOf(fan)).toMatchObject({ qr_custom: false, qr_url: "/art/tip/qr-default.jpg" });
  });
});
