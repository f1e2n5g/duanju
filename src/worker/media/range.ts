/**
 * 受控对象响应：流式 body、GET/HEAD、单范围 206、416、Content-Range、Accept-Ranges、ETag。
 * 不支持多范围请求：含逗号的 Range 返回 416（一致且可测试的规则）。
 */
type RangeResult = { range: { offset: number; length: number } | null } | { invalid: true };

function parseRange(rangeHeader: string | null, size: number): RangeResult {
  if (!rangeHeader) return { range: null };
  const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return { invalid: true };
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return { invalid: true };
  return { range: { offset: start, length: end - start + 1 } };
}

interface ObjectOpts {
  size: number;
  mime: string;
  etag: string;
  cacheControl: string;
}

function baseHeaders(opts: ObjectOpts): Record<string, string> {
  return {
    "Content-Type": opts.mime,
    "Accept-Ranges": "bytes",
    ETag: `"${opts.etag}"`,
    "Cache-Control": opts.cacheControl,
    "X-Content-Type-Options": "nosniff",
  };
}

/** 统一按 Range 规则输出：body 由调用方按需（范围）提供 */
async function respond(
  req: Request,
  opts: ObjectOpts,
  getBody: (range: { offset: number; length: number } | null) => Promise<BodyInit | null>,
): Promise<Response> {
  const base = baseHeaders(opts);
  const r = parseRange(req.headers.get("Range"), opts.size);
  if ("invalid" in r) return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${opts.size}` } });
  const range = r.range;
  const headers: Record<string, string> = { ...base, "Content-Length": String(range ? range.length : opts.size) };
  if (range) headers["Content-Range"] = `bytes ${range.offset}-${range.offset + range.length - 1}/${opts.size}`;
  const status = range ? 206 : 200;
  if (req.method === "HEAD") return new Response(null, { status, headers });
  const body = await getBody(range);
  if (body === null) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  return new Response(body, { status, headers });
}

export async function serveR2Object(req: Request, bucket: R2Bucket, key: string, opts: ObjectOpts): Promise<Response> {
  return respond(req, opts, async (range) => {
    const obj = await bucket.get(key, range ? { range } : undefined);
    if (!obj || !("body" in obj) || !obj.body) return null;
    return obj.body;
  });
}

/** 内存中的完整对象（边缘缓存命中或刚从 R2 读出）按同样的 Range 规则输出 */
export async function serveBuffer(req: Request, buf: ArrayBuffer, opts: Omit<ObjectOpts, "size">): Promise<Response> {
  return respond(req, { ...opts, size: buf.byteLength }, async (range) => (range ? buf.slice(range.offset, range.offset + range.length) : buf));
}
