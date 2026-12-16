// 2 段決済（PR #31）のテストで使う、偽物の Stripe（api.stripe.com への fetch を差し替える。本物の Stripe にはつながない）。
// セッションと PaymentIntent の状態を持ち、capture・cancel で状態を変える。
// Stripe と同じく、Idempotency-Key ごとに 1 回目の答えを覚えて返す（500 も覚える。429 は覚えない：Stripe は処理を始める前の失敗を保存しない）
import { vi } from 'vitest';

export type FakePaymentIntent = { id: string; status: string; amount: number; amount_capturable: number; amount_received: number; currency: string };
export type FakeSession = { id: string; status: 'open' | 'complete' | 'expired'; amount_total: number; currency: string; payment_intent: string | null; expires_at: number };
export type FakeCall = { method: string; path: string; body: URLSearchParams; idempotencyKey: string | null };

/** 次の capture・cancel をどう失敗させるか */
export type Failure = { status: 429 | 500; applied?: boolean } | null;

export const installFakeStripe = () => {
	const sessions = new Map<string, FakeSession>();
	const intents = new Map<string, FakePaymentIntent>();
	const saved = new Map<string, { status: number; body: unknown }>();
	const calls: FakeCall[] = [];
	/** 失敗させる間は、capture（cancel）をこの形で失敗させる。applied：Stripe では処理が終わったのに、答えだけが失敗した */
	const failing: { capture: Failure; cancel: Failure; expire: Failure } = { capture: null, cancel: null, expire: null };

	const original = globalThis.fetch;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname !== 'api.stripe.com') return original(input, init);
		const body = new URLSearchParams(request.method === 'GET' ? '' : await request.text());
		const key = request.headers.get('Idempotency-Key');
		calls.push({ method: request.method, path: url.pathname, body, idempotencyKey: key });
		const reply = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_fake' } });
		if (key && saved.has(key)) {
			const r = saved.get(key)!;
			return reply(r.status, r.body);
		}
		const answer = (status: number, b: unknown) => {
			if (key && status !== 429) saved.set(key, { status, body: b });
			return reply(status, b);
		};
		const error = (status: number, type: string, code?: string) => answer(status, { error: { type, code, message: 'fake' } });
		const path = url.pathname;

		if (path === '/v1/checkout/sessions' && request.method === 'POST') {
			const id = `cs_test_${crypto.randomUUID()}`;
			const s: FakeSession = { id, status: 'open', amount_total: 0, currency: 'jpy', payment_intent: null, expires_at: Number(body.get('expires_at')) };
			sessions.set(id, s);
			return answer(200, { id, object: 'checkout.session', status: 'open', url: `https://checkout.stripe.com/c/pay/${id}`, expires_at: s.expires_at });
		}
		// セッションを閉じる（open のときだけ。Stripe の API の説明と同じ）
		const expireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
		if (expireMatch && request.method === 'POST') {
			const s = sessions.get(expireMatch[1]);
			if (!s) return error(404, 'invalid_request_error', 'resource_missing');
			if (failing.expire) {
				if (failing.expire.applied) s.status = 'expired';
				return failing.expire.status === 429 ? error(429, 'rate_limit_error', 'rate_limit') : error(500, 'api_error');
			}
			if (s.status !== 'open') return error(400, 'invalid_request_error', 'checkout_session_not_open');
			s.status = 'expired';
			return answer(200, { id: s.id, object: 'checkout.session', status: 'expired', url: null, expires_at: s.expires_at });
		}
		const sessionMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path);
		if (sessionMatch && request.method === 'GET') {
			const s = sessions.get(sessionMatch[1]);
			if (!s) return error(404, 'invalid_request_error', 'resource_missing');
			const expand = url.searchParams.getAll('expand[]').includes('payment_intent') || url.searchParams.getAll('expand[0]').includes('payment_intent');
			const pi = s.payment_intent ? intents.get(s.payment_intent) : null;
			return reply(200, {
				id: s.id,
				object: 'checkout.session',
				status: s.status,
				url: s.status === 'open' ? `https://checkout.stripe.com/c/pay/${s.id}` : null,
				expires_at: s.expires_at,
				amount_total: s.amount_total,
				currency: s.currency,
				payment_intent: expand && pi ? { object: 'payment_intent', ...pi } : s.payment_intent,
			});
		}
		const piMatch = /^\/v1\/payment_intents\/([^/]+)(\/capture|\/cancel)?$/.exec(path);
		if (piMatch) {
			const pi = intents.get(piMatch[1]);
			if (!pi) return error(404, 'invalid_request_error', 'resource_missing');
			if (request.method === 'GET') return reply(200, { object: 'payment_intent', ...pi });
			const action = piMatch[2] === '/capture' ? 'capture' : 'cancel';
			const failure = failing[action];
			if (failure) {
				if (failure.applied) apply(pi, action);
				return failure.status === 429 ? error(429, 'rate_limit_error', 'rate_limit') : error(500, 'api_error');
			}
			if (pi.status !== 'requires_capture') return error(400, 'invalid_request_error', 'payment_intent_unexpected_state');
			apply(pi, action);
			return answer(200, { object: 'payment_intent', ...pi });
		}
		if (path === '/v1/refunds' && request.method === 'POST') {
			return answer(200, { id: `re_${crypto.randomUUID()}`, object: 'refund', amount: 0, currency: 'jpy', status: 'succeeded', payment_intent: body.get('payment_intent') });
		}
		return error(404, 'invalid_request_error', 'not_mocked');
	});

	const apply = (pi: FakePaymentIntent, action: 'capture' | 'cancel') => {
		if (action === 'capture') {
			pi.status = 'succeeded';
			pi.amount_received = pi.amount_capturable;
		} else {
			pi.status = 'canceled';
		}
		pi.amount_capturable = 0;
	};

	return {
		calls,
		failing,
		sessions,
		intents,
		/** Stripe が Idempotency-Key の答えを忘れる（24 時間たった） */
		forgetIdempotency: () => saved.clear(),
		/** お客さまがテストのカードで払った（manual capture：押さえただけ） */
		authorize: (sessionId: string, amount: number, options: { currency?: string; status?: string; capturable?: number } = {}) => {
			const s = sessions.get(sessionId) ?? { id: sessionId, status: 'open' as const, amount_total: amount, currency: 'jpy', payment_intent: null, expires_at: 0 };
			const id = `pi_${crypto.randomUUID().replaceAll('-', '')}`;
			const status = options.status ?? 'requires_capture';
			intents.set(id, {
				id,
				status,
				amount,
				amount_capturable: status === 'requires_capture' ? (options.capturable ?? amount) : 0,
				amount_received: status === 'succeeded' ? amount : 0,
				currency: options.currency ?? 'jpy',
			});
			sessions.set(sessionId, { ...s, status: 'complete', amount_total: amount, payment_intent: id });
			return id;
		},
		/** Stripe を呼んだ回数（読み直しも含む） */
		count: (method: string, pattern: RegExp) => calls.filter((c) => c.method === method && pattern.test(c.path)).length,
	};
};

export type FakeStripe = ReturnType<typeof installFakeStripe>;
