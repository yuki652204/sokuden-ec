/**
 * ランキング。中身は rankings.json に書き、ここで検査してから使う。
 * 項目の抜け・型の間違い・知らない項目・ない商品の id・順位の重複があると、ビルドが失敗する。
 */
import { z } from 'astro/zod';
import rawRankings from './rankings.json';
import { products, type Product } from './products';

/** 星の数の上限（「5 段階中 4」の 5） */
export const RATING_MAX = 5;

const productIds = new Set(products.map((p) => p.id));

const rankingSchema = z
	.object({
		/** 順位。三角の色は 1〜3 位の 3 色だけ用意している */
		rank: z.number().int().min(1).max(3),
		/** PC で三角の右に出す言葉 */
		label: z.string().min(1),
		/** products.json の id */
		product_id: z.string().refine((id) => productIds.has(id), {
			message: 'products.json にない商品の id',
		}),
		/** 評価（星の数） */
		rating: z.number().int().min(1).max(RATING_MAX),
		/** 評価の件数 */
		review_count: z.number().int().nonnegative(),
	})
	.strict();

const result = z
	.array(rankingSchema)
	.refine((list) => new Set(list.map((r) => r.rank)).size === list.length, { message: '順位が重複している' })
	.safeParse(rawRankings);

if (!result.success) {
	throw new Error(`src/data/rankings.json の内容が正しくありません:\n${z.prettifyError(result.error)}`);
}

export type Ranking = z.infer<typeof rankingSchema> & { product: Product };

/** 順位の順に並べたランキング */
export const rankings: Ranking[] = result.data
	.map((r) => ({ ...r, product: products.find((p) => p.id === r.product_id)! }))
	.sort((a, b) => a.rank - b.rank);
