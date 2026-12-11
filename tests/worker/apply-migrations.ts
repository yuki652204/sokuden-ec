// 各テストファイルの前に、ローカルの D1 に migrations/ を当てる（当てたものは記録され、2 回目は飛ばす）
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
