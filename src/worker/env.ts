export interface Env {
  DB: D1Database;
  UPLOAD_BUCKET: R2Bucket;
  MEDIA_BUCKET: R2Bucket;
  /** 私信 / 群聊实时推送（每个会话一个 ChatRoom 实例） */
  CHAT_ROOM?: DurableObjectNamespace;
  ASSETS?: Fetcher;
  APP_ENV: "local" | "test" | "staging" | "production";
  APP_TIMEZONE: string;
  PUBLIC_SITE_ORIGIN: string;
  VIDEO_PROVIDER: string;
  SESSION_COOKIE_NAME: string;
  // Secrets（wrangler secret / .dev.vars）
  SESSION_SIGNING_KEY: string;
  MFA_ENCRYPTION_KEY: string;
  PLAYBACK_SIGNING_KEY_CURRENT: string;
  PLAYBACK_SIGNING_KEY_PREVIOUS?: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  PAYMENT_WEBHOOK_SECRET?: string;
  // Cloudflare Email Service（send_email 绑定）与发件地址；未配置时邮件验证不可用
  EMAIL?: import("./providers/email").SendEmailBinding;
  EMAIL_FROM?: string;
  // 备援发信通道 Resend（secret，仅发信权限）；主通道额度用完时使用
  RESEND_API_KEY?: string;
  /** 小说 AI 续写（secret）：DeepSeek API Key；未设置时续写功能显示“尚未接入” */
  DEEPSEEK_API_KEY?: string;
  /** 小说 AI 朗读（secret）：阿里云百炼 DashScope API Key（CosyVoice）；未设置时只能播放已生成的朗读 */
  DASHSCOPE_API_KEY?: string;
  /** 测试用：覆盖 DashScope 地址 */
  DASHSCOPE_BASE_URL?: string;
  /**
   * secret：香港转发服务器（内地观众入口）与 Worker 的共享密钥。
   * 请求头 X-WKKW-Proxy-Auth 与之相同时，才采用转发服务器写入的 X-WKKW-Client-IP 作为观众 IP。
   */
  PROXY_SHARED_SECRET?: string;
  GUANGZHOU_STATS_SECRET?: string;
  /** IP 自动封锁同步到 Cloudflare 账户 IP 清单：账户与清单 ID 为 vars，权杖为 secret（仅「Account Filter Lists: Edit」权限） */
  CF_ACCOUNT_ID?: string;
  CF_BLOCKLIST_ID?: string;
  CF_LISTS_API_TOKEN?: string;
  /**
   * 第三方登录（secret）：各家开发者后台建立的 OAuth 应用。两项都配置且后台开关打开才显示该登录方式。
   * 回调网址一律为 {PUBLIC_SITE_ORIGIN}/api/v1/auth/oauth/{provider}/callback
   */
  OAUTH_GOOGLE_CLIENT_ID?: string;
  OAUTH_GOOGLE_CLIENT_SECRET?: string;
  OAUTH_LINE_CLIENT_ID?: string;
  OAUTH_LINE_CLIENT_SECRET?: string;
  OAUTH_DISCORD_CLIENT_ID?: string;
  OAUTH_DISCORD_CLIENT_SECRET?: string;
  /** Cloudflare Turnstile（staging / production）：Site Key 公开给前端，Secret 存 Worker secret */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  /** 逗号分隔的允许 hostname，例如 duanju.example.com；未设时回退到 PUBLIC_SITE_ORIGIN 的 hostname */
  TURNSTILE_HOSTNAMES?: string;
}

export interface StaffRole {
  assignmentId: string;
  roleKey: import("../shared/permissions").RoleKey;
  scopeMode: "all" | "series";
  seriesIds: string[];
}

export interface StaffGrant {
  permissionKey: string;
  scopeMode: "all" | "series";
  seriesId: string | null;
  limitValue: number | null;
}

export interface Actor {
  userId: string;
  sessionId: string;
  authLevel: "password" | "mfa";
  reauthenticatedAt: number;
  lastSeenAt: number;
  loginName: string;
  isDemo: boolean;
  identityId: string | null;
  staff: null | {
    membershipId: string;
    version: number;
    mfaConfirmed: boolean;
    /** 站点设置 security.admin_mfa_required：站主 / 超管是否必须二次验证（默认关闭） */
    mfaEnforced: boolean;
    roles: StaffRole[];
    grants: StaffGrant[];
  };
}

export type AppBindings = {
  Bindings: Env;
  Variables: {
    requestId: string;
    actor: Actor | null;
  };
};
