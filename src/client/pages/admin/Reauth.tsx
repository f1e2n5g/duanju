import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { api, ApiError, errorText } from "../../api";
import { useSession } from "../../session";

type Runner = <T>(fn: () => Promise<T>) => Promise<T>;
const Ctx = createContext<Runner | null>(null);

/** 敏感操作返回 REAUTH_REQUIRED 时弹出重新验证，成功后自动重试原操作 */
export function ReauthProvider({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const pending = useRef<{ resolve: () => void; reject: (e: unknown) => void } | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  // 后台开启二次验证、且已绑定验证器的账号，重新验证需要验证码（D-026）
  const me = useSession().me;
  const needCode = !!me?.mfa_confirmed && !!me.staff?.mfa_enforced;

  const ask = () =>
    new Promise<void>((resolve, reject) => {
      pending.current = { resolve, reject };
      setPassword("");
      setCode("");
      setErr(null);
      ref.current?.showModal();
    });

  const run: Runner = useCallback(async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === "REAUTH_REQUIRED") {
        await ask();
        return await fn();
      }
      throw e;
    }
  }, []);

  return (
    <Ctx.Provider value={run}>
      {children}
      <dialog ref={ref} aria-labelledby="reauth-title" onCancel={() => pending.current?.reject(new ApiError("REAUTH_REQUIRED", "已取消重新验证", 401))}>
        <form
          className="form"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api("POST", "/auth/reauth", needCode ? { password, code: code.trim() } : { password });
              ref.current?.close();
              pending.current?.resolve();
            } catch (e2) {
              setErr(errorText(e2));
            }
          }}
        >
          <h2 id="reauth-title">重新验证身份</h2>
          <p className="muted">此操作影响权限或安全，请再次输入密码{needCode ? "和验证码" : ""}确认。</p>
          {err && <div className="alert error" role="alert">{err}</div>}
          <div className="field"><label htmlFor="ra-pw">密码</label><input id="ra-pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></div>
          {needCode && (
            <div className="field">
              <label htmlFor="ra-code">验证器上的 6 位验证码</label>
              <input id="ra-code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required />
              <span className="hint">刚用过的验证码不能重复使用，请等验证器显示新的数字。</span>
            </div>
          )}
          <div className="row">
            <button className="btn primary">验证并继续</button>
            <button type="button" className="btn ghost" onClick={() => { ref.current?.close(); pending.current?.reject(new ApiError("REAUTH_REQUIRED", "已取消重新验证", 401)); }}>取消</button>
          </div>
        </form>
      </dialog>
    </Ctx.Provider>
  );
}

export function useReauth(): Runner {
  const v = useContext(Ctx);
  if (!v) throw new Error("ReauthProvider missing");
  return v;
}
