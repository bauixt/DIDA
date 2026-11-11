import { readFileSync, writeFileSync } from "fs";
const html = readFileSync("dist/float.html", "utf8");
const out = html.replace(
	'<script src="./float.js?v=7"></script>',
	'<script src="./test-stub.js"></script>\n<script src="./dist/float.js?v=7"></script>'
);
if (out === html) throw new Error("script tag not found");
writeFileSync("test-float.html", out);
console.log("test-float.html written");
