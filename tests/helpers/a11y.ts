/**
 * アクセシビリティの検査で、ページをまたいで使う関数。
 * 値は決め打ちにせず、ブラウザで実際に表示された値（getComputedStyle・boundingBox）を測る。
 */
import { expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** WCAG 2.1 の A と AA */
export const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/** WCAG 2.2 から個別に有効にするルール（2.2 の検査を全部は入れない） */
export const EXTRA_AXE_RULES = ['target-size']; // 2.5.8 押せる範囲 最低 24px（または間隔）

/**
 * WCAG 2.1 AA に、target-size だけを足した axe。
 * withTags と options は同じ設定を上書きし合うため、runOnly（タグ）と rules（足すルール）を options 1 つで渡す。
 * runAxe が、足したルールが本当に動いたかを確かめる
 */
export const axe = (page: Page) =>
	new AxeBuilder({ page }).options({
		runOnly: { type: 'tag', values: WCAG_TAGS },
		rules: Object.fromEntries(EXTRA_AXE_RULES.map((id) => [id, { enabled: true }])),
	});

/**
 * axe を動かし、違反の一覧を返す。足したルールが本当に動いたか（結果のどこかに出たか）も確かめる
 */
export const runAxe = async (page: Page) => {
	const results = await axe(page).analyze();
	const ran = new Set([...results.violations, ...results.passes, ...results.incomplete, ...results.inapplicable].map((r) => r.id));
	for (const id of EXTRA_AXE_RULES) expect(ran.has(id), `axe のルール ${id} が動いていない`).toBe(true);
	return results.violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.length} 件 — ${v.nodes.map((n) => n.target.join(' ')).join(' / ')}`);
};

/**
 * ページの中の、プレースホルダーのある入力欄すべてについて、
 * ::placeholder の色と入力欄の背景色（透明なら親の背景を重ねる）のコントラスト比が min 以上か
 */
export const expectPlaceholderContrast = async (page: Page, min = 4.5) => {
	const measured = await page.evaluate(() => {
		type Rgba = [number, number, number, number];
		const parse = (value: string): Rgba => {
			const m = value.match(/^rgba?\(([^)]+)\)$/);
			if (!m) throw new Error(`色を読めません: ${value}`);
			const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
			return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
		};
		// 上の色を下の色に重ねる（透明度があるとき）
		const over = (top: Rgba, bottom: Rgba): Rgba => {
			const a = top[3] + bottom[3] * (1 - top[3]);
			if (a === 0) return [0, 0, 0, 0];
			const c = (i: number) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
			return [c(0), c(1), c(2), a];
		};
		// WCAG の相対輝度とコントラスト比
		const luminance = ([r, g, b]: Rgba) => {
			const ch = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
			return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
		};
		const ratio = (x: Rgba, y: Rgba) => {
			const [hi, lo] = [luminance(x), luminance(y)].sort((m, n) => n - m);
			return (hi + 0.05) / (lo + 0.05);
		};
		// 自分から上へ、背景色を重ねていく。最後は白（ページの下地）
		const background = (el: Element): Rgba => {
			const layers: Rgba[] = [];
			for (let node: Element | null = el; node; node = node.parentElement) {
				const c = parse(getComputedStyle(node).backgroundColor);
				layers.push(c);
				if (c[3] === 1) break;
			}
			return layers.reduceRight<Rgba>((under, top) => over(top, under), [255, 255, 255, 1]);
		};
		const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input[placeholder], textarea[placeholder]')].filter(
			(el) => el.placeholder.trim() !== '' && el.getClientRects().length > 0,
		);
		return fields.map((el) => {
			const color = getComputedStyle(el, '::placeholder').color;
			const bg = background(el);
			const fg = over(parse(color), bg);
			return { name: el.labels?.[0]?.textContent?.trim() || el.name || el.id, color, background: `rgb(${bg.slice(0, 3).map(Math.round).join(', ')})`, ratio: ratio(fg, bg) };
		});
	});
	expect(measured.length, 'プレースホルダーのある入力欄が見つからない').toBeGreaterThan(0);
	const failed = measured.filter((m) => m.ratio < min).map((m) => `${m.name}: ${m.color} / ${m.background} = ${m.ratio.toFixed(2)}:1`);
	expect(failed, `プレースホルダーのコントラスト比が ${min}:1 未満\n${failed.join('\n')}`).toEqual([]);
	return measured;
};

/** locator に当たる要素すべての、表示された幅と高さが min 以上か */
export const expectTargetSize = async (locator: Locator, min = 44) => {
	const count = await locator.count();
	expect(count, '対象の要素が見つからない').toBeGreaterThan(0);
	const failed: string[] = [];
	for (let i = 0; i < count; i++) {
		const el = locator.nth(i);
		const box = await el.boundingBox();
		const name = (await el.textContent())?.trim() || `${i + 1} 番目`;
		if (!box) failed.push(`${name}: 表示されていない`);
		else if (box.width < min || box.height < min) failed.push(`${name}: ${box.width.toFixed(1)}×${box.height.toFixed(1)}`);
	}
	expect(failed, `押せる範囲が ${min}×${min} 未満\n${failed.join('\n')}`).toEqual([]);
};

/** 文字と背景の色の比（WCAG 2.1）。背景は要素か、いちばん近い親の background-color */
export const contrastOf = (page: Page, selector: string) =>
	page.locator(selector).first().evaluate((el) => {
		const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
		const lum = (rgb: number[]) => {
			const [r, g, b] = rgb.map((v) => {
				const s = v / 255;
				return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		// 背景が透明なら、親をたどって最初の色を使う（なければ白）
		let bg = 'rgb(255, 255, 255)';
		for (let node: Element | null = el; node; node = node.parentElement) {
			const c = getComputedStyle(node).backgroundColor;
			if (c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c)) {
				bg = c;
				break;
			}
		}
		const [a, b] = [lum(parse(getComputedStyle(el).color)), lum(parse(bg))].sort((x, y) => y - x);
		return (a + 0.05) / (b + 0.05);
	});
