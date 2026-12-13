// SQL ファイルを文字として読む（vite の ?raw）。scripts/inventory/*.sql のテストで使う
declare module '*.sql?raw' {
	const sql: string;
	export default sql;
}
