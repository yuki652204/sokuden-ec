import { test, expect, type Page } from '@playwright/test';

/** Tab を押していき、フォーカスが移った要素を順に返す（ページの最後で止める） */
const tabThrough = async (page: Page, max = 60) => {
	const visited: { name: string; outline: string; inView: boolean; tag: string }[] = [];
	for (let i = 0; i < max; i++) {
		await page.keyboard.press('Tab');
		const info = await page.evaluate(() => {
			const el = document.activeElement as HTMLElement | null;
			if (!el || el === document.body) return null;
			const style = getComputedStyle(el);
			el.scrollIntoView({ block: 'nearest' });
			const r = el.getBoundingClientRect();
			const name = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ');
			return {
				name,
				tag: el.tagName.toLowerCase(),
				outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
				inView: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.left < innerWidth,
				key: el.outerHTML.slice(0, 120),
			};
		});
		if (!info) break;
		if (visited.some((v) => (v as unknown as { key: string }).key === info.key)) break;
		visited.push(info);
	}
	return visited;
};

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
			const expected =
				width < 1024
					? ['本文へスキップ', '速伝promotion', 'カート 1 件', 'メニュー', '詳細はこちら', 'LINE', 'X', 'Instagram', '利用規約', 'プライバシーポリシー', '運営会社', 'お問い合わせ']
					: ['本文へスキップ', '速伝promotion', 'ホーム', 'カテゴリ', 'ランキング', 'ログイン', '詳細はこちら', 'LINE', 'X', 'Instagram', '利用規約', 'プライバシーポリシー', '運営会社', 'お問い合わせ'];
			expect(names).toEqual(expected);
			for (const v of visited) {
				expect(v.outline, `${v.name} のフォーカス枠`).toMatch(/^solid 2px /);
				expect(v.inView, `${v.name} が画面に見える`).toBe(true);
			}
			// Shift+Tab で逆の順に戻る（最後の Tab でフォーカスはページの外へ出ているため、最初の Shift+Tab で最後の項目に戻る）
			const back: string[] = [];
			for (let i = 0; i < expected.length; i++) {
				await page.keyboard.press('Shift+Tab');
				back.push(await page.evaluate(() => ((document.activeElement as HTMLElement).getAttribute('aria-label') || document.activeElement!.textContent || '').trim()));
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

test.describe('拡大・狭い幅', () => {
	// 200% 拡大（1280px の画面 → 640px）と、400% 拡大に当たる 320px
	for (const { width, scale } of [{ width: 640, scale: 2 }, { width: 320, scale: 4 }]) {
		for (const path of ['/', '/styleguide/', '/this-page-does-not-exist']) {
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
