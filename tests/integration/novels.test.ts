import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, advance, db, inviteStaff, makeOwner, startClock } from "./helpers";
import { parseNovelTxt, splitLongChapterText } from "../../src/shared/novels";

let owner: Client;
let fan1: Client;
let fan2: Client;
let fan1Id: string;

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
  const W = w - 1;
  const H = h - 1;
  b.set([W & 255, (W >> 8) & 255, (W >> 16) & 255, H & 255, (H >> 8) & 255, (H >> 16) & 255], 24);
  return b;
};

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "小说测试" });
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownernovel");
  const i1 = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "nv-fan-1" });
  const i2 = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "nv-fan-2" });
  fan1 = new Client();
  await fan1.post("/api/v1/auth/invitations/accept", {
    token: new URL(i1.json.data.invite_url).hash.replace("#token=", ""),
    login_name: "novelfan1",
    password: PASSWORD,
    display_name: "作者一号",
  });
  fan2 = new Client();
  await fan2.post("/api/v1/auth/invitations/accept", {
    token: new URL(i2.json.data.invite_url).hash.replace("#token=", ""),
    login_name: "novelfan2",
    password: PASSWORD,
    display_name: "读者二号",
  });
  fan1Id = (await fan1.get("/api/v1/me")).json.data.user_id;
});

describe("TXT 分章解析纯函数", () => {
  it("识别常见中文章节、序章、BOM 与 CRLF", () => {
    const raw = "\uFEFF这是一段楔子前的引文内容。\r\n\r\n第一章 初遇\r\n春天来了。\r\n风吹过操场。\r\n\r\n第2章：重逢\r\n三年后再次见面。\r\n\r\n番外 后日谈\r\n幸福生活在一起。";
    const parsed = parseNovelTxt(raw);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]!.title).toBe("序章");
    expect(parsed[1]!.title).toBe("第一章 初遇");
    expect(parsed[1]!.body_text).toContain("春天来了");
    expect(parsed[2]!.title).toBe("第2章：重逢");
    expect(parsed[3]!.title).toBe("番外 后日谈");
  });

  it("无章节标题文本返回整篇，并支持按字数切分", () => {
    const raw = Array.from({ length: 10 }, (_, i) => `第${i + 1}段` + "内容".repeat(400)).join("\n");
    const single = parseNovelTxt(raw);
    expect(single).toHaveLength(1);
    expect(single[0]!.title).toBe("第1章");
    const split = splitLongChapterText(raw, 2000);
    expect(split.length).toBeGreaterThan(2);
    expect(split[0]!.title).toBe("第1章");
  });
});

describe("小说模块完整流程", () => {
  let officialId: string;
  let officialCoverUrl: string;
  let fanNovelId: string;

  it("bootstrap 暴露小说开关", async () => {
    const b = await owner.get("/api/v1/site/bootstrap");
    expect(b.status).toBe(200);
    expect(b.json.data.features.novels).toBe("available");
    expect(b.json.data.features.novel_fan_publish).toBe("available");
  });

  it("官方建书、封面上传校验、换图删旧图、单章/批量导入与删除重算统计", async () => {
    const created = await owner.post("/api/v1/admin/novels", {
      title: "官方前传：风起之时",
      author_pen_name: "官方编剧组",
      category: "official_lore",
      synopsis: "主线故事开始前的校园往事。",
      tags: ["官方设定", "校园"],
      submit: true,
    });
    expect(created.status).toBe(201);
    officialId = created.json.data.id;
    expect(created.json.data.publication_status).toBe("published");

    // 非法封面被拒
    expect((await owner.put(`/api/v1/admin/novels/${officialId}/cover`, png(80, 80))).status).toBe(422);
    expect((await owner.put(`/api/v1/admin/novels/${officialId}/cover`, webpVp8x(300, 400, true))).status).toBe(422);
    const gif = new Uint8Array(200);
    gif.set(new TextEncoder().encode("GIF89a"), 0);
    expect((await owner.put(`/api/v1/admin/novels/${officialId}/cover`, gif)).status).toBe(415);

    // 合法封面上传与换图删旧图
    const c1 = await owner.put(`/api/v1/admin/novels/${officialId}/cover`, png(300, 400));
    expect(c1.status).toBe(200);
    officialCoverUrl = c1.json.data.cover_url;
    expect(officialCoverUrl).toContain(`/api/v1/novels/${officialId}/cover`);
    expect((await fan2.get(officialCoverUrl)).status).toBe(200);
    const oldKey = (await db().prepare(`SELECT cover_key FROM novels WHERE id = ?1`).bind(officialId).first<{ cover_key: string }>())!.cover_key;

    const c2 = await owner.put(`/api/v1/admin/novels/${officialId}/cover`, webpVp8x(360, 480, false));
    expect(c2.status).toBe(200);
    expect(await env.MEDIA_BUCKET.head(oldKey)).toBeNull();
    officialCoverUrl = c2.json.data.cover_url;

    // 单章 + 批量导入 + 编辑 + 删除
    const ch1 = await owner.post(`/api/v1/admin/novels/${officialId}/chapters`, {
      title: "序幕",
      body_text: "第一段正文内容在这里。\n第二段继续展开。",
      author_note: "希望大家喜欢！",
      submit: true,
    });
    expect(ch1.status).toBe(201);
    expect(ch1.json.data.chapter_no).toBe(1);

    const batch = await owner.post(`/api/v1/admin/novels/${officialId}/chapters/batch`, {
      chapters: [
        { title: "相遇", body_text: "下雨天的校门口。", author_note: "" },
        { title: "约定", body_text: "一起去图书馆看书。", author_note: "" },
      ],
      submit: true,
    });
    expect(batch.status).toBe(201);
    expect(batch.json.data.imported).toBe(2);

    const detail = await fan2.get(`/api/v1/novels/${officialId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.data.novel.chapter_count).toBe(3);
    expect(detail.json.data.novel.last_chapter_no).toBe(3);
    expect(detail.json.data.chapters).toHaveLength(3);

    // 删除第 2 章后自动重算统计
    const ch2Id = detail.json.data.chapters[1].id;
    expect((await owner.del(`/api/v1/admin/novels/${officialId}/chapters/${ch2Id}`)).status).toBe(200);
    const detailAfter = await fan2.get(`/api/v1/novels/${officialId}`);
    expect(detailAfter.json.data.novel.chapter_count).toBe(2);
    expect(detailAfter.json.data.novel.last_chapter_no).toBe(3);
  });

  it("会员投稿（先审后发）：待审期间外人不可见，审核通过后公开并通知作者", async () => {
    const cr = await fan1.post("/api/v1/me/novels", {
      title: "同人糖罐子",
      author_pen_name: "甜饼大厨",
      category: "sweet",
      synopsis: "日常甜宠合集",
      tags: ["甜宠"],
      submit: true,
    });
    expect(cr.status).toBe(201);
    fanNovelId = cr.json.data.id;
    expect(cr.json.data.publication_status).toBe("pending");

    const b = await fan1.post(`/api/v1/me/novels/${fanNovelId}/chapters/batch`, {
      chapters: [
        { title: "第1章 早上好", body_text: "早安牛奶和烤吐司。", author_note: "求点赞" },
        { title: "第2章 晚安", body_text: "夜色下的散步。", author_note: "" },
      ],
      submit: true,
    });
    expect(b.status).toBe(201);

    // 其他人不可见、作者可见
    expect((await fan2.get(`/api/v1/novels/${fanNovelId}`)).status).toBe(404);
    expect((await fan1.get(`/api/v1/novels/${fanNovelId}`)).status).toBe(200);
    expect((await fan2.get("/api/v1/novels")).json.data.items.some((x: { id: string }) => x.id === fanNovelId)).toBe(false);

    // 管理员审核通过 -> 书籍与待审章节同步公开 + 站内通知
    const mod = await owner.post(`/api/v1/admin/novels/${fanNovelId}/moderation`, { action: "approve", reason: "内容合规" });
    expect(mod.status).toBe(200);
    expect(mod.json.data.publication_status).toBe("published");
    expect(mod.json.data.chapter_count).toBe(2);

    const visible = await fan2.get(`/api/v1/novels/${fanNovelId}`);
    expect(visible.status).toBe(200);
    expect(visible.json.data.chapters).toHaveLength(2);

    const ntf = await db().prepare(`SELECT title FROM notifications WHERE user_id = ?1 AND title = '你的小说已通过审核'`).bind(fan1Id).first<{ title: string }>();
    expect(ntf?.title).toBe("你的小说已通过审核");
  });

  it("阅读器：章节阅读去重计数、书架更新红点、进度与阅读器色调偏好同步", async () => {
    // 阅读第 1 章（同一天读两次只计 1 次阅读）
    const r1 = await fan2.get(`/api/v1/novels/${fanNovelId}/chapters/1`);
    expect(r1.status).toBe(200);
    expect(r1.json.data.chapter.body_text).toContain("早安牛奶");
    expect(r1.json.data.prev_chapter_no).toBeNull();
    expect(r1.json.data.next_chapter_no).toBe(2);
    expect(r1.json.data.novel.view_count).toBe(1);

    const r2 = await fan2.get(`/api/v1/novels/${fanNovelId}/chapters/2`);
    expect(r2.json.data.novel.view_count).toBe(1);

    // 次日阅读再 +1（跨天会超过工作人员 12 小时会话上限，顺便重新登录 owner）
    advance(25 * 3600_000);
    await owner.login("ownernovel", PASSWORD);
    const r3 = await fan2.get(`/api/v1/novels/${fanNovelId}/chapters/2`);
    expect(r3.json.data.novel.view_count).toBe(2);

    // 加入书架 & 点赞 & 记录第 1 章进度
    expect((await fan2.put(`/api/v1/novels/${fanNovelId}/shelf`, {})).json.data.in_shelf).toBe(true);
    expect((await fan2.put(`/api/v1/novels/${fanNovelId}/like`, {})).json.data.liked).toBe(true);
    expect((await fan2.put(`/api/v1/me/novels/${fanNovelId}/progress`, { chapter_no: 1, scroll_ratio: 0.55 })).status).toBe(200);

    const shelf = await fan2.get("/api/v1/me/bookshelf");
    expect(shelf.status).toBe(200);
    expect(shelf.json.data.shelf).toHaveLength(1);
    expect(shelf.json.data.shelf[0].has_update).toBe(true); // 已读第1章，最新第2章
    expect(shelf.json.data.history[0].read_chapter_no).toBe(1);

    // 阅读器偏好（护眼暖粉主题、暗度 80%、暖色温 25%、左右翻页）
    const putPref = await fan2.put("/api/v1/me/reader-prefs", {
      theme: "warm-pink",
      lastLightTheme: "warm-pink",
      lastDarkTheme: "sepia-dark",
      fontSize: 20,
      lineHeight: 2.1,
      paraGap: 1.35,
      fontFamily: "serif",
      indent: false,
      pageWidth: "narrow",
      textAlign: "left",
      readMode: "page",
      brightness: 80,
      warmth: 25,
      autoScrollSpeed: 3,
    });
    expect(putPref.status).toBe(200);
    const gotPref = await fan2.get("/api/v1/me/reader-prefs");
    expect(gotPref.json.data).toMatchObject({ theme: "warm-pink", readMode: "page", brightness: 80, warmth: 25 });

    // 非法主题被拒绝
    expect((await fan2.put("/api/v1/me/reader-prefs", { ...putPref.json.data, theme: "neon" })).status).toBe(422);
  });

  it("书评与章评：发表、回复通知、点赞、后台审核", async () => {
    const c1 = await fan2.post(`/api/v1/novels/${fanNovelId}/comments`, {
      body_text: "第一章太甜了！",
      chapter_no: 1,
      is_spoiler: false,
    });
    expect(c1.status).toBe(201);
    expect(c1.json.data.status).toBe("pending"); // 跟随站点 comment_review_mode = pre_moderation

    const cmId = c1.json.data.comment_id;
    await owner.post(`/api/v1/admin/novel-comments/${cmId}/moderation`, { action: "approve", reason: "通过" });

    // 回复并测试点赞
    const reply = await fan1.post(`/api/v1/novels/${fanNovelId}/comments`, {
      body_text: "谢谢喜欢！",
      chapter_no: 1,
      parent_id: cmId,
    });
    const replyId = reply.json.data.comment_id;
    await owner.post(`/api/v1/admin/novel-comments/${replyId}/moderation`, { action: "approve", reason: "通过" });

    const list = await fan2.get(`/api/v1/novels/${fanNovelId}/comments?chapter_no=1`);
    const paragraphResult = await owner.post(`/api/v1/novels/${fanNovelId}/comments`, {
      body_text: "这段的想法", chapter_no: 1, paragraph_index: 0,
    });
    expect(paragraphResult.status).toBe(201);
    const paragraphList = await fan2.get(`/api/v1/novels/${fanNovelId}/comments?chapter_no=1&paragraph_index=0`);
    expect(paragraphList.status).toBe(200);
    expect(paragraphList.json.data.total).toBe(1);
    expect(paragraphList.json.data.items.map((item: { id: string }) => item.id)).toEqual([paragraphResult.json.data.comment_id]);
    expect(list.status).toBe(200);
    expect(list.json.data.items).toHaveLength(1);
    expect(list.json.data.items[0].replies).toHaveLength(1);

    expect((await fan1.put(`/api/v1/novel-comments/${cmId}/like`, {})).json.data.like_count).toBe(1);
  });

  it("公开访问、审核模式切换、邮箱验证门槛与每日限额", async () => {
    // 未开启 public_access 时匿名访客 401
    expect((await new Client().get("/api/v1/novels")).status).toBe(401);
    await setSetting("site.public_access", true);
    expect((await new Client().get("/api/v1/novels")).status).toBe(200);
    expect((await new Client().get(`/api/v1/novels/${officialId}/chapters/1`)).status).toBe(200);
    await setSetting("site.public_access", false);

    // 切换为先发后审
    await setSetting("novels.review_mode", "post_moderation");
    const direct = await fan1.post("/api/v1/me/novels", { title: "免审直发测试", category: "short", submit: true });
    expect(direct.status).toBe(201);
    expect(direct.json.data.publication_status).toBe("published");

    // 邮箱验证门槛
    await setSetting("novels.require_email", true);
    const needEmail = await fan1.post("/api/v1/me/novels", { title: "无邮箱拦截", category: "short", submit: false });
    expect(needEmail.status).toBe(403);
    expect(needEmail.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    await setSetting("novels.require_email", false);

    // 关闭会员投稿后普通会员受限，工作人员不受限
    await setSetting("novels.fan_publish_enabled", false);
    expect((await fan1.post("/api/v1/me/novels", { title: "关闭拦截", category: "short" })).status).toBe(422);
    expect((await owner.post("/api/v1/me/novels", { title: "站主豁免", category: "short" })).status).toBe(201);
    await setSetting("novels.fan_publish_enabled", true);

    // 每日上限（limits.novel_per_day = 1，fan1 今天已经建过 2 本，应被拒）
    await setSetting("limits.novel_per_day", 1);
    const overLimit = await fan1.post("/api/v1/me/novels", { title: "超限测试", category: "short" });
    expect(overLimit.status).toBe(429);
    await setSetting("limits.novel_per_day", 5);
  });

  it("仅站长可见（owner_only）：站长可正常阅读、加书架与管理，普通会员、匿名访客与其他工作人员（含编辑/审核/超管）全部 404 且不可见，站长可一键公开与收回", async () => {
    const editor = await inviteStaff(owner, { role_key: "content_editor", scope_mode: "all" }, "nv_editor");
    const reviewer = await inviteStaff(owner, { role_key: "reviewer", scope_mode: "all" }, "nv_reviewer");
    const superadmin = await inviteStaff(owner, { role_key: "superadmin", scope_mode: "all" }, "nv_superadmin");

    // 非站长工作人员无权创建 owner_only 小说
    const forbidden = await editor.post("/api/v1/admin/novels", {
      title: "越权私密测试",
      category: "urban",
      visibility: "owner_only",
      submit: true,
    });
    expect(forbidden.status).toBe(403);

    // 站长创建仅站长可见小说并上传封面、2 章正文
    const created = await owner.post("/api/v1/admin/novels", {
      title: "站长专享测试书",
      author_pen_name: "测试作者",
      category: "urban",
      update_status: "completed",
      visibility: "owner_only",
      submit: true,
    });
    expect(created.status).toBe(201);
    const privId: string = created.json.data.id;
    expect(created.json.data.visibility).toBe("owner_only");
    expect((await owner.put(`/api/v1/admin/novels/${privId}/cover`, png(300, 400))).status).toBe(200);
    const batch = await owner.post(`/api/v1/admin/novels/${privId}/chapters/batch`, {
      chapters: [
        { title: "第一章", body_text: "私密试读正文第一段。", author_note: "" },
        { title: "第二章", body_text: "私密试读正文第二段。", author_note: "" },
      ],
      submit: true,
    });
    expect(batch.status).toBe(201);
    const ch1Id: string = batch.json.data.chapters[0].id;

    // 站长可见、可读、封面私有不缓存、不刷阅读量、可书架/点赞/进度/书评
    expect((await owner.get("/api/v1/novels")).json.data.items.some((x: { id: string }) => x.id === privId)).toBe(true);
    expect((await owner.get("/api/v1/admin/novels")).json.data.some((x: { id: string }) => x.id === privId)).toBe(true);
    expect((await owner.get(`/api/v1/novels/${privId}`)).status).toBe(200);
    const read1 = await owner.get(`/api/v1/novels/${privId}/chapters/1`);
    expect(read1.status).toBe(200);
    expect(read1.json.data.novel.view_count).toBe(0);
    const covOwner = await owner.get(`/api/v1/novels/${privId}/cover`);
    expect(covOwner.status).toBe(200);
    expect(covOwner.headers.get("Cache-Control")).toContain("private");
    expect((await owner.put(`/api/v1/novels/${privId}/shelf`, {})).status).toBe(200);
    expect((await owner.put(`/api/v1/novels/${privId}/like`, {})).status).toBe(200);
    expect((await owner.put(`/api/v1/me/novels/${privId}/progress`, { chapter_no: 1, scroll_ratio: 0.4 })).status).toBe(200);
    const ownerCm = await owner.post(`/api/v1/novels/${privId}/comments`, { body_text: "站长内部笔记", is_spoiler: false });
    expect(ownerCm.status).toBe(201);
    expect((await owner.get("/api/v1/admin/novel-comments?status=published")).json.data.some((x: { id: string }) => x.id === ownerCm.json.data.comment_id)).toBe(true);

    // 即使站点开启公开访问，匿名访客、普通会员及其他工作人员（编辑 / 审核 / 超管）均完全不可见（404）
    await setSetting("site.public_access", true);
    const guest = new Client();
    for (const viewer of [guest, fan1, editor, reviewer, superadmin]) {
      expect((await viewer.get("/api/v1/novels")).json.data.items.some((x: { id: string }) => x.id === privId)).toBe(false);
      expect((await viewer.get(`/api/v1/novels/${privId}`)).status).toBe(404);
      expect((await viewer.get(`/api/v1/novels/${privId}/chapters/1`)).status).toBe(404);
      expect((await viewer.get(`/api/v1/novels/${privId}/cover`)).status).toBe(404);
      expect((await viewer.get(`/api/v1/novels/${privId}/comments`)).status).toBe(404);
    }
    for (const member of [fan1, editor, reviewer, superadmin]) {
      expect((await member.put(`/api/v1/novels/${privId}/shelf`, {})).status).toBe(404);
      expect((await member.put(`/api/v1/novels/${privId}/like`, {})).status).toBe(404);
      expect((await member.put(`/api/v1/me/novels/${privId}/progress`, { chapter_no: 1, scroll_ratio: 0.2 })).status).toBe(404);
      expect((await member.post(`/api/v1/novels/${privId}/comments`, { body_text: "越权书评", is_spoiler: false })).status).toBe(404);
    }
    for (const stf of [editor, reviewer, superadmin]) {
      expect((await stf.get("/api/v1/admin/novels")).json.data.some((x: { id: string }) => x.id === privId)).toBe(false);
      expect((await stf.get(`/api/v1/admin/novels/${privId}`)).status).toBe(404);
      expect((await stf.get(`/api/v1/admin/novels/${privId}/chapters/${ch1Id}`)).status).toBe(404);
      expect((await stf.post(`/api/v1/admin/novels/${privId}/moderation`, { action: "set_public", reason: "越权公开" })).status).toBe(stf === editor ? 403 : 404);
    }
    const saCms = await superadmin.get("/api/v1/admin/novel-comments?status=published");
    expect(saCms.status).toBe(200);
    expect(saCms.json.data.some((x: { id: string }) => x.id === ownerCm.json.data.comment_id)).toBe(false);
    expect((await superadmin.post(`/api/v1/admin/novel-comments/${ownerCm.json.data.comment_id}/moderation`, { action: "hide", reason: "越权" })).status).toBe(404);

    // 站长一键对外公开 -> 访客、会员与其他管理员均可正常访问；fan1 加书架并记进度
    const pub = await owner.post(`/api/v1/admin/novels/${privId}/moderation`, { action: "set_public", reason: "正式上线" });
    expect(pub.status).toBe(200);
    expect(pub.json.data.visibility).toBe("public");
    expect((await guest.get("/api/v1/novels")).json.data.items.some((x: { id: string }) => x.id === privId)).toBe(true);
    expect((await fan1.get(`/api/v1/novels/${privId}/chapters/1`)).status).toBe(200);
    expect((await editor.get(`/api/v1/admin/novels/${privId}`)).status).toBe(200);
    expect((await fan1.put(`/api/v1/novels/${privId}/shelf`, {})).status).toBe(200);
    expect((await fan1.put(`/api/v1/me/novels/${privId}/progress`, { chapter_no: 2, scroll_ratio: 0.8 })).status).toBe(200);

    // 站长收回为仅站长可见 -> fan1 书架/阅读历史不再泄露，直接访问重回 404
    const hideAgain = await owner.post(`/api/v1/admin/novels/${privId}/moderation`, { action: "set_owner_only", reason: "暂时收回" });
    expect(hideAgain.status).toBe(200);
    expect(hideAgain.json.data.visibility).toBe("owner_only");
    const fan1Shelf = await fan1.get("/api/v1/me/bookshelf");
    expect(fan1Shelf.json.data.shelf.some((x: { id: string }) => x.id === privId)).toBe(false);
    expect(fan1Shelf.json.data.history.some((x: { id: string }) => x.id === privId)).toBe(false);
    expect((await fan1.get(`/api/v1/novels/${privId}`)).status).toBe(404);

    await setSetting("site.public_access", false);
  });

  it("后台彻底删除小说（含封面）与会员注销清理书架/进度", async () => {
    const coverKey = (await db().prepare(`SELECT cover_key FROM novels WHERE id = ?1`).bind(officialId).first<{ cover_key: string }>())!.cover_key;
    expect((await owner.del(`/api/v1/admin/novels/${officialId}`)).status).toBe(200);
    expect(await env.MEDIA_BUCKET.head(coverKey)).toBeNull();
    expect((await owner.get(`/api/v1/novels/${officialId}`)).status).toBe(404);

    // 注销 fan2 清理其书架、阅读进度与偏好
    const fan2Id = (await fan2.get("/api/v1/me")).json.data.user_id;
    await owner.reauth(PASSWORD);
    const delUser = await owner.post(`/api/v1/admin/users/${fan2Id}/deletion`, { confirm_login_name: "novelfan2", reason: "测试注销清理" });
    expect(delUser.status).toBe(200);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM novel_bookshelf WHERE user_id = ?1`).bind(fan2Id).first<{ n: number }>())!.n).toBe(0);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM novel_read_progress WHERE user_id = ?1`).bind(fan2Id).first<{ n: number }>())!.n).toBe(0);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM reader_preferences WHERE user_id = ?1`).bind(fan2Id).first<{ n: number }>())!.n).toBe(0);
  });
});
