import { ERROR_DEFS, type ErrorCode } from "../shared/errors";
import { CSRF_HEADER } from "../shared/csrf";

export { CSRF_HEADER };

export class ApiError extends Error {
  constructor(
    public code: ErrorCode | "NETWORK_ERROR",
    message: string,
    public status: number,
    public details?: unknown,
  ) {
    super(message);
  }
}

export interface ApiResult<T> {
  data: T;
  meta: { request_id: string; server_time: string; next_cursor?: string | null; idempotent_replay?: boolean };
}

export function idemKey() {
  return `web-${crypto.randomUUID()}`;
}

export async function api<T>(method: string, path: string, body?: unknown, opts: { idempotent?: boolean } = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { Accept: "application/json", [CSRF_HEADER]: "1" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.idempotent) headers["Idempotency-Key"] = idemKey();
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw new ApiError("NETWORK_ERROR", "网络连接失败，请检查网络后重试", 0);
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    throw new ApiError("INTERNAL_ERROR", ERROR_DEFS.INTERNAL_ERROR.message, res.status);
  }
  if (!res.ok) {
    const code = (json?.error?.code ?? "INTERNAL_ERROR") as ErrorCode;
    throw new ApiError(code, json?.error?.message ?? ERROR_DEFS.INTERNAL_ERROR.message, res.status, json?.error?.details);
  }
  return json as ApiResult<T>;
}

/** 422 字段错误：path → 消息 */
export function fieldErrors(e: unknown): Record<string, string> {
  if (!(e instanceof ApiError) || e.code !== "VALIDATION_FAILED" || !Array.isArray(e.details)) return {};
  const out: Record<string, string> = {};
  for (const d of e.details as Array<{ path: string; message: string }>) out[d.path || "_"] ??= d.message;
  return out;
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    // 服务端给出更具体的说明（例如“请先上传压缩包再上架”）时优先显示
    const d = e.details as { user_message?: unknown; message?: unknown } | undefined;
    const um = d && !Array.isArray(d) ? (typeof d.user_message === "string" && d.user_message ? d.user_message : typeof d.message === "string" && d.message ? d.message : null) : null;
    return um ?? e.message;
  }
  return "出现未知问题，请稍后重试";
}
