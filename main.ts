import {
	App,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	WorkspaceLeaf,
	setIcon,
	WorkspaceWindow,
	normalizePath,
	requireApiVersion,
} from "obsidian";
import * as http from "http";
import { execFile } from "child_process";

type CaptureMode = "active" | "fixed" | "new" | "daily" | "view";

interface WindowBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

const LEFT_PANEL_VIEW = "file-explorer";
const RIGHT_PANEL_VIEW = "backlink";

interface FloatingNotesSettings {
	mode: CaptureMode;
	fixedNotePath: string;
	newNoteFolder: string;
	captureView: string;
	reapplyOnShow: boolean;
	frostedGlass: boolean;
	glassTint: number;
	alwaysOnTop: boolean;
	visibleOnAllSpaces: boolean;
	port: number;
	bounds: WindowBounds | null;
	opacity: number;
	hideTabBar: boolean;
	showSidePanel: boolean;
	disableBackgroundThrottling: boolean;
	leftPanelOpen: boolean;
	rightPanelOpen: boolean;
	leftPanelWidth: number;
	rightPanelWidth: number;
	leftPanelView: string;
	rightPanelView: string;
}

const DEFAULT_SETTINGS: FloatingNotesSettings = {
	mode: "active",
	fixedNotePath: "Inbox.md",
	newNoteFolder: "Inbox",
	captureView: "",
	reapplyOnShow: false,
	frostedGlass: false,
	glassTint: 25,
	alwaysOnTop: true,
	visibleOnAllSpaces: true,
	port: 51234,
	bounds: null,
	opacity: 1,
	hideTabBar: false,
	showSidePanel: false,
	disableBackgroundThrottling: false,
	leftPanelOpen: true,
	rightPanelOpen: true,
	leftPanelWidth: 18,
	rightPanelWidth: 18,
	leftPanelView: LEFT_PANEL_VIEW,
	rightPanelView: RIGHT_PANEL_VIEW,
};

const MIN_OPACITY = 0.2;
const MAX_OPACITY = 1;
const HIDE_TAB_BAR_CLASS = "floating-notes-no-tabs";
// Popout windows have no left/right dock (Workspace owns one of each, bound to
// the main window), so the docks here are plain leaf splits inside the popout,
// collapsed and expanded by detaching / recreating the leaf.
const DOCKS_CLASS = "floating-notes-docks";
const TOGGLE_CLASS = "floating-notes-dock-toggle";
const FIRST_HEADER_CLASS = "floating-notes-first-header";
const FIRST_BAR_CLASS = "floating-notes-first-bar";
const LAST_HEADER_CLASS = "floating-notes-last-header";
// Views that own a file (or nothing) make no sense as a panel, and picking one
// would confuse the note leaf for a panel.
const NON_PANEL_VIEWS = new Set([
	"markdown",
	"empty",
	"canvas",
	"pdf",
	"image",
	"audio",
	"video",
	"unsupported",
	"release-notes",
]);
/** Obsidian appends modals, suggestion popups, and menus directly to body. */
const OVERLAY_SELECTOR = ".modal-container, .suggestion-container, .menu";
const OPEN_OVERLAY_SELECTOR = "body > .modal-container, body > .suggestion-container, body > .menu";
const MIN_PANEL_PERCENT = 8;
const MAX_PANEL_PERCENT = 50;

type DockSide = "left" | "right";

/**
 * Splits size their children with `flex-grow` via the internal setDimension,
 * which lives on the item that is the direct child of the split (the tabs
 * container), not on the leaf. Values are shared out of 100.
 */
interface SizableItem {
	containerEl?: HTMLElement;
	setDimension?(percent: number | null): void;
}

const DOCKS: Record<DockSide, { icon: string; label: string }> = {
	left: { icon: "panel-left", label: "Toggle left panel" },
	right: { icon: "panel-right", label: "Toggle right panel" },
};

/** Set on the popout's root element while frosted glass is on. */
const GLASS_CLASS = "floating-notes-glass";
const GLASS_TINT_PROPERTY = "--floating-notes-glass-tint";

interface ElectronBrowserWindow {
	setVibrancy?(material: "sidebar" | "fullscreen-ui" | null): void;
	getBackgroundColor?(): string;
	setBackgroundColor?(color: string): void;
	isDestroyed(): boolean;
	setSkipTaskbar(skip: boolean): void;
	setAlwaysOnTop(flag: boolean, level?: string): void;
	setVisibleOnAllWorkspaces(
		visible: boolean,
		options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean }
	): void;
	setOpacity(opacity: number): void;
	setIgnoreMouseEvents(ignore: boolean): void;
	focus(): void;
	blur(): void;
	isFocused(): boolean;
	setFocusable(focusable: boolean): void;
	getBounds(): WindowBounds;
	setBounds(bounds: Partial<WindowBounds>): void;
	webContents?: { setBackgroundThrottling?(allowed: boolean): void };
	on(event: "resize" | "move" | "moved", listener: () => void): void;
	off(event: "resize" | "move" | "moved", listener: () => void): void;
}

const OBSIDIAN_BUNDLE_ID = "md.obsidian";

/** Bundle id of the frontmost macOS app, or null elsewhere / on failure. */
function frontmostAppBundleId(): Promise<string | null> {
	if (process.platform !== "darwin") return Promise.resolve(null);
	return new Promise((resolve) => {
		execFile("lsappinfo", ["front"], (err, asn) => {
			if (err || !asn.trim()) return resolve(null);
			execFile("lsappinfo", ["info", "-only", "bundleid", asn.trim()], (err2, out) => {
				const m = err2 ? null : out.match(/"CFBundleIdentifier"="([^"]+)"/);
				resolve(m ? m[1] : null);
			});
		});
	});
}

function activateApp(bundleId: string) {
	execFile("open", ["-b", bundleId], () => {});
}

/** Key in the vault's local storage, as leaf ids differ per device. */
const POPOUT_LEAVES_KEY = "floating-notes-popout-leaves";

function leafId(leaf: WorkspaceLeaf | null): string | undefined {
	return (leaf as { id?: string } | null)?.id;
}

interface PopoutWindow extends Window {
	electronWindow?: ElectronBrowserWindow;
	/** Created to keep its blur while another app has focus. */
	keepsBlur?: boolean;
}

export default class FloatingNotesPlugin extends Plugin {
	settings: FloatingNotesSettings;
	private captureWindow: WorkspaceWindow | null = null;
	/** The leaf holding the captured note or view. Panels split off this one. */
	private contentLeaf: WorkspaceLeaf | null = null;
	private popoutBW: ElectronBrowserWindow | null = null;
	private focusReleaseTimer: number | null = null;
	/** App that was in front before the popout took focus, to return to on hide. */
	private previousApp: string | null = null;
	private popoutHidden = false;
	private pendingOpen = false;
	private server: http.Server | null = null;
	private boundsSaveTimer: number | null = null;
	private boundsListener: (() => void) | null = null;
	private trySetupTimer: number | null = null;
	private serverRetryTimer: number | null = null;
	private pendingOpenTimer: number | null = null;
	private queuedToggle = false;

	async onload() {
		await this.loadSettings();

		this.addCommand({
			id: "toggle-popout",
			name: "Toggle popout",
			callback: () => {
				void this.toggleCapture();
			},
		});

		this.registerObsidianProtocolHandler("floating-notes", () => {
			void this.toggleCapture();
		});

		this.startServer();
		this.applyBackgroundThrottling();

		this.registerEvent(
			this.app.workspace.on("window-open", (win: WorkspaceWindow) => {
				if (!this.pendingOpen) return;
				this.clearPendingOpen();
				this.adoptPopout(win, { restoreBounds: true, focus: true });
			})
		);

		this.registerEvent(
			this.app.workspace.on("window-close", (win: WorkspaceWindow) => {
				if (this.captureWindow === win) {
					this.resetState();
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on("resize", () => {
				if (this.captureWindow) this.savePanelWidths();
			})
		);

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				if (this.captureWindow) this.renderDockToggles();
			})
		);

		this.addSettingTab(new FloatingNotesSettingTab(this.app, this));

		// Obsidian restores popout windows from the saved layout on startup, before
		// plugins load. Adopt that window instead of opening a second one.
		this.app.workspace.onLayoutReady(() => {
			if (!this.captureWindow) {
				const restored = this.findExistingPopout();
				if (restored) {
					this.adoptPopout(restored, { restoreBounds: false, focus: false });
				}
			}
			if (this.queuedToggle) {
				this.queuedToggle = false;
				void this.toggleCapture();
			}
		});
	}

	/**
	 * The popout to pick up after a restart or reload. Without any record, from
	 * before popouts were tracked, take the first one there is.
	 */
	private findExistingPopout(): WorkspaceWindow | null {
		const tracked = this.trackedLeafIds().length > 0;
		return (tracked ? this.ownPopouts() : this.popoutWindows(() => true))[0] ?? null;
	}

	private popoutWindows(matches: (leaf: WorkspaceLeaf) => boolean): WorkspaceWindow[] {
		const found = new Set<WorkspaceWindow>();
		this.app.workspace.iterateAllLeaves((leaf) => {
			const container = leaf.getContainer();
			if (container instanceof WorkspaceWindow && matches(leaf)) found.add(container);
		});
		return [...found];
	}

	/** Leaves this plugin opened in a popout. Their ids survive a restart. */
	private trackedLeafIds(): string[] {
		const ids: unknown = this.app.loadLocalStorage(POPOUT_LEAVES_KEY);
		return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
	}

	private trackLeaf(leaf: WorkspaceLeaf | null) {
		const id = leafId(leaf);
		if (!id) return;
		const open = new Set<string | undefined>();
		this.app.workspace.iterateAllLeaves((l) => {
			open.add(leafId(l));
		});
		const ids = this.trackedLeafIds().filter((known) => known !== id && open.has(known));
		this.app.saveLocalStorage(POPOUT_LEAVES_KEY, [...ids, id]);
	}

	/** Popouts opened by this plugin, never ones the user opened. */
	private ownPopouts(): WorkspaceWindow[] {
		const ids = new Set(this.trackedLeafIds());
		return this.popoutWindows((leaf) => ids.has(leafId(leaf) ?? ""));
	}

	/** There is one popout. Close any other this plugin opened and lost. */
	private closeDuplicatePopouts() {
		if (!this.captureWindow || !this.isPopoutAlive()) return;
		for (const win of this.ownPopouts()) {
			if (win !== this.captureWindow) win.win.close();
		}
	}

	private adoptPopout(win: WorkspaceWindow, opts: { restoreBounds: boolean; focus: boolean }) {
		this.captureWindow = win;
		if (this.trySetupTimer !== null) {
			window.clearTimeout(this.trySetupTimer);
			this.trySetupTimer = null;
		}

		const trySetup = () => {
			this.trySetupTimer = null;
			const bw = (win.win as PopoutWindow).electronWindow;
			if (!bw) {
				this.trySetupTimer = window.setTimeout(trySetup, 200);
				return;
			}
			try {
				this.popoutBW = bw;
				this.popoutHidden = false;
				bw.setSkipTaskbar(true);

				if (this.settings.alwaysOnTop) {
					bw.setAlwaysOnTop(true, "floating");
				}

				if (this.settings.visibleOnAllSpaces) {
					bw.setVisibleOnAllWorkspaces(true, {
						visibleOnFullScreen: true,
						skipTransformProcessType: true,
					});
				}

				if (opts.restoreBounds && this.settings.bounds) {
					bw.setBounds(this.settings.bounds);
				}

				bw.setOpacity(this.clampedOpacity());
				bw.setIgnoreMouseEvents(false);
				bw.setFocusable(true);

				this.updateGlass();
				// Replaced by a popout that can keep its blur.
				if (this.captureWindow !== win) return;

				this.applyTabBarSetting();
				this.applyBackgroundThrottling();
				void this.applySidePanelSetting();

				this.attachBoundsListener(bw);

				if (opts.focus) bw.focus();

				this.registerDomEvent(win.win.document, "mouseup", () => {
					this.savePanelWidths();
				});

				this.installEscapeToHide(win.win);
				this.markContentViewAsNavigation();
				this.trackLeaf(this.hostLeaf());
				this.closeDuplicatePopouts();

			} catch {
				this.trySetupTimer = window.setTimeout(trySetup, 200);
			}
		};
		this.trySetupTimer = window.setTimeout(trySetup, 100);
	}

	onunload() {
		// A hidden popout is only transparent and unfocusable at the Electron
		// level. Left that way after unload it would linger as an invisible
		// always-on-top window that nothing can reach. Make it visible again.
		if (this.popoutHidden && this.isPopoutAlive()) this.showPopout();
		this.clearGlass();
		this.clearFocusReleaseTimer();
		// Hand throttling back to Electron on the way out.
		this.applyBackgroundThrottling(true);
		this.removeDockToggles();
		this.clearPendingOpen();
		if (this.trySetupTimer !== null) {
			window.clearTimeout(this.trySetupTimer);
			this.trySetupTimer = null;
		}
		if (this.boundsSaveTimer !== null) {
			window.clearTimeout(this.boundsSaveTimer);
			this.boundsSaveTimer = null;
		}
		this.stopServer();
	}

	async loadSettings() {
		const saved = (await this.loadData()) as Partial<FloatingNotesSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved ?? {});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/**
	 * macOS turns the blur solid when a window loses focus unless the window
	 * was created to keep it, and Obsidian has no option for that. Add it to
	 * the window features while Obsidian opens the popout.
	 */
	private openPopoutLeaf(): WorkspaceLeaf {
		const open = () => this.app.workspace.getLeaf("window");
		if (process.platform !== "darwin" || !this.settings.frostedGlass) return open();
		const original = window.open;
		window.open = (url, target, features) =>
			original.call(window, url, target, [features, "visualEffectState=active"].filter(Boolean).join(","));
		try {
			const leaf = open();
			const container = leaf.getContainer();
			if (container instanceof WorkspaceWindow) (container.win as PopoutWindow).keepsBlur = true;
			return leaf;
		} finally {
			window.open = original;
		}
	}

	/** The window's own background color while frosted glass is on. */
	private glassBackground: string | undefined;

	/** Blur what is behind the popout (macOS only), to match the setting. */
	updateGlass() {
		const bw = this.popoutBW;
		const win = this.captureWindow?.win;
		if (process.platform !== "darwin" || !bw || !win || !this.isPopoutAlive()) return;
		if (!this.settings.frostedGlass || !bw.setVibrancy || !bw.getBackgroundColor || !bw.setBackgroundColor) {
			this.clearGlass();
			return;
		}
		if (!(win as PopoutWindow).keepsBlur && this.replacePopout()) return;
		const root = win.document.documentElement;
		const value = this.settings.glassTint;
		const tint = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : DEFAULT_SETTINGS.glassTint;
		root.style.setProperty(GLASS_TINT_PROPERTY, `${tint}%`);
		if (this.glassBackground !== undefined) return;
		try {
			this.glassBackground = bw.getBackgroundColor();
			bw.setVibrancy("fullscreen-ui");
			bw.setBackgroundColor("#00000000");
			root.classList.add(GLASS_CLASS);
			this.applyOpacity();
		} catch (error) {
			this.clearGlass();
			console.warn("Floating Notes: frosted glass unavailable", error);
		}
	}

	/**
	 * Swap a popout that was not created for frosted glass, such as one Obsidian
	 * restored, for one that was. Returns false when that would lose tabs.
	 */
	private replacePopout(): boolean {
		const old = this.captureWindow;
		const host = this.hostLeaf();
		if (!old || !this.popoutBW || !host) return false;
		const panels = [this.panelLeaf("left"), this.panelLeaf("right")];
		if (this.popoutLeaves().some((leaf) => leaf !== host && !panels.includes(leaf))) return false;

		const state = host.getViewState();
		const hidden = this.popoutHidden;
		const { x, y, width, height } = this.popoutBW.getBounds();
		this.settings.bounds = { x, y, width, height };
		this.resetState();
		old.win.close();
		// A hidden popout can wait until it is next called up.
		if (!hidden) void this.openPopout((leaf) => leaf.setViewState(state));
		return true;
	}

	private clearGlass() {
		if (this.glassBackground === undefined) return;
		const color = this.glassBackground;
		this.glassBackground = undefined;
		const win = this.captureWindow?.win;
		const bw = this.popoutBW;
		if (!win || !bw || !this.isPopoutAlive()) return;
		const { documentElement: root, body } = win.document;
		root.classList.remove(GLASS_CLASS);
		root.style.removeProperty(GLASS_TINT_PROPERTY);
		try {
			// Obsidian's own "Translucent window" setting uses the sidebar material
			// on a clear background, which getBackgroundColor reports as black.
			const translucent = body.classList.contains("is-translucent");
			bw.setVibrancy?.(translucent ? "sidebar" : null);
			bw.setBackgroundColor?.(translucent ? "#00000000" : color);
			this.applyOpacity();
		} catch (error) {
			console.warn("Floating Notes: could not restore the popout appearance", error);
		}
	}

	private clampedOpacity(): number {
		if (this.glassBackground !== undefined) return 1;
		const v = this.settings.opacity;
		if (!Number.isFinite(v)) return MAX_OPACITY;
		return Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, v));
	}

	applyTabBarSetting() {
		const body = this.captureWindow?.win?.document.body;
		if (!body) return;
		body.classList.toggle(HIDE_TAB_BAR_CLASS, this.settings.hideTabBar);
		this.renderDockToggles();
	}

	private popoutLeaves(): WorkspaceLeaf[] {
		const win = this.captureWindow;
		const leaves: WorkspaceLeaf[] = [];
		if (!win) return leaves;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.getContainer() === win) leaves.push(leaf);
		});
		return leaves;
	}

	/** All view types currently registered, keyed by type. Excludes file-holding views. */
	registeredViewTypes(): string[] {
		const registry = (this.app as unknown as { viewRegistry?: { viewByType?: Record<string, unknown> } })
			.viewRegistry?.viewByType;
		return Object.keys(registry ?? {}).filter((t) => !NON_PANEL_VIEWS.has(t));
	}

	isViewRegistered(type: string): boolean {
		return this.registeredViewTypes().includes(type);
	}

	panelView(side: DockSide): string {
		const type = side === "left" ? this.settings.leftPanelView : this.settings.rightPanelView;
		return type || (side === "left" ? LEFT_PANEL_VIEW : RIGHT_PANEL_VIEW);
	}

	/** True when the leaf sits in the same tab group as the content leaf. */
	private sharesTabGroup(leaf: WorkspaceLeaf, host: WorkspaceLeaf | null): boolean {
		return !!host && !!leaf.parent && leaf.parent === host.parent;
	}

	private panelLeaf(side: DockSide): WorkspaceLeaf | null {
		const host = this.hostLeaf();
		const matches = this.popoutLeaves().filter(
			(l) => l !== host && !this.sharesTabGroup(l, host) && l.view.getViewType() === this.panelView(side)
		);
		if (matches.length === 0) return null;
		if (this.panelView("left") !== this.panelView("right")) return matches[0];
		// Both sides run the same view: tell them apart by position.
		const sorted = matches.sort(
			(a, b) => a.view.containerEl.getBoundingClientRect().left - b.view.containerEl.getBoundingClientRect().left
		);
		return side === "left" ? sorted[0] : sorted[sorted.length - 1];
	}

	private hostLeaf(): WorkspaceLeaf | null {
		const leaves = this.popoutLeaves();
		if (this.contentLeaf && leaves.includes(this.contentLeaf)) return this.contentLeaf;

		// No remembered leaf (popout restored from a saved layout): infer it.
		const panelViews = [this.panelView("left"), this.panelView("right")];
		const guess =
			leaves.find((l) => NON_PANEL_VIEWS.has(l.view.getViewType())) ??
			leaves.find((l) => !panelViews.includes(l.view.getViewType())) ??
			this.hostLeafByPosition(leaves) ??
			null;
		if (guess) this.contentLeaf = guess;
		return guess;
	}

	/**
	 * When the capture view is also a panel view, every leaf shares a type.
	 * The content leaf is then the one not sitting at a panel's edge.
	 */
	private hostLeafByPosition(leaves: WorkspaceLeaf[]): WorkspaceLeaf | null {
		if (this.settings.mode !== "view") return null;
		const candidates = leaves
			.filter((l) => l.view.getViewType() === this.settings.captureView)
			.sort((a, b) => a.view.containerEl.getBoundingClientRect().left - b.view.containerEl.getBoundingClientRect().left);
		if (candidates.length === 0) return null;
		if (candidates.length === 1) return candidates[0];
		if (this.panelView("left") === this.settings.captureView) candidates.shift();
		if (this.panelView("right") === this.settings.captureView) candidates.pop();
		return candidates[0] ?? null;
	}

	private isOpen(side: DockSide): boolean {
		return side === "left" ? this.settings.leftPanelOpen : this.settings.rightPanelOpen;
	}

	private panelWidth(side: DockSide): number {
		const v = side === "left" ? this.settings.leftPanelWidth : this.settings.rightPanelWidth;
		if (!Number.isFinite(v)) return DEFAULT_SETTINGS.leftPanelWidth;
		return Math.min(MAX_PANEL_PERCENT, Math.max(MIN_PANEL_PERCENT, v));
	}

	/** Panels are recreated on expand, so their dragged width has to be stored. */
	private savePanelWidths() {
		const doc = this.captureWindow?.win?.document;
		if (!doc) return;
		const root = doc.querySelector<HTMLElement>(".workspace-split.mod-root");
		if (!root || !root.offsetWidth) return;
		let changed = false;
		for (const side of ["left", "right"] as DockSide[]) {
			const leaf = this.panelLeaf(side);
			const el = (leaf?.parent as unknown as SizableItem | undefined)?.containerEl ?? null;
			if (!el || !el.offsetWidth) continue;
			const pct = Math.round((el.offsetWidth / root.offsetWidth) * 1000) / 10;
			if (pct < MIN_PANEL_PERCENT || pct > MAX_PANEL_PERCENT) continue;
			if (side === "left") {
				if (this.settings.leftPanelWidth === pct) continue;
				this.settings.leftPanelWidth = pct;
			} else {
				if (this.settings.rightPanelWidth === pct) continue;
				this.settings.rightPanelWidth = pct;
			}
			changed = true;
		}
		if (changed) void this.saveSettings();
	}

	private setOpen(side: DockSide, open: boolean) {
		if (side === "left") this.settings.leftPanelOpen = open;
		else this.settings.rightPanelOpen = open;
	}

	/** Reconciles both docks and the toggle buttons with the current settings. */
	async applySidePanelSetting() {
		const doc = this.captureWindow?.win?.document;
		if (!doc) return;
		doc.body.classList.toggle(DOCKS_CLASS, this.settings.showSidePanel);

		// Drop panels left behind by a changed view setting. Panels live in
		// their own split next to the content tab group; tabs the user opened
		// share the content leaf's tab group and must be left alone.
		const host = this.hostLeaf();
		const wantedViews = [this.panelView("left"), this.panelView("right")];
		for (const leaf of this.popoutLeaves()) {
			if (leaf === host || this.sharesTabGroup(leaf, host)) continue;
			if (!this.settings.showSidePanel || !wantedViews.includes(leaf.view.getViewType())) leaf.detach();
		}

		for (const side of ["left", "right"] as DockSide[]) {
			const existing = this.panelLeaf(side);
			const wanted = this.settings.showSidePanel && this.isOpen(side);
			if (wanted && !existing) await this.openPanel(side);
			else if (!wanted && existing) {
				this.savePanelWidths();
				existing.detach();
			}
		}

		// Detaching hands the freed space to the sibling split, so resize the
		// remaining columns back to the note leaf.
		this.applyPanelWidths();
		this.renderDockToggles();
	}

	async toggleDock(side: DockSide) {
		this.setOpen(side, !this.isOpen(side));
		await this.saveSettings();
		await this.applySidePanelSetting();
	}

	private async openPanel(side: DockSide) {
		const host = this.hostLeaf();
		if (!host) return;
		const leaf = this.app.workspace.createLeafBySplit(host, "vertical", side === "left");
		await leaf.setViewState({ type: this.panelView(side) });
		this.applyPanelWidths();
		this.app.workspace.setActiveLeaf(host, { focus: true });
	}

	private applyPanelWidths() {
		const host = this.hostLeaf();
		if (!host) return;
		const hostTabs = host.parent as unknown as SizableItem | undefined;
		const split = (host.parent as unknown as { parent?: { children?: SizableItem[] } })?.parent;
		const children = split?.children;
		if (!children || !hostTabs) return;

		const tabsFor = (side: DockSide) => this.panelLeaf(side)?.parent as unknown as SizableItem | undefined;
		const left = tabsFor("left");
		const right = tabsFor("right");
		const leftPct = left ? this.panelWidth("left") : 0;
		const rightPct = right ? this.panelWidth("right") : 0;
		const hostPct = Math.max(MIN_PANEL_PERCENT, 100 - leftPct - rightPct);

		for (const child of children) {
			const pct = child === left ? leftPct : child === right ? rightPct : hostPct;
			try {
				child.setDimension?.(pct);
			} catch {
				/* ignore */
			}
		}
	}

	/**
	 * The toggles mount in the tab header container of the outermost columns.
	 * With "Hide tab bar" on that container is emptied down to a thin drag
	 * strip (see styles.css) rather than removed, so the mount point is the
	 * same in both states.
	 */
	private renderDockToggles() {
		const doc = this.captureWindow?.win?.document;
		if (!doc) return;
		this.removeDockToggles();
		this.markFirstHeader();
		if (!this.settings.showSidePanel) return;

		for (const side of ["left", "right"] as DockSide[]) {
			const leaf = this.panelLeaf(side) ?? this.hostLeaf();
			if (!leaf) continue;
			const bar = leaf.view.containerEl
				.closest(".workspace-tabs")
				?.querySelector(".workspace-tab-header-container");
			if (!bar) continue;

			const btn = bar.createEl("button", {
				cls: `${TOGGLE_CLASS} clickable-icon mod-${side}`,
				attr: { "aria-label": DOCKS[side].label },
				prepend: side === "left",
			});
			btn.classList.toggle("is-collapsed", !this.isOpen(side));
			setIcon(btn, DOCKS[side].icon);
			this.registerDomEvent(btn, "click", () => {
				void this.toggleDock(side);
			});

			if (side === "left") bar.classList.add(FIRST_BAR_CLASS);
		}
	}

	/**
	 * With the tab bar hidden the view header becomes the top row, so the
	 * leftmost column has to clear the macOS traffic lights and the rightmost
	 * one the Windows/Linux window controls.
	 */
	private markFirstHeader() {
		const doc = this.captureWindow?.win?.document;
		if (!doc) return;
		for (const cls of [FIRST_HEADER_CLASS, LAST_HEADER_CLASS]) {
			doc.querySelectorAll(`.${cls}`).forEach((el) => el.classList.remove(cls));
		}
		// With panels on, the drag strip sits above the headers instead.
		if (this.settings.showSidePanel) return;
		const header = (side: DockSide) => {
			const leaf = (this.isOpen(side) ? this.panelLeaf(side) : null) ?? this.hostLeaf();
			return leaf?.view.containerEl.querySelector(".view-header");
		};
		header("left")?.classList.add(FIRST_HEADER_CLASS);
		header("right")?.classList.add(LAST_HEADER_CLASS);
	}

	private removeDockToggles() {
		const doc = this.captureWindow?.win?.document;
		if (!doc) return;
		doc.querySelectorAll(`.${TOGGLE_CLASS}`).forEach((el) => el.remove());
		doc.querySelectorAll(`.${FIRST_BAR_CLASS}`).forEach((el) => el.classList.remove(FIRST_BAR_CLASS));
	}

	/**
	 * Electron throttles timers and rendering in a minimized window. Plugin
	 * code runs in the main window, so anything it renders into the popout
	 * (Tasks queries, Dataview blocks) stalls while the main window is down.
	 */
	applyBackgroundThrottling(forceAllowed = false) {
		const allowed = forceAllowed || !this.settings.disableBackgroundThrottling;
		const mainBW = (window as PopoutWindow).electronWindow;
		for (const bw of [mainBW, this.popoutBW]) {
			if (!bw) continue;
			try {
				if (bw.isDestroyed()) continue;
				bw.webContents?.setBackgroundThrottling?.(allowed);
			} catch {
				/* ignore */
			}
		}
	}

	applyOpacity() {
		if (!this.popoutBW || this.popoutBW.isDestroyed()) return;
		if (this.popoutHidden) return;
		this.popoutBW.setOpacity(this.clampedOpacity());
	}

	private startServer() {
		this.stopServer();

		this.server = http.createServer((req, res) => {
			const remoteAddr = req.socket.remoteAddress;
			if (remoteAddr !== "127.0.0.1" && remoteAddr !== "::1" && remoteAddr !== "::ffff:127.0.0.1") {
				res.writeHead(403);
				res.end("Forbidden");
				return;
			}

			if (req.url === "/toggle") {
				void this.toggleCapture();
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
			} else {
				res.writeHead(404);
				res.end("Not found");
			}
		});

		this.server.keepAliveTimeout = 0;

		this.server.listen(this.settings.port, "127.0.0.1");

		this.server.on("error", (e: NodeJS.ErrnoException) => {
			if (e.code === "EADDRINUSE") {
				this.settings.port++;
				void this.saveSettings();
				new Notice(`Floating Notes: port in use, switched to ${this.settings.port}`);
				this.startServer();
		this.applyBackgroundThrottling();
			} else {
				this.serverRetryTimer = window.setTimeout(() => {
					this.serverRetryTimer = null;
					this.startServer();
		this.applyBackgroundThrottling();
				}, 1000);
			}
		});

		this.server.on("close", () => {
			if (this.server) {
				this.server = null;
				this.serverRetryTimer = window.setTimeout(() => {
					this.serverRetryTimer = null;
					this.startServer();
		this.applyBackgroundThrottling();
				}, 1000);
			}
		});
	}

	private stopServer() {
		if (this.serverRetryTimer !== null) {
			window.clearTimeout(this.serverRetryTimer);
			this.serverRetryTimer = null;
		}
		if (this.server) {
			const s = this.server;
			this.server = null;
			s.close();
		}
	}

	/**
	 * Obsidian re-dispatches every popout key event on the main window, where
	 * a Workspace keydown listener reacts to Escape when the active view is
	 * not a navigation view (Outline, Journal View, any plugin view) by
	 * jumping to the most recently active navigation leaf in any window.
	 * From the popout that focuses and raises the main window. That listener
	 * is registered before any plugin loads and runs before anything we can
	 * attach, but it returns early when the view reports navigation = true,
	 * so the popout's content view is marked as such.
	 */
	private markContentViewAsNavigation() {
		const view = this.hostLeaf()?.view;
		if (view && !view.navigation) view.navigation = true;
	}

	private overlayObserver: MutationObserver | null = null;

	/**
	 * Escape hides the popout, unless the same keypress was consumed by an
	 * overlay. Obsidian's keymap runs first and removes a closed modal from
	 * the DOM synchronously, so a plain DOM check would miss it; the observer's
	 * pending records and the event's composed path both still show it.
	 */
	private maybeHideOnEscape(e: KeyboardEvent, doc: Document) {
		if (this.popoutHidden) return;
		const isOverlay = (node: EventTarget | Node) =>
			(node as Node).nodeType === Node.ELEMENT_NODE && (node as Element).matches(OVERLAY_SELECTOR);
		const fromOverlay = e.composedPath().some(isOverlay);
		const justRemoved = (this.overlayObserver?.takeRecords() ?? []).some((r) =>
			Array.from(r.removedNodes).some(isOverlay)
		);
		if (fromOverlay || justRemoved || doc.querySelector(OPEN_OVERLAY_SELECTOR)) return;
		this.hidePopout();
	}

	/** Popout-side fallback for Escape, in case the event is not re-dispatched. */
	private installEscapeToHide(win: Window) {
		const doc = win.document;
		const g = win as Window & { MutationObserver: typeof MutationObserver };
		this.overlayObserver?.disconnect();
		const observer = new g.MutationObserver(() => {});
		observer.observe(doc.body, { childList: true });
		this.overlayObserver = observer;
		this.register(() => observer.disconnect());

		this.registerDomEvent(doc, "keydown", (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			this.maybeHideOnEscape(e, doc);
		});
	}

	/**
	 * Closes modals, menus, and suggestion popups open inside the popout.
	 * Hiding only drops opacity, so anything left open would stay attached to
	 * an invisible window and block the same UI in every other window (#3).
	 */
	private dismissPopoutOverlays() {
		const doc = this.captureWindow?.win?.document;
		if (!doc) return;
		// Modals close on backdrop click. SuggestModal (command palette, quick
		// switcher) has a backdrop but no close button, so prefer the backdrop.
		for (const container of Array.from(doc.querySelectorAll<HTMLElement>("body > .modal-container"))) {
			const target =
				container.querySelector<HTMLElement>(".modal-bg") ??
				container.querySelector<HTMLElement>(".modal-close-button");
			target?.click();
		}
		if (doc.querySelector("body > .menu, body > .suggestion-container")) {
			doc.body.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })
			);
		}
	}

	private hidePopout() {
		if (this.popoutBW && !this.popoutBW.isDestroyed() && !this.popoutHidden) {
			this.dismissPopoutOverlays();
			this.popoutBW.setOpacity(0);
			this.popoutBW.setIgnoreMouseEvents(true);
			this.popoutBW.setSkipTaskbar(true);
			this.popoutHidden = true;
			// An invisible window must not keep keyboard focus, or the next
			// shortcut (e.g. the command palette) lands inside it. Making it
			// unfocusable drops key status. Defer it past the keyup of the
			// key that triggered the hide: a key event arriving while the app
			// has no key window makes AppKit pick the main window and raise
			// it over whatever the user was using. blur() and focusing the
			// main window raise it too, so neither is used.
			const bw = this.popoutBW;
			// Once the popout stops being the key window, AppKit makes the
			// main window key and raises it over whatever the user was using.
			// Hand the foreground back to the app they came from first.
			let focused = false;
			try {
				focused = bw.isFocused();
			} catch {
				focused = true;
			}
			if (focused) {
				if (this.previousApp && this.previousApp !== OBSIDIAN_BUNDLE_ID) {
					activateApp(this.previousApp);
				} else {
					// The user came from Obsidian itself: give the main window
					// focus so the next shortcut does not land in the hidden popout.
					const mainBW = (window as PopoutWindow).electronWindow;
					if (mainBW && !mainBW.isDestroyed()) mainBW.focus();
				}
			}
			this.previousApp = null;
			this.clearFocusReleaseTimer();
			this.focusReleaseTimer = window.setTimeout(() => {
				this.focusReleaseTimer = null;
				if (this.popoutHidden && !bw.isDestroyed()) bw.setFocusable(false);
			}, 300);
		}
	}

	/** Snapshot the frontmost app so hiding can return focus to it. */
	private async rememberPreviousApp() {
		this.previousApp = await frontmostAppBundleId();
	}

	private clearFocusReleaseTimer() {
		if (this.focusReleaseTimer !== null) {
			window.clearTimeout(this.focusReleaseTimer);
			this.focusReleaseTimer = null;
		}
	}

	private showPopout() {
		if (!this.popoutBW || this.popoutBW.isDestroyed()) return;
		void this.rememberPreviousApp();
		this.clearFocusReleaseTimer();
		this.popoutBW.setFocusable(true);
		this.popoutBW.setOpacity(this.clampedOpacity());
		this.popoutBW.setIgnoreMouseEvents(false);
		this.popoutBW.setSkipTaskbar(false);
		this.popoutBW.focus();
		this.popoutHidden = false;
	}

	private clearPendingOpen() {
		if (this.pendingOpenTimer !== null) {
			window.clearTimeout(this.pendingOpenTimer);
			this.pendingOpenTimer = null;
		}
		this.pendingOpen = false;
	}

	/**
	 * False once the popout window is closed. Closing drops the Electron
	 * remote context, so calls on the old BrowserWindow handle throw. Check
	 * the DOM window first and treat any throw as closed.
	 */
	private isPopoutAlive(): boolean {
		const win = this.captureWindow?.win;
		if (!win || win.closed || !this.popoutBW) return false;
		try {
			return !this.popoutBW.isDestroyed();
		} catch {
			return false;
		}
	}

	private resetState() {
		this.clearGlass();
		this.detachBoundsListener();
		this.removeDockToggles();
		this.captureWindow = null;
		this.contentLeaf = null;
		this.clearFocusReleaseTimer();
		this.popoutBW = null;
		this.popoutHidden = false;
		this.clearPendingOpen();
	}

	private attachBoundsListener(bw: ElectronBrowserWindow) {
		const handler = () => {
			if (this.boundsSaveTimer !== null) {
				window.clearTimeout(this.boundsSaveTimer);
			}
			this.boundsSaveTimer = window.setTimeout(() => {
				this.boundsSaveTimer = null;
				if (!this.popoutBW || this.popoutBW.isDestroyed()) return;
				if (this.popoutHidden) return;
				const b = this.popoutBW.getBounds();
				this.settings.bounds = { x: b.x, y: b.y, width: b.width, height: b.height };
				void this.saveSettings();
			}, 400);
		};
		this.boundsListener = handler;
		bw.on("resize", handler);
		bw.on("moved", handler);
	}

	private detachBoundsListener() {
		if (this.boundsSaveTimer !== null) {
			window.clearTimeout(this.boundsSaveTimer);
			this.boundsSaveTimer = null;
			if (this.popoutBW && this.isPopoutAlive() && !this.popoutHidden) {
				try {
					const b = this.popoutBW.getBounds();
					this.settings.bounds = { x: b.x, y: b.y, width: b.width, height: b.height };
					void this.saveSettings();
				} catch {
					/* ignore */
				}
			}
		}
		if (this.popoutBW && this.boundsListener && this.isPopoutAlive()) {
			try {
				this.popoutBW.off("resize", this.boundsListener);
				this.popoutBW.off("moved", this.boundsListener);
			} catch {
				/* ignore */
			}
		}
		this.boundsListener = null;
	}

	private async resolveDailyNote() {
		const internal = (this.app as unknown as {
			internalPlugins: { getPluginById(id: string): { instance?: { options?: { folder?: string; format?: string; template?: string } } } | null };
		}).internalPlugins.getPluginById("daily-notes");
		const opts = internal?.instance?.options ?? {};
		const format = opts.format || "YYYY-MM-DD";
		const folder = opts.folder || "";
		const filename = window.moment().format(format);
		const path = normalizePath(folder ? `${folder}/${filename}.md` : `${filename}.md`);
		let file = this.app.vault.getFileByPath(path);
		if (!file) {
			const dir = path.substring(0, path.lastIndexOf("/"));
			if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
				await this.app.vault.createFolder(dir);
			}
			let body = "";
			if (opts.template) {
				const tplPath = normalizePath(opts.template.endsWith(".md") ? opts.template : `${opts.template}.md`);
				const tpl = this.app.vault.getFileByPath(tplPath);
				if (tpl) body = await this.app.vault.read(tpl);
			}
			file = await this.app.vault.create(path, body);
		}
		return file;
	}

	/** Loads whatever the capture mode says into the given leaf. */
	private async applyCapture(leaf: WorkspaceLeaf) {
		if (this.settings.mode === "active") {
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile) {
				await leaf.openFile(activeFile);
			}
		} else if (this.settings.mode === "fixed") {
			const filePath = normalizePath(this.settings.fixedNotePath);
			let file = this.app.vault.getFileByPath(filePath);
			if (!file) {
				const folder = filePath.substring(0, filePath.lastIndexOf("/"));
				if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
					await this.app.vault.createFolder(folder);
				}
				file = await this.app.vault.create(filePath, "");
			}
			await leaf.openFile(file);
		} else if (this.settings.mode === "daily") {
			const file = await this.resolveDailyNote();
			if (file) await leaf.openFile(file);
		} else if (this.settings.mode === "view") {
			const type = this.settings.captureView;
			if (type && this.isViewRegistered(type)) {
				await leaf.setViewState({ type, active: true });
			} else {
				new Notice(`Floating Notes: view "${type || "(none)"}" is not available. Is its plugin enabled?`);
				const file = await this.resolveDailyNote();
				if (file) await leaf.openFile(file);
			}
		} else if (this.settings.mode === "new") {
			const folder = normalizePath(this.settings.newNoteFolder);
			if (!this.app.vault.getAbstractFileByPath(folder)) {
				await this.app.vault.createFolder(folder);
			}
			const title = `Floating Note ${window.moment().format("YYYY-MM-DD HHmmss")}`;
			const file = await this.app.vault.create(normalizePath(`${folder}/${title}.md`), "");
			await leaf.openFile(file);
		}
	}

	async toggleCapture() {
		// A trigger can arrive while Obsidian is still starting up (the local
		// server is listening before the workspace exists). Run it once ready.
		if (!this.app.workspace.layoutReady) {
			this.queuedToggle = true;
			return;
		}

		if (this.captureWindow && !this.isPopoutAlive()) {
			// Closed with the window's close button. Forget it and open a fresh
			// popout below, instead of acting on the dead one.
			this.resetState();
		}

		if (this.captureWindow) {
			if (!this.popoutBW) return;
			this.closeDuplicatePopouts();
			if (!this.popoutHidden) {
				this.hidePopout();
			} else {
				if (this.settings.reapplyOnShow) {
					const leaf = this.hostLeaf();
					if (leaf) await this.applyCapture(leaf);
					this.markContentViewAsNavigation();
				}
				this.showPopout();
			}
			return;
		}

		if (this.pendingOpen) return;
		const lost = this.ownPopouts()[0];
		if (lost) {
			// Still open but no longer followed. Pick it up, do not add another.
			this.adoptPopout(lost, { restoreBounds: false, focus: true });
			return;
		}
		await this.openPopout((leaf) => this.applyCapture(leaf));
	}

	private async openPopout(fill: (leaf: WorkspaceLeaf) => Promise<unknown>) {
		if (this.pendingOpen) return;
		this.pendingOpen = true;
		// Safety net: if "window-open" never arrives, do not block future toggles.
		this.pendingOpenTimer = window.setTimeout(() => {
			this.pendingOpenTimer = null;
			this.pendingOpen = false;
		}, 5000);

		this.previousApp = await frontmostAppBundleId();
		const leaf = this.openPopoutLeaf();
		this.contentLeaf = leaf;
		this.trackLeaf(leaf);

		await fill(leaf);
		this.markContentViewAsNavigation();

		await this.applySidePanelSetting();
	}
}

/** One setting. Shared by the declarative API and the older display(). */
interface SettingRow {
	name: string;
	desc: string | DocumentFragment;
	visible?: boolean | (() => boolean);
	render: (setting: Setting) => void;
}

class FloatingNotesSettingTab extends PluginSettingTab {
	plugin: FloatingNotesPlugin;

	constructor(app: App, plugin: FloatingNotesPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/** Every registered view, minus the ones that hold a file. */
	private panelViewOptions(): Record<string, string> {
		const types = this.plugin.registeredViewTypes();
		for (const fallback of [LEFT_PANEL_VIEW, RIGHT_PANEL_VIEW]) {
			if (!types.includes(fallback)) types.push(fallback);
		}
		const options: Record<string, string> = {};
		for (const type of types.sort()) {
			options[type] = type.replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
		}
		return options;
	}

	private panelViewRow(side: DockSide): SettingRow {
		return {
			name: side === "left" ? "Left panel view" : "Right panel view",
			desc: `Which view runs in the ${side} panel. Any installed view works, including other plugins'.`,
			visible: () => this.plugin.settings.showSidePanel,
			render: (setting) => {
				setting.addDropdown((dropdown) =>
					dropdown
						.addOptions(this.panelViewOptions())
						.setValue(this.plugin.panelView(side))
						.onChange(async (value) => {
							if (side === "left") this.plugin.settings.leftPanelView = value;
							else this.plugin.settings.rightPanelView = value;
							await this.plugin.saveSettings();
							await this.plugin.applySidePanelSetting();
						})
				);
			},
		};
	}

	private throttlingDesc(): DocumentFragment {
		const frag = new DocumentFragment();
		frag.append(
			"Stop the main window being throttled while it is minimized, so plugin content (Tasks, Dataview) still renders in the popout."
		);
		frag.createEl("br");
		frag.createSpan({
			cls: "mod-warning",
			text: "Warning: this keeps the main window ticking in the background, so idle CPU and battery use go up slightly.",
		});
		return frag;
	}

	private rows(): SettingRow[] {
		const glass = process.platform === "darwin" && this.plugin.settings.frostedGlass;
		const captureViews = this.panelViewOptions();
		const captureView = this.plugin.settings.captureView;
		if (captureView && !(captureView in captureViews)) {
			captureViews[captureView] = `${captureView} (not available)`;
		}

		return [
			{
				name: "Capture mode",
				desc: "What to show when opening the capture window",
				render: (setting) => {
					setting.addDropdown((dropdown) =>
						dropdown
							.addOption("active", "Current active note")
							.addOption("fixed", "Fixed note")
							.addOption("new", "Create new note every time")
							.addOption("daily", "Today's daily note")
							.addOption("view", "Plugin view")
							.setValue(this.plugin.settings.mode)
							.onChange(async (value) => {
								this.plugin.settings.mode = value as CaptureMode;
								await this.plugin.saveSettings();
								this.redraw();
							})
					);
				},
			},
			{
				name: "Fixed note path",
				desc: "Path to the note to always open (e.g. Inbox.md)",
				visible: () => this.plugin.settings.mode === "fixed",
				render: (setting) => {
					setting.addText((text) =>
						text
							.setPlaceholder("Inbox.md")
							.setValue(this.plugin.settings.fixedNotePath)
							.onChange(async (value) => {
								this.plugin.settings.fixedNotePath = value;
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "Capture view",
				desc: "View to open in the popout, e.g. a plugin such as Journal View or Calendar",
				visible: () => this.plugin.settings.mode === "view",
				render: (setting) => {
					setting.addDropdown((dropdown) =>
						dropdown
							.addOption("", "Select a view")
							.addOptions(captureViews)
							.setValue(this.plugin.settings.captureView)
							.onChange(async (value) => {
								this.plugin.settings.captureView = value;
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "New note folder",
				desc: "Folder where new capture notes are created",
				visible: () => this.plugin.settings.mode === "new",
				render: (setting) => {
					setting.addText((text) =>
						text
							.setPlaceholder("Inbox")
							.setValue(this.plugin.settings.newNoteFolder)
							.onChange(async (value) => {
								this.plugin.settings.newNoteFolder = value;
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "Reapply capture on show",
				desc: "Each time the popout is shown, reload the capture target (note or view) instead of keeping whatever was open last.",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.reapplyOnShow)
							.onChange(async (value) => {
								this.plugin.settings.reapplyOnShow = value;
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "Always on top",
				desc: "Keep the popout above all other apps",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.alwaysOnTop)
							.onChange(async (value) => {
								this.plugin.settings.alwaysOnTop = value;
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "Show on all spaces",
				desc: "Keep the popout visible after switching macOS spaces, including over full-screen apps. Has no effect on Windows.",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.visibleOnAllSpaces)
							.onChange(async (value) => {
								this.plugin.settings.visibleOnAllSpaces = value;
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "Hide tab bar",
				desc: "Hide the tab bar in the popout. A thin strip at the top stays draggable so the window can still be moved.",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.hideTabBar)
							.onChange(async (value) => {
								this.plugin.settings.hideTabBar = value;
								await this.plugin.saveSettings();
								this.plugin.applyTabBarSetting();
								await this.plugin.applySidePanelSetting();
							})
					);
				},
			},
			{
				name: "Show side panels",
				desc: "Add file explorer (left) and backlinks (right) panels to the popout, with toggle buttons in its top corners.",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.showSidePanel)
							.onChange(async (value) => {
								this.plugin.settings.showSidePanel = value;
								await this.plugin.saveSettings();
								await this.plugin.applySidePanelSetting();
								this.redraw();
							})
					);
				},
			},
			this.panelViewRow("left"),
			this.panelViewRow("right"),
			{
				name: "Keep the main window awake",
				desc: this.throttlingDesc(),
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.disableBackgroundThrottling)
							.onChange(async (value) => {
								this.plugin.settings.disableBackgroundThrottling = value;
								await this.plugin.saveSettings();
								this.plugin.applyBackgroundThrottling();
							})
					);
				},
			},
			{
				name: "Frosted glass",
				desc: "Blur what is behind the popout. Text stays fully opaque. Replaces window opacity while on.",
				visible: process.platform === "darwin",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.frostedGlass)
							.onChange(async (value) => {
								this.plugin.settings.frostedGlass = value;
								this.plugin.updateGlass();
								await this.plugin.saveSettings();
								this.redraw();
							})
					);
				},
			},
			{
				name: "Frosted glass tint",
				desc: "How much theme color covers the blur. 100% is solid.",
				visible: process.platform === "darwin",
				render: (setting) => {
					setting.addSlider((slider) =>
						slider
							.setLimits(0, 100, 5)
							.setValue(this.plugin.settings.glassTint)
							.setDynamicTooltip()
							.onChange(async (value) => {
								this.plugin.settings.glassTint = value;
								this.plugin.updateGlass();
								await this.plugin.saveSettings();
							})
					);
				},
			},
			{
				name: "Window opacity",
				desc: glass ? "Not used while frosted glass is on. Adjust the tint instead." : "Transparency of the floating window (0.2–1.0)",
				render: (setting) => {
					setting.addSlider((slider) =>
						slider
							.setLimits(0.2, 1, 0.05)
							.setDisabled(glass)
							.setValue(this.plugin.settings.opacity)
							.setDynamicTooltip()
							.onChange(async (value) => {
								this.plugin.settings.opacity = value;
								await this.plugin.saveSettings();
								this.plugin.applyOpacity();
							})
					);
				},
			},
			{
				name: "Server port",
				desc: "Local port for external triggers (e.g. Raycast). Restart plugin after changing.",
				render: (setting) => {
					setting.addText((text) =>
						text
							.setValue(String(this.plugin.settings.port))
							.onChange(async (value) => {
								const port = parseInt(value);
								if (!isNaN(port) && port > 1024 && port < 65535) {
									this.plugin.settings.port = port;
									await this.plugin.saveSettings();
								}
							})
					);
				},
			},
		];
	}

	/** Obsidian 1.13 and later render and search the settings from this. */
	getSettingDefinitions(): SettingRow[] {
		return this.rows();
	}

	/** Older versions call this instead. */
	display() {
		const { containerEl } = this;
		containerEl.empty();
		for (const row of this.rows()) {
			const visible = typeof row.visible === "function" ? row.visible() : row.visible ?? true;
			if (visible) row.render(new Setting(containerEl).setName(row.name).setDesc(row.desc));
		}
	}

	/** Draw the settings again after a change that adds, removes or alters some. */
	private redraw() {
		if (requireApiVersion("1.13.0")) this.update();
		else this.display();
	}
}
