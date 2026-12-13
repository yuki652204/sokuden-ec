/**
 * ブラウザで在庫を読む（GET /api/inventory）。1 つのページで 1 回だけ読む。
 * 読めないとき（静的な配信だけのとき・API が答えないとき）は null で、何も出さない（決めるのはサーバー）
 */
import { parseInventory, stockLabel, stockLevel } from './inventory';

let loading: Promise<Map<string, number> | null> | null = null;

export const loadInventory = (): Promise<Map<string, number> | null> =>
	(loading ??= fetch('/api/inventory', { headers: { Accept: 'application/json' } })
		.then(async (response) => (response.ok && response.headers.get('Content-Type')?.includes('application/json') ? parseInventory(await response.json()) : null))
		.catch(() => null));

/** StockLabel（.stock-label）に在庫を入れる。文字は textContent で入れる */
export const applyStockLabel = (label: HTMLElement, stock: number | undefined): void => {
	const text = stock === undefined ? null : stockLabel(stock);
	label.classList.remove('stock-label--low', 'stock-label--sold-out');
	label.textContent = text ?? '';
	label.hidden = text === null;
	if (stock !== undefined && text !== null) label.classList.add(stockLevel(stock) === 'sold_out' ? 'stock-label--sold-out' : 'stock-label--low');
};
