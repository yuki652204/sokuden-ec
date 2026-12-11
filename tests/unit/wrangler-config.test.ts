// wrangler.jsonc の previews の D1 と、プレビュー用のマイグレーションの設定（wrangler.preview-migrations.jsonc）が同じ DB を指すか
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** JSONC（行コメント・ブロックコメント・末尾のカンマ）を JSON にする。文字列の中の // は残す */
const parseJsonc = (text: string): Record<string, unknown> => {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			const start = i;
			for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
			out += text.slice(start, i + 1);
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
			out += '\n';
		} else if (c === '/' && text[i + 1] === '*') {
			i = text.indexOf('*/', i + 2) + 1;
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[\]}])/g, '$1'));
};

type D1 = { binding: string; database_name: string; database_id: string; migrations_dir: string };
const main = parseJsonc(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'));
const migrations = parseJsonc(readFileSync(new URL('../../wrangler.preview-migrations.jsonc', import.meta.url), 'utf8'));

test('プレビューの D1：wrangler.jsonc の previews.d1_databases と、マイグレーション用の設定の database_id・database_name・migrations_dir が同じ', () => {
	const preview = (main.previews as { d1_databases: D1[] }).d1_databases;
	const forMigrations = migrations.d1_databases as D1[];
	assert.equal(preview.length, 1);
	assert.equal(forMigrations.length, 1);
	assert.equal(forMigrations[0].database_id, preview[0].database_id);
	assert.equal(forMigrations[0].database_name, preview[0].database_name);
	assert.equal(forMigrations[0].migrations_dir, preview[0].migrations_dir);
	// ビルドのコマンドが使う名前
	assert.equal(forMigrations[0].binding, 'PREVIEW_DB');
});

test('プレビューの D1 は本番の D1 と別', () => {
	const production = (main.d1_databases as D1[])[0];
	const forMigrations = (migrations.d1_databases as D1[])[0];
	assert.notEqual(forMigrations.database_id, production.database_id);
	assert.notEqual(forMigrations.database_name, production.database_name);
});

test('マイグレーション用の設定には、デプロイに使える項目（main・assets・routes など）を入れない', () => {
	assert.deepEqual(Object.keys(migrations).sort(), ['compatibility_date', 'd1_databases', 'name']);
});

test('マイグレーション用の設定の name は、本番の Worker と別（誤ってデプロイしても本番を上書きしない）', () => {
	assert.equal(migrations.name, 'sokuden-ec-preview-migrations');
	assert.notEqual(migrations.name, main.name);
});
