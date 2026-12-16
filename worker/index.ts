/**
 * Worker の入り口。静的なファイル（dist）は Cloudflare の assets がそのまま配り、
 * ここを通るのは /api/* だけ（wrangler.jsonc の assets.run_worker_first）。
 *
 * - GET・HEAD /api/health
 * - POST /api/orders（注文を D1 に保存し、署名つきの Cookie を付ける）
 * - GET・HEAD /api/orders/:id（Cookie の注文だけを返す）
 * - POST /api/orders/:id/checkout（Stripe Checkout のセッションを作り、支払い画面の URL を返す）
 * - POST /api/orders/:id/checkout/return（支払い画面の「←」で戻ったとき。開いたセッションを閉じ、押さえた在庫を戻す）
 * - GET・HEAD /api/inventory（商品ごとの在庫。画面の目安で、決めるのは「お支払いへ」の batch）
 * - POST /api/stripe/webhook（Stripe の webhook。署名を確かめて、支払いの確定・期限切れ・二重の支払いの返金を行う）
 * - scheduled（1 時間ごと）：作成から 7 日を過ぎた注文の個人情報を消す。期限を過ぎた在庫の予約を戻す。
 *   2 段決済で押さえたまま 1 時間以上たった支払いを capture か cancel する（worker/payment.ts）
 *
 * console.log に出すのは注文ID とエラーの種類だけ（リクエストの本文・ヘッダー・個人情報は出さない）。
 * 型（Env）は npx wrangler types で作る worker-configuration.d.ts。
 */
import { errorKind, json, methodNotAllowed, notFound } from './http';
import { createCheckout } from './checkout';
import { returnFromCheckout } from './checkout-return';
import { createOrder, getOrder } from './orders';
import { listInventory, releaseStaleReservations } from './inventory';
import { deleteExpiredPii } from './retention';
import { settleStaleAuthorizations } from './payment';
import { createStripe } from './stripe';
import { handleStripeWebhook } from './webhook';

const ORDER_PATH = /^\/api\/orders\/([^/]+)$/;
const CHECKOUT_PATH = /^\/api\/orders\/([^/]+)\/checkout$/;
const RETURN_PATH = /^\/api\/orders\/([^/]+)\/checkout\/return$/;

const route = async (request: Request, env: Env): Promise<Response> => {
	const { pathname } = new URL(request.url);
	const { method } = request;

	if (pathname === '/api/health') {
		if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
		return json({ ok: true, env: env.ENVIRONMENT }, 200, {}, method === 'HEAD');
	}

	if (pathname === '/api/stripe/webhook') {
		if (method !== 'POST') return methodNotAllowed('POST');
		return handleStripeWebhook(request, env);
	}

	if (pathname === '/api/inventory') {
		if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
		return json({ items: await listInventory(env.DB) }, 200, {}, method === 'HEAD');
	}

	if (pathname === '/api/orders') {
		if (method !== 'POST') return methodNotAllowed('POST');
		return createOrder(request, env);
	}

	const checkout = CHECKOUT_PATH.exec(pathname);
	if (checkout) {
		if (method !== 'POST') return methodNotAllowed('POST');
		return createCheckout(request, env, checkout[1]);
	}

	const returned = RETURN_PATH.exec(pathname);
	if (returned) {
		if (method !== 'POST') return methodNotAllowed('POST');
		return returnFromCheckout(request, env, returned[1]);
	}

	const match = ORDER_PATH.exec(pathname);
	if (match) {
		if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
		return getOrder(request, env, match[1]); // 注文ID は UUID なので、そのまま比べる
	}

	return notFound(method === 'HEAD');
};

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url);
		// /api/* 以外が誤ってここへ来たときは、静的なファイルに渡す
		if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
		try {
			return await route(request, env);
		} catch (error) {
			console.error(JSON.stringify({ event: 'api_error', kind: errorKind(error) }));
			return json({ error: 'internal' }, 500);
		}
	},

	async scheduled(controller, env): Promise<void> {
		const now = Math.floor(controller.scheduledTime / 1000);
		// どれかが失敗しても、ほかは動かす
		const [pii, stock, payments] = await Promise.allSettled([
			deleteExpiredPii(env.DB, now),
			releaseStaleReservations(env.DB, now),
			settleStaleAuthorizations(env.DB, createStripe(env.STRIPE_SECRET_KEY), now),
		]);
		if (pii.status === 'rejected') console.error(JSON.stringify({ event: 'pii_cleanup_failed', kind: errorKind(pii.reason) }));
		if (stock.status === 'rejected') console.error(JSON.stringify({ event: 'stock_cleanup_failed', kind: errorKind(stock.reason) }));
		else if (stock.value > 0) console.log(JSON.stringify({ event: 'stock_released', count: stock.value }));
		if (payments.status === 'rejected') console.error(JSON.stringify({ event: 'payment_settle_cleanup_failed', kind: errorKind(payments.reason) }));
		else if (payments.value.checked > 0) console.log(JSON.stringify({ event: 'payment_settle_summary', ...payments.value }));
		if (pii.status === 'rejected') throw pii.reason;
		if (stock.status === 'rejected') throw stock.reason;
		if (payments.status === 'rejected') throw payments.reason;
	},
} satisfies ExportedHandler<Env>;
