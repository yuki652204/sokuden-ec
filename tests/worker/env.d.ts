// テストだけの binding（vitest.config.ts の miniflare.bindings）
declare namespace Cloudflare {
	interface Env {
		TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
		MIGRATION_TEST_DB: D1Database;
		MIGRATION_0004_DB: D1Database;
		MIGRATION_0005_DB: D1Database;
		MIGRATION_0006_DB: D1Database;
	}
}
