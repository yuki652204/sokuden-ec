/**
 * Worker の入り口。静的なファイル（dist）は Cloudflare の assets がそのまま配り、
 * ここを通るのは /api/* だけ（wrangler.jsonc の assets.run_worker_first）。
 *
 * この PR では動作の確認用の GET /api/health だけ。D1・Cookie・注文は次の PR で足す。
 * console.log にリクエストの本文やヘッダーを出さない（住所・電話番号・Cookie が入るため）。
 */

export interface Env {
	/** 静的なファイル（dist）。/api/* 以外が誤ってここへ来たときに渡す */
	ASSETS: { fetch(request: Request): Promise<Response> };
	/** "production"（本番）か "preview"（Worker Previews） */
	ENVIRONMENT: string;
}

/** JSON で返す。API の返事は保存させない */
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			...headers,
		},
	});

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);

		if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

		if (pathname === '/api/health') {
			// 指示どおり GET だけ（HEAD も 405。Allow と食い違わないように）
			if (request.method !== 'GET') {
				return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
			}
			return json({ ok: true, env: env.ENVIRONMENT });
		}

		return json({ error: 'not_found' }, 404);
	},
};
