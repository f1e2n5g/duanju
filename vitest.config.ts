import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import path from "node:path";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        main: "./src/worker/index.ts",
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            APP_ENV: "test",
            PUBLIC_SITE_ORIGIN: "http://localhost",
            SESSION_COOKIE_NAME: "wkkw_test_session",
            SESSION_SIGNING_KEY: "test-session-key-not-secret-0000000000",
            MFA_ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            PLAYBACK_SIGNING_KEY_CURRENT: "test-playback-key-not-secret-00000000",
            // 香港入口共享密钥（测试用）
            PROXY_SHARED_SECRET: "test-proxy-secret-0123456789abcdef",
            GUANGZHOU_STATS_SECRET: "test-guangzhou-stats-secret",
            // 小说 AI 续写（测试里用 fetch 替身模拟 DeepSeek 流式应答）
            DEEPSEEK_API_KEY: "test-deepseek-key",
            // 小说 AI 朗读（测试里用 fetch 替身模拟 DashScope）
            DASHSCOPE_API_KEY: "test-dashscope-key",
            // 第三方登录（测试用假应用；第三方接口在测试里用 fetch 替身应答）
            OAUTH_GOOGLE_CLIENT_ID: "test-google-client",
            OAUTH_GOOGLE_CLIENT_SECRET: "test-google-secret",
            OAUTH_DISCORD_CLIENT_ID: "test-discord-client",
            OAUTH_DISCORD_CLIENT_SECRET: "test-discord-secret",
            OAUTH_LINE_CLIENT_ID: "test-line-client",
            OAUTH_LINE_CLIENT_SECRET: "test-line-secret",
          },
        },
      }),
    ],
    test: {
      include: ["tests/integration/**/*.test.ts"],
      setupFiles: ["./tests/integration/apply-migrations.ts"],
      testTimeout: 30000,
    },
  };
});
