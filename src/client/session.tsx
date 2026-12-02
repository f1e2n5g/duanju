import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "./api";
import { clearAdultAck } from "./components/AdultNotice";

export interface SiteBootstrap {
  site_name: string;
  main_work_title: string;
  description: string;
  environment: string;
  is_preview: boolean;
  registration_mode: string;
  public_access: boolean;
  announcement: string;
  owner_initialized: boolean;
  /** 已开启的第三方登录 */
  login_providers?: Array<{ provider: string; label: string }>;
  /** 第三方账号能否直接注册新会员 */
  oauth_signup?: boolean;
  /** Cloudflare Turnstile 公开 Site Key（未启用时省略） */
  turnstile_site_key?: string | null;
  features: Record<string, string>;
  /** 打赏支持：公众号二维码与显示位置 */
  tip?: TipInfo;
  /** 每周必看：最新一期（导航新期红点） */
  weekly?: { enabled: boolean; latest_id: string | null; latest_issue_no: number | null };
  /** 投票：最新开始的进行中投票（导航红点）与进行中数量 */
  polls?: { enabled: boolean; latest_id: string | null; active: number };
}

export interface TipInfo {
  enabled: boolean;
  account_name: string;
  message: string;
  article_url: string;
  show_watch: boolean;
  show_home: boolean;
  show_me: boolean;
  qr_url: string;
  qr_custom: boolean;
}

export interface Me {
  user_id: string;
  login_name: string;
  is_demo: boolean;
  auth_level: "password" | "mfa";
  mfa_confirmed: boolean;
  email: string | null;
  email_verified_at: string | null;
  /** 第三方注册且未设置密码时为 false */
  has_password?: boolean;
  identity: { id: string; display_name: string; version: number; avatar_url?: string | null } | null;
  staff: null | {
    membership_id: string;
    roles: Array<{ role_key: string; label: string; scope_mode: string; series_ids: string[] }>;
    admin_ready: boolean;
    /** 后台开启二次验证时的站主 / 超管：必须绑定验证器并在登录时输入验证码（D-026） */
    mfa_required: boolean;
    /** 站点设置「站主与超级管理员必须使用二次验证」是否开启（默认关闭） */
    mfa_enforced: boolean;
    permissions: Record<string, { mode: string; series_ids: string[] | null }>;
  };
}

interface SessionState {
  site: SiteBootstrap | null;
  me: Me | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [site, setSite] = useState<SiteBootstrap | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 登录 / 退出登录（账号切换）时清除限制级「不再提示」
  const lastUserRef = useRef<string | null | undefined>(undefined);
  const trackUser = (uid: string | null) => {
    if (lastUserRef.current !== undefined && lastUserRef.current !== uid) clearAdultAck();
    lastUserRef.current = uid;
  };

  const refresh = useCallback(async () => {
    try {
      const s = await api<SiteBootstrap>("GET", "/site/bootstrap");
      setSite(s.data);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "无法连接服务");
    }
    try {
      const m = await api<Me>("GET", "/me");
      setMe(m.data);
      trackUser(m.data.user_id);
    } catch (e) {
      if (e instanceof ApiError && e.code === "AUTH_REQUIRED") {
        setMe(null);
        trackUser(null);
      }
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return <Ctx.Provider value={{ site, me, loading, error, refresh }}>{children}</Ctx.Provider>;
}

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error("SessionProvider missing");
  return v;
}

export function can(me: Me | null, perm: string): boolean {
  return !!me?.staff?.permissions[perm];
}
