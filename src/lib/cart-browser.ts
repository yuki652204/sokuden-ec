/**
 * ブラウザでカートを使うための入れ物（ヘッダー・商品詳細・カートのページで共通）。
 * 計算と保存の中身は ./cart.ts。ここは保存先（localStorage）を選び、変わったことを知らせるだけ。
 *
 * - localStorage が使えないときは、その画面の間だけ（メモリーで）動かす。persistent が false になる
 * - 別のタブで変えたとき（storage イベント）も読み直して知らせる
 * - 1 つのページの複数の <script> から使っても、同じ入れ物を使う（window に 1 つだけ置く）
 */
import rawProducts from '../data/products.json';
import {
	CART_STORAGE_KEY,
	addToCart,
	countItems,
	createCatalog,
	loadCart,
	priceCart,
	removeFromCart,
	saveCart,
	setQuantity,
	type AddResult,
	type CartLine,
	type CartStorage,
	type CartTotals,
	type Catalog,
} from './cart';

// 商品データは products.json（ビルド時に src/data/products.ts で検査済み）から、計算に使う id と価格だけを取る
export const catalog: Catalog = createCatalog(rawProducts.map(({ id, price_yen }) => ({ id, price_yen })));

export type CartStore = {
	/** localStorage に保存できるか（false のときは、この画面の間だけ） */
	readonly persistent: boolean;
	lines(): CartLine[];
	count(): number;
	totals(): CartTotals;
	add(id: string, quantity: number): AddResult;
	setQuantity(id: string, quantity: number): void;
	remove(id: string): void;
	/** 全部消す（支払いが確定したとき） */
	clear(): void;
	/** 変わったときに呼ぶ。最初に 1 回、今の状態で呼ぶ */
	subscribe(listener: () => void): void;
};

/** localStorage が読み書きできるか、実際に試してから返す */
const openStorage = (): CartStorage | null => {
	try {
		const storage = window.localStorage;
		const probe = `${CART_STORAGE_KEY}-probe`;
		storage.setItem(probe, probe);
		storage.removeItem(probe);
		return storage;
	} catch {
		return null;
	}
};

const createStore = (): CartStore => {
	let storage = openStorage();
	let lines = loadCart(storage, catalog);
	const listeners = new Set<() => void>();
	const notify = () => listeners.forEach((listener) => listener());

	const commit = (next: CartLine[]) => {
		lines = next;
		// 書けなくなったら（容量など）、その画面の間だけにする
		if (storage && !saveCart(storage, lines)) storage = null;
		notify();
	};

	// 別のタブで変わったとき
	window.addEventListener('storage', (event) => {
		if (!storage || (event.key !== CART_STORAGE_KEY && event.key !== null)) return;
		lines = loadCart(storage, catalog);
		notify();
	});

	return {
		get persistent() {
			return storage !== null;
		},
		lines: () => [...lines],
		count: () => countItems(lines),
		totals: () => priceCart(lines, catalog),
		add(id, quantity) {
			const result = addToCart(lines, id, quantity, catalog);
			if (result.added > 0) commit(result.lines);
			return result;
		},
		setQuantity(id, quantity) {
			commit(setQuantity(lines, id, quantity));
		},
		remove(id) {
			commit(removeFromCart(lines, id));
		},
		clear() {
			commit([]);
		},
		subscribe(listener) {
			listeners.add(listener);
			listener();
		},
	};
};

type CartWindow = Window & { __sokudenCart?: CartStore };

/** このページのカート（はじめて呼んだときに作る） */
export const getCartStore = (): CartStore => {
	const w = window as CartWindow;
	w.__sokudenCart ??= createStore();
	return w.__sokudenCart;
};
