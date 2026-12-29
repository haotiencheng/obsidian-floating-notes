import type { Plugin } from "obsidian";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";

// Only included in an explicit local build. Obsidian creates the window
// before plugins can request a focus-independent visual effect.
export function pinScratchEffect(plugin: Plugin, win: Window, bw: object, expectedHash: string) {
	try {
		const { remote } = (win as Window & {
			electron?: { remote?: { require(path: string): { keepActive(handle: string): boolean } } };
		}).electron ?? {};
		const adapter = plugin.app.vault.adapter as { getBasePath?(): string };
		const base = adapter.getBasePath?.();
		const handle = (bw as { getNativeWindowHandle?(): Uint8Array }).getNativeWindowHandle?.();
		if (!base || !remote || !plugin.manifest.dir || handle?.length !== 8) return;
		const path = join(base, plugin.manifest.dir, "scratch-effect.node");
		if (createHash("sha256").update(readFileSync(path)).digest("hex") !== expectedHash) return;
		const id = Buffer.from(handle).reverse().toString("hex");
		remote.require(path).keepActive(id);
	} catch (error) {
		console.warn("Scratchpad will use the system focus appearance", error);
	}
}
