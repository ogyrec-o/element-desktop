/*
Copyright 2022-2025 New Vector Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { app, autoUpdater, desktopCapturer, ipcMain, powerSaveBlocker, TouchBar, nativeImage, Notification, BrowserWindow, screen } from "electron";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";   
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

import IpcMainEvent = Electron.IpcMainEvent;
import { randomArray } from "./utils.js";
import { getDisplayMediaCallback, setDisplayMediaCallback } from "./displayMediaCallback.js";
import Store, { clearDataAndRelaunch } from "./store.js";

let focusHandlerAttached = false;
ipcMain.on("loudNotification", function (): void {
    if (process.platform === "win32" || process.platform === "linux") {
        if (global.mainWindow && !global.mainWindow.isFocused() && !focusHandlerAttached) {
            global.mainWindow.flashFrame(true);
            global.mainWindow.once("focus", () => {
                global.mainWindow?.flashFrame(false);
                focusHandlerAttached = false;
            });
            focusHandlerAttached = true;
        }
    }
});

let powerSaveBlockerId: number | null = null;
ipcMain.on("app_onAction", function (_ev: IpcMainEvent, payload) {
    switch (payload.action) {
        case "call_state": {
            if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
                if (payload.state === "ended") {
                    powerSaveBlocker.stop(powerSaveBlockerId);
                    powerSaveBlockerId = null;
                }
            } else {
                if (powerSaveBlockerId === null && payload.state === "connected") {
                    powerSaveBlockerId = powerSaveBlocker.start("prevent-display-sleep");
                }
            }
            break;
        }
    }
});

async function handleToastClickFromRenderer(data: any): Promise<void> {
    const { roomId, eventId } = (data || {});
    console.log("[toast] click", { roomId, eventId });

    if (global.mainWindow) {
        if (!global.mainWindow.isVisible()) global.mainWindow.show();
        global.mainWindow.focus();
    }

    // Send click to renderer and wait for an ACK; otherwise navigate as a fallback.
    const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    global.mainWindow?.webContents.send("customToastClick", { roomId, eventId, nonce });

    const fallbackTimer = setTimeout(() => {
        try {
            ipcMain.removeListener("customToastClickAck", ackHandler);
            if (!roomId) return;
            const hash = `#/room/${encodeURIComponent(roomId)}${eventId ? `/${encodeURIComponent(eventId)}` : ""}`;
            const url = `vector://vector/webapp/${hash}`;
            console.warn("[toast] no ACK → fallback loadURL", { url });
            void global.mainWindow?.loadURL(url);
        } catch (e) {
            console.error("[toast] fallback loadURL failed", e);
        }
    }, 700);

    const ackHandler = (_ev: Electron.IpcMainEvent, ackNonce: string) => {
        if (ackNonce === nonce) {
            clearTimeout(fallbackTimer);
            ipcMain.removeListener("customToastClickAck", ackHandler);
            console.log("[toast] ACK received");
        }
    };
    ipcMain.on("customToastClickAck", ackHandler);
}

// Keep compatibility with fire-and-forget send()
ipcMain.on("customToastClick", (_e, data) => { void handleToastClickFromRenderer(data); });

// invoke() variant so preload can await before closing the toast window
ipcMain.handle("customToastClick", async (_e, data) => {
    await handleToastClickFromRenderer(data);
    return true;
});

let cachedAppIconPngPath: string | undefined;
async function ensureAppIconPng(width = 64, height = 64): Promise<string | undefined> {
    try {
        const trayIconPath: string | undefined = (global as any)?.trayConfig?.icon_path;
        if (!trayIconPath) return;

        const buildDir = path.dirname(trayIconPath);
        const pngCandidate = path.join(buildDir, "icon.png");
        const srcPath = fsSync.existsSync(pngCandidate) ? pngCandidate : trayIconPath;

        const img = nativeImage.createFromPath(srcPath);
        if (img.isEmpty()) {
            console.warn("ensureAppIconPng: source image is empty:", srcPath);
            return;
        }

        if (cachedAppIconPngPath) return cachedAppIconPngPath;

        const dir = path.join(app.getPath("userData"), "notification-avatars");
        await fs.mkdir(dir, { recursive: true });

        const out = path.join(dir, "element-appicon.png");
        const png = img.resize({ width, height }).toPNG();
        await fs.writeFile(out, png);

        if (nativeImage.createFromPath(out).isEmpty()) {
            console.warn("ensureAppIconPng: written PNG is empty:", out);
            return;
        }

        cachedAppIconPngPath = out;
        return out;
    } catch (e) {
        console.warn("ensureAppIconPng error", e);
        return;
    }
}

let cachedAppIconDataUrl44: string | undefined;
async function getAppIconDataUrl(size = 44): Promise<string | undefined> {
    try {
        const pngPath = await ensureAppIconPng(64, 64); // generate once, resize down
        if (!pngPath) return undefined;

        const img = nativeImage.createFromPath(pngPath);
        if (img.isEmpty()) return undefined;

        if (size === 44 && cachedAppIconDataUrl44) return cachedAppIconDataUrl44;

        const data = img.resize({ width: size, height: size }).toDataURL();
        if (size === 44) cachedAppIconDataUrl44 = data;
        return data;
    } catch {
        return undefined;
    }
}

function escXml(s = ""): string {
    return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]!));
}

// Ask renderer once and resolve, with a small timeout
async function askRendererOnce<T = any>(channel: string, timeoutMs = 1500): Promise<T | undefined> {
    return new Promise((resolve) => {
        const handler = (_ev: any, value: T) => {
            clearTimeout(t);
            ipcMain.removeListener(channel, handler);
            resolve(value);
        };
        const t = setTimeout(() => {
            ipcMain.removeListener(channel, handler);
            resolve(undefined);
        }, timeoutMs);

        ipcMain.on(channel, handler);
        global.mainWindow?.webContents.send(channel);
    });
}

function hashName(s: string): string {
    return crypto.createHash("sha1").update(s).digest("hex");
}

function withSearchParam(u: string, k: string, v: string): string {
    try {
        const url = new URL(u);
        url.searchParams.set(k, v);
        return url.toString();
    } catch {
        return u;
    }
}

function toDownloadUrl(u: string): string {
    try {
        const url = new URL(u);
        url.search = "";
        url.pathname = url.pathname.replace("/thumbnail/", "/download/");
        return url.toString();
    } catch {
        return u;
    }
}

function parseMediaPath(u: string): { base: string; server?: string; mediaId?: string; isThumb: boolean } {
    try {
        const url = new URL(u);
        const seg = url.pathname.split("/").filter(Boolean);
        const i = seg.findIndex((s) => s === "thumbnail" || s === "download");
        const isThumb = seg[i] === "thumbnail";
        const server = seg[i + 1];
        const mediaId = seg[i + 2];
        return { base: `${url.protocol}//${url.host}`, server, mediaId, isThumb };
    } catch {
        return { base: u, isThumb: false };
    }
}

function mxcToHttpBases(mxc: string, homeserverBase: string) {
    const m = mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/);
    if (!m) return null;
    const [, server, mediaId] = m;
    const hsBase = homeserverBase.replace(/\/+$/, "");
    const originBase = `https://${server}`;
    return { server, mediaId, hsBase, originBase };
}

async function ensureAvatarPngFromUrl(url: string, size = 64): Promise<string | undefined> {
    try {
        const dir = path.join(app.getPath("userData"), "notification-avatars");
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, `avatar-${hashName(url)}-${size}.png`);
        if (fsSync.existsSync(file) && fsSync.statSync(file).size > 0) return file;

        // data: URL → write as-is (resized)
        if (url.startsWith("data:")) {
            const img = nativeImage.createFromDataURL(url);
            if (!img.isEmpty()) {
                const png = img.resize({ width: size, height: size }).toPNG();
                await fs.writeFile(file, png);
                if (!nativeImage.createFromPath(file).isEmpty()) return file;
            } else {
                console.warn("ensureAvatarPngFromUrl: empty data URL image");
            }
            return undefined;
        }

        const homeserverBase = (await askRendererOnce<string>("homeserverUrl")) || "";
        const webBase = (await askRendererOnce<string>("webBaseUrl")) || "";
        const candidates: string[] = [];
        const tried = new Set<string>();
        const isMediaProxy = /\/_matrix\/media_proxy\//.test(url);

        if (url.startsWith("mxc://")) {
            const bases = mxcToHttpBases(url, homeserverBase);
            if (bases) {
                const { server, mediaId, hsBase, originBase } = bases;
                const qs = `?width=${size}&height=${size}&method=crop&allow_remote=1&allow_redirect=true`;
                candidates.push(
                    `${hsBase}/_matrix/media/v3/thumbnail/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}${qs}`,
                    `${hsBase}/_matrix/media/v3/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
                    `${originBase}/_matrix/media/v3/thumbnail/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}${qs}`,
                    `${originBase}/_matrix/media/v3/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
                );
                if (webBase) {
                    const base = webBase.replace(/\/+$/, "");
                    candidates.push(
                        `${base}/_matrix/media_proxy/unstable/thumbnail/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}${qs}`,
                        `${base}/_matrix/media_proxy/unstable/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
                    );
                }
            }
        } else {
            const { base, isThumb, server, mediaId } = parseMediaPath(url);
            const hsBase = (await askRendererOnce<string>("homeserverUrl"))?.replace(/\/+$/, "") || "";

            candidates.push(url); // always try original

            if (!isMediaProxy) {
                if (isThumb) candidates.push(withSearchParam(url, "allow_remote", "1"));
                candidates.push(toDownloadUrl(url));

                if (hsBase && hsBase !== base) {
                    const withBase = (p: string) => p.replace(base, hsBase);
                    candidates.push(withBase(url));
                    if (isThumb) candidates.push(withSearchParam(withBase(url), "allow_remote", "1"));
                    candidates.push(withBase(toDownloadUrl(url)));
                }

                if (server && mediaId) {
                    const qs = `?width=${size}&height=${size}&method=crop&allow_remote=1&allow_redirect=true`;
                    candidates.push(
                        `https://${encodeURIComponent(server)}/_matrix/media/v3/thumbnail/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}${qs}`,
                        `https://${encodeURIComponent(server)}/_matrix/media/v3/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
                    );
                    if (webBase) {
                        const base2 = webBase.replace(/\/+$/, "");
                        candidates.push(
                            `${base2}/_matrix/media_proxy/unstable/thumbnail/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}${qs}`,
                            `${base2}/_matrix/media_proxy/unstable/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
                        );
                    }
                }
            }
        }

        for (const u of candidates) {
            if (!u || tried.has(u)) continue;
            tried.add(u);

            const isMatrixMedia = /\/_matrix\/media\//.test(u);

            const fetchOnce = async (withAuth: boolean) => {
                const headers: Record<string, string> = {};
                if (withAuth) {
                    const token = await askRendererOnce<string>("userAccessToken");
                    if (token) headers.Authorization = `Bearer ${token}`;
                }
                return fetch(u, { headers });
            };

            let resp = await fetchOnce(false);

            // Retry with auth on 401/403, or 404 on Matrix media (MSC3916)
            if (!resp.ok && (resp.status === 401 || resp.status === 403 || (resp.status === 404 && isMatrixMedia))) {
                const respAuth = await fetchOnce(true);
                if (respAuth.ok) resp = respAuth;
            }

            if (!resp.ok) {
                console.warn("ensureAvatarPngFromUrl candidate failed:", u, resp.status);
                continue;
            }

            const buf = Buffer.from(await resp.arrayBuffer());
            const img = nativeImage.createFromBuffer(buf);
            const png = img.isEmpty() ? buf : img.resize({ width: size, height: size }).toPNG();

            await fs.writeFile(file, png);
            if (!nativeImage.createFromPath(file).isEmpty()) return file;
        }

        return undefined;
    } catch (e) {
        console.warn("ensureAvatarPngFromUrl failed", e);
        return undefined;
    }
}

let toastWins: BrowserWindow[] = [];
const TOAST_W = 360;
const TOAST_H = 100;
const TOAST_GAP = 12;
const TOAST_MARGIN = 16;

function layoutToasts(): void {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const x = display.workArea.x + display.workArea.width - TOAST_W - TOAST_MARGIN;
    let y = display.workArea.y + display.workArea.height - TOAST_MARGIN - TOAST_H;
    for (const w of toastWins) {
        if (w.isDestroyed()) continue;
        w.setBounds({ x, y, width: TOAST_W, height: TOAST_H });
        y -= TOAST_H + TOAST_GAP;
    }
}

// HTML-escape helper for inline template
function escHtml(s = ""): string {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

ipcMain.on("ipcCall", async function (_ev: IpcMainEvent, payload) {
    const store = Store.instance;
    if (!global.mainWindow || !store) return;

    const args = payload.args || [];
    let ret: any;

    switch (payload.name) {
        case "winToast": {
            if (process.platform !== "win32") { ret = false; break; }
            const { title, body, launchArg, avatarCandidates } = args[0] || {};
            try {
                let imagePath: string | undefined;

                // Try avatar candidates first, fall back to app icon
                if (Array.isArray(avatarCandidates)) {
                    for (const a of avatarCandidates) {
                        if (!a) continue;
                        const p = await ensureAvatarPngFromUrl(String(a), 64);
                        if (p) { imagePath = p; break; }
                    }
                }
                if (!imagePath) imagePath = await ensureAppIconPng(64, 64);

                const imageTag = imagePath
                    ? `<image placement="appLogoOverride" hint-crop="circle" src="file:///${imagePath.replace(/\\/g, "/")}"/>`
                    : "";

                const toastXml = `
                <toast launch="${escXml(launchArg || "element://focus")}">
                <visual><binding template="ToastGeneric">
                    ${imageTag}
                    <text>${escXml(title || "")}</text>
                    <text>${escXml(body || "")}</text>
                </binding></visual>
                </toast>`.trim();

                const n = new Notification({ toastXml });
                n.on("show", () => console.log("[winToast] SHOWN (avatar/appLogo)"));
                n.on("failed", (_e, err) => console.error("[winToast] FAILED:", err));
                n.show();

                ret = true;
            } catch (e) {
                console.error("[winToast] error", e);
                ret = false;
            }
            break;
        }
        case "getUpdateFeedUrl":
            ret = autoUpdater.getFeedURL();
            break;
        case "setLanguage":
            global.appLocalization.setAppLocale(args[0]);
            break;
        case "getAppVersion":
            ret = app.getVersion();
            break;
        case "focusWindow":
            if (global.mainWindow.isMinimized()) {
                global.mainWindow.restore();
            } else {
                global.mainWindow.show();
                global.mainWindow.focus();
            }
            break;

        case "navigateBack":
            if (global.mainWindow.webContents.canGoBack()) {
                global.mainWindow.webContents.goBack();
            }
            break;
        case "navigateForward":
            if (global.mainWindow.webContents.canGoForward()) {
                global.mainWindow.webContents.goForward();
            }
            break;
        case "setSpellCheckEnabled":
            if (typeof args[0] !== "boolean") return;

            global.mainWindow.webContents.session.setSpellCheckerEnabled(args[0]);
            store.set("spellCheckerEnabled", args[0]);
            break;

        case "getSpellCheckEnabled":
            ret = store.get("spellCheckerEnabled");
            break;

        case "setSpellCheckLanguages":
            try {
                global.mainWindow.webContents.session.setSpellCheckerLanguages(args[0]);
            } catch (er) {
                console.log("There were problems setting the spellcheck languages", er);
            }
            break;

        case "getSpellCheckLanguages":
            ret = global.mainWindow.webContents.session.getSpellCheckerLanguages();
            break;
        case "getAvailableSpellCheckLanguages":
            ret = global.mainWindow.webContents.session.availableSpellCheckerLanguages;
            break;

        case "getPickleKey":
            try {
                ret = await store.getSecret(`${args[0]}|${args[1]}`);
            } catch {
                // if an error is thrown (e.g. keytar can't connect to the keychain),
                // then return null, which means the default pickle key will be used
                ret = null;
            }
            break;

        case "createPickleKey":
            try {
                const pickleKey = await randomArray(32);
                await store.setSecret(`${args[0]}|${args[1]}`, pickleKey);
                ret = pickleKey;
            } catch (e) {
                console.error("Failed to create pickle key", e);
                ret = null;
            }
            break;

        case "destroyPickleKey":
            try {
                await store.deleteSecret(`${args[0]}|${args[1]}`);
            } catch (e) {
                console.error("Failed to destroy pickle key", e);
            }
            break;
        case "getDesktopCapturerSources":
            ret = (await desktopCapturer.getSources(args[0])).map((source) => ({
                id: source.id,
                name: source.name,
                thumbnailURL: source.thumbnail.toDataURL(),
            }));
            break;
        case "callDisplayMediaCallback":
            await getDisplayMediaCallback()?.({ video: args[0] });
            setDisplayMediaCallback(null);
            ret = null;
            break;

        case "clearStorage":
            await clearDataAndRelaunch(global.mainWindow.webContents.session);
            return; // the app is about to stop, we don't need to reply to the IPC

        case "breadcrumbs": {
            if (process.platform === "darwin") {
                const { TouchBarPopover, TouchBarButton } = TouchBar;

                const recentsBar = new TouchBar({
                    items: args[0].map((r: { roomId: string; avatarUrl: string | null; initial: string }) => {
                        const defaultColors = ["#0DBD8B", "#368bd6", "#ac3ba8"];
                        let total = 0;
                        for (let i = 0; i < r.roomId.length; ++i) {
                            total += r.roomId.charCodeAt(i);
                        }

                        const button = new TouchBarButton({
                            label: r.initial,
                            backgroundColor: defaultColors[total % defaultColors.length],
                            click: (): void => {
                                void global.mainWindow?.loadURL(`vector://vector/webapp/#/room/${r.roomId}`);
                            },
                        });
                        if (r.avatarUrl) {
                            void fetch(r.avatarUrl)
                                .then((resp) => {
                                    if (!resp.ok) return;
                                    return resp.arrayBuffer();
                                })
                                .then((arrayBuffer) => {
                                    if (!arrayBuffer) return;
                                    const buffer = Buffer.from(arrayBuffer);
                                    button.icon = nativeImage.createFromBuffer(buffer);
                                    button.label = "";
                                    button.backgroundColor = "";
                                });
                        }
                        return button;
                    }),
                });

                const touchBar = new TouchBar({
                    items: [
                        new TouchBarPopover({
                            label: "Recents",
                            showCloseButton: true,
                            items: recentsBar,
                        }),
                    ],
                });
                global.mainWindow.setTouchBar(touchBar);
            }
            break;
        }

        case "customToast": {
            const { title, body, avatar, roomId, eventId, showInfo } = args[0] || {};
            try {
                console.log("[toast] spawn", { title, hasAvatar: !!avatar, roomId, eventId, showInfo });

                // Close previous toasts (if any)
                for (const w of toastWins) { try { w.close(); } catch {} }
                toastWins = [];

                const win = new BrowserWindow({
                    width: TOAST_W,
                    height: TOAST_H,
                    frame: false,
                    transparent: true,
                    alwaysOnTop: true,
                    resizable: false,
                    movable: false,
                    skipTaskbar: true,
                    focusable: true,
                    show: false,
                    backgroundColor: "#00000000",
                    webPreferences: {
                        sandbox: true,
                        nodeIntegration: false,
                        contextIsolation: true,
                        preload: path.join(__dirname, "preload-toast.cjs"),
                        backgroundThrottling: false,
                    },
                });

                // Diagnostics
                win.webContents.on("did-finish-load", () => console.log("[toast] did-finish-load"));
                win.webContents.on("did-fail-load", (_e, code, desc, url) => console.error("[toast] did-fail-load", { code, desc, url }));
                win.webContents.on("render-process-gone", (_e, details) => console.error("[toast] renderer gone", details));
                win.on("unresponsive", () => console.warn("[toast] unresponsive"));

                toastWins.unshift(win);
                layoutToasts();

                const bg = "#12171f";
                const fg = "#e8e9ea";
                const sub = "#9aa3ad";

                // Brand fallback when sender info is hidden by settings
                const brand = (global as any)?.trayConfig?.brand || "Element";

                // If info is hidden or both title+body are empty — show brand & app icon
                const concealInfo = showInfo === false || (!title && !body);
                const finalTitle = concealInfo ? brand : String(title ?? "");
                const finalBody  = String(body ?? "");

                const safeTitle = escHtml(finalTitle);
                const safeBody  = escHtml(finalBody);

                // Only allow data: images due to CSP; otherwise use app icon
                let imgSrc: string | undefined;
                if (!concealInfo && typeof avatar === "string" && avatar.startsWith("data:")) {
                    imgSrc = avatar;
                } else {
                    imgSrc = await getAppIconDataUrl(44);
                }

                const avatarHtml = imgSrc ? `<img src="${imgSrc}" alt="">` : "";

                const html = `
                <!doctype html><html><head><meta charset="utf-8">
                <meta http-equiv="Content-Security-Policy"
                    content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
                <style>
                :root { --bg:${bg}; --fg:${fg}; --sub:${sub}; }
                html,body{ margin:0; padding:0; background:transparent; }
                .card{
                    box-sizing:border-box; width:${TOAST_W}px; height:${TOAST_H}px;
                    background:var(--bg); color:var(--fg);
                    font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
                    border-radius:12px; box-shadow:0 8px 24px rgba(0,0,0,.32);
                    display:flex; gap:12px; align-items:center; padding:12px;
                    position:relative; cursor:pointer; -webkit-app-region: no-drag;
                }
                .avatar{ width:44px; height:44px; border-radius:50%; background:#2b2f36; overflow:hidden; flex:0 0 44px; }
                .avatar>img{ width:100%; height:100%; object-fit:cover }
                .title{ font-weight:600; font-size:14px; line-height:18px; }
                .body{ font-size:13px; color:var(--sub); margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                .x{
                    position:absolute; right:8px; top:6px; z-index:2;
                    color:#88919b; font-size:14px; cursor:pointer; background:none; border:0;
                }
                .x:hover{ color:#c4c9cf }
                </style></head>
                <body>
                <div class="card" id="card" role="button" tabindex="0"
                    data-room-id="${escHtml(String(roomId || ""))}"
                    data-event-id="${escHtml(String(eventId || ""))}">
                    <div class="avatar">${avatarHtml}</div>
                    <div style="flex:1 1 auto;">
                    <div class="title">${safeTitle}</div>
                    <div class="body">${safeBody}</div>
                    </div>
                    <button class="x" id="x" aria-label="Dismiss" type="button">✕</button>
                </div>
                </body></html>
                `.trim();

                const show = () => {
                    try {
                        if (win.isDestroyed()) return;
                        if (typeof (win as any).showInactive === "function") {
                            (win as any).showInactive();
                        } else {
                            win.show();
                        }
                        console.log("[toast] shown");
                    } catch (e) {
                        console.error("[toast] show() failed", e);
                    }
                };

                win.webContents.once("did-finish-load", show);
                win.once("ready-to-show", show);

                await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

                win.on("closed", () => {
                    console.log("[toast] window closed");
                    toastWins = toastWins.filter((w) => w !== win);
                    layoutToasts();
                });

                ret = true;
            } catch (e) {
                console.error("[customToast] error", e);
                ret = false;
            }
            break;
        }

        default:
            global.mainWindow.webContents.send("ipcReply", {
                id: payload.id,
                error: "Unknown IPC Call: " + payload.name,
            });
            return;
    }

    global.mainWindow?.webContents.send("ipcReply", {
        id: payload.id,
        reply: ret,
    });
});

ipcMain.handle("getConfig", () => global.vectorConfig);

const initialisePromiseWithResolvers = Promise.withResolvers<void>();
export const initialisePromise = initialisePromiseWithResolvers.promise;

ipcMain.once("initialise", () => {
    initialisePromiseWithResolvers.resolve();
});
