/**
 * 商品データ。中身は products.json に書き、ここで検査してから使う。
 * 項目の抜け・型の間違い・知らない項目・画像ファイルの抜けがあると、ビルドが失敗する。
 */
import { z } from 'astro/zod';
import type { ImageMetadata } from 'astro';
import rawProducts from './products.json';

// src/assets/products/ の画像（ファイル名 → 画像）
const imageModules = import.meta.glob<{ default: ImageMetadata }>('../assets/products/*.svg', { eager: true });
const images = new Map(
	Object.entries(imageModules).map(([path, mod]) => [path.split('/').pop() ?? path, mod.default]),
);

const productSchema = z
	.object({
		id: z.string().regex(/^\d{2}$/, 'id は 2 桁の数字の文字列'),
		model: z.string().min(1),
		/** 税込の価格（円、整数） */
		price_yen: z.number().int().nonnegative(),
		/** src/assets/products/ のファイル名 */
		image: z.string().refine((name) => images.has(name), {
			message: 'src/assets/products/ に画像がない',
		}),
		is_on_sale: z.boolean(),
		/** 重量（kg）。表示は小数 1 桁 */
		weight_kg: z.number().positive(),
		/** 出力（kW）。表示は小数 1 桁 */
		power_kw: z.number().positive(),
		/** ガイドバーの長さ（cm、整数） */
		bar_length_cm: z.number().int().positive(),
		/** チェーンピッチ（表示する文字のまま） */
		chain_pitch: z.enum(['1/4インチ', '0.325インチ', '3/8インチ']),
		/** ハンドルヒーターの有無 */
		has_heated_handle: z.boolean(),
	})
	.strict();

const result = z
	.array(productSchema)
	.refine((list) => new Set(list.map((p) => p.id)).size === list.length, { message: 'id が重複している' })
	.safeParse(rawProducts);

if (!result.success) {
	throw new Error(`src/data/products.json の内容が正しくありません:\n${z.prettifyError(result.error)}`);
}

export type Product = z.infer<typeof productSchema> & { imageSrc: ImageMetadata };

export const products: Product[] = result.data.map((p) => ({ ...p, imageSrc: images.get(p.image)! }));

export const saleProducts = products.filter((p) => p.is_on_sale);

/** 商品の分類（今はチェーンソーだけ。分類のページはまだない） */
export const PRODUCT_CATEGORY = 'チェーンソー';

/** 商品名。例：「チェーンソー SD466」 */
export const productName = (product: Product): string => `${PRODUCT_CATEGORY} ${product.model}`;

/** 商品詳細ページの URL。例：/products/01/ */
export const productPath = (product: Product): string => `/products/${product.id}/`;

/** 仕様の表示（型式・重量・出力・ガイドバー長さ・チェーンピッチ・ハンドルヒーターの順） */
export const productSpecs = (product: Product): { term: string; value: string }[] => [
	{ term: '型式', value: product.model },
	{ term: '重量', value: `${product.weight_kg.toFixed(1)}kg` },
	{ term: '出力', value: `${product.power_kw.toFixed(1)}kW` },
	{ term: 'ガイドバー長さ', value: `${product.bar_length_cm}cm` },
	{ term: 'チェーンピッチ', value: product.chain_pitch },
	{ term: 'ハンドルヒーター', value: product.has_heated_handle ? '有り' : '無し' },
];

/** 表示用の価格（桁区切り付き）。例：2980 → "¥2,980" */
export const formatPriceYen = (yen: number): string => `¥${new Intl.NumberFormat('ja-JP').format(yen)}`;
