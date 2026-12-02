-- 0024 移除 Facebook 登录（站主 2026-11-21 决定：Meta 要求权限审核与商家验证，不接入）
--   删除 auth.login_facebook 设置，以及测试授权时留下的一次性临时记录（没有任何会员绑定 Facebook）。
--   provider CHECK 仍保留 'facebook'（没有资料，留着无害，避免重建表）。
--   删除前的设置已备份到 backups/site_settings-login_fb_x-before-20261121.json。
DELETE FROM site_settings WHERE key = 'auth.login_facebook';
DELETE FROM oauth_pending WHERE provider = 'facebook';
DELETE FROM oauth_states WHERE provider = 'facebook';
