// 从 app_icon.svg 生成图标：
// build/icon.png（512，可选）、build/icon.ico（256，electron-builder 打包用）、dist/icon.png（256，托盘/窗口用）
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const svg = readFileSync("../app_icon.svg", "utf8");

const render = (size) =>
	new Resvg(svg, {
		fitTo: { mode: "width", value: size },
		background: "rgba(0,0,0,0)",
	}).render().asPng();

/** PNG → 单尺寸 ICO（256x256 的 PNG 直装进 ICO 容器，免 WASM 转换） */
function pngToIco(png) {
	const header = Buffer.alloc(6);
	header.writeUInt16LE(0, 0); // reserved
	header.writeUInt16LE(1, 2); // type: icon
	header.writeUInt16LE(1, 4); // 1 张图
	const entry = Buffer.alloc(16);
	entry[0] = 0; // width 0 = 256
	entry[1] = 0; // height 0 = 256
	entry.writeUInt16LE(1, 4); // planes
	entry.writeUInt16LE(32, 6); // bpp
	entry.writeUInt32LE(png.length, 8);
	entry.writeUInt32LE(22, 12); // 数据偏移 = 6 + 16
	return Buffer.concat([header, entry, png]);
}

mkdirSync("build", { recursive: true });
mkdirSync("dist", { recursive: true });
writeFileSync("build/icon.png", render(512));
writeFileSync("build/icon.ico", pngToIco(render(256)));
writeFileSync("dist/icon.png", render(256));
console.log("图标已生成：build/icon.png (512), build/icon.ico (256), dist/icon.png (256)");
