-- 寄信统计：记录验证码邮件发送失败的原因，并按时间查询
-- send_error：EMAIL_QUOTA_EXCEEDED（额度用完）/ PROVIDER_UNAVAILABLE（服务异常）/ VALIDATION_FAILED（收件地址被拒）/ SERVICE_NOT_CONFIGURED / UNKNOWN
-- 发送成功时为 NULL；本迁移之前的失败记录也为 NULL（原因未记录）
ALTER TABLE email_codes ADD COLUMN send_error TEXT;
CREATE INDEX IF NOT EXISTS email_codes_created ON email_codes(created_at);
