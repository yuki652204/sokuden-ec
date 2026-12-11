import { test, expect, type Locator, type Page } from '@playwright/test';

/** フォーカスのある要素の名前（aria-label、label、文字の順） */
const focusedName = (page: Page) =>
	page.evaluate(() => {
		const el = document.activeElement as HTMLElement;
		const label = (el as HTMLInputElement).labels?.[0]?.textContent;
		return (el.getAttribute('aria-label') || label || el.textContent || '').trim().replace(/\s+/g, ' ');
	});

/** Tab を押していき、フォーカスが移った要素を順に返す（ページの最後で止める） */
const tabThrough = async (page: Page, max = 80) => {
	const visited: { name: string; outline: string; inView: boolean; tag: string }[] = [];
	await page.evaluate(() => ((window as unknown as { __seen: Set<Element> }).__seen = new Set()));
	for (let i = 0; i < max; i++) {
		await page.keyboard.press('Tab');
		const info = await page.evaluate(() => {
			const el = document.activeElement as HTMLElement | null;
			if (!el || el === document.body) return null;
			// 一度通った要素に戻ったら終わり（同じ商品のカードがセールとランキングの両方にあるため、要素そのもので比べる）
			const seen = (window as unknown as { __seen: Set<Element> }).__seen;
			if (seen.has(el)) return null;
			seen.add(el);
			// 商品カードのリンクは、フォーカス枠をカードに出す
			const ring = el.closest('.product-card') ?? el;
			const style = getComputedStyle(ring);
			el.scrollIntoView({ block: 'nearest' });
			const r = ring.getBoundingClientRect();
			const label = (el as HTMLInputElement).labels?.[0]?.textContent;
			const name = (el.getAttribute('aria-label') || label || el.textContent || '').trim().replace(/\s+/g, ' ');
			return {
				name,
				tag: el.tagName.toLowerCase(),
				outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
				inView: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.left < innerWidth,
			};
		});
		if (!info) break;
		visited.push(info);
	}
	return visited;
};

/** 要素の中心の位置をマウスで押す（上に重なった要素が受けるかどうかも含めて確かめる） */
const clickCenter = async (locator: Locator) => {
	await locator.scrollIntoViewIfNeeded();
	const box = (await locator.boundingBox())!;
	await locator.page().mouse.click(box.x + box.width / 2, box.y + box.height / 2);
};

// トップの商品カード（セール 9 件 → ランキング 3 件）
const SALE_MODELS = ['SD466', 'SD500', 'SD261', 'SD241', '346SD', 'SG2530', 'SD200', '446SD', 'SD0516'];
const RANKING_MODELS = ['SD261', '550SD', 'SG2540'];
const FOOTER = ['LINE', 'X', 'Instagram', '利用規約', 'プライバシーポリシー', '運営会社', 'お問い合わせ'];
// カートが空のとき（件数の丸なし、名前は「カート」）
const HEADER_SP = ['本文へスキップ', '速伝promotion', 'カート', 'メニュー'];
const HEADER_PC = ['本文へスキップ', '速伝promotion', 'ホーム', 'カテゴリ', 'ランキング', 'カート', 'ログイン'];

test.describe('キーボード操作', () => {
	test('最初の Tab で「本文へスキップ」が見え、Enter で本文へ移る', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 900 });
		await page.goto('/');
		const skip = page.getByRole('link', { name: '本文へスキップ' });
		await expect(skip).not.toBeInViewport();
		await page.keyboard.press('Tab');
		await expect(skip).toBeFocused();
		await expect(skip).toBeInViewport();
		await page.keyboard.press('Enter');
		await expect(page.locator('main')).toBeFocused();
		// 次の Tab は本文の最初のリンク（ヒーローのボタン）
		await page.keyboard.press('Tab');
		await expect(page.getByRole('link', { name: '詳細はこちら' })).toBeFocused();
	});

	for (const width of [375, 1440]) {
		test(`Tab の順番が見た目と合い、フォーカス枠が常に見える（${width}px）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto('/');
			const visited = await tabThrough(page);
			const names = visited.map((v) => v.name);
			const expected = [...(width < 1024 ? HEADER_SP : HEADER_PC), '詳細はこちら', ...SALE_MODELS, ...RANKING_MODELS, ...FOOTER];
			expect(names).toEqual(expected);
			for (const v of visited) {
				expect(v.outline, `${v.name} のフォーカス枠`).toMatch(/^solid 2px /);
				expect(v.inView, `${v.name} が画面に見える`).toBe(true);
			}
			// Shift+Tab で逆の順に戻る（最後の Tab でフォーカスはページの外へ出ているため、最初の Shift+Tab で最後の項目に戻る）
			const back: string[] = [];
			for (let i = 0; i < expected.length; i++) {
				await page.keyboard.press('Shift+Tab');
				back.push(await focusedName(page));
			}
			expect(back).toEqual([...expected].reverse());
		});
	}

	test('ハンバーガーメニュー：Enter で開いて項目へ移り、Esc で閉じてボタンに戻る', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 900 });
		await page.goto('/');
		const button = page.getByRole('button', { name: 'メニュー' });
		const menu = page.locator('#site-header-menu');
		await expect(button).toHaveAttribute('aria-expanded', 'false');
		await expect(button).toHaveAttribute('aria-controls', 'site-header-menu');
		await expect(menu).toBeHidden();

		// 閉じている間は三本線、開いている間は×の形（上と下の線が ±45° に傾き、中の線が消える）
		const lineShape = () =>
			page.locator('.site-header__menu-line').evaluateAll((lines) =>
				lines.map((l) => {
					const s = getComputedStyle(l);
					const m = new DOMMatrix(s.transform);
					return `${Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI)}deg/${s.opacity}`;
				}),
			);
		await expect.poll(lineShape).toEqual(['0deg/1', '0deg/1', '0deg/1']);

		await button.focus();
		await page.keyboard.press('Enter');
		await expect(button).toHaveAttribute('aria-expanded', 'true');
		await expect(menu).toBeVisible();
		await expect(menu.getByRole('link', { name: 'ホーム' })).toBeFocused();
		await expect.poll(lineShape).toEqual(['45deg/1', '0deg/0', '-45deg/1']);

		// メニューの中を Tab で進める
		await page.keyboard.press('Tab');
		await expect(menu.getByRole('link', { name: 'カテゴリ' })).toBeFocused();

		await page.keyboard.press('Escape');
		await expect(button).toHaveAttribute('aria-expanded', 'false');
		await expect(menu).toBeHidden();
		await expect(button).toBeFocused();
		await expect.poll(lineShape).toEqual(['0deg/1', '0deg/1', '0deg/1']);

		// Space でも開閉できる
		await page.keyboard.press('Space');
		await expect(menu).toBeVisible();
		await expect(menu.getByRole('link', { name: 'ホーム' })).toBeFocused();
		await page.keyboard.press('Shift+Tab');
		await expect(button).toBeFocused();
		await page.keyboard.press('Space');
		await expect(menu).toBeHidden();
		await expect(button).toBeFocused();
	});

	test('メニューの最後の項目から Tab で出ると閉じる', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 900 });
		await page.goto('/');
		await page.getByRole('button', { name: 'メニュー' }).click();
		const menu = page.locator('#site-header-menu');
		await menu.getByRole('link', { name: 'ログイン' }).focus();
		await page.keyboard.press('Tab');
		await expect(menu).toBeHidden();
		await expect(page.getByRole('link', { name: '詳細はこちら' })).toBeFocused();
	});

	test('「ランキング」をメニューから Enter で選ぶと、ランキングへ移り、メニューが閉じる', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 900 });
		await page.goto('/');
		await page.getByRole('button', { name: 'メニュー' }).click();
		await page.locator('#site-header-menu').getByRole('link', { name: 'ランキング' }).focus();
		await page.keyboard.press('Enter');
		await expect(page).toHaveURL(/#ranking$/);
		await expect(page.locator('#site-header-menu')).toBeHidden();
		await expect(page.getByRole('heading', { name: 'ランキング' })).toBeInViewport();
	});
});

test.describe('商品詳細', () => {
	for (const width of [375, 1440]) {
		test(`Tab の順番が見た目と合い、フォーカス枠が常に見える（${width}px）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto('/products/01/');
			const visited = await tabThrough(page);
			const expected = [...(width < 1024 ? HEADER_SP : HEADER_PC), 'ホーム', '数量', 'カートに入れる', 'お気に入りに追加', ...RANKING_MODELS, ...FOOTER];
			expect(visited.map((v) => v.name)).toEqual(expected);
			for (const v of visited) {
				expect(v.outline, `${v.name} のフォーカス枠`).toMatch(/^solid 2px /);
				expect(v.inView, `${v.name} が画面に見える`).toBe(true);
			}
		});
	}

	test('パンくず：ホームはリンク、チェーンソーはリンクではなく、商品は今のページ', async ({ page }) => {
		await page.goto('/products/01/');
		const nav = page.getByRole('navigation', { name: 'パンくずリスト' });
		await expect(nav).toHaveText(/ホーム\s*>\s*チェーンソー\s*>\s*SD466/);
		await expect(nav.getByRole('link')).toHaveCount(1);
		await expect(nav.getByRole('link', { name: 'ホーム' })).toHaveAttribute('href', '/');
		await expect(nav.locator('[aria-current="page"]')).toHaveText('SD466');
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('チェーンソー SD466');
		await expect(page).toHaveTitle(/^チェーンソー SD466 \|/);
	});

	test('仕様が dl で、決めた順に並ぶ', async ({ page }) => {
		await page.goto('/products/06/');
		const rows = await page.locator('.product-detail__specs > div').evaluateAll((divs) =>
			divs.map((d) => `${d.querySelector('dt')!.textContent}:${d.querySelector('dd')!.textContent}`),
		);
		expect(rows).toEqual(['型式:SG2530', '重量:3.8kg', '出力:1.6kW', 'ガイドバー長さ:35cm', 'チェーンピッチ:1/4インチ', 'ハンドルヒーター:無し']);
	});

	test('数量：初期値 1。範囲外は文字のエラーで伝え、直すと消える', async ({ page }) => {
		await page.goto('/products/01/');
		const input = page.getByLabel('数量');
		const error = page.locator('#quantity-error');
		const status = page.locator('[role="status"]');
		await expect(input).toHaveValue('1');
		await expect(input).toHaveAttribute('aria-describedby', 'quantity-error');
		await expect(error).toBeHidden();

		for (const value of ['0', '11', '2.5', '']) {
			await input.fill(value);
			await input.press('Enter');
			await expect(error, `「${value}」`).toHaveText('数量は 1〜10 の整数で入力してください');
			await expect(input).toHaveAttribute('aria-invalid', 'true');
			await expect(input).toBeFocused();
			await expect(status).toHaveText('');
		}
		// 直すと、打った時点でエラーが消える
		await input.fill('10');
		await expect(error).toBeHidden();
		await expect(input).not.toHaveAttribute('aria-invalid', 'true');
		// フォーカスを外したときにも確かめる
		await input.fill('12');
		await page.keyboard.press('Tab');
		await expect(error).toBeVisible();
	});

	test('カートに入れる：「カートに入れました」と「カートを見る」。お気に入り：「準備中です」（role="status" で読み上げる）', async ({ page }) => {
		await page.goto('/products/01/');
		const status = page.locator('[role="status"]');
		const cartLink = page.getByRole('link', { name: 'カートを見る' });
		await expect(page.getByRole('status')).toHaveText(''); // 空でも読み上げの範囲として置いてある
		// 数量の欄で Enter（＝カートに入れる）
		await page.getByLabel('数量').fill('3');
		await page.getByLabel('数量').press('Enter');
		await expect(status).toHaveText('カートに入れました');
		await expect(status).toBeVisible();
		await expect(cartLink).toBeVisible();
		// 「カートを見る」へ Tab で進める
		await page.getByRole('button', { name: 'お気に入りに追加' }).focus();
		await page.keyboard.press('Tab');
		await expect(cartLink).toBeFocused();
		// キーボードでお気に入り
		await page.getByRole('button', { name: 'お気に入りに追加' }).focus();
		await page.keyboard.press('Enter');
		await expect(status).toHaveText('準備中です');
		await expect(cartLink).toBeHidden();
		// ページは移らない
		await expect(page).toHaveURL(/\/products\/01\/$/);
	});

	test('ない id を開くと 404 になる', async ({ page }) => {
		for (const path of ['/products/99/', '/products/12/', '/products/abc/', '/products/']) {
			const response = await page.goto(path);
			expect(response?.status(), path).toBe(404);
			await expect(page.getByRole('heading', { level: 1 })).toHaveText('ページが見つかりません');
		}
	});

	test('トップのカードは、カード全体のどこを押しても詳細ページへ移る', async ({ page }) => {
		for (const width of [375, 1440]) {
			await page.setViewportSize({ width, height: 900 });
			await page.goto('/');
			// セール欄の 2 枚目：画像の左上の角
			await page.locator('.sale-section .product-card').nth(1).click({ position: { x: 4, y: 4 } });
			await expect(page).toHaveURL(/\/products\/02\/$/);
			await page.goto('/');
			// ランキングの 1 位：順位の三角の上。リンクの範囲が三角に重なっているため、その位置をマウスで押す
			await clickCenter(page.locator('.ranking-section .product-card__rank').first());
			await expect(page).toHaveURL(/\/products\/03\/$/);
			await page.goto('/');
			// ランキングの 3 位：星の上
			await clickCenter(page.locator('.ranking-section .product-card__stars').nth(2));
			await expect(page).toHaveURL(/\/products\/11\/$/);
		}
	});

	test('商品カードは Tab で 1 回だけ止まり、名前は型番', async ({ page }) => {
		await page.goto('/');
		await expect(page.locator('.sale-section .product-card').first().getByRole('link')).toHaveCount(1);
		await expect(page.locator('.sale-section .product-card').first().getByRole('link')).toHaveAccessibleName('SD466');
	});
});

test.describe('拡大・狭い幅', () => {
	// 200% 拡大（1280px の画面 → 640px）と、400% 拡大に当たる 320px
	for (const { width, scale } of [{ width: 640, scale: 2 }, { width: 320, scale: 4 }]) {
		for (const path of ['/', '/styleguide/', '/products/01/', '/cart', '/checkout/shipping', '/checkout/review/', '/checkout/complete/', '/this-page-does-not-exist']) {
			test(`${path}：幅 ${width}px で横スクロールせず、文字がはみ出さない`, async ({ browser }) => {
				const context = await browser.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: scale });
				const page = await context.newPage();
				await page.goto(path);
				await page.evaluate(() => document.fonts.ready);
				const result = await page.evaluate(() => {
					const vw = document.documentElement.clientWidth;
					const outside = [...document.querySelectorAll('body *')]
						.filter((e) => !e.closest('.skip-link, [class*="sr-only"]'))
						.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5); })
						.map((e) => e.className || e.tagName);
					return { scrollWidth: document.documentElement.scrollWidth, vw, outside };
				});
				expect(result.scrollWidth).toBeLessThanOrEqual(result.vw);
				expect(result.outside).toEqual([]);
				await context.close();
			});
		}
	}
});

test.describe('動きを減らす', () => {
	test('prefers-reduced-motion: reduce のとき、アニメーションとトランジションが止まる', async ({ browser }) => {
		const context = await browser.newContext({ reducedMotion: 'reduce' });
		const page = await context.newPage();
		await page.goto('/');
		const durations = await page.evaluate(() =>
			[...document.querySelectorAll('*')].flatMap((e) => {
				const s = getComputedStyle(e);
				return [s.animationDuration, s.transitionDuration].flatMap((d) => d.split(',').map((x) => parseFloat(x) * (x.trim().endsWith('ms') ? 1 : 1000)));
			}),
		);
		expect(Math.max(...durations)).toBeLessThanOrEqual(0.01);
		await context.close();
	});
});
