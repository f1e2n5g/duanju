import type { Actor } from "../env";
import { newId } from "./ids";

const SECRET_KEYS = /pass|token|secret|cookie|authorization|code|key/i;

/** 脱敏：去掉疑似秘密字段，限制长度 */
export function redact(value: unknown): unknown {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 50).map(redact);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEYS.test(k) && k !== "role_key" && k !== "permission_key" ? "[已隐藏]" : redact(v);
  }
  return out;
}

export interface AuditInput {
  actor: Actor | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  result?: "success" | "denied" | "failed";
  singleOperator?: boolean;
  requestId: string;
  at: number;
}

export function auditStmt(db: D1Database, a: AuditInput): D1PreparedStatement {
  const roles = a.actor?.staff?.roles.map((r) => r.roleKey) ?? [];
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor_user_id, actor_roles, action, target_type, target_id, before_json, after_json,
         reason, result, single_operator, request_id, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
    )
    .bind(
      newId("aud"),
      a.actor?.userId ?? null,
      JSON.stringify(roles),
      a.action,
      a.targetType,
      a.targetId ?? null,
      a.before === undefined ? null : JSON.stringify(redact(a.before)),
      a.after === undefined ? null : JSON.stringify(redact(a.after)),
      a.reason ?? null,
      a.result ?? "success",
      a.singleOperator ? 1 : 0,
      a.requestId,
      a.at,
    );
}

/** 被拒绝的高风险尝试也记录（独立写入，不影响业务结果） */
export async function auditDenied(db: D1Database, a: Omit<AuditInput, "result">): Promise<void> {
  try {
    await auditStmt(db, { ...a, result: "denied" }).run();
  } catch {
    /* 审计写入失败不应改变拒绝结果 */
  }
}
