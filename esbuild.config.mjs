import esbuild from "esbuild";
import process from "process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";

const prod = process.argv[2] === "production";

// Standard releases never load native code. An explicit local build can
// opt in to the matching macOS helper for consistent inactive vibrancy.
const helperHash = process.env.SCRATCH_NATIVE === "1" && process.platform === "darwin"
	? createHash("sha256").update(readFileSync("scratch-effect.node")).digest("hex")
	: "";

const context = await esbuild.context({
	define: { SCRATCH_HELPER_HASH: JSON.stringify(helperHash) },
	entryPoints: ["main.ts"],
	bundle: true,
	external: [
		"obsidian",
		"electron",
		"@codemirror/autocomplete",
		"@codemirror/collab",
		"@codemirror/commands",
		"@codemirror/language",
		"@codemirror/lint",
		"@codemirror/search",
		"@codemirror/state",
		"@codemirror/view",
		"@lezer/common",
		"@lezer/highlight",
		"@lezer/lr",
		...builtinModules,
		...builtinModules.map((m) => `node:${m}`),
	],
	format: "cjs",
	target: "es2018",
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	outfile: "main.js",
	minify: prod,
});

if (prod) {
	await context.rebuild();
	await context.dispose();
} else {
	await context.watch();
}
