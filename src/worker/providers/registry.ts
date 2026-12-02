import type { Env } from "../env";
import { emailConfigured, resendConfigured } from "./email";

export type ConfigurationStatus = "not_configured" | "configured" | "test_only";
export type VerificationStatus = "not_tested" | "connection_failed" | "available";

export interface ProviderStatus {
  service: "storage" | "media_processor" | "playback_protection" | "sms" | "identity_verification" | "payment" | "email";
  label: string;
  provider: string;
  configuration_status: ConfigurationStatus;
  verification_status: VerificationStatus;
  missing: string[];
}

/**
 * 服务接入的真实状态（派生值，不能通过设置接口直接编辑）。
 * 未接入的外部服务一律显示 not_configured，不伪造成功。
 */
export function providerStatuses(env: Env): ProviderStatus[] {
  // 上传与播放都经 Worker 绑定直接读写 R2（源文件桶 + 媒体桶）；不需要 S3 访问密钥
  const missingBuckets: string[] = [];
  if (!env.UPLOAD_BUCKET) missingBuckets.push("UPLOAD_BUCKET 绑定（源文件桶）");
  if (!env.MEDIA_BUCKET) missingBuckets.push("MEDIA_BUCKET 绑定（媒体桶）");
  return [
    {
      service: "storage",
      label: "私有对象存储（Cloudflare R2）",
      provider: "cloudflare_r2",
      configuration_status: missingBuckets.length ? "not_configured" : "configured",
      verification_status: "not_tested",
      missing: missingBuckets,
    },
    { service: "media_processor", label: "视频处理", provider: "offline_ffmpeg", configuration_status: "configured", verification_status: "not_tested", missing: [] },
    { service: "playback_protection", label: "增强播放保护 / DRM", provider: "none", configuration_status: "not_configured", verification_status: "not_tested", missing: ["DRM 供应商"] },
    { service: "email", label: "邮件（注册验证 / 重设密码）", provider: resendConfigured(env) ? (env.EMAIL ? "cloudflare_email_service+resend" : "resend") : "cloudflare_email_service",configuration_status: emailConfigured(env) ? "configured" : "not_configured", verification_status: "not_tested", missing: emailConfigured(env) ? [] : ["自有域名接入 Cloudflare Email Service", "send_email 绑定 EMAIL", "EMAIL_FROM 发件地址"] },
    { service: "sms", label: "短信", provider: "none", configuration_status: "not_configured", verification_status: "not_tested", missing: ["短信供应商"] },
    { service: "identity_verification", label: "身份核验", provider: "none", configuration_status: "not_configured", verification_status: "not_tested", missing: ["身份核验供应商"] },
    {
      service: "payment",
      label: "支付",
      provider: env.APP_ENV === "production" ? "none" : "simulated",
      configuration_status: env.APP_ENV === "production" ? "not_configured" : "test_only",
      verification_status: "not_tested",
      missing: env.APP_ENV === "production" ? ["商户与支付供应商"] : [],
    },
  ];
}
