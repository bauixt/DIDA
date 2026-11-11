/** 渲染层全局：preload 注入的 dida API */
declare global {
	var dida: import("../main/preload").DidaApi;
}

export {};
