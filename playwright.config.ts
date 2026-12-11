import { defineConfig, devices } from '@playwright/test';

/**
 * アクセシビリティの検査（npm run test:a11y）。
 * ビルドしたサイトを astro preview で配信し、axe-core と Playwright で確かめる。
 */
const port = 4322;

export default defineConfig({
	testDir: './tests',
	// tests/unit/ は npm run test:unit（node:test）で動かす
	testIgnore: ['unit/**', 'worker/**'], // 単体テストと Worker のテスト（vitest）は別に動かす
	fullyParallel: true,
	forbidOnly: Boolean(process.env.CI),
	retries: 0,
	reporter: process.env.CI ? [['list'], ['github']] : 'list',
	use: {
		baseURL: `http://127.0.0.1:${port}`,
		trace: 'retain-on-failure',
	},
	projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
	webServer: {
		// Astro は AI エージェントの中（CLAUDECODE・AI_AGENT がある）だと preview を自動でバックグラウンドに回し、
		// Playwright が「サーバーが終了した」と判断するため、この 2 つを外して前面で動かす
		command: `npx astro build && env -u CLAUDECODE -u AI_AGENT npx astro preview --ignore-lock --host 127.0.0.1 --port ${port}`,
		url: `http://127.0.0.1:${port}/`,
		reuseExistingServer: false,
		timeout: 120_000,
	},
});
