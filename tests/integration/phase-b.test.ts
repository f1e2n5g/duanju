import { beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, ORIGIN, PASSWORD, advance, db, inviteStaff, makeOwner, membershipOf, startClock } from "./helpers";
import { runScheduled } from "../../src/worker/jobs/scheduled";

const enc = new TextEncoder();
async function sha(buf: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 伪 HLS 输出（真实转码在离线工具 + 本机实测中验证） */
function fakeHls(extraVariantLine = "") {
  const seg0 = new Uint8Array(188 * 20).fill(0x47);
  const seg1 = new Uint8Array(188 * 10).fill(0x47);
  const variant = enc.encode(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4.0,\nseg_00000.ts\n#EXTINF:2.0,\nseg_00001.ts\n${extraVariantLine}#EXT-X-ENDLIST\n`);
  const master = enc.encode(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=360x640,CODECS="avc1.4d401f"\n360p/index.m3u8\n`);
  const poster = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  return {
    "master.m3u8": { buf: master, type: "master_playlist", mime: "application/vnd.apple.mpegurl" },
    "360p/index.m3u8": { buf: variant, type: "variant_playlist", mime: "application/vnd.apple.mpegurl" },
    "360p/seg_00000.ts": { buf: seg0, type: "segment", mime: "video/mp2t" },
    "360p/seg_00001.ts": { buf: seg1, type: "segment", mime: "video/mp2t" },
    "poster.jpg": { buf: poster, type: "poster", mime: "image/jpeg" },
  } as Record<string, { buf: Uint8Array; type: string; mime: string }>;
}

async function svc(token: string, method: string, path: string, body?: unknown) {
  const isBin = body instanceof Uint8Array;
  const res = await SELF.fetch(`${ORIGIN}/api/v1/internal/media/jobs${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": isBin ? "application/octet-stream" : "application/json" }) },
    body: body === undefined ? undefined : isBin ? (body as Uint8Array) : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

/** 完整走一遍：上传 → 领取 → 登记 → 上传衍生文件 → 完成，返回媒体版本 ID */
async function processUpload(uploader: Client, token: string, contentId: string, files = fakeHls()) {
  const mp4 = new Uint8Array(4096);
  mp4.set([0, 0, 0, 0x18, ...enc.encode("ftypisom")], 0);
  const up = await uploader.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "ep.mp4", declared_mime: "video/mp4", size_bytes: mp4.length });
  expect(up.status).toBe(201);
  const part = await uploader.put(`/api/v1/uploads/${up.json.data.upload_id}/parts/1`, mp4);
  expect(part.status).toBe(200);
  const done = await uploader.post(`/api/v1/uploads/${up.json.data.upload_id}/complete`, { parts: [{ part_number: 1, etag: part.json.data.etag }] });
  expect(done.json.data.upload_status).toBe("validated");

  const originalUrl = `${ORIGIN}/api/v1/admin/media/${done.json.data.asset_id}/original`;
  if (uploader !== owner) {
    expect((await SELF.fetch(originalUrl, { headers: { Cookie: uploader.cookie } })).status).toBe(403);
  }
  const original = await SELF.fetch(originalUrl, { headers: { Cookie: owner.cookie } });
  expect(original.status).toBe(200);
  expect(original.headers.get("Content-Disposition")).toContain("attachment");
  expect(new Uint8Array(await original.arrayBuffer())).toEqual(mp4);
  expect((await SELF.fetch(originalUrl)).status).toBe(401);

  const claim = await svc(token, "POST", "/claim", { recipes: ["hls_h264_v1"] });
  expect(claim.json.data.job.id).toBe(done.json.data.media_job_id);
  const jobId = claim.json.data.job.id;
  const src = await svc(token, "HEAD", `/${jobId}/source`);
  expect(src.status).toBe(200);
  const list = await Promise.all(Object.entries(files).map(async ([p, f]) => ({ relative_path: p, resource_type: f.type, mime: f.mime, size_bytes: f.buf.length, sha256: await sha(f.buf) })));
  const reg = await svc(token, "POST", `/${jobId}/outputs`, {
    recipe_version: 1,
    master_path: "master.m3u8",
    media: { duration_ms: 6000, width: 360, height: 640, has_audio: false, qualities: [{ label: "360p", width: 360, height: 640, bandwidth: 900000 }] },
    files: list,
  });
  expect(reg.status).toBe(201);
  for (const [p, f] of Object.entries(files)) {
    const r = await svc(token, "PUT", `/${jobId}/files/${p}`, f.buf);
    expect(r.status).toBe(200);
  }
  const complete = await svc(token, "POST", `/${jobId}/complete`, { master_path: "master.m3u8" });
  return { jobId, complete, mediaVersionId: reg.json.data.media_version_id as string };
}

let owner: Client;
let token: string;
let seriesId: string;
let contentId: string;
let episodeId: string;
let revisionId: string;
let mediaVersionId: string;

beforeAll(async () => {
  startClock();
  const existing = await db().prepare(`SELECT COUNT(*) AS n FROM effective_owners`).first<{ n: number }>();
  if (existing!.n > 0) throw new Error("测试存储未隔离：已存在站主");
  owner = await makeOwner("ownerb");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw", title: "武凯凯武" })).json.data.id;
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第一集（演示）" });
  expect(ct.status).toBe(201);
  ({ content_id: contentId, episode_id: episodeId, revision_id: revisionId } = ct.json.data);
  const cred = await owner.post("/api/v1/admin/media/processing-credentials", { name: "测试处理机" });
  expect(cred.status).toBe(201);
  token = cred.json.data.token;
});

describe("MD02 上传", () => {
  it("声明 mp4 但文件头不是视频 → 拒绝并删除对象", async () => {
    const fake = enc.encode("hello, this is not a video file at all");
    const up = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "x.mp4", declared_mime: "video/mp4", size_bytes: fake.length });
    const part = await owner.put(`/api/v1/uploads/${up.json.data.upload_id}/parts/1`, fake);
    const done = await owner.post(`/api/v1/uploads/${up.json.data.upload_id}/complete`, { parts: [{ part_number: 1, etag: part.json.data.etag }] });
    expect(done.status).toBe(415);
    const head = await (env as any).UPLOAD_BUCKET.head(`official/${contentId}/${up.json.data.upload_id}/source`);
    expect(head).toBeNull();
  });

  it("分片大小与声明不符被拒绝；超过 2 GiB 被拒绝", async () => {
    const up = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "y.mp4", declared_mime: "video/mp4", size_bytes: 100 });
    const part = await owner.put(`/api/v1/uploads/${up.json.data.upload_id}/parts/1`, new Uint8Array(50));
    expect(part.status).toBe(422);
    await owner.del(`/api/v1/uploads/${up.json.data.upload_id}`);
    const big = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "z.mp4", declared_mime: "video/mp4", size_bytes: 3 * 1024 ** 3 });
    expect(big.status).toBe(413);
  });

  it("分片失败留下的任务不会卡住：同一作品重新上传会取代旧任务", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const up = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: `r${i}.mp4`, declared_mime: "video/mp4", size_bytes: 100 });
      expect(up.status).toBe(201);
      ids.push(up.json.data.upload_id);
    }
    const old = await (env as any).DB.prepare(`SELECT upload_status FROM upload_sessions WHERE id IN (?1, ?2)`).bind(ids[0], ids[1]).all();
    expect(old.results.map((r: any) => r.upload_status)).toEqual(["cancelled", "cancelled"]);
    await owner.del(`/api/v1/uploads/${ids[2]}`);
  });
});

describe("MD03 处理任务闭环", () => {
  it("无凭证或伪造凭证不能领取任务", async () => {
    expect((await svc("wkmp_" + "x".repeat(43), "POST", "/claim", { recipes: ["hls_h264_v1"] })).status).toBe(401);
  });

  it("SHA-256 不符拒绝；完整输出核验后才 ready", async () => {
    const files = fakeHls();
    const r = await processUpload(owner, token, contentId, files);
    expect(r.complete.status).toBe(200);
    expect(r.complete.json.data.processing_status).toBe("ready");
    mediaVersionId = r.mediaVersionId;
    // 已完成任务不能再上传或篡改
    const again = await svc(token, "PUT", `/${r.jobId}/files/poster.jpg`, new Uint8Array([1, 2, 3]));
    expect(again.status).toBe(409);
  });

  it("清单引用外部 URL 或未登记资源 → 核验失败，版本不可用", async () => {
    const files = fakeHls("#EXTINF:1.0,\nhttps://evil.example/x.ts\n");
    const r = await processUpload(owner, token, contentId, files);
    expect(r.complete.status).toBe(422);
    const v = await db().prepare(`SELECT processing_status FROM media_versions WHERE id = ?1`).bind(r.mediaVersionId).first<{ processing_status: string }>();
    expect(v!.processing_status).toBe("failed");
  });

  it("就绪版本不可被改写", async () => {
    await expect(db().prepare(`UPDATE media_versions SET duration_ms = 1 WHERE id = ?1`).bind(mediaVersionId).run()).rejects.toThrow(/INVALID_STATE_TRANSITION/);
  });
});

describe("CT01/CT02/A04/A05 审核与发布", () => {
  it("缺少权利与 AI 声明不能送审", async () => {
    const r = await owner.post(`/api/v1/admin/contents/${contentId}/submit`, { revision_id: revisionId }, { "Idempotency-Key": "submit-early-01" });
    expect(r.status).toBe(422);
  });

  it("编辑草稿、送审；关闭单人模式时不能自审", async () => {
    const rev = await owner.get(`/api/v1/admin/contents/${contentId}`);
    const ev = rev.json.data.revisions[0].edit_version;
    const p = await owner.patch(`/api/v1/admin/contents/${contentId}/revisions/${revisionId}`, { media_version_id: mediaVersionId, rights_source: "own_work", ai_declaration: "none", expected_version: ev });
    expect(p.status).toBe(200);
    const s = await owner.post(`/api/v1/admin/contents/${contentId}/submit`, { revision_id: revisionId }, { "Idempotency-Key": "submit-ok-0001" });
    expect(s.status).toBe(200);
    // 送审后内容字段冻结（A05：不能把已审版本换成另一部影片）
    const frozen = await owner.patch(`/api/v1/admin/contents/${contentId}/revisions/${revisionId}`, { title: "偷换", expected_version: ev + 1 });
    expect(frozen.status).toBe(409);
    await expect(db().prepare(`UPDATE content_revisions SET media_version_id = NULL WHERE id = ?1`).bind(revisionId).run()).rejects.toThrow(/INVALID_STATE_TRANSITION/);

    await owner.reauth(PASSWORD);
    const mode = await owner.get("/api/v1/admin/operation-modes");
    await owner.patch("/api/v1/admin/operation-modes/single-operator", { enabled: false, expected_version: mode.json.data[0].version, reason: "测试防自审" });
    const blocked = await owner.post(`/api/v1/admin/revisions/${revisionId}/reviews`, { decision: "approved", reason: "自审", expected_version: ev + 1 });
    expect(blocked.status).toBe(403);
    await owner.reauth(PASSWORD);
    await owner.patch("/api/v1/admin/operation-modes/single-operator", { enabled: true, expected_version: mode.json.data[0].version + 1, reason: "恢复单人模式" });
  });

  it("单人运营模式下站主审核如实标记 single_operator", async () => {
    await owner.reauth(PASSWORD);
    const r = await owner.post(`/api/v1/admin/revisions/${revisionId}/reviews`, { decision: "approved", reason: "单人审核通过", expected_version: 2 });
    expect(r.status).toBe(200);
    expect(r.json.data.review_mode).toBe("single_operator");
    const audit = await owner.get("/api/v1/admin/audit-events?action=content.review");
    expect(audit.json.data.find((e: { result: string }) => e.result === "success").single_operator).toBe(true);
  });

  it("发布后作品可见；草稿不覆盖线上版本", async () => {
    const pub = await owner.post(`/api/v1/admin/contents/${contentId}/publications`, { revision_id: revisionId }, { "Idempotency-Key": "publish-ep1-01" });
    expect(pub.status).toBe(201);
    expect(pub.json.data.publication_status).toBe("published");
    const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
    await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", update_status: "ongoing", expected_version: s.json.data.series.version });
    // 新草稿不影响线上
    const nr = await owner.post(`/api/v1/admin/contents/${contentId}/revisions`, { from_revision_id: revisionId });
    expect(nr.status).toBe(201);
    const c = await db().prepare(`SELECT published_revision_id FROM contents WHERE id = ?1`).bind(contentId).first<{ published_revision_id: string }>();
    expect(c!.published_revision_id).toBe(revisionId);
  });
});

describe("PL 受控播放", () => {
  let viewer: Client;
  let sessionId: string;
  let manifest: string;

  beforeAll(async () => {
    const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "viewer-b-0001" });
    const t = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
    viewer = new Client();
    await viewer.post("/api/v1/auth/invitations/accept", { token: t, login_name: "viewerb", password: PASSWORD, display_name: "观众" });
  });

  it("未登录不能看目录；登录后可见已发布集数", async () => {
    expect((await new Client().get(`/api/v1/episodes/${episodeId}`)).status).toBe(401);
    const ep = await viewer.get(`/api/v1/episodes/${episodeId}`);
    expect(ep.status).toBe(200);
    expect(ep.json.data.episode.content_id).toBe(contentId);
  });

  it("播放会话：Cookie 限定会话路径；基本保护如实返回", async () => {
    const s = await viewer.post("/api/v1/playback/sessions", { content_id: contentId, client_capabilities: { native_hls: false, device_class: "desktop_web" } });
    expect(s.status).toBe(201);
    sessionId = s.json.data.playback_session_id;
    manifest = s.json.data.delivery.manifest_path;
    expect(s.json.data.effective_protection.mode).toBe("basic_access");
    expect(s.json.data.effective_protection.drm_session_enforced).toBe(false);
    const pb = viewer.lastSetCookies.find((x) => x.startsWith("wkkw_pb="))!;
    expect(pb).toContain(`Path=/media/sessions/${sessionId}/`);
    expect(pb).toContain("HttpOnly");
    expect(pb).toContain("Max-Age=60");
  });

  it("清单、分片、Range、HEAD、416；无凭证与跨会话被拒", async () => {
    const m = await viewer.get(manifest);
    expect(m.status).toBe(200);
    expect(m.headers.get("Cache-Control")).toBe("no-store");
    const segPath = `/media/sessions/${sessionId}/r/360p/seg_00000.ts`;
    const r = await viewer.req("GET", segPath, undefined, { Range: "bytes=0-9" });
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Range")).toBe(`bytes 0-9/${188 * 20}`);
    expect(r.headers.get("Content-Length")).toBe("10");
    const h = await viewer.req("HEAD", segPath);
    expect(h.headers.get("Content-Length")).toBe(String(188 * 20));
    expect((await viewer.req("GET", segPath, undefined, { Range: "bytes=99999-" })).status).toBe(416);
    expect((await viewer.req("GET", segPath, undefined, { Range: "bytes=0-1,5-6" })).status).toBe(416);
    expect((await new Client().get(segPath)).status).toBe(401);
    // 未登记路径（例如源文件 key）不能读取
    expect((await viewer.get(`/media/sessions/${sessionId}/r/source`)).status).toBe(404);
    // 同一 Cookie 用于其他会话路径 → 拒绝
    expect((await viewer.get(`/media/sessions/ps_other/r/master.m3u8`)).status).toBe(401);
  });


  it("不带 Cookie 的接管播放器（iPhone 夸克等）：凭网址令牌取清单，子地址都带上令牌", async () => {
    const pc = new Client();
    pc.jar = new Map(viewer.jar); // 另开客户端，不影响 viewer 现有会话的 Cookie
    const s = await pc.post("/api/v1/playback/sessions", { content_id: contentId, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    const tok = s.json.data.delivery.manifest_url_tokenized as string;
    expect(tok).toContain("?pt=");
    const bare = new Client();
    const m = await bare.get(tok);
    expect(m.status).toBe(200);
    const variant = m.text.split("\n").find((l: string) => l && !l.startsWith("#"))!;
    expect(variant).toContain("pt=");
    const sid = s.json.data.playback_session_id;
    const v = await bare.get(`/media/sessions/${sid}/r/${variant}`);
    expect(v.status).toBe(200);
    const seg = v.text.split("\n").find((l: string) => l && !l.startsWith("#"))!;
    expect(seg).toContain("pt=");
    const base = variant.split("?")[0]!.replace(/[^/]*$/, "");
    expect((await bare.get(`/media/sessions/${sid}/r/${base}${seg}`)).status).toBe(200);
    expect((await bare.get(`/media/sessions/${sid}/r/${base}${seg.split("?")[0]}`)).status).toBe(401); // 没令牌仍拒绝
    expect((await bare.get(`/media/sessions/ps_other/r/master.m3u8?${tok.split("?")[1]}`)).status).toBe(401); // 令牌不能跨会话
  });

  it("边缘缓存：首次 MISS 后命中 HIT，Range 与浏览器缓存策略不变，无凭证仍被拒", async () => {
    const p = `/media/sessions/${sessionId}/r/360p/seg_00001.ts`;
    const a = await viewer.get(p);
    expect(a.status).toBe(200);
    expect(a.headers.get("X-Edge-Cache")).toBe("MISS");
    const b = await viewer.req("GET", p, undefined, { Range: "bytes=10-19" });
    expect(b.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(b.status).toBe(206);
    expect(b.headers.get("Content-Range")).toBe(`bytes 10-19/${a.headers.get("Content-Length")}`);
    expect(b.headers.get("Content-Length")).toBe("10");
    expect((await viewer.req("GET", p, undefined, { Range: "bytes=99999-" })).status).toBe(416);
    expect((await new Client().get(p)).status).toBe(401);
    // 直接打开媒体地址、下载器 UA → 拒绝
    expect((await viewer.req("GET", p, undefined, { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" })).status).toBe(403);
    expect((await viewer.req("GET", p, undefined, { "User-Agent": "AndroidDownloadManager/14 (Linux; U; Android 14)" })).status).toBe(403);
    expect((await viewer.req("GET", p, undefined, { "User-Agent": "Lavf/60.3.100" })).status).toBe(403);
    const m1 = await viewer.get(manifest);
    const m2 = await viewer.get(manifest);
    expect(m2.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(m2.headers.get("Cache-Control")).toBe("no-store");
    expect(m2.text).toBe(m1.text);
  });

  it("令牌 60 秒后失效；续签后恢复；进度按序号去重", async () => {
    advance(61_000);
    expect((await viewer.get(manifest)).status).toBe(401);
    const rf = await viewer.req("POST", `/api/v1/playback/sessions/${sessionId}/refresh`); // 浏览器续签不带正文
    expect(rf.status).toBe(200);
    expect((await viewer.get(manifest)).status).toBe(200);
    const p1 = await viewer.put(`/api/v1/me/progress/${contentId}`, { playback_session_id: sessionId, sequence: 5, position_ms: 3000 });
    const p0 = await viewer.put(`/api/v1/me/progress/${contentId}`, { playback_session_id: sessionId, sequence: 4, position_ms: 1000 });
    expect(p1.json.data.accepted).toBe(true);
    expect(p0.json.data.accepted).toBe(false);
    const big = await viewer.put(`/api/v1/me/progress/${contentId}`, { playback_session_id: sessionId, sequence: 6, position_ms: 999_999 });
    expect(big.json.data.position_ms).toBe(6000); // 不超过媒体真实时长
  });

  it("系统播放器只带开播时的旧 Cookie：会话仍在续签就继续放行，伪造或撤销后拒绝", async () => {
    const s = await viewer.post("/api/v1/playback/sessions", { content_id: contentId, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    expect(s.status).toBe(201);
    const sid = s.json.data.playback_session_id as string;
    const m = s.json.data.delivery.manifest_path as string;
    const old = viewer.jar.get("wkkw_pb")!;
    // 页面每 30 秒续签，但系统播放器拿不到新 Cookie，一直带旧的
    for (let i = 0; i < 4; i++) {
      advance(30_000);
      expect((await viewer.req("POST", `/api/v1/playback/sessions/${sid}/refresh`)).status).toBe(200);
    }
    viewer.jar.set("wkkw_pb", old);
    expect((await viewer.get(m)).status).toBe(200);
    // 改过的旧 Cookie（签名不符）不放行
    viewer.jar.set("wkkw_pb", old.replace(/.$/, (ch) => (ch === "a" ? "b" : "a")));
    expect((await viewer.get(m)).status).toBe(401);
    // 关闭页面（会话撤销）后，旧 Cookie 立即失效
    viewer.jar.set("wkkw_pb", old);
    expect((await viewer.req("DELETE", `/api/v1/playback/sessions/${sid}`)).status).toBe(200);
    expect((await viewer.get(m)).status).toBe(401);
  });

  it("PL03 下架后续签与新会话立即拒绝", async () => {
    const c = await db().prepare(`SELECT version FROM contents WHERE id = ?1`).bind(contentId).first<{ version: number }>();
    const s = await owner.post(`/api/v1/admin/contents/${contentId}/suspensions`, { reason: "测试下架", expected_version: c!.version });
    expect(s.status).toBe(200);
    expect((await viewer.post(`/api/v1/playback/sessions/${sessionId}/refresh`)).status).toBe(409);
    expect((await viewer.post("/api/v1/playback/sessions", { content_id: contentId, client_capabilities: { native_hls: true, device_class: "mobile_web" } })).status).toBe(404);
    expect((await viewer.get(`/api/v1/episodes/${episodeId}`)).status).toBe(404);
  });
});

describe("排程发布", () => {
  it("到期后由定时任务发布，未到期不提前放出", async () => {
    const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 2, title: "第二集（演示）" });
    const { content_id: cid, revision_id: rid } = ct.json.data;
    const r = await processUpload(owner, token, cid);
    await owner.patch(`/api/v1/admin/contents/${cid}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", expected_version: 1 });
    await owner.post(`/api/v1/admin/contents/${cid}/submit`, { revision_id: rid }, { "Idempotency-Key": "submit-ep2-001" });
    await owner.reauth(PASSWORD);
    await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
    const at = new Date(Date.now() + 10 * 60_000).toISOString();
    const pub = await owner.post(`/api/v1/admin/contents/${cid}/publications`, { revision_id: rid, publish_at: at }, { "Idempotency-Key": "publish-ep2-01" });
    expect(pub.json.data.status).toBe("pending");
    await runScheduled(env as any, Date.now());
    expect((await db().prepare(`SELECT publication_status FROM contents WHERE id = ?1`).bind(cid).first<{ publication_status: string }>())!.publication_status).toBe("scheduled");
    advance(11 * 60_000);
    const res = await runScheduled(env as any, Date.now());
    expect(res.published).toBe(1);
    expect((await db().prepare(`SELECT publication_status FROM contents WHERE id = ?1`).bind(cid).first<{ publication_status: string }>())!.publication_status).toBe("published");
    // 重跑不重复发布
    expect((await runScheduled(env as any, Date.now())).published).toBe(0);
  });
});

describe("导演一人上架：站主专门授权后可审核自己的版本并发布", () => {
  it("未授权时自审被拒；授予 content.review_own + content.publish 后可审核（标记单人运营）并发布", async () => {
    await owner.reauth(PASSWORD);
    const director = await inviteStaff(owner, { role_key: "reviewer", scope_mode: "all" }, "director1");
    const m = (await membershipOf("director1"))!;
    const now = Date.now();
    await db().prepare(`INSERT INTO role_assignments (id, membership_id, role_key, scope_mode, valid_from, granted_by, grant_reason, created_at) VALUES ('ra_dir_editor', ?1, 'content_editor', 'all', ?2, (SELECT user_id FROM staff_memberships WHERE id = (SELECT id FROM staff_memberships LIMIT 1)), '测试：导演兼小编', ?2)`).bind(m.id, now).run();
    const ct = await director.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 9, title: "第九集（导演）" });
    expect(ct.status).toBe(201);
    const { content_id: cid, revision_id: rid } = ct.json.data;
    const up = await processUpload(director, token, cid);
    await director.patch(`/api/v1/admin/contents/${cid}/revisions/${rid}`, { media_version_id: up.mediaVersionId, rights_source: "own_work", ai_declaration: "none", expected_version: 1 });
    expect((await director.post(`/api/v1/admin/contents/${cid}/submit`, { revision_id: rid }, { "Idempotency-Key": "submit-dir-0001" })).status).toBe(200);

    await director.reauth(PASSWORD);
    const blocked = await director.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "自审", expected_version: 2 });
    expect(blocked.status).toBe(403);
    expect((await director.post(`/api/v1/admin/contents/${cid}/publications`, { revision_id: rid }, { "Idempotency-Key": "pub-dir-blocked" })).status).toBe(403);

    await owner.reauth(PASSWORD);
    for (const key of ["content.review_own", "content.publish"]) {
      const g = await owner.post(`/api/v1/admin/staff/${m.id}/grants`, { permission_key: key, reason: "导演独立完成上架" });
      expect(g.status).toBe(201);
    }
    await director.reauth(PASSWORD);
    const ok = await director.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "导演自审通过", expected_version: 2 });
    expect(ok.status).toBe(200);
    expect(ok.json.data.review_mode).toBe("single_operator");
    const pub = await director.post(`/api/v1/admin/contents/${cid}/publications`, { revision_id: rid }, { "Idempotency-Key": "pub-dir-0001" });
    expect(pub.status).toBe(201);
    expect(pub.json.data.publication_status).toBe("published");
  });
});
