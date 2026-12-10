/**
 * トップのヒーローに出すキャンペーンの文言。
 * キャンペーンが変わったら、このファイルだけを書き換える。
 */
export interface Campaign {
	/** 1 行目（期間） */
	period: string;
	/** 2 行目。emphasis だけ大きく表示する */
	catch: {
		before: string;
		emphasis: string;
		after: string;
	};
	/** ボタン */
	cta: {
		label: string;
		href: string;
	};
}

export const campaign: Campaign = {
	period: '12月1日~12月25日まで',
	catch: {
		before: 'なんと',
		emphasis: '10%OFF',
		after: '！',
	},
	cta: {
		label: '詳細はこちら',
		href: '#sale',
	},
};
