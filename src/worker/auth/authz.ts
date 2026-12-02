import type { Actor } from "../env";
import { AppError } from "../lib/http";
import { PERMISSIONS, roleMode, type GrantMode, type PermissionKey } from "../../shared/permissions";

export interface Decision {
  allowed: boolean;
  /** 实际生效的最强模式 */
  mode?: GrantMode;
  /** 若为范围授权：可操作的剧集；null 表示全站 */
  seriesIds: string[] | null;
  limitValue?: number | null;
}

/** 后台开启二次验证时，必须使用的角色（D-026）：其他角色始终只用密码 */
export const MFA_REQUIRED_ROLES: readonly string[] = ["owner", "superadmin"];

/** 站点设置 security.admin_mfa_required 关闭（默认）时，任何角色都不要求二次验证 */
export function mfaRequiredFor(a: Actor | null): boolean {
  return !!a?.staff?.mfaEnforced && a.staff.roles.some((r) => MFA_REQUIRED_ROLES.includes(r.roleKey));
}

/** 站主 / 超管的会话是否已通过二次验证；其他角色恒为 true */
export function mfaSatisfied(a: Actor): boolean {
  return !mfaRequiredFor(a) || (!!a.staff?.mfaConfirmed && a.authLevel === "mfa");
}

const STRENGTH: GrantMode[] = ["all", "scope", "limited", "addon", "special", "summary", "readonly", "own", "request"];

/**
 * 权限判断：角色矩阵 + 角色范围 + 附加授权。
 * 只依据服务端加载的 actor，不信任请求中的 role/scope/actor_id。
 */
export function decide(actor: Actor | null, perm: PermissionKey, seriesId?: string): Decision {
  if (!actor?.staff) return { allowed: false, seriesIds: [] };
  // 站主 / 超管未完成二次验证时，任何后台权限都不生效（不只是经过 requireStaff 的接口）
  if (!mfaSatisfied(actor)) return { allowed: false, seriesIds: [] };
  let best: { mode: GrantMode; series: Set<string> | null; limit?: number | null } | null = null;
  const consider = (mode: GrantMode, series: Set<string> | null, limit?: number | null) => {
    if (seriesId && series && !series.has(seriesId)) return;
    if (!best || STRENGTH.indexOf(mode) < STRENGTH.indexOf(best.mode)) best = { mode, series, limit };
    else if (best.mode === mode && best.series && series) for (const s of series) best.series.add(s);
    else if (best.mode === mode && series === null) best.series = null;
  };

  for (const role of actor.staff.roles) {
    const mode = roleMode(role.roleKey, perm);
    if (!mode) continue;
    if (mode === "addon" || mode === "special") continue; // 需要单独授予
    const series = role.scopeMode === "all" ? null : new Set(role.seriesIds);
    consider(mode, series);
  }
  for (const g of actor.staff.grants) {
    if (g.permissionKey !== perm) continue;
    // 只能附加给矩阵里允许 addon/special 的角色
    const eligible = actor.staff.roles.find((r) => {
      const m = roleMode(r.roleKey, perm);
      return m === "addon" || m === "special";
    });
    if (!eligible) continue;
    consider(roleMode(eligible.roleKey, perm)!, g.scopeMode === "all" ? null : new Set([g.seriesId!]), g.limitValue);
  }
  if (!best) return { allowed: false, seriesIds: [] };
  const b = best as { mode: GrantMode; series: Set<string> | null; limit?: number | null };
  return { allowed: true, mode: b.mode, seriesIds: b.series ? [...b.series] : null, limitValue: b.limit };
}

/** 要求具备权限；可指定允许的模式（例如写操作不接受 readonly / request） */
export function requirePermission(
  actor: Actor | null,
  perm: PermissionKey,
  opts: { seriesId?: string; modes?: GrantMode[] } = {},
): Decision {
  const d = decide(actor, perm, opts.seriesId);
  const modes = opts.modes ?? ["all", "scope", "limited", "addon", "special"];
  if (!d.allowed || !modes.includes(d.mode!)) throw new AppError("PERMISSION_DENIED");
  return d;
}

/** 任一权限符合即放行（新岗位与旧角色共用同一接口时使用） */
export function requireAnyPermission(actor: Actor | null, perms: PermissionKey[], opts: { seriesId?: string; modes?: GrantMode[] } = {}): Decision {
  const modes = opts.modes ?? ["all", "scope", "limited", "addon", "special"];
  for (const p of perms) {
    const d = decide(actor, p, opts.seriesId);
    if (d.allowed && modes.includes(d.mode!)) return d;
  }
  throw new AppError("PERMISSION_DENIED");
}

export function hasRole(actor: Actor | null, role: string): boolean {
  return !!actor?.staff?.roles.some((r) => r.roleKey === role);
}

/** 给前端菜单使用：当前 actor 的权限摘要 */
export function permissionSummary(actor: Actor | null): Record<string, { mode: GrantMode; series_ids: string[] | null }> {
  const out: Record<string, { mode: GrantMode; series_ids: string[] | null }> = {};
  for (const key of Object.keys(PERMISSIONS) as PermissionKey[]) {
    const d = decide(actor, key);
    if (d.allowed) out[key] = { mode: d.mode!, series_ids: d.seriesIds };
  }
  return out;
}
