import { expect } from "vitest";
import { SELF } from "cloudflare:test";
import { Client, ORIGIN } from "./helpers";

const enc = new TextEncoder();
async function sha(buf: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 伪 HLS 输出（真实转码在离线工具 + 本机实测中验证） */
export function fakeHls(extraVariantLine = "") {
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

export async function svc(token: string, method: string, path: string, body?: unknown) {
  const isBin = body instanceof Uint8Array;
  const res = await SELF.fetch(`${ORIGIN}/api/v1/internal/media/jobs${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": isBin ? "application/octet-stream" : "application/json" }) },
    body: body === undefined ? undefined : isBin ? (body as Uint8Array) : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

/** 完整走一遍：上传 → 领取 → 登记 → 上传衍生文件 → 完成，返回媒体版本 ID */
export async function processUpload(owner: Client, token: string, contentId: string, files = fakeHls(), onUploaded?: (assetId: string) => Promise<void>, source: { width: number; height: number } = { width: 360, height: 640 }) {
  const mp4 = new Uint8Array(4096);
  mp4.set([0, 0, 0, 0x18, ...enc.encode("ftypisom")], 0);
  const up = await owner.post("/api/v1/uploads", { purpose: "official_video", content_id: contentId, file_name: "ep.mp4", declared_mime: "video/mp4", size_bytes: mp4.length });
  expect(up.status).toBe(201);
  const part = await owner.put(`/api/v1/uploads/${up.json.data.upload_id}/parts/1`, mp4);
  expect(part.status).toBe(200);
  const done = await owner.post(`/api/v1/uploads/${up.json.data.upload_id}/complete`, { parts: [{ part_number: 1, etag: part.json.data.etag }] });
  expect(done.json.data.upload_status).toBe("validated");
  await onUploaded?.(done.json.data.asset_id);

  const claim = await svc(token, "POST", "/claim", { recipes: ["hls_h264_v1"] });
  expect(claim.json.data.job.id).toBe(done.json.data.media_job_id);
  const jobId = claim.json.data.job.id;
  const src = await svc(token, "HEAD", `/${jobId}/source`);
  expect(src.status).toBe(200);
  const list = await Promise.all(Object.entries(files).map(async ([p, f]) => ({ relative_path: p, resource_type: f.type, mime: f.mime, size_bytes: f.buf.length, sha256: await sha(f.buf) })));
  const reg = await svc(token, "POST", `/${jobId}/outputs`, {
    recipe_version: 1,
    master_path: "master.m3u8",
    media: { duration_ms: 6000, width: source.width, height: source.height, has_audio: false, qualities: [{ label: "360p", width: 360, height: 640, bandwidth: 900000 }] },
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

