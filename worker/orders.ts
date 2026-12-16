/**
 * 注文の保存（POST /api/orders）と表示（GET /api/orders/:id）。
 * - Cookie の注文が支払い待ちなら、中身・配送先が同じときは使い回し、違うときは閉じてから作る（worker/order-reuse.ts。PR #32）
 * - SQL は prepare().bind() だけ（文字列をつなげない）
 * - ログに出すのは注文ID とエラーの種類だけ（氏名・住所・電話番号・本文は出さない）
 */
import rawProducts from '../src/data/products.json';
import { createOrderCatalog } from '../src/lib/order-catalog';
import { parseOrderRequest, type ParsedOrder } from '../src/lib/order-request';
import { ORDER_COOKIE_NAME, createOrderCookieValue, orderSetCookie, readCookie, verifyOrderCookieValue } from '../src/lib/order-cookie';
import { clientIp, isSameOrigin, json, notFound, readBodyLimited, sha256Hex } from './http';
import { decideOrderReuse } from './order-reuse';

/** 本文の上限（16KB） */
export const ORDER_BODY_MAX_BYTES = 16 * 1024;

const catalog = createOrderCatalog(rawProducts);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** 注文の DB への書き込み（3 つの表を 1 回の batch で） */
const insertOrder = (db: D1Database, id: string, order: ParsedOrder, idempotencyKey: string, requestHash: string, createdAt: number) => {
	const { amounts, lines, shipping } = order;
	return db.batch([
		db
			.prepare(
				'INSERT INTO orders (id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
			)
			.bind(id, 'pending_payment', amounts.subtotal, amounts.shipping, amounts.total, amounts.tax, idempotencyKey, requestHash, createdAt),
		...lines.map((line) =>
			db
				.prepare(
					'INSERT INTO order_items (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
				)
				.bind(id, line.lineNo, line.productId, line.productName, line.unitPrice, line.quantity, line.lineAmount),
		),
		db
			.prepare('INSERT INTO order_shipping (order_id, name, postal_code, prefecture, city, address_line, tel) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
			.bind(id, shipping.name, shipping.postalCode, shipping.prefecture, shipping.city, shipping.address, shipping.tel),
	]);
};

type ExistingOrder = { id: string; request_hash: string };

const findByIdempotencyKey = (db: D1Database, key: string) =>
	db.prepare('SELECT id, request_hash FROM orders WHERE idempotency_key = ?1').bind(key).first<ExistingOrder>();

/** 成功の返事（Cookie を付ける） */
const orderCreated = async (env: Env, orderId: string, status: 200 | 201): Promise<Response> => {
	const cookie = await createOrderCookieValue(env.ORDER_COOKIE_SECRET, orderId, nowSeconds());
	return json({ orderId }, status, { 'Set-Cookie': orderSetCookie(cookie) });
};

/** 同じ Idempotency-Key の注文があったとき：本文が同じなら前の注文、違えば 422 */
const replay = (env: Env, existing: ExistingOrder, requestHash: string): Promise<Response> | Response =>
	existing.request_hash === requestHash ? orderCreated(env, existing.id, 200) : json({ error: 'idempotency_key_reused' }, 422);

export const createOrder = async (request: Request, env: Env): Promise<Response> => {
	// 1. 同じサイトからだけ受け付ける
	if (!isSameOrigin(request)) return json({ error: 'forbidden' }, 403);

	// 2. 回数制限は CF-Connecting-IP で数える（X-Forwarded-For は見ない）。ないとき（ローカル）は "local"
	const { success } = await env.ORDER_LIMITER.limit({ key: clientIp(request) });
	if (!success) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });

	// 3. 本文は JSON だけ、16KB まで
	const mediaType = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
	if (mediaType !== 'application/json') return json({ error: 'unsupported_media_type' }, 415);
	const declared = Number(request.headers.get('Content-Length') ?? '0');
	if (declared > ORDER_BODY_MAX_BYTES) return json({ error: 'payload_too_large' }, 413);
	const bytes = await readBodyLimited(request, ORDER_BODY_MAX_BYTES);
	if (!bytes) return json({ error: 'payload_too_large' }, 413);

	// 4. Idempotency-Key（UUID）は必須
	const idempotencyKey = request.headers.get('Idempotency-Key') ?? '';
	if (!UUID.test(idempotencyKey)) return json({ error: 'validation', fields: { idempotencyKey: 'Idempotency-Key に UUID を付けてください' } }, 400);

	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return json({ error: 'invalid_json' }, 400);
	}

	// 5. 同じキーで送り直したとき
	const requestHash = await sha256Hex(bytes);
	const existing = await findByIdempotencyKey(env.DB, idempotencyKey);
	if (existing) return replay(env, existing, requestHash);

	// 6. 検査と金額の計算（金額のフィールドがあっても読まない）
	const parsed = parseOrderRequest(body, catalog);
	if (!parsed.ok) return json({ error: 'validation', fields: parsed.fields }, 400);

	// 7. Cookie の注文が支払い待ちなら、使い回すか、閉じてから作る（PR #32：古いタブで払われて二重に請求されないように）
	const cookieOrderId = await verifyOrderCookieValue(env.ORDER_COOKIE_SECRET, readCookie(request.headers.get('Cookie'), ORDER_COOKIE_NAME), nowSeconds());
	const reuse = await decideOrderReuse(env, cookieOrderId, parsed.order, nowSeconds());
	if (reuse.kind === 'respond') return reuse.response;
	if (reuse.kind === 'reuse') return orderCreated(env, reuse.orderId, 200);

	// 8. 保存（3 つの表を 1 回の batch で）
	const orderId = crypto.randomUUID();
	try {
		await insertOrder(env.DB, orderId, parsed.order, idempotencyKey, requestHash, nowSeconds());
	} catch (error) {
		// 同じキーがほぼ同時に 2 回届いたとき（UNIQUE で片方が失敗する）
		const raced = await findByIdempotencyKey(env.DB, idempotencyKey);
		if (raced) return replay(env, raced, requestHash);
		throw error;
	}
	console.log(JSON.stringify({ event: 'order_created', orderId }));
	return orderCreated(env, orderId, 201);
};

type OrderRow = {
	id: string;
	status: string;
	subtotal_amount: number;
	shipping_fee: number;
	total_amount: number;
	tax_amount: number;
	created_at: number;
	pii_deleted_at: number | null;
};
type ItemRow = { line_no: number; product_id: string; product_name: string; unit_price: number; quantity: number; line_amount: number };
type ShippingRow = { name: string; postal_code: string; prefecture: string; city: string; address_line: string; tel: string };

/** GET・HEAD /api/orders/:id。Cookie の注文ID と同じときだけ返す。それ以外はすべて同じ 404 */
export const getOrder = async (request: Request, env: Env, id: string): Promise<Response> => {
	const head = request.method === 'HEAD';
	const cookieOrderId = await verifyOrderCookieValue(env.ORDER_COOKIE_SECRET, readCookie(request.headers.get('Cookie'), ORDER_COOKIE_NAME), nowSeconds());
	if (!cookieOrderId || cookieOrderId !== id) return notFound(head);

	const [orderResult, itemsResult, shippingResult, canceledResult] = await env.DB.batch([
		env.DB.prepare('SELECT id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, created_at, pii_deleted_at FROM orders WHERE id = ?1').bind(id),
		env.DB.prepare('SELECT line_no, product_id, product_name, unit_price, quantity, line_amount FROM order_items WHERE order_id = ?1 ORDER BY line_no').bind(id),
		env.DB.prepare('SELECT name, postal_code, prefecture, city, address_line, tel FROM order_shipping WHERE order_id = ?1').bind(id),
		// 2 段決済で、在庫がなくなって支払いを取り消した注文か（完了ページの文に使う。記録 canceled:out_of_stock から出す）
		env.DB.prepare("SELECT 1 AS n FROM stripe_events WHERE order_id = ?1 AND result = 'canceled:out_of_stock' LIMIT 1").bind(id),
	]);
	const order = (orderResult.results as OrderRow[])[0];
	if (!order) return notFound(head);
	const shipping = order.pii_deleted_at === null ? ((shippingResult.results as ShippingRow[])[0] ?? null) : null;

	return json(
		{
			orderId: order.id,
			status: order.status,
			/** 支払いを取り消した理由（expired の注文で、在庫がなくなって取り消したときだけ 'out_of_stock'。ほかは null） */
			paymentCanceledReason: order.status === 'expired' && canceledResult.results.length > 0 ? 'out_of_stock' : null,
			createdAt: order.created_at,
			items: (itemsResult.results as ItemRow[]).map((item) => ({
				lineNo: item.line_no,
				productId: item.product_id,
				productName: item.product_name,
				unitPrice: item.unit_price,
				quantity: item.quantity,
				lineAmount: item.line_amount,
			})),
			amounts: { subtotal: order.subtotal_amount, shipping: order.shipping_fee, total: order.total_amount, tax: order.tax_amount },
			shipping: shipping && {
				name: shipping.name,
				postalCode: shipping.postal_code,
				prefecture: shipping.prefecture,
				city: shipping.city,
				address: shipping.address_line,
				tel: shipping.tel,
			},
		},
		200,
		{},
		head,
	);
};
