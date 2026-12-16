// src/lib/order-cookie.ts の単体テスト（署名つきの Cookie）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_COOKIE_MAX_AGE, createOrderCookieValue, orderSetCookie, readCookie, verifyOrderCookieValue } from '../../src/lib/order-cookie.ts';

const SECRET = 'test-order-cookie-secret';
const ORDER = '0b7e6c2a-1f3d-4c5e-9a8b-7d6c5b4a3f21';
const OTHER = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
const NOW = 1_800_000_000;

test('正しい Cookie は注文ID を返す。値は <注文ID>.<期限>.<署名>、期限は 7 日後', async () => {
	const value = await createOrderCookieValue(SECRET, ORDER, NOW);
	const [id, expires, signature] = value.split('.');
	assert.equal(id, ORDER);
	assert.equal(Number(expires), NOW + 604800);
	assert.match(signature, /^[A-Za-z0-9_-]{43}$/); // base64url（= なし）の 32 バイト
	assert.equal(await verifyOrderCookieValue(SECRET, value, NOW), ORDER);
	assert.equal(await verifyOrderCookieValue(SECRET, value, NOW + 604799), ORDER);
});

test('署名を 1 文字変えたら null', async () => {
	const value = await createOrderCookieValue(SECRET, ORDER, NOW);
	const last = value.at(-2)!; // 最後の文字は余りのビットがあるため、1 つ前を変える
	const tampered = value.slice(0, -2) + (last === 'A' ? 'B' : 'A') + value.at(-1);
	assert.notEqual(tampered, value);
	assert.equal(await verifyOrderCookieValue(SECRET, tampered, NOW), null);
});

test('期限切れ（ちょうど期限の時刻も）なら null', async () => {
	const value = await createOrderCookieValue(SECRET, ORDER, NOW);
	assert.equal(await verifyOrderCookieValue(SECRET, value, NOW + ORDER_COOKIE_MAX_AGE), null);
	assert.equal(await verifyOrderCookieValue(SECRET, value, NOW + ORDER_COOKIE_MAX_AGE + 1), null);
});

test('別の注文ID に差し替えた・期限を延ばした・別の秘密の値なら null', async () => {
	const value = await createOrderCookieValue(SECRET, ORDER, NOW);
	const [, expires, signature] = value.split('.');
	assert.equal(await verifyOrderCookieValue(SECRET, `${OTHER}.${expires}.${signature}`, NOW), null);
	assert.equal(await verifyOrderCookieValue(SECRET, `${ORDER}.${Number(expires) + 86400}.${signature}`, NOW), null);
	assert.equal(await verifyOrderCookieValue('another-secret', value, NOW), null);
});

test('形の違う値は null（例外にしない）', async () => {
	for (const bad of [null, '', 'abc', `${ORDER}.1.`, `${ORDER}.x.AAAA`, `${ORDER}.1.@@@`, 'a.b.c.d', `../${ORDER}.1.AAAA`]) {
		assert.equal(await verifyOrderCookieValue(SECRET, bad, NOW), null, String(bad));
	}
});

test('Set-Cookie の属性と、Cookie ヘッダーからの読み出し', () => {
	assert.equal(orderSetCookie('v'), '__Host-order=v; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800');
	assert.equal(readCookie('a=1; __Host-order=xyz; b=2', '__Host-order'), 'xyz');
	assert.equal(readCookie('a=1', '__Host-order'), null);
	assert.equal(readCookie(null, '__Host-order'), null);
});

test('秘密の値がないときは例外（エラーの種類だけ。値は入れない）', async () => {
	await assert.rejects(() => createOrderCookieValue('', ORDER, NOW), /order_cookie_secret_missing/);
});
