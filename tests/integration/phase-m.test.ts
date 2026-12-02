import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { cleanupPendingPostMedia } from "../../src/worker/routes/post-media";

// 0017：影片上传支持 HEVC 等更多格式；社区改贴吧（帖子附图片 / 音频）
let owner: Client;
let contentId: string;
const enc = new TextEncoder();

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
}

async function register(login: string) {
  const c = new Client();
  expect((await c.post("/api/v1/auth/registrations", { login_name: login, display_name: login, password: PASSWORD })).status).toBe(201);
  await c.login(login, PASSWORD);
  return c;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerm");
  const s = await owner.post("/api/v1/admin/series", { slug: "wkkw-m", title: "武凯凯武M" });
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: s.json.data.id, episode_no: 1, title: "第一集" });
  expect(ct.status).toBe(201);
  contentId = ct.json.data.content_id;
  await setSetting("site.registration_mode", "open");
});

async function uploadBytes(bytes: Uint8Array, declared_mime: string, file_name: string) {
  const up = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name, declared_mime, size_bytes: bytes.length });
  if (up.status !== 201) return { create: up };
  const part = await owner.put(`/api/v1/uploads/${up.json.data.upload_id}/parts/1`, bytes);
  const done = await owner.post(`/api/v1/uploads/${up.json.data.upload_id}/complete`, { parts: [{ part_number: 1, etag: part.json.data.etag }] });
  return { create: up, done, uploadId: up.json.data.upload_id as string };
}

describe("影片格式", () => {
  it("iPhone HEVC 的 .mov 即使浏览器报成 video/mp4 或空类型也能通过（以文件头为准）", async () => {
    const mov = new Uint8Array(2048);
    mov.set([0, 0, 0, 0x14, ...enc.encode("ftypqt  ")], 0);
    const a = await uploadBytes(mov, "video/mp4", "IMG_0001.MOV");
    expect(a.done!.json.data.upload_status).toBe("validated");
    advance(1000);
    const b = await uploadBytes(mov, "", "IMG_0002.MOV");
    expect(b.done!.json.data.upload_status).toBe("validated");
    const row = await db().prepare(`SELECT declared_mime, detected_format FROM upload_sessions WHERE id = ?1`).bind(b.uploadId).first();
    expect(row).toMatchObject({ declared_mime: "application/octet-stream", detected_format: "video/quicktime" });
  });

  it("MKV、AVI、MTS 等容器可以上传", async () => {
    const mkv = new Uint8Array(2048);
    mkv.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88, ...enc.encode("matroska")], 0);
    const avi = new Uint8Array(2048);
    avi.set([...enc.encode("RIFF"), 0, 0, 0, 0, ...enc.encode("AVI LIST")], 0);
    const mts = new Uint8Array(1200);
    for (const at of [4, 196, 388, 580]) mts[at] = 0x47;
    for (const [bytes, mime, name, fmt] of [[mkv, "video/x-matroska", "a.mkv", "video/x-matroska"], [avi, "video/avi", "a.avi", "video/x-msvideo"], [mts, "video/mp2t", "a.mts", "video/mp2t"]] as const) {
      advance(1000);
      const r = await uploadBytes(bytes, mime, name);
      expect(r.done!.status).toBe(200);
      const row = await db().prepare(`SELECT detected_format FROM upload_sessions WHERE id = ?1`).bind(r.uploadId).first<{ detected_format: string }>();
      expect(row!.detected_format).toBe(fmt);
    }
  });

  it("非视频类型的声明被拒绝；HEIC 图片伪装成影片被拒绝", async () => {
    const r = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "a.png", declared_mime: "image/png", size_bytes: 100 });
    expect(r.status).toBe(422);
    const heic = new Uint8Array(2048);
    heic.set([0, 0, 0, 0x18, ...enc.encode("ftypheic")], 0);
    advance(1000);
    const h = await uploadBytes(heic, "video/quicktime", "a.mov");
    expect(h.done!.status).toBe(415);
  });

  it("分片大小不符时记录原因，方便排查手机上传失败", async () => {
    const up = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "y.mov", declared_mime: "video/quicktime", size_bytes: 100 });
    const part = await owner.put(`/api/v1/uploads/${up.json.data.upload_id}/parts/1`, new Uint8Array(60));
    expect(part.status).toBe(422);
    const row = await db().prepare(`SELECT failure_reason FROM upload_sessions WHERE id = ?1`).bind(up.json.data.upload_id).first<{ failure_reason: string }>();
    expect(row!.failure_reason).toContain("part_size_mismatch");
    await owner.del(`/api/v1/uploads/${up.json.data.upload_id}`);
  });
});

const PNG = () => {
  const b = new Uint8Array(256);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return b;
};
const MP3 = () => {
  const b = new Uint8Array(512);
  b.set(enc.encode("ID3"), 0);
  return b;
};

describe("贴吧：图片 / 音频帖", () => {
  let member: Client;
  let other: Client;
  let postId: string;
  let imgId: string;
  let audioId: string;

  it("上传附件：按文件头判断格式；未发帖前只有自己看得到", async () => {
    member = await register("tiebam1");
    other = await register("tiebam2");
    const img = await member.put("/api/v1/community/media?kind=image", PNG(), { "X-File-Name": encodeURIComponent("截图 1.png"), "X-Width": "1080", "X-Height": "1920" });
    expect(img.status).toBe(201);
    expect(img.json.data).toMatchObject({ kind: "image", mime: "image/png", width: 1080, height: 1920, name: "截图 1.png" });
    imgId = img.json.data.id;
    const au = await member.put("/api/v1/community/media?kind=audio", MP3(), { "X-Duration-Ms": "61000" });
    expect(au.status).toBe(201);
    expect(au.json.data).toMatchObject({ kind: "audio", mime: "audio/mpeg", duration_ms: 61000 });
    audioId = au.json.data.id;
    const pending = "/api/v1/community/media/pending";
    expect((await member.get(pending)).json.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: imgId }), expect.objectContaining({ id: audioId })]));
    expect((await other.get(pending)).json.data).toEqual([]);

    expect((await member.get(`/api/v1/community/media/${imgId}`)).status).toBe(200);
    expect((await other.get(`/api/v1/community/media/${imgId}`)).status).toBe(404);
    // 文字冒充图片、视频冒充音频
    expect((await member.put("/api/v1/community/media?kind=image", enc.encode("not an image at all"))).status).toBe(415);
    const avi = new Uint8Array(64);
    avi.set([...enc.encode("RIFF"), 0, 0, 0, 0, ...enc.encode("AVI ")], 0);
    expect((await member.put("/api/v1/community/media?kind=audio", avi)).status).toBe(415);
    expect((await member.put("/api/v1/community/media?kind=video", PNG())).status).toBe(422);
  });

  it("发图片 + 音频帖（可以不写正文）；审核前别人看不到附件，通过后可见", async () => {
    const r = await member.post("/api/v1/community/posts", { title: "分享截图和翻唱", body_text: "", media_ids: [imgId, audioId] });
    expect(r.status).toBe(201);
    postId = r.json.data.post_id;
    expect((await other.get(`/api/v1/community/media/${imgId}`)).status).toBe(404);
    // 管理员审核时看得到附件
    const q = await owner.get("/api/v1/admin/community/posts?status=pending");
    const item = q.json.data.find((p: { id: string }) => p.id === postId);
    expect(item.images).toHaveLength(1);
    expect(item.audio).toHaveLength(1);
    expect((await owner.get(`/api/v1/community/media/${audioId}`)).status).toBe(200);

    expect((await owner.post(`/api/v1/admin/community/posts/${postId}/moderation`, { action: "approve", reason: "通过" })).status).toBe(200);
    const d = await other.get(`/api/v1/community/posts/${postId}`);
    expect(d.json.data).toMatchObject({ image_count: 1, images: [{ id: imgId, kind: "image" }], audio: [{ id: audioId, duration_ms: 61000 }] });
    const img = await other.get(`/api/v1/community/media/${imgId}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");
    // 音频支持 Range（iPhone Safari 播放需要）
    const part = await other.req("GET", `/api/v1/community/media/${audioId}`, undefined, { Range: "bytes=0-99" });
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe("bytes 0-99/512");
  });

  it("附件不能重复使用、不能用别人的；最多 9 张图、1 段音频；正文和附件不能都空", async () => {
    advance(61_000);
    const reuse = await member.post("/api/v1/community/posts", { title: "再发一次", body_text: "x", media_ids: [imgId] });
    expect(reuse.status).toBe(422);
    const mine = await other.put("/api/v1/community/media?kind=image", PNG());
    advance(61_000);
    expect((await member.post("/api/v1/community/posts", { title: "盗用", body_text: "x", media_ids: [mine.json.data.id] })).status).toBe(422);
    const a1 = await member.put("/api/v1/community/media?kind=audio", MP3());
    const a2 = await member.put("/api/v1/community/media?kind=audio", MP3());
    expect((await member.post("/api/v1/community/posts", { title: "两段音频", body_text: "x", media_ids: [a1.json.data.id, a2.json.data.id] })).status).toBe(422);
    expect((await member.post("/api/v1/community/posts", { title: "空帖子", body_text: "" })).status).toBe(422);
    // 未发帖的附件可以删除
    expect((await member.del(`/api/v1/community/media/${a2.json.data.id}`)).status).toBe(200);
    expect((await member.get(`/api/v1/community/media/${a2.json.data.id}`)).status).toBe(404);
  });

  it("列表：默认按最后回复排序，可切换最新发布；可筛选有图 / 有音频；隐藏后附件也看不到", async () => {
    await setSetting("community.post_review_mode", "post_moderation");
    advance(61_000);
    const text = await other.post("/api/v1/community/posts", { title: "纯文字帖", body_text: "聊聊第一集" });
    expect(text.json.data.state).toBe("published");
    let list = await other.get("/api/v1/community/posts?tab=discussion");
    expect(list.json.data.items[0].id).toBe(text.json.data.post_id);
    // 旧帖有新回复 → 顶到最前
    await setSetting("community.comment_review_mode", "post_moderation");
    advance(20_000);
    expect((await other.post(`/api/v1/contents/${postId}/comments`, { body_text: "好听！" })).status).toBe(201);
    list = await other.get("/api/v1/community/posts?tab=discussion");
    expect(list.json.data.items[0].id).toBe(postId);
    expect(list.json.data.items[0].last_reply_at).toBeTruthy();
    list = await other.get("/api/v1/community/posts?tab=discussion&sort=new");
    expect(list.json.data.items[0].id).toBe(text.json.data.post_id);
    const imgs = await other.get("/api/v1/community/posts?tab=discussion&filter=image");
    expect(imgs.json.data.items.map((p: { id: string }) => p.id)).toEqual([postId]);
    const auds = await other.get("/api/v1/community/posts?tab=discussion&filter=audio");
    expect(auds.json.data.items.map((p: { id: string }) => p.id)).toEqual([postId]);

    expect((await owner.post(`/api/v1/admin/community/posts/${postId}/moderation`, { action: "hide", reason: "测试" })).status).toBe(200);
    expect((await other.get(`/api/v1/community/media/${imgId}`)).status).toBe(404);
    expect((await member.get(`/api/v1/community/media/${imgId}`)).status).toBe(200); // 作者本人仍可查看
  });

  it("24 小时内没发帖的附件会被清理（含存储文件）", async () => {
    const m = await member.put("/api/v1/community/media?kind=image", PNG());
    const id = m.json.data.id as string;
    const key = (await db().prepare(`SELECT storage_key FROM post_media WHERE id = ?1`).bind(id).first<{ storage_key: string }>())!.storage_key;
    expect(await cleanupPendingPostMedia(env as never, Date.now())).toBe(0);
    const n = await cleanupPendingPostMedia(env as never, Date.now() + 25 * 3600_000);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await db().prepare(`SELECT id FROM post_media WHERE id = ?1`).bind(id).first()).toBeNull();
    expect(await (env as any).MEDIA_BUCKET.head(key)).toBeNull();
    // 已发帖的附件不受影响
    expect(await db().prepare(`SELECT id FROM post_media WHERE id = ?1`).bind(imgId).first()).toBeTruthy();
  });
});
