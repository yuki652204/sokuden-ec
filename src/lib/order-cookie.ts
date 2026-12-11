/**
 * 注文を見るための署名つき Cookie。Worker（とテスト）が使う純粋な関数。
 *
 * - 名前 __Host-order、値 <注文ID>.<期限のUNIX秒>.<署名>
 * - 署名 = base64url(HMAC-SHA256(秘密の値, "order:v1:" + 注文ID + ":" + 期限))
 * - 期限は作成から 7 日。確かめるときは crypto.subtle.verify を使う（文字列どうしを === で比べない）
 */

export const ORDER_COOKIE_NAME = '__Host-order';
/** 7 日（秒） */
export const ORDER_COOKIE_MAX_AGE = 7 * 24 * 60 * 60;

const encoder = new TextEncoder();

/** 署名する文 */
const signingInput = (orderId: string, expires: number): Uint8Array<ArrayBuffer> => encoder.encode(`order:v1:${orderId}:${expires}`);

const hmacKey = (secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> => {
	if (!secret) throw new Error('order_cookie_secret_missing');
	return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
};

const toBase64Url = (bytes: ArrayBuffer): string => {
	let binary = '';
	for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** base64url を読む。形が違えば null */
const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> | null => {
	if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
	try {
		const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
		return Uint8Array.from(binary, (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
};

const ORDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Cookie の値を作る（期限は now から 7 日） */
export const createOrderCookieValue = async (secret: string, orderId: string, nowSeconds: number): Promise<string> => {
	const expires = nowSeconds + ORDER_COOKIE_MAX_AGE;
	const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), signingInput(orderId, expires));
	return `${orderId}.${expires}.${toBase64Url(signature)}`;
};

/** Set-Cookie の値 */
export const orderSetCookie = (value: string): string =>
	`${ORDER_COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${ORDER_COOKIE_MAX_AGE}`;

/**
 * Cookie の値を確かめる。正しく、期限内なら注文ID、そうでなければ null（理由は区別しない）
 */
export const verifyOrderCookieValue = async (secret: string, value: string | null, nowSeconds: number): Promise<string | null> => {
	if (!value) return null;
	const parts = value.split('.');
	if (parts.length !== 3) return null;
	const [orderId, expiresText, signatureText] = parts;
	if (!ORDER_ID.test(orderId) || !/^\d{1,12}$/.test(expiresText)) return null;
	const expires = Number(expiresText);
	const signature = fromBase64Url(signatureText);
	if (!signature) return null;
	const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), signature, signingInput(orderId, expires));
	if (!ok || expires <= nowSeconds) return null;
	return orderId;
};

/** Cookie ヘッダーから 1 つの値を取り出す（同じ名前が 2 つ以上あれば、最初のもの） */
export const readCookie = (header: string | null, name: string): string | null => {
	if (!header) return null;
	for (const part of header.split(';')) {
		const eq = part.indexOf('=');
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
	}
	return null;
};
