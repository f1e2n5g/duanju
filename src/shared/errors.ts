// 统一错误码（规格 05 §14）。前端只显示 message（简体中文），不显示内部细节。
export const ERROR_DEFS = {
  AUTH_REQUIRED: { status: 401, message: "请先登录" },
  MFA_REQUIRED: { status: 401, message: "需要完成二次验证" },
  REAUTH_REQUIRED: { status: 401, message: "此操作需要重新验证身份" },
  INVALID_CREDENTIALS: { status: 401, message: "账号或密码不正确" },
  MFA_INVALID: { status: 401, message: "验证码不正确或已使用" },
  POST_PASSWORD_REQUIRED: { status: 403, message: "这篇帖子需要密码，请输入后查看。" },
  POST_PASSWORD_INCORRECT: { status: 403, message: "帖子密码不正确，请重新输入。" },
  PERMISSION_DENIED: { status: 403, message: "没有执行此操作的权限" },
  ENTITLEMENT_REQUIRED: { status: 403, message: "需要相应的观看权益" },
  REGION_UNAVAILABLE: { status: 403, message: "当前地区暂不支持" },
  ACCOUNT_DISABLED: { status: 403, message: "账号已停用" },
  EMAIL_VERIFICATION_REQUIRED: { status: 403, message: "请先到「我的 › 账号设置」完成邮箱验证" },
  RESOURCE_NOT_FOUND: { status: 404, message: "内容不存在或无权查看" },
  VERSION_CONFLICT: { status: 409, message: "内容已被其他人修改，请刷新后重试" },
  IDEMPOTENCY_CONFLICT: { status: 409, message: "重复请求的内容与原请求不一致" },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, message: "相同请求正在处理，请稍后重试" },
  LAST_OWNER_PROTECTED: { status: 409, message: "必须至少保留一位有效站主" },
  INSUFFICIENT_POINTS: { status: 409, message: "积分不足" },
  INSUFFICIENT_STARS: { status: 409, message: "纸星星不足" },
  REWARD_UNAVAILABLE: { status: 409, message: "该奖励暂不可兑换（可能已下架或价格有变，请刷新后重试）" },
  OUT_OF_STOCK: { status: 409, message: "已兑完，下次早点来" },
  REDEMPTION_LIMIT: { status: 409, message: "已达到每人兑换上限" },
  CAMPAIGN_INVALID: { status: 409, message: "活动口令无效，或活动未开始 / 已结束" },
  CAMPAIGN_FULL: { status: 409, message: "活动名额已满" },
  ALREADY_CLAIMED: { status: 409, message: "你已经领取过这个活动的积分" },
  INVALID_STATE_TRANSITION: { status: 409, message: "当前状态不允许此操作" },
  PROTECTION_UNAVAILABLE: { status: 409, message: "当前环境不满足播放保护要求" },
  MEDIA_NOT_READY: { status: 409, message: "视频处理尚未完成" },
  DEPENDENCY_NOT_READY: { status: 409, message: "所需服务尚未就绪" },
  PURCHASE_CONFLICT: { status: 409, message: "已有有效或待生效的会员" },
  INVITATION_INVALID: { status: 409, message: "邀请无效、已过期或已被使用" },
  OWNER_ALREADY_EXISTS: { status: 409, message: "站主已初始化，不能重复创建" },
  LOGIN_NAME_TAKEN: { status: 409, message: "该登录名已被使用" },
  FILE_TOO_LARGE: { status: 413, message: "文件超过大小上限" },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, message: "不支持的文件类型" },
  VALIDATION_FAILED: { status: 422, message: "提交的内容不符合要求" },
  FEATURE_NOT_IMPLEMENTED: { status: 422, message: "本版本未提供此功能" },
  RATE_LIMITED: { status: 429, message: "操作太频繁，请稍后再试" },
  CSRF_REJECTED: { status: 403, message: "请求来源无效" },
  CAPTCHA_REQUIRED: { status: 403, message: "安全验证未通过，请重试" },
  INTERNAL_ERROR: { status: 500, message: "服务暂时出现问题，请稍后重试" },
  SERVICE_NOT_CONFIGURED: { status: 503, message: "该服务尚未接入" },
  PROVIDER_UNAVAILABLE: { status: 503, message: "外部服务暂时不可用" },
  EMAIL_QUOTA_EXCEEDED: { status: 503, message: "验证邮件今日发送量已达上限，暂时收不到验证码，请稍后再试或联系管理员" },
} as const;

export type ErrorCode = keyof typeof ERROR_DEFS;

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
  meta: { request_id: string; server_time: string };
}

export interface ApiSuccessBody<T> {
  data: T;
  meta: { request_id: string; server_time: string; next_cursor?: string | null; idempotent_replay?: boolean };
}
