-- 0023 移除 X（Twitter）登录（站主 2026-11-21 决定：X API 改为预付扣点，不接入）
--   删除 auth.login_x 设置。oauth_accounts / oauth_states 的 provider CHECK 仍保留 'x'（没有任何 X 资料，留着无害，避免重建表）。
--   删除前的设置已备份到 backups/site_settings-login_fb_x-before-20261121.json。
DELETE FROM site_settings WHERE key = 'auth.login_x';
