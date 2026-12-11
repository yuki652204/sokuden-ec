/**
 * /api/* の返事と、本文の読み方。
 * 返事にはすべて Cache-Control: no-store と Content-Type: application/json を付ける。
 */

export const jsonHeaders = (extra: Record<string, string> = {}): Headers =>
	new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });

/** JSON で返す。HEAD のときは本文を付けない */
export const json = (body: unknown, status = 200, extra: Record<string, string> = {}, head = false): Response =>
	new Response(head ? null : JSON.stringify(body), { status, headers: jsonHeaders(extra) });

export const notFound = (head = false): Response => json({ error: 'not_found' }, 404, {}, head);

export const methodNotAllowed = (allow: string): Response => json({ error: 'method_not_allowed' }, 405, { Allow: allow });

/** 本文を上限まで読む。超えたら null（最後まで読まない） */
export const readBodyLimited = async (request: Request, maxBytes: number): Promise<Uint8Array | null> => {
	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
};

/** SHA-256（16 進数） */
export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/** 同じサイトからの要求か（Origin がこの URL の origin と同じ） */
export const isSameOrigin = (request: Request): boolean => request.headers.get('Origin') === new URL(request.url).origin;

/** 回数制限に使う IP。CF-Connecting-IP だけを見る（X-Forwarded-For は見ない）。ないとき（ローカル）は "local" */
export const clientIp = (request: Request): string => request.headers.get('CF-Connecting-IP') ?? 'local';

/** ログに出してよいのはエラーの種類（名前）だけ。メッセージには入力の値が入ることがあるため出さない */
export const errorKind = (error: unknown): string => (error instanceof Error ? error.name : typeof error);
