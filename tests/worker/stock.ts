// 在庫を扱わない既存のテスト（Checkout・webhook）のために、在庫を多めにしておく。
// テストは同じ D1 を使い回すので、最初の在庫（5 個など）では途中で足りなくなる
import { env } from 'cloudflare:workers';

export const PLENTY = 100_000;

export const setPlentyOfStock = async (): Promise<void> => {
	await env.DB.prepare('UPDATE inventory SET stock = ?1').bind(PLENTY).run();
};
