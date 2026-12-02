import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { decide, hasRole } from "../auth/authz";
import { requireRecentAuth, requireStaff } from "../auth/session";
import { iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { SETTING_DEFS, invalidateSettingsCache, loadSettings, validateSetting, type SettingKey } from "../services/settings";
import type { PermissionKey } from "../../shared/permissions";

export const adminSettingsRoutes = new Hono<AppBindings>();

const SettingPatch = z.object({ value: z.union([z.boolean(), z.string().max(400), z.number(), z.record(z.string(), z.number()), z.array(z.object({ score: z.number(), points: z.number() }).strict()).max(10)]), expected_version: z.number().int().positive(), reason: z.string().trim().min(2).max(200) }).strict();

adminSettingsRoutes.get("/settings", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const { values, versions } = await loadSettings(db);
  const rows = await db.prepare(`SELECT key, updated_at, updated_by FROM site_settings`).all<{ key: string; updated_at: number; updated_by: string | null }>();
  return ok(
    c,
    (Object.keys(SETTING_DEFS) as SettingKey[]).map((k) => {
      const def = SETTING_DEFS[k];
      const can = decide(actor, def.perm as PermissionKey).allowed && (!def.ownerOnly || hasRole(actor, "owner"));
      const meta = rows.results.find((r) => r.key === k);
      return { key: k, label: def.label, group: def.group, type: def.type, values: "values" in def ? def.values : undefined, min: "min" in def ? def.min : undefined, max: "max" in def ? def.max : undefined, value: values[k], version: versions[k], editable: can, owner_only: def.ownerOnly, updated_at: meta?.updated_at ? iso(meta.updated_at) : null };
    }),
  );
});

adminSettingsRoutes.patch("/settings/:key", async (c) => {
  const actor = requireStaff(c);
  const key = c.req.param("key");
  if (!(key in SETTING_DEFS)) throw new AppError("VALIDATION_FAILED", { reason: "unknown_setting" });
  const def = SETTING_DEFS[key as SettingKey];
  const d = decide(actor, def.perm as PermissionKey);
  if (!d.allowed || !["all", "addon"].includes(d.mode!) || (def.ownerOnly && !hasRole(actor, "owner"))) throw new AppError("PERMISSION_DENIED");
  if (def.ownerOnly) requireRecentAuth(actor);
  const body = await parseJson(c, SettingPatch);
  const value = validateSetting(c.env, key, body.value);
  // 开启二次验证前，操作的站主自己必须已绑定验证器，避免开启后自己进不了后台
  if (key === "security.admin_mfa_required" && value === true && !actor.staff?.mfaConfirmed) {
    throw new AppError("INVALID_STATE_TRANSITION", { reason: "mfa_not_enrolled", message: "请先在「二次验证」页面绑定验证器，再开启此项" });
  }
  const db = c.env.DB;
  const now = nowMs();
  const cur = await db.prepare(`SELECT value_json, version FROM site_settings WHERE key = ?1`).bind(key).first<{ value_json: string; version: number }>();
  await runBatch(db, [
    db.prepare(`UPDATE site_settings SET value_json = ?2, version = version + 1, updated_by = ?3, updated_at = ?4 WHERE key = ?1 AND version = ?5`).bind(key, JSON.stringify(value), actor.userId, now, body.expected_version),
    guardChanged(db, "VERSION_CONFLICT"),
    db
      .prepare(`INSERT INTO site_settings_history (id, key, version, old_json, new_json, reason, changed_by, changed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(newId("ssh"), key, body.expected_version + 1, cur?.value_json ?? null, JSON.stringify(value), body.reason, actor.userId, now),
    auditStmt(db, { actor, action: "settings.update", targetType: "site_setting", targetId: key, before: { value: cur ? JSON.parse(cur.value_json) : null }, after: { value }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  invalidateSettingsCache();
  return ok(c, { key, value, version: body.expected_version + 1 });
});
