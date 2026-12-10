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

/** 表示用の価格（桁区切り付き）。例：2980 → "¥2,980" */
export const formatPriceYen = (yen: number): string => `¥${new Intl.NumberFormat('ja-JP').format(yen)}`;
