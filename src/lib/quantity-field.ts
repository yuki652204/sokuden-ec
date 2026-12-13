/**
 * 数量の入力欄（QuantityField.astro）の動き。1〜10 の整数でなければ、文字のエラーを出す。
 * - 入力を確定したとき（change）に確かめる
 * - 打っている間（input）は、正しい数になったらすぐ知らせる。エラーが出ている間は、打つたびに確かめ直す
 * - setMax で、在庫による上限を付けられる（画面の在庫は目安。決めるのはサーバー）
 */
import { QUANTITY_MAX, QUANTITY_MIN, parseQuantity } from './cart';

export const QUANTITY_ERROR_MESSAGE = `数量は ${QUANTITY_MIN}〜${QUANTITY_MAX} の整数で入力してください`;

/** 在庫より多い数を選んだとき（在庫 0 は売り切れ） */
export const stockErrorMessage = (max: number): string => (max <= 0 ? '売り切れです。削除してください' : `在庫が残り ${max} 点のため、${max} 点までにしてください`);

export type QuantityFieldControl = {
	input: HTMLInputElement;
	/** 確かめて、エラーを出す・消す。正しければ数、違えば null */
	validate(): number | null;
	/** 在庫による上限を付ける（1 商品の上限より小さいときだけ効く）。エラーが出ていれば確かめ直す */
	setMax(max: number): void;
};

export const bindQuantityField = (root: HTMLElement, onValid?: (quantity: number) => void): QuantityFieldControl | null => {
	const input = root.querySelector<HTMLInputElement>('[data-quantity]');
	const error = root.querySelector<HTMLElement>('[data-quantity-error]');
	if (!input || !error) return null;

	let max = QUANTITY_MAX;

	/** 数を読む。形が違えば format、在庫より多ければ stock */
	const check = (): { quantity: number } | { error: 'format' | 'stock' } => {
		const quantity = parseQuantity(input.value);
		if (quantity === null) return { error: 'format' };
		if (quantity > max) return { error: 'stock' };
		return { quantity };
	};

	const show = (result: ReturnType<typeof check>) => {
		error.textContent = 'error' in result ? (result.error === 'format' ? QUANTITY_ERROR_MESSAGE : stockErrorMessage(max)) : '';
		if ('error' in result) input.setAttribute('aria-invalid', 'true');
		else input.removeAttribute('aria-invalid');
	};

	const validate = () => {
		const result = check();
		show(result);
		return 'quantity' in result ? result.quantity : null;
	};

	const setMax = (value: number) => {
		max = Math.min(value, QUANTITY_MAX);
		input.max = String(Math.max(max, QUANTITY_MIN));
		if (input.getAttribute('aria-invalid') === 'true' || 'error' in check()) validate();
	};

	input.addEventListener('change', () => {
		const quantity = validate();
		if (quantity !== null) onValid?.(quantity);
	});
	input.addEventListener('input', () => {
		const result = check();
		if ('quantity' in result) {
			show(result);
			onValid?.(result.quantity);
		} else if (input.getAttribute('aria-invalid') === 'true') {
			show(result);
		}
	});

	return { input, validate, setMax };
};
