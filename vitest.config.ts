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
					bindings: {
						TEST_MIGRATIONS: migrations,
						ORDER_COOKIE_SECRET: 'test-order-cookie-secret',
						// Stripe には実際につながない（テストは fetch を差し替える）。本物の鍵ではない
						STRIPE_SECRET_KEY: 'sk_test_vitest_dummy',
						STRIPE_WEBHOOK_SECRET: 'whsec_vitest_dummy',
					},
					// migration の前後を比べるテストだけが使う D1（migrations を途中まで当ててから試す）
					// 0004・0005 のテストは、それぞれ自分の D1 に、その番号までの migration だけを当てる（あとで表を足しても落ちないように）
					d1Databases: ['MIGRATION_TEST_DB', 'MIGRATION_0004_DB', 'MIGRATION_0005_DB', 'MIGRATION_0006_DB'],
				},
			}),
		],
		test: {
			include: ['tests/worker/**/*.test.ts'],
			setupFiles: ['tests/worker/apply-migrations.ts'],
		},
	};
});
