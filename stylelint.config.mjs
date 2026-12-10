/**
 * SCSS の決まりを検査する（npm run lint）。
 * - 色と数値は直書きせず、トークン（src/styles/tokens/）を使う
 * - クラス名は BEM（block__element--modifier）
 * トークンのファイルだけは、値を定義する場所なので色と数値の検査から外す。
 */

// 単位付きの数値（px・rem・em・ms など）。トークンの変数やその計算（$space-unit * 3）は対象外。
// % と単位のない数値（倍率など）は、構造の値（100%・50%・* 0.5）が多いため許す
const NUMBER_WITH_UNIT = '/(?<![\\w$#.-])-?(?:\\d+\\.?\\d*|\\.\\d+)(?:px|rem|em|ex|ch|vh|vw|vmin|vmax|svh|lvh|dvh|pt|cm|mm|in|ms|s|deg|turn)(?![\\w-])/';

/** @type {import('stylelint').Config} */
export default {
	customSyntax: 'postcss-scss',
	// BEM の検査。SCSS の入れ子（&__element）をつなげてから確かめる（本体の selector-class-pattern はつなげない）
	plugins: ['./tools/stylelint/bem-class-name.mjs'],
	rules: {
		// 色の直書き
		'color-no-hex': true,
		'color-named': 'never',
		'function-disallowed-list': ['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color'],
		// 数値の直書き（単位付きの数値。0 は単位を付けずに書く）
		'declaration-property-value-disallowed-list': {
			'/.*/': [NUMBER_WITH_UNIT],
			// 単位のない数値も、役割のある値はトークンにする
			'/^(z-index|font-weight|line-height|opacity)$/': ['/^-?\\d/'],
		},
		'length-zero-no-unit': true,
		// BEM に合わないクラス名（tools/stylelint/bem-class-name.mjs）
		'project/bem-class-name': true,
		'selector-max-id': 0,
	},
	overrides: [
		{
			// トークンは値を定義する場所
			files: ['src/styles/tokens/**/*.scss'],
			rules: {
				'color-no-hex': null,
				'function-disallowed-list': null,
				'declaration-property-value-disallowed-list': null,
			},
		},
	],
};
