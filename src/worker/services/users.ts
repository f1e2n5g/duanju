import { newId } from "../lib/ids";

export function normalizeLogin(name: string): string {
  return name.trim().normalize("NFKC").toLowerCase();
}

/** 建立账号与个人公开身份的语句（不执行），供调用方放入同一 batch */
export function createUserStmts(
  db: D1Database,
  opts: { loginName: string; passwordHash: string; displayName: string; isDemo: boolean; now: number },
) {
  const userId = newId("usr");
  const identityId = newId("pid");
  const stmts = [
    db
      .prepare(
        `INSERT INTO users (id, login_name, login_name_normalized, password_hash, status, auth_version, default_identity_id,
           is_demo, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'active', 1, ?5, ?6, 1, ?7, ?7)`,
      )
      .bind(userId, opts.loginName.trim(), normalizeLogin(opts.loginName), opts.passwordHash, identityId, opts.isDemo ? 1 : 0, opts.now),
    db
      .prepare(
        `INSERT INTO public_identities (id, kind, owner_user_id, display_name, status, version, created_at, updated_at)
         VALUES (?1, 'personal', ?2, ?3, 'active', 1, ?4, ?4)`,
      )
      .bind(identityId, userId, opts.displayName, opts.now),
  ];
  return { userId, identityId, stmts };
}
