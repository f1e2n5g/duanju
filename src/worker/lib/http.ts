import type { Context } from "hono";
import type { ZodType } from "zod";
import { ERROR_DEFS, type ErrorCode } from "../../shared/errors";
import type { AppBindings } from "../env";

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    public details?: unknown,
    public extraHeaders?: Record<string, string>,
  ) {
    super(code);
  }
}

export function meta(c: Context<AppBindings>, extra?: Record<string, unknown>) {
  return { request_id: c.get("requestId"), server_time: new Date().toISOString(), ...extra };
}

export function ok<T>(c: Context<AppBindings>, data: T, status: 200 | 201 = 200, extraMeta?: Record<string, unknown>) {
  return c.json({ data, meta: meta(c, extraMeta) }, status, { "Cache-Control": "no-store" });
}

export function errorResponse(c: Context<AppBindings>, err: AppError) {
  const def = ERROR_DEFS[err.code];
  // 服务端可给出更具体的提示（固定文案，由代码决定，不含用户输入）
  const custom = err.details && typeof err.details === "object" && !Array.isArray(err.details) ? (err.details as { user_message?: unknown }).user_message : undefined;
  return c.json(
    { error: { code: err.code, message: typeof custom === "string" ? custom : def.message, ...(err.details !== undefined ? { details: err.details } : {}) }, meta: meta(c) },
    def.status as 400,
    { "Cache-Control": "no-store", ...(err.extraHeaders ?? {}) },
  );
}

/** 识别触发器 / 批次守卫抛出的固定错误码（D1 错误消息会包含 RAISE 文本） */
const DB_CODES: Array<[string, ErrorCode]> = [
  ["LAST_OWNER_PROTECTED", "LAST_OWNER_PROTECTED"],
  ["VERSION_CONFLICT", "VERSION_CONFLICT"],
  ["INVALID_STATE_TRANSITION", "INVALID_STATE_TRANSITION"],
  ["COPY_LISTED", "INVALID_STATE_TRANSITION"],
  ["INVITATION_INVALID", "INVITATION_INVALID"],
  ["OWNER_ALREADY_EXISTS", "OWNER_ALREADY_EXISTS"],
  ["INSUFFICIENT_STARS", "INSUFFICIENT_STARS"],
  ["INSUFFICIENT_POINTS", "INSUFFICIENT_POINTS"],
  ["REWARD_UNAVAILABLE", "REWARD_UNAVAILABLE"],
  ["OUT_OF_STOCK", "OUT_OF_STOCK"],
  ["REDEMPTION_LIMIT", "REDEMPTION_LIMIT"],
  ["CAMPAIGN_FULL", "CAMPAIGN_FULL"],
  ["campaign_claims.campaign_id", "ALREADY_CLAIMED"],
  ["PERMISSION_DENIED", "PERMISSION_DENIED"],
  ["users.login_name_normalized", "LOGIN_NAME_TAKEN"],
];

export function mapDbError(e: unknown): AppError | null {
  const msg = e instanceof Error ? `${e.message} ${(e as { cause?: Error }).cause?.message ?? ""}` : String(e);
  for (const [needle, code] of DB_CODES) if (msg.includes(needle)) return new AppError(code);
  return null;
}

/** 执行 D1 batch，把守卫/触发器错误转为业务错误 */
export async function runBatch(db: D1Database, stmts: D1PreparedStatement[]): Promise<D1Result[]> {
  try {
    return await db.batch(stmts);
  } catch (e) {
    const mapped = mapDbError(e);
    if (mapped) throw mapped;
    throw e;
  }
}

/** 批次守卫：在上一条条件写入之后插入；若上一条影响 0 行，整个批次中止 */
export function guardChanged(db: D1Database, code: ErrorCode, expected = 1): D1PreparedStatement {
  return db.prepare("INSERT INTO batch_guard(code, ok) VALUES (?1, changes() = ?2)").bind(code, expected);
}

/** 批次守卫：任意 SQL 布尔条件 */
export function guardSql(db: D1Database, code: ErrorCode, conditionSql: string, ...params: unknown[]): D1PreparedStatement {
  return db.prepare(`INSERT INTO batch_guard(code, ok) SELECT ?1, (${conditionSql})`).bind(code, ...params);
}

export async function parseJson<T>(c: Context<AppBindings>, schema: ZodType<T>, maxChars = 64 * 1024): Promise<T> {
  let raw: unknown;
  const text = await c.req.text();
  if (text.length > maxChars) throw new AppError("VALIDATION_FAILED", { reason: "body_too_large" });
  try {
    raw = text.length ? JSON.parse(text) : {};
  } catch {
    throw new AppError("VALIDATION_FAILED", { reason: "invalid_json" });
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new AppError(
      "VALIDATION_FAILED",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message, code: i.code })),
    );
  }
  return r.data;
}

/** 游标：base64url(JSON [created_at, id]) */
export function encodeCursor(createdAt: number, id: string): string {
  return btoa(JSON.stringify([createdAt, id])).replace(/=+$/, "");
}
export function decodeCursor(cursor: string | undefined): [number, string] | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(atob(cursor));
    if (Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "string" && v[1].length < 80) return [v[0], v[1]];
  } catch {
    /* fallthrough */
  }
  throw new AppError("VALIDATION_FAILED", { reason: "invalid_cursor" });
}

export function pageLimit(raw: string | undefined): number {
  const n = raw ? Number(raw) : 20;
  if (!Number.isInteger(n) || n < 1 || n > 50) throw new AppError("VALIDATION_FAILED", { reason: "invalid_limit" });
  return n;
}
