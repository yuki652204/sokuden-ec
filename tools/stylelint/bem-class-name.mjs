/**
 * stylelint のプラグイン：クラス名が BEM（block__element--modifier）に合うかを確かめる。
 *
 * stylelint 本体の selector-class-pattern は、SCSS の入れ子（&__element・&--modifier）をつなげずに
 * 確かめるため、`&__inner` のような名前を見落とす。ここでは親のセレクターと文字列でつなげてから確かめる。
 */
import stylelint from 'stylelint';

const {
	createPlugin,
	utils: { report, ruleMessages, validateOptions },
} = stylelint;

const ruleName = 'project/bem-class-name';

// block、block__element、block--modifier、block__element--modifier。
// 各部分は小文字・数字とハイフン区切り（例：product-card__rank--1、site-header__menu-link）
const BEM = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:__[a-z0-9]+(?:-[a-z0-9]+)*)?(?:--[a-z0-9]+(?:-[a-z0-9]+)*)?$/;

const messages = ruleMessages(ruleName, {
	rejected: (name) => `BEM に合わないクラス名「${name}」（block__element--modifier、小文字・数字・ハイフン）`,
});

/** カンマで分ける（括弧の中のカンマでは分けない） */
const splitList = (selector) => {
	const parts = [];
	let depth = 0;
	let current = '';
	for (const ch of selector) {
		if (ch === '(') depth++;
		if (ch === ')') depth--;
		if (ch === ',' && depth === 0) {
			parts.push(current.trim());
			current = '';
		} else current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
};

/** 入れ子をつなげた、完全なセレクターの一覧 */
const resolve = (rule) => {
	const own = splitList(rule.selector);
	let parent = rule.parent;
	while (parent && parent.type !== 'rule' && parent.type !== 'root') {
		// @at-root の中は親とつなげない
		if (parent.type === 'atrule' && parent.name === 'at-root') return own;
		parent = parent.parent;
	}
	if (!parent || parent.type !== 'rule') return own;
	const parents = resolve(parent);
	return own.flatMap((s) => (s.includes('&') ? parents.map((p) => s.replaceAll('&', p)) : parents.map((p) => `${p} ${s}`)));
};

const classNames = (selectors) => {
	const names = new Set();
	for (const s of selectors) for (const m of s.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) names.add(m[1]);
	return names;
};

/** @type {import('stylelint').Rule} */
const rule = (primary) => (root, result) => {
	if (!validateOptions(result, ruleName, { actual: primary, possible: [true] })) return;

	root.walkRules((node) => {
		// @keyframes の中（from・to・%）は対象外
		if (node.parent?.type === 'atrule' && /keyframes$/.test(node.parent.name)) return;
		const mine = classNames(resolve(node));
		// 親で見つかった名前は、親のところで知らせる
		const parentRule = (() => {
			let p = node.parent;
			while (p && p.type !== 'rule' && p.type !== 'root') p = p.parent;
			return p?.type === 'rule' ? p : null;
		})();
		const inherited = parentRule ? classNames(resolve(parentRule)) : new Set();
		for (const name of mine) {
			if (inherited.has(name) || BEM.test(name)) continue;
			report({ result, ruleName, message: messages.rejected(name), node, word: node.selector });
		}
	});
};

rule.ruleName = ruleName;
rule.messages = messages;

export default createPlugin(ruleName, rule);
