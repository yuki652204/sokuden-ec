/**
 * 数量の入力欄（QuantityField.astro）の動き。1〜10 の整数でなければ、文字のエラーを出す。
 * - 入力を確定したとき（change）に確かめる
 * - 打っている間（input）は、正しい数になったらすぐ知らせる。エラーが出ている間は、打つたびに確かめ直す
 */
import { QUANTITY_MAX, QUANTITY_MIN, parseQuantity } from './cart';

export const QUANTITY_ERROR_MESSAGE = `数量は ${QUANTITY_MIN}〜${QUANTITY_MAX} の整数で入力してください`;

export type QuantityFieldControl = {
	input: HTMLInputElement;
	/** 確かめて、エラーを出す・消す。正しければ数、違えば null */
	validate(): number | null;
};

export const bindQuantityField = (root: HTMLElement, onValid?: (quantity: number) => void): QuantityFieldControl | null => {
	const input = root.querySelector<HTMLInputElement>('[data-quantity]');
	const error = root.querySelector<HTMLElement>('[data-quantity-error]');
	if (!input || !error) return null;

	const show = (quantity: number | null) => {
		error.textContent = quantity === null ? QUANTITY_ERROR_MESSAGE : '';
		if (quantity === null) input.setAttribute('aria-invalid', 'true');
		else input.removeAttribute('aria-invalid');
	};

	const validate = () => {
		const quantity = parseQuantity(input.value);
		show(quantity);
		return quantity;
	};

	input.addEventListener('change', () => {
		const quantity = validate();
		if (quantity !== null) onValid?.(quantity);
	});
	input.addEventListener('input', () => {
		const quantity = parseQuantity(input.value);
		if (quantity !== null) {
			show(quantity);
			onValid?.(quantity);
		} else if (input.getAttribute('aria-invalid') === 'true') {
			show(null);
		}
	});

	return { input, validate };
};
