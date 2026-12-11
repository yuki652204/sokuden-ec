import { ORDER_ID, mockGetOrder, sampleOrder } from './helpers/orders';
import { test, expect, type Page } from '@playwright/test';

/**
 * WCAG 2.1 1.4.12（文字の間隔）。
 * 行の高さ 1.5、段落の後ろ 2em、字間 0.12em、単語の間 0.16em を全体に当てても、
 * 文字が切れず、重ならず、操作できることを確かめる。
 */
const TEXT_SPACING_CSS = `
	*, *::before, *::after {
		line-height: 1.5 !important;
		letter-spacing: 0.12em !important;
		word-spacing: 0.16em !important;
	}
	p {
		margin-bottom: 2em !important;
	}
`;

const pages = [
	{ name: 'トップ', path: '/' },
	{ name: 'スタイルガイド', path: '/styleguide/' },
	{ name: '商品詳細', path: '/products/01/' },
	{ name: 'カート（空）', path: '/cart' },
	{ name: '配送先（カートが空）', path: '/checkout/shipping' },
	{ name: 'ご注文内容の確認（注文が見つからない）', path: '/checkout/review/' },
	{ name: 'お支払いの確認（仮）', path: '/checkout/complete/' },
	{ name: '404', path: '/this-page-does-not-exist' },
];
// 指定の 4 つに、カードが一番狭くなる 1024px（ランキングのラベルを出す最小の幅）を足す
const widths = [320, 375, 768, 1024, 1440];

type Report = { scroll: string[]; clipped: string[]; overlaps: string[]; blocked: string[] };

const inspect = (page: Page) =>
	page.evaluate((): Report => {
		const vw = document.documentElement.clientWidth;
		const r2 = (v: number) => Math.round(v * 10) / 10;
		const label = (el: Element) => {
			const cls = typeof el.className === 'string' && el.className ? `.${el.className.split(' ')[0]}` : el.tagName.toLowerCase();
			const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 16);
			return `${cls}「${text}」`;
		};
		const isShown = (el: Element) => {
			for (let e: Element | null = el; e; e = e.parentElement) {
				const s = getComputedStyle(e);
				if (s.display === 'none' || s.visibility === 'hidden' || (e as HTMLElement).hidden) return false;
			}
			return true;
		};
		// 画面に出さない部品（読み上げ専用・フォーカスしたときだけ出る「本文へスキップ」）は対象外
		// （clip-path: inset(50%) で 1px に切り抜いた、読み上げ専用の見出しなども）
		const clippedAway = (el: Element) => {
			for (let e: Element | null = el; e; e = e.parentElement) if (getComputedStyle(e).clipPath === 'inset(50%)') return true;
			return false;
		};
		const excluded = (el: Element) => Boolean(el.closest('[class*="sr-only"], .skip-link')) || clippedAway(el);

		// 文字（テキストノード）ごとの矩形
		const texts: { el: Element; rects: DOMRect[]; size: number }[] = [];
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			const el = n.parentElement;
			if (!el || !(n.textContent || '').trim() || excluded(el) || !isShown(el) || el.closest('script, style')) continue;
			const range = document.createRange();
			range.selectNodeContents(n);
			// 文字の箱は上下に余白を含むため、字の形に近づける（上下を 0.15em ずつ、右を字間の分だけ縮める）
			const style = getComputedStyle(el);
			const size = parseFloat(style.fontSize);
			const spacing = parseFloat(style.letterSpacing) || 0;
			const rects = [...range.getClientRects()]
				.filter((r) => r.width > 0.5 && r.height > 0.5)
				.map((r) => new DOMRect(r.left, r.top + size * 0.15, Math.max(0, r.width - spacing), Math.max(0, r.height - size * 0.3)));
			if (rects.length) texts.push({ el, rects, size });
		}

		// 1. 横スクロール
		const scroll = document.documentElement.scrollWidth > vw ? [`scrollWidth ${document.documentElement.scrollWidth} > ${vw}`] : [];

		// 2. 文字が切れる：overflow が visible 以外の祖先、clip-path の三角、画面の左右の外
		const clipped: string[] = [];
		for (const t of texts) {
			for (const r of t.rects) {
				if (r.right > vw + 0.5 || r.left < -0.5) clipped.push(`${label(t.el)} が画面の外（${r2(r.left)}〜${r2(r.right)}）`);
				for (let a = t.el.parentElement; a && a !== document.body; a = a.parentElement) {
					const s = getComputedStyle(a);
					const box = a.getBoundingClientRect();
					if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
						const tol = 0.5;
						if (r.left < box.left - tol || r.right > box.right + tol || r.top < box.top - tol || r.bottom > box.bottom + tol) {
							clipped.push(`${label(t.el)} が ${label(a)}（overflow: ${s.overflowX} ${s.overflowY}）の外`);
						}
					}
					// 左上の直角三角形（polygon(0 0, 100% 0, 0 100%)）。文字の右下（ベースラインの近く）が斜辺の内側か
					if (s.clipPath.startsWith('polygon(0px 0px, 100% 0px, 0px 100%)')) {
						// 縮めた箱の下端は、ベースラインのすぐ下
						const x = r.right - box.left;
						const y = r.bottom - box.top;
						if (x / box.width + y / box.height > 1) clipped.push(`${label(t.el)} が三角（${label(a)}）の外`);
					}
				}
			}
		}

		// 3. 重なる：違う要素の文字どうし、文字と（それを含まない）リンク・ボタン
		const overlaps: string[] = [];
		const inter = (a: DOMRect, b: DOMRect) => {
			const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
			const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
			return w > 1 && h > 1 ? w * h : 0;
		};
		for (let i = 0; i < texts.length; i++) {
			for (let j = i + 1; j < texts.length; j++) {
				const a = texts[i], b = texts[j];
				if (a.el === b.el) continue;
				for (const ra of a.rects) for (const rb of b.rects) {
					if (inter(ra, rb) > 2) overlaps.push(`${label(a.el)} と ${label(b.el)}`);
				}
			}
		}
		const controls = [...document.querySelectorAll('a[href], button, input, select, textarea')].filter((c) => isShown(c) && !excluded(c));
		for (const c of controls) {
			const cr = c.getBoundingClientRect();
			for (const t of texts) {
				if (c.contains(t.el) || t.el.contains(c)) continue;
				for (const r of t.rects) if (inter(cr, r) > 2) overlaps.push(`${label(t.el)} と ${label(c)}（押せる部品）`);
			}
		}

		// 4. 操作できる：押せる部品の中心が、ほかの要素に覆われていない
		const blocked: string[] = [];
		for (const c of controls) {
			c.scrollIntoView({ block: 'center', inline: 'center' });
			const r = c.getBoundingClientRect();
			if (r.width === 0 || r.height === 0) continue;
			const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
			const ok = hit && (hit === c || c.contains(hit) || (c instanceof HTMLInputElement && c.labels && [...c.labels].some((l) => l.contains(hit))));
			if (!ok) blocked.push(`${label(c)} の中心が ${hit ? label(hit) : '（なし）'} に覆われている`);
		}
		window.scrollTo(0, 0);

		const uniq = (xs: string[]) => [...new Set(xs)];
		return { scroll, clipped: uniq(clipped), overlaps: uniq(overlaps), blocked: uniq(blocked) };
	});

// 商品の行の検査に使うカート。SG2530 は商品名がいちばん長い（SG2540 と同じ幅）。10 個で ¥29,800
const CART_ITEMS = '[{"id":"01","quantity":3},{"id":"06","quantity":1},{"id":"10","quantity":2}]';
const CART_LONGEST = '[{"id":"06","quantity":10}]';
const CART_LONGEST_WITH_OTHERS = '[{"id":"06","quantity":10},{"id":"01","quantity":10},{"id":"09","quantity":10}]';

const seedCart = async (page: Page, value: string) => {
	await page.goto('/cart');
	await page.evaluate((v) => localStorage.setItem('sokuden-cart', v), value);
	await page.reload();
	await expect(page.locator('.cart-item').first()).toBeVisible();
	await page.evaluate(() => document.fonts.ready);
};

const applySpacing = async (page: Page) => {
	await page.addStyleTag({ content: TEXT_SPACING_CSS });
	await page.evaluate(() => document.fonts.ready);
};

for (const { name, path } of pages) {
	for (const width of widths) {
		test(`1.4.12 文字の間隔：${name}（${width}px）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(path);
			await applySpacing(page);
			const report = await inspect(page);
			expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
		});
	}
}

// 商品詳細：数量のエラーと「準備中です」を出した状態
for (const width of [320, 375, 768, 1024, 1440]) {
	test(`1.4.12 文字の間隔：商品詳細（${width}px、数量のエラーと「準備中です」を出した状態）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/products/01/');
		await applySpacing(page);
		// 数量のエラーを出したまま、お気に入りで「準備中です」を出す
		await page.getByLabel('数量').fill('0');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.locator('#quantity-error')).toBeVisible();
		await page.getByRole('button', { name: 'お気に入りに追加' }).click();
		await expect(page.getByRole('status')).toHaveText('準備中です');
		const report = await inspect(page);
		expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
	});
}

// カート：商品あり、数量のエラーと「準備中です」・削除の文を出した状態（件数の丸も出る）
for (const width of [320, 375, 768, 1024, 1440]) {
	test(`1.4.12 文字の間隔：カート（${width}px、商品あり）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/cart');
		await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":10},{"id":"06","quantity":1},{"id":"10","quantity":2}]'));
		await page.reload();
		await applySpacing(page);
		await expect(page.locator('.cart-item')).toHaveCount(3);
		const report = await inspect(page);
		expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
	});

	test(`1.4.12 文字の間隔：カート（${width}px、エラーと結果の文を出した状態）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/cart');
		await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":10},{"id":"06","quantity":1},{"id":"10","quantity":2}]'));
		await page.reload();
		await applySpacing(page);
		await page.getByRole('button', { name: 'SG2530 を削除' }).click();
		await expect(page.locator('.cart__status')).toHaveText('SG2530 を削除しました');
		await page.getByLabel('550SD の数量').fill('0');
		await page.getByLabel('550SD の数量').press('Tab');
		await expect(page.locator('#cart-quantity-10-error')).toBeVisible();
		const report = await inspect(page);
		expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
	});
}

// SP のメニューを開いた状態（メニューは 1023px まで）
for (const width of [320, 375, 768]) {
	test(`1.4.12 文字の間隔：トップ（${width}px、メニューを開いた状態）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/');
		await applySpacing(page);
		await page.getByRole('button', { name: 'メニュー' }).click();
		const menu = page.locator('#site-header-menu');
		await expect(menu).toBeVisible();
		// メニューの項目どうし・ヘッダーとの重なりと、項目が押せるかを確かめる（本文はメニューの下に隠れるため対象外）
		const report = await page.evaluate(() => {
			const menu = document.querySelector('#site-header-menu')!;
			const header = document.querySelector('.site-header')!;
			const links = [...menu.querySelectorAll('a')];
			const issues: string[] = [];
			const rects = links.map((a) => a.getBoundingClientRect());
			rects.forEach((r, i) => {
				const text = links[i].textContent!.trim();
				const range = document.createRange();
				range.selectNodeContents(links[i]);
				const tr = range.getBoundingClientRect();
				if (tr.top < r.top - 0.5 || tr.bottom > r.bottom + 0.5) issues.push(`「${text}」の文字が項目の外`);
				if (tr.right > document.documentElement.clientWidth) issues.push(`「${text}」が画面の外`);
				if (i > 0 && r.top < rects[i - 1].bottom - 0.5) issues.push(`「${text}」が前の項目と重なる`);
				const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
				if (!hit || !links[i].contains(hit)) issues.push(`「${text}」の中心が覆われている`);
			});
			const inner = header.querySelector('.site-header__inner')!.getBoundingClientRect();
			if (menu.getBoundingClientRect().top < inner.bottom - 0.5) issues.push('メニューがヘッダーの部品に重なる');
			return issues;
		});
		expect(report).toEqual([]);
		// Tab でメニューの項目へ進める（操作できる）
		await expect(menu.getByRole('link', { name: 'ホーム' })).toBeFocused();
		await page.keyboard.press('Tab');
		await expect(menu.getByRole('link', { name: 'カテゴリ' })).toBeFocused();
	});
}

// ふだんの状態（文字の間隔を広げない）でも、文字どうし・文字と押せる部品が重ならないこと。
// 文字の間隔を広げると行が高くなり、ふだんの行の高さ（1）でだけ起きる重なりを見逃すため
const allPages = [
	{ name: 'トップ', path: '/' },
	{ name: 'スタイルガイド', path: '/styleguide/' },
	...Array.from({ length: 11 }, (_, i) => {
		const id = String(i + 1).padStart(2, '0');
		return { name: `商品詳細 ${id}`, path: `/products/${id}/` };
	}),
	{ name: 'カート（空）', path: '/cart' },
	{ name: '配送先（カートが空）', path: '/checkout/shipping' },
	{ name: 'ご注文内容の確認（注文が見つからない）', path: '/checkout/review/' },
	{ name: 'お支払いの確認（仮）', path: '/checkout/complete/' },
	{ name: '404', path: '/this-page-does-not-exist' },
];
test.describe('ふだんの状態の重なり', () => {
	for (const width of widths) {
		for (const { name, path } of allPages) {
			test(`重なりなし：${name}（${width}px）`, async ({ page }) => {
				await page.setViewportSize({ width, height: 900 });
				await page.goto(path);
				await page.evaluate(() => document.fonts.ready);
				const report = await inspect(page);
				expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
			});
		}
		for (const [label, value] of [
			['商品あり', CART_ITEMS],
			['SG2530 を 10 個', CART_LONGEST],
			['SG2530 を 10 個とほかの商品、件数 30', CART_LONGEST_WITH_OTHERS],
		]) {
			test(`重なりなし：カート（${width}px、${label}）`, async ({ page }) => {
				await page.setViewportSize({ width, height: 900 });
				await seedCart(page, value);
				const report = await inspect(page);
				expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
			});
			test(`重なりなし：配送先（${width}px、${label}）`, async ({ page }) => {
				await page.setViewportSize({ width, height: 900 });
				await seedCart(page, value);
				await page.goto('/checkout/shipping');
				await expect(page.locator('.order-item').first()).toBeVisible();
				await page.evaluate(() => document.fonts.ready);
				const report = await inspect(page);
				expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
			});
		}
	}
});

// 文字の間隔を広げた状態でも、SG2530 を 10 個
for (const width of widths) {
	test(`1.4.12 文字の間隔：カート（${width}px、SG2530 を 10 個）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await seedCart(page, CART_LONGEST);
		await applySpacing(page);
		const report = await inspect(page);
		expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
	});
}

// ご注文内容の確認：注文あり（いちばん長い商品名・長い住所）。文字の間隔を広げた状態と、ふだんの状態
for (const width of widths) {
	for (const spaced of [true, false]) {
		test(`${spaced ? '1.4.12 文字の間隔' : '重なりなし'}：ご注文内容の確認（${width}px、注文あり）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			const order = sampleOrder({
				items: [
					{ lineNo: 1, productId: '10', productName: 'チェーンソー SG2530', unitPrice: 2980, quantity: 99, lineAmount: 295020 },
					{ lineNo: 2, productId: '01', productName: 'チェーンソー SD466', unitPrice: 2980, quantity: 1, lineAmount: 2980 },
				],
				amounts: { subtotal: 298000, shipping: 0, total: 298000, tax: 27090 },
				shipping: { name: 'あ'.repeat(40), postalCode: '100-0001', prefecture: '神奈川県', city: 'い'.repeat(40), address: 'う'.repeat(100), tel: '09012345678' },
			});
			await mockGetOrder(page, { status: 200, body: order });
			await page.goto(`/checkout/review/?id=${ORDER_ID}`);
			await expect(page.locator('[data-review-content]')).toBeVisible();
			if (spaced) await applySpacing(page);
			else await page.evaluate(() => document.fonts.ready);
			const report = await inspect(page);
			expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
		});
	}
}

// 配送先：商品あり、すべての欄のエラーを出した状態（文字の間隔を広げた状態と、ふだんの状態）
for (const width of widths) {
	for (const spaced of [true, false]) {
		test(`${spaced ? '1.4.12 文字の間隔' : '重なりなし'}：配送先（${width}px、商品あり・すべての欄のエラー）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await seedCart(page, CART_LONGEST_WITH_OTHERS);
			await page.goto('/checkout/shipping');
			await expect(page.locator('.order-item')).toHaveCount(3);
			if (spaced) await applySpacing(page);
			else await page.evaluate(() => document.fonts.ready);
			await page.getByRole('button', { name: 'お支払いへ進む' }).click();
			await expect(page.locator('#shipping-tel-error')).toBeVisible();
			const report = await inspect(page);
			expect(report, JSON.stringify(report, null, 1)).toEqual({ scroll: [], clipped: [], overlaps: [], blocked: [] });
		});
	}
}
