// Worker のテスト（npm run test:worker）。Workers のランタイム（Miniflare）の中で動かし、
// ローカルの D1 に migrations/ を当ててから、本物と同じ worker/index.ts に送る
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
	const migrations = await readD1Migrations('migrations');
	return {
		plugins: [
			cloudflareTest({
				wrangler: { configPath: './wrangler.jsonc' },
				miniflare: {
					// テストだけの値（本物の秘密の値は使わない）
					bindings: { TEST_MIGRATIONS: migrations, ORDER_COOKIE_SECRET: 'test-order-cookie-secret' },
				},
			}),
		],
		test: {
			include: ['tests/worker/**/*.test.ts'],
			setupFiles: ['tests/worker/apply-migrations.ts'],
		},
	};
});
