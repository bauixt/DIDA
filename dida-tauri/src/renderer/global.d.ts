import type { DidaApi } from "./dida";

declare global {
	// 由 dida.ts 在运行时挂到 window 上
	// eslint-disable-next-line no-var
	var dida: DidaApi;
}

export {};
