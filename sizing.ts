interface Popout {
	getBounds(): { y: number; height: number };
	setBounds(bounds: { height: number }, animate?: boolean): void;
	getBackgroundColor?(): string;
	setBackgroundColor?(color: string): void;
	isDestroyed(): boolean;
	isMaximized?(): boolean;
	isFullScreen?(): boolean;
	webContents?: { getZoomFactor?(): number };
}

export const BASE_HEIGHT = 220;

export function fitHeight(content: number, y: number, top: number, available: number) {
	const room = Math.max(BASE_HEIGHT, top + available - y - 12);
	return Math.round(Math.min(room, Math.max(BASE_HEIGHT, Math.min(content, available * 0.8))));
}

export function watchHeight(win: Window, bw: Popout, getHost: () => HTMLElement | null, matchNativeTheme = false, dynamic = true) {
	let resizeTimer = 0;
	let originalColor: string | undefined;
	let appliedColor: string | undefined;
	let themeDirty = true;

	// Paint the native backing surface before expanding the editor. Only
	// sample opaque surfaces so transparent themes keep their own backdrop.
	function matchBackground(scroller: HTMLElement) {
		if (!themeDirty || !bw.getBackgroundColor || !bw.setBackgroundColor) return;
		themeDirty = false;
		for (let el: HTMLElement | null = scroller; el; el = el?.parentElement ?? null) {
			const rgb = win.getComputedStyle(el).backgroundColor.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
			if (!rgb) continue;
			const color = "#" + rgb.slice(1).map(c => ("0" + Number(c).toString(16)).slice(-2)).join("");
			if (color !== appliedColor) {
				originalColor ??= bw.getBackgroundColor();
				bw.setBackgroundColor(color);
				appliedColor = color;
			}
			break;
		}
	}

	let frame = 0;
	let measure = true;
	let lastStep = 0;
	let target: number | undefined;
	let unconfirmed: number | undefined;
	let fittedScroller: HTMLElement | undefined;
	let stopped = false;
	const reduced = win.matchMedia("(prefers-reduced-motion: reduce)");

	function schedule() {
		if (dynamic && !stopped && !frame && !resizeTimer) frame = win.requestAnimationFrame(step);
	}
	function refresh() {
		measure = true;
		schedule();
	}

	function step(now: number) {
		frame = 0;
		if (!dynamic || stopped || win.closed || bw.isDestroyed()) return;
		if (bw.isMaximized?.() || bw.isFullScreen?.()) {
			target = undefined;
			return;
		}
		const bounds = bw.getBounds();
		if (measure) {
			measure = false;
			const host = getHost();
			const scroller = host?.querySelector<HTMLElement>(".markdown-source-view .cm-scroller");
			// The editor stretches to fill the window. Measure the final block
			// (including CodeMirror's virtualization gaps), excluding tail padding.
			const end = scroller?.querySelector(".cm-content")?.lastElementChild;
			if (!end || !scroller || !scroller.clientHeight) {
				target = undefined;
				return;
			}
			if (matchNativeTheme) matchBackground(scroller);
			const zoom = bw.webContents?.getZoomFactor?.() || 1;
			const screen = win.screen as Screen & { availTop?: number };
			const bottom = end.getBoundingClientRect().bottom + scroller.scrollTop;
			const footer = win.innerHeight - scroller.getBoundingClientRect().bottom;
			const chrome = Math.max(0, win.outerHeight - win.innerHeight * zoom);
			const desired = chrome + (bottom + footer + 4) * zoom;
			const next = fitHeight(desired,
				bounds.y, screen.availTop ?? 0, screen.availHeight);
			// CodeMirror can keep the old scroll offset in its tail padding.
			// Only restore the top when the entire note fits the new viewport.
			fittedScroller = desired <= next + 1 ? scroller : undefined;
			if (target === undefined || next === BASE_HEIGHT || target === BASE_HEIGHT || Math.abs(next - target) > 1) target = next;
		}
		if (target !== undefined && bounds.height >= target && fittedScroller?.scrollTop) {
			fittedScroller.scrollTop = 0;
		}
		if (target === undefined || bounds.height === target) {
			lastStep = 0;
			return;
		}

		// Follow the current target without restarting an easing curve on each
		// key repeat. Bound the catch-up step after a slow renderer frame.
		const dt = lastStep ? Math.min(50, now - lastStep) : 16;
		const delta = target - bounds.height;
		const amount = Math.ceil(Math.abs(delta) * (1 - Math.exp(-dt / 48)));
		const height = reduced.matches || Math.abs(delta) <= 3
			? target : bounds.height + Math.sign(delta) * amount;
		if (height === unconfirmed || height === bounds.height) return;
		lastStep = now;

		// Allow one outstanding resize. A resize event acknowledges the
		// renderer viewport. Give it a paint opportunity before writing again.
		// Fall back if the platform clamps the height or skips the event.
		unconfirmed = height;
		resizeTimer = win.setTimeout(() => {
			resizeTimer = 0;
			schedule();
		}, 100);
		bw.setBounds({ height }, false);
	}

	const themeObserver = new MutationObserver(() => {
		themeDirty = true;
		refresh();
	});
	if (matchNativeTheme) themeObserver.observe(win.document.body, { attributes: true, attributeFilter: ["class", "style"] });
	const observer = new MutationObserver(records => {
		if (records.some(r => (r.target.nodeType === 1 ? r.target as Element : r.target.parentElement)
			?.closest(".markdown-source-view, .workspace-leaf-content, .view-content"))) refresh();
	});
	observer.observe(win.document.body, { subtree: true, childList: true, characterData: true });
	let width = win.innerWidth;
	function onResize() {
		unconfirmed = undefined;
		if (resizeTimer) {
			win.clearTimeout(resizeTimer);
			resizeTimer = 0;
			frame = win.requestAnimationFrame(() => {
				frame = 0;
				schedule();
			});
		}
		if (width !== win.innerWidth || !frame) {
			width = win.innerWidth;
			refresh();
		}
	}
	win.addEventListener("resize", onResize);
	win.document.addEventListener("load", refresh, true);
	refresh();
	return {
		refresh,
		setDynamic(enabled: boolean, manualHeight: number) {
			if (stopped || dynamic === enabled) return;
			dynamic = enabled;
			if (frame) win.cancelAnimationFrame(frame);
			if (resizeTimer) win.clearTimeout(resizeTimer);
			frame = resizeTimer = lastStep = 0;
			target = unconfirmed = undefined;
			fittedScroller = undefined;
			if (enabled) {
				refresh();
			} else if (!win.closed && !bw.isDestroyed() && !bw.isMaximized?.() && !bw.isFullScreen?.()) {
				// Restore once, then leave all subsequent resizing to the user.
				bw.setBounds({ height: manualHeight }, false);
			}
		},
		stop() {
			stopped = true;
			observer.disconnect();
			themeObserver.disconnect();
			if (resizeTimer) win.clearTimeout(resizeTimer);
			if (originalColor && !win.closed && !bw.isDestroyed()) bw.setBackgroundColor?.(originalColor);
			win.removeEventListener("resize", onResize);
			win.document.removeEventListener("load", refresh, true);
			if (frame) win.cancelAnimationFrame(frame);
		},
	};
}
