/**
 * Stripe の SDK の使い方（支払いの開始・webhook で共通）。版は stripe パッケージ 23.3.0 と、その API の版に固定する。
 */
import Stripe from 'stripe';

/** Stripe の API の版（stripe パッケージ 23.3.0 の版。パッケージを上げるときに一緒に見直す） */
export const STRIPE_API_VERSION = '2026-11-18.endive';

/** Workers では fetch で Stripe につなぐ。fetch は呼ぶたびに探す（テストで差し替えられるように） */
export const createStripe = (secretKey: string): Stripe =>
	new Stripe(secretKey, {
		apiVersion: STRIPE_API_VERSION,
		httpClient: Stripe.createFetchHttpClient((input, init) => fetch(input, init)),
	});
