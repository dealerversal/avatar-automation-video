// src/services/liveBrowserManager.js
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { closeSharedContext } from '../tools/googleFxFlow.js';

async function getChromium() {
    // Prefer stealth-patched Playwright if installed on VPS, otherwise standard playwright
    for (const pkg of ['patchright', 'rebrowser-playwright', 'playwright']) {
        try {
            const mod = await import(pkg);
            if (mod?.chromium) return mod.chromium;
        } catch {
            // try next
        }
    }
    const pw = await import('playwright');
    return pw.chromium;
}

const GOOGLE_FX_URL = 'https://flow.google.com/';
const GOOGLE_SIGNIN_URL = 'https://accounts.google.com/signin/v2/identifier?continue=' + encodeURIComponent(GOOGLE_FX_URL);
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;
const IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes idle auto-cleanup

function cleanStaleLocks(profileDir) {
    if (!existsSync(profileDir)) return;
    const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort'];
    for (const file of lockFiles) {
        const lockPath = path.join(profileDir, file);
        if (existsSync(lockPath)) {
            try {
                rmSync(lockPath, { force: true });
            } catch {
                // ignore
            }
        }
    }
}

function normalizeCookie(cookie) {
    const clean = {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain || '.google.com',
        path: cookie.path || '/',
        expires: cookie.expires && cookie.expires > 0 ? cookie.expires : Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
        httpOnly: Boolean(cookie.httpOnly),
        secure: Boolean(cookie.secure),
    };
    if (['Strict', 'Lax', 'None'].includes(cookie.sameSite)) {
        clean.sameSite = cookie.sameSite;
    }
    return clean;
}

class LiveBrowserManager {
    constructor() {
        this.context = null;
        this.pages = [];
        this.activePage = null;
        this.cdpSession = null;
        this.isStarting = false;
        this.subscribers = new Set();
        this.lastFrameBase64 = null;
        this.lastFrameAt = 0;
        this.lastBroadcastAt = 0;
        this.automationState = 'idle'; // 'idle' | 'starting' | 'running' | 'automating' | 'waiting_for_user' | 'authenticated' | 'error'
        this.stepMessage = '';
        this.logs = [];
        this.abortRequested = false;
        this.idleTimer = null;
        this.heartbeatTimer = null;
        this.fallbackShotTimer = null;
        this.googleUser = null;
        this.activeProxyServer = null;
    }

    isActive() {
        return Boolean(this.context);
    }

    _touchIdleTimer() {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        if (!this.context) return;
        this.idleTimer = setTimeout(() => {
            logger.warn('[LiveBrowser] Idle timeout reached (15m) — closing live browser to release profile lock.');
            this._addLog('Idle timeout reached — closing live browser session.', 'warn');
            this.stop().catch(() => {});
        }, IDLE_TIMEOUT_MS);
    }

    _addLog(message, level = 'info') {
        const entry = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            time: new Date().toISOString(),
            level,
            message,
        };
        this.logs.push(entry);
        if (this.logs.length > 80) {
            this.logs = this.logs.slice(-80);
        }
        this.stepMessage = message;
        this._broadcastStatus();
    }

    _getTabsSummary() {
        return this.pages
            .filter((p) => p && !p.isClosed())
            .map((p, idx) => ({
                index: idx,
                url: p.url() || '',
                active: p === this.activePage,
            }));
    }

    async _getStatusPayload(includeFrame = false) {
        let url = '';
        let title = '';
        if (this.activePage && !this.activePage.isClosed()) {
            try {
                url = this.activePage.url() || '';
                title = await this.activePage.title().catch(() => '');
            } catch {
                // ignore
            }
        }
        const payload = {
            active: Boolean(this.context),
            url,
            title,
            automationState: this.automationState,
            stepMessage: this.stepMessage,
            logs: this.logs,
            tabs: this._getTabsSummary(),
            viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
            googleUser: this.googleUser,
            hasFrame: Boolean(this.lastFrameBase64),
            timestamp: Date.now(),
        };
        if (includeFrame && this.lastFrameBase64) {
            payload.frame = this.lastFrameBase64;
        }
        return payload;
    }

    _sendSseEvent(res, eventName, data) {
        try {
            if (res.writableEnded || res.destroyed) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
            this.subscribers.delete(res);
        }
    }

    async _broadcastStatus() {
        if (this.subscribers.size === 0) return;
        const payload = await this._getStatusPayload(false);
        for (const res of this.subscribers) {
            this._sendSseEvent(res, 'status', payload);
        }
    }

    _broadcastFrame(base64Data) {
        this.lastFrameBase64 = base64Data;
        this.lastFrameAt = Date.now();
        if (this.subscribers.size === 0) return;

        const now = Date.now();
        if (now - this.lastBroadcastAt < 45) return; // cap at ~22 fps
        this.lastBroadcastAt = now;

        let url = '';
        try {
            url = this.activePage && !this.activePage.isClosed() ? this.activePage.url() : '';
        } catch {
            // ignore
        }

        const payload = {
            image: base64Data,
            url,
            timestamp: now,
        };
        for (const res of this.subscribers) {
            this._sendSseEvent(res, 'frame', payload);
        }
    }

    async _applyCleanUserAgent(cdp) {
        try {
            const { userAgent, product } = await cdp.send('Browser.getVersion');
            const cleanUA = (userAgent || '').replace(/HeadlessChrome\//g, 'Chrome/');
            const major = (product?.match(/\/(\d+)\./) || cleanUA.match(/Chrome\/(\d+)\./) || [])[1] || '134';
            const isLinux = process.platform === 'linux';
            const isMac = process.platform === 'darwin';
            const arch = process.arch === 'arm64' ? 'arm' : 'x86';

            await cdp.send('Emulation.setUserAgentOverride', {
                userAgent: cleanUA,
                acceptLanguage: 'en-US,en',
                platform: isLinux ? 'Linux x86_64' : isMac ? 'MacIntel' : 'Win32',
                userAgentMetadata: {
                    brands: [
                        { brand: 'Google Chrome', version: major },
                        { brand: 'Chromium', version: major },
                        { brand: 'Not(A:Brand', version: '24' },
                    ],
                    fullVersionList: [
                        { brand: 'Google Chrome', version: `${major}.0.0.0` },
                        { brand: 'Chromium', version: `${major}.0.0.0` },
                        { brand: 'Not(A:Brand', version: '24.0.0.0' },
                    ],
                    platform: isLinux ? 'Linux' : isMac ? 'macOS' : 'Windows',
                    platformVersion: isLinux ? '6.5.0' : isMac ? '14.0.0' : '15.0.0',
                    architecture: arch,
                    model: '',
                    mobile: false,
                    bitness: '64',
                    wow64: false,
                },
            });
        } catch (err) {
            logger.warn(`[LiveBrowser] Could not apply clean UA override: ${err.message}`);
        }
    }

    async _attachScreencast(page) {
        if (!page || page.isClosed()) return;

        // Stop previous CDP screencast cleanly
        if (this.cdpSession) {
            try {
                await this.cdpSession.send('Page.stopScreencast').catch(() => {});
                await this.cdpSession.detach().catch(() => {});
            } catch {
                // ignore
            }
            this.cdpSession = null;
        }

        this.activePage = page;

        try {
            const cdp = await this.context.newCDPSession(page);
            this.cdpSession = cdp;

            await this._applyCleanUserAgent(cdp);

            cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
                cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
                this._broadcastFrame(data);
            });

            await cdp.send('Page.startScreencast', {
                format: 'jpeg',
                quality: 75,
                maxWidth: VIEWPORT_WIDTH,
                maxHeight: VIEWPORT_HEIGHT,
                everyNthFrame: 1,
            });

            // Capture one immediate screenshot so static pages render instantaneously
            const buf = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
            if (buf) {
                this._broadcastFrame(buf.toString('base64'));
            }
        } catch (err) {
            logger.warn(`[LiveBrowser] Could not attach CDP screencast: ${err.message}`);
        }

        this._broadcastStatus();
    }

    _wirePageEvents(page) {
        if (!page || page._liveWired) return;
        page._liveWired = true;
        if (!this.pages.includes(page)) {
            this.pages.push(page);
        }

        page.on('framenavigated', (frame) => {
            if (frame === page.mainFrame() && page === this.activePage) {
                this._broadcastStatus();
            }
        });

        page.on('load', async () => {
            if (page === this.activePage) {
                const buf = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
                if (buf) this._broadcastFrame(buf.toString('base64'));
                this._broadcastStatus();
            }
        });

        page.on('close', async () => {
            this.pages = this.pages.filter((p) => p && !p.isClosed());
            if (this.activePage === page) {
                const fallback = this.pages[this.pages.length - 1] || null;
                if (fallback) {
                    await this._attachScreencast(fallback);
                } else {
                    this.activePage = null;
                }
            }
            this._broadcastStatus();
        });
    }

    async subscribe(req, res) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        this.subscribers.add(res);
        this._touchIdleTimer();

        const initialStatus = await this._getStatusPayload(false);
        this._sendSseEvent(res, 'status', initialStatus);

        if (this.lastFrameBase64) {
            this._sendSseEvent(res, 'frame', {
                image: this.lastFrameBase64,
                url: initialStatus.url,
                timestamp: Date.now(),
            });
        }

        const pingTimer = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
                clearInterval(pingTimer);
                return;
            }
            try {
                res.write(': ping\n\n');
            } catch {
                clearInterval(pingTimer);
                this.subscribers.delete(res);
            }
        }, 15000);

        req.on('close', () => {
            clearInterval(pingTimer);
            this.subscribers.delete(res);
        });
    }

    async start({ url = GOOGLE_FX_URL, proxy = null } = {}) {
        this._touchIdleTimer();

        const requestedProxyServer = proxy?.server || null;
        if (this.context && requestedProxyServer && this.activeProxyServer !== requestedProxyServer) {
            await this.stop();
        }

        if (this.context && this.activePage && !this.activePage.isClosed()) {
            return await this._getStatusPayload(true);
        }

        if (this.isStarting) {
            await new Promise((r) => setTimeout(r, 1200));
            return await this._getStatusPayload(true);
        }

        this.isStarting = true;
        this.logs = [];
        this.googleUser = null;
        this.automationState = 'starting';
        this._addLog('Closing background video browser context & preparing isolated profile...');

        const profileDir = config.browser.profileDir;
        try {
            await closeSharedContext();
            if (!existsSync(profileDir)) {
                mkdirSync(profileDir, { recursive: true });
            }
            cleanStaleLocks(profileDir);

            const chromium = await getChromium();
            const isHeadless = process.env.LIVE_BROWSER_HEADLESS === 'false' ? false : config.browser.headless;

            const launchOptions = {
                headless: isHeadless,
                viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
                ignoreDefaultArgs: ['--enable-automation'],
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-blink-features=AutomationControlled',
                    '--disable-dev-shm-usage',
                    '--no-first-run',
                    '--no-default-browser-check',
                    '--password-store=basic',
                    '--lang=en-US',
                    `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
                ],
            };

            if (proxy && proxy.server) {
                launchOptions.proxy = {
                    server: proxy.server,
                    username: proxy.username || undefined,
                    password: proxy.password || undefined,
                };
                this.activeProxyServer = proxy.server;
                this._addLog(`Using proxy: ${proxy.server}`);
            } else {
                this.activeProxyServer = null;
            }

            // Launch real Chrome or full Chromium (avoiding chromium-headless-shell which Google blocks)
            let launched = false;
            for (const ch of ['chrome', 'chromium', null]) {
                try {
                    const opts = ch ? { ...launchOptions, channel: ch } : launchOptions;
                    this.context = await chromium.launchPersistentContext(profileDir, opts);
                    launched = true;
                    break;
                } catch {
                    // try next channel
                }
            }
            if (!launched || !this.context) {
                throw new Error('Could not launch Chrome or Chromium browser context.');
            }

            // Inject existing cookies.json / storageState.json if present
            const cookiesJsonPath = path.join(profileDir, 'cookies.json');
            const storageStateJsonPath = path.join(profileDir, 'storageState.json');
            if (existsSync(cookiesJsonPath)) {
                try {
                    const cData = JSON.parse(readFileSync(cookiesJsonPath, 'utf8'));
                    if (Array.isArray(cData) && cData.length > 0) {
                        await this.context.addCookies(cData.map(normalizeCookie));
                    }
                } catch {
                    // ignore
                }
            } else if (existsSync(storageStateJsonPath)) {
                try {
                    const sData = JSON.parse(readFileSync(storageStateJsonPath, 'utf8'));
                    if (Array.isArray(sData?.cookies) && sData.cookies.length > 0) {
                        await this.context.addCookies(sData.cookies.map(normalizeCookie));
                    }
                } catch {
                    // ignore
                }
            }

            this.pages = this.context.pages();
            for (const p of this.pages) {
                this._wirePageEvents(p);
            }

            this.context.on('page', async (newPage) => {
                this._wirePageEvents(newPage);
                this._addLog(`New browser tab/popup opened: ${newPage.url() || 'about:blank'}`);
                await this._attachScreencast(newPage);
            });

            this.context.on('close', () => {
                this._cleanupState();
            });

            const page = this.pages.length > 0 ? this.pages[0] : await this.context.newPage();
            this._wirePageEvents(page);
            await this._attachScreencast(page);

            this.automationState = 'running';
            this._addLog(`Browser launched. Navigating to ${url}...`);

            // Periodic fallback refresh if page hasn't repainted in >3s while subscribers are connected
            if (this.fallbackShotTimer) clearInterval(this.fallbackShotTimer);
            this.fallbackShotTimer = setInterval(async () => {
                if (!this.context || !this.activePage || this.activePage.isClosed()) return;
                if (this.subscribers.size === 0) return;
                if (Date.now() - this.lastFrameAt > 3000) {
                    const buf = await this.activePage.screenshot({ type: 'jpeg', quality: 72 }).catch(() => null);
                    if (buf) this._broadcastFrame(buf.toString('base64'));
                }
            }, 3000);

            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((navErr) => {
                this._addLog(`Navigation notice: ${navErr.message}`, 'warn');
            });

            await page.waitForTimeout(800);
            const buf = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
            if (buf) this._broadcastFrame(buf.toString('base64'));

            this._addLog(`Live browser ready at ${page.url()}`, 'success');
            return await this._getStatusPayload(true);
        } catch (err) {
            this.automationState = 'error';
            this._addLog(`Failed to launch live browser: ${err.message}`, 'error');
            await this.stop().catch(() => {});
            throw err;
        } finally {
            this.isStarting = false;
        }
    }

    async handleInput(payload = {}) {
        this._touchIdleTimer();
        if (!this.context || !this.activePage || this.activePage.isClosed()) {
            throw new Error('Live browser is not running. Launch it first.');
        }

        const page = this.activePage;
        const { type } = payload;
        const x = typeof payload.x === 'number' ? Math.max(0, Math.min(VIEWPORT_WIDTH, payload.x)) : 0;
        const y = typeof payload.y === 'number' ? Math.max(0, Math.min(VIEWPORT_HEIGHT, payload.y)) : 0;
        const button = payload.button === 'right' ? 'right' : payload.button === 'middle' ? 'middle' : 'left';

        switch (type) {
            case 'mousemove':
                await page.mouse.move(x, y);
                break;
            case 'mousedown':
                await page.mouse.move(x, y);
                await page.mouse.down({ button });
                break;
            case 'mouseup':
                await page.mouse.move(x, y);
                await page.mouse.up({ button });
                break;
            case 'click':
                await page.mouse.click(x, y, { button, clickCount: 1 });
                break;
            case 'dblclick':
                await page.mouse.click(x, y, { button, clickCount: 2 });
                break;
            case 'rightclick':
                await page.mouse.click(x, y, { button: 'right', clickCount: 1 });
                break;
            case 'wheel':
                await page.mouse.move(x, y);
                await page.mouse.wheel(Number(payload.deltaX) || 0, Number(payload.deltaY) || 0);
                break;
            case 'keydown':
                if (payload.key) await page.keyboard.down(payload.key);
                break;
            case 'keyup':
                if (payload.key) await page.keyboard.up(payload.key);
                break;
            case 'keypress':
                if (payload.key) await page.keyboard.press(payload.key);
                break;
            case 'insertText':
                if (typeof payload.text === 'string' && payload.text.length > 0) {
                    await page.keyboard.insertText(payload.text);
                }
                break;
            case 'shortcut':
                if (payload.combo) {
                    await page.keyboard.press(payload.combo);
                }
                break;
            default:
                throw new Error(`Unsupported input type: ${type}`);
        }

        // Capture a quick frame after click/key action to make UI feel immediate
        if (type !== 'mousemove') {
            setTimeout(async () => {
                if (this.activePage && !this.activePage.isClosed()) {
                    const buf = await this.activePage.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
                    if (buf) this._broadcastFrame(buf.toString('base64'));
                }
            }, 120);
        }

        return { ok: true };
    }

    async navigate(payload = {}) {
        this._touchIdleTimer();
        if (!this.context || !this.activePage || this.activePage.isClosed()) {
            throw new Error('Live browser is not running. Launch it first.');
        }

        const page = this.activePage;
        const { action, url, tabIndex } = payload;

        if (action === 'goto' && url) {
            const target = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
            this._addLog(`Navigating to ${target}...`);
            await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        } else if (action === 'back') {
            await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        } else if (action === 'forward') {
            await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        } else if (action === 'reload') {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        } else if (action === 'switchTab' && typeof tabIndex === 'number') {
            const validPages = this.pages.filter((p) => p && !p.isClosed());
            if (validPages[tabIndex]) {
                await validPages[tabIndex].bringToFront().catch(() => {});
                await this._attachScreencast(validPages[tabIndex]);
            }
        } else if (action === 'closeTab' && typeof tabIndex === 'number') {
            const validPages = this.pages.filter((p) => p && !p.isClosed());
            if (validPages.length > 1 && validPages[tabIndex]) {
                await validPages[tabIndex].close().catch(() => {});
            }
        }

        const buf = await this.activePage.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
        if (buf) this._broadcastFrame(buf.toString('base64'));
        return await this._getStatusPayload(false);
    }

    async _dismissOverlays(page) {
        const dismissTexts = [
            'get started', 'got it', 'ok', 'okay', 'dismiss',
            'close', 'continue', 'done', 'accept', 'agree', 'i understand', 'acknowledge',
        ];
        for (let pass = 0; pass < 2; pass++) {
            try {
                const buttons = await page.$$('button, [role="button"]');
                let clicked = false;
                for (const btn of buttons) {
                    const visible = await btn.isVisible().catch(() => false);
                    if (!visible) continue;
                    const txt = ((await btn.innerText().catch(() => '')) || '').trim().toLowerCase();
                    if (txt === 'view all changelogs') continue;
                    if (dismissTexts.some((d) => txt === d || txt.startsWith(d))) {
                        const inModal = await btn.evaluate((el) => Boolean(el.closest('[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="dialog"]'))).catch(() => false);
                        if (inModal) {
                            await btn.click().catch(() => {});
                            clicked = true;
                            await page.waitForTimeout(500);
                        }
                    }
                }
                if (!clicked) break;
            } catch {
                break;
            }
        }
    }

    async _extractGoogleUser(page) {
        try {
            const accountElem = page
                .locator('a[aria-label*="Google Account"], button[aria-label*="Google Account"], [aria-label*="@"]')
                .first();
            if ((await accountElem.count()) > 0) {
                const ariaLabel = (await accountElem.getAttribute('aria-label')) || '';
                const avatarSrc = await accountElem
                    .locator('img[src*="google.com"], img[src*="googleusercontent.com"], img.gb_X, img.gbii')
                    .last()
                    .getAttribute('src')
                    .catch(() => null);

                const emailMatch = ariaLabel.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
                const nameMatch = ariaLabel.match(/Google Account:\s*([^\n(]+)/i);
                const email = emailMatch ? emailMatch[1] : null;
                const name = nameMatch ? nameMatch[1].trim() : (email ? email.split('@')[0] : null);

                if (email || name || avatarSrc) {
                    this.googleUser = { name: name || 'Google User', email, avatar: avatarSrc || null };
                    return this.googleUser;
                }
            }
        } catch {
            // ignore
        }
        return null;
    }

    async _detectAuthChallenge(page) {
        try {
            const url = page.url() || '';
            const bodyText = ((await page.locator('body').innerText().catch(() => '')) || '').toLowerCase();

            const challengeHints = [
                '2-step verification',
                'verify it’s you',
                "verify it's you",
                'check your phone',
                'tap yes on your phone',
                'enter the code',
                'get a verification code',
                'confirm your recovery',
                'passkey',
                'use your passkey',
                'captcha',
                'recaptcha',
                'type the text you hear or see',
                'confirm you’re not a robot',
                "confirm you're not a robot",
            ];

            if (url.includes('/challenge/') || challengeHints.some((h) => bodyText.includes(h))) {
                return 'Verification / 2FA / CAPTCHA prompt detected. Complete it directly in the live browser screen below, then click "Create New Project" or "Save & Verify Session".';
            }

            if (bodyText.includes('wrong password') || bodyText.includes("couldn't find your google account") || bodyText.includes('couldn’t find your google account')) {
                return 'Google rejected the email or password. Check credentials and retry or type directly in the live browser.';
            }

            if (bodyText.includes('this browser or app may not be secure')) {
                return 'Google flagged the browser check. Try restarting the live browser or installing rebrowser-playwright on VPS.';
            }
        } catch {
            // ignore
        }
        return null;
    }

    async _exportProfileState() {
        if (!this.context) return 0;
        const profileDir = config.browser.profileDir;
        if (!existsSync(profileDir)) mkdirSync(profileDir, { recursive: true });
        try {
            const state = await this.context.storageState();
            writeFileSync(path.join(profileDir, 'storageState.json'), JSON.stringify(state, null, 2));
            writeFileSync(path.join(profileDir, 'cookies.json'), JSON.stringify(state.cookies || [], null, 2));
            return state.cookies?.length || 0;
        } catch (err) {
            logger.warn(`[LiveBrowser] Could not export storageState: ${err.message}`);
            return 0;
        }
    }

    async runCreateNewProject() {
        this._touchIdleTimer();
        if (!this.context || !this.activePage || this.activePage.isClosed()) {
            throw new Error('Live browser is not running. Launch it first.');
        }

        const page = this.activePage;
        this.abortRequested = false;
        this.automationState = 'automating';
        this._addLog('Running Flow setup: opening Google FX Flow & creating project...');

        try {
            if (!page.url().includes('flow.google.com') && !page.url().includes('labs.google/fx/tools/flow')) {
                await page.goto(GOOGLE_FX_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(2000);
            }

            if (page.url().includes('accounts.google.com')) {
                this.automationState = 'waiting_for_user';
                this._addLog('Google Sign-In / Account selection required first. Complete sign-in in the live screen.', 'warn');
                return await this._getStatusPayload(false);
            }

            await this._dismissOverlays(page);

            if (page.url().includes('/about')) {
                const createBtn = await page.$('button:has-text("Create"), a:has-text("Create")');
                if (createBtn && (await createBtn.isVisible().catch(() => false))) {
                    await createBtn.click().catch(() => {});
                    await page.waitForTimeout(2500);
                    await this._dismissOverlays(page);
                }
            }

            if (!page.url().includes('/project/')) {
                const newProjectSelectors = [
                    'button.new-project-button',
                    'button:has-text("New project")',
                    'button:has-text("New Project")',
                    '[aria-label*="new project" i]',
                    '[class*="new-project"]',
                    'a:has-text("New project")',
                    'button:has-text("+ New")',
                    'button:has-text("Create")',
                ];

                let clicked = false;
                for (const sel of newProjectSelectors) {
                    const btn = await page.$(sel);
                    if (btn && (await btn.isVisible().catch(() => false))) {
                        await btn.click().catch(() => {});
                        clicked = true;
                        this._addLog(`Clicked "${sel}" to initialize project studio...`);
                        break;
                    }
                }

                if (clicked) {
                    await page.waitForURL((u) => u.pathname.includes('/project/') || u.href.includes('accounts.google.com'), { timeout: 20000 }).catch(() => {});
                    await page.waitForTimeout(2000);
                }
            }

            // Handle account chooser / OAuth consent if Google prompts on first project creation
            if (page.url().includes('accounts.google.com')) {
                const consentBtn = await page.$('button:has-text("Continue"), button:has-text("Confirm"), button:has-text("Allow")');
                if (consentBtn && (await consentBtn.isVisible().catch(() => false))) {
                    await consentBtn.click().catch(() => {});
                    await page.waitForURL((u) => !u.href.includes('accounts.google.com'), { timeout: 20000 }).catch(() => {});
                    await page.waitForTimeout(2000);
                } else {
                    this.automationState = 'waiting_for_user';
                    this._addLog('Please select/confirm Google account in the live browser screen.', 'warn');
                    return await this._getStatusPayload(false);
                }
            }

            const user = await this._extractGoogleUser(page);
            const cookieCount = await this._exportProfileState();

            if (page.url().includes('/project/') || user) {
                this.automationState = 'authenticated';
                this._addLog('Flow project ready! Click "Save & Verify Session" to finish.', 'success');
            } else {
                this.automationState = 'running';
                this._addLog(`Flow page at ${page.url()}. Verify studio is ready, then click "Save & Verify Session".`);
            }
        } catch (err) {
            this.automationState = 'running';
            this._addLog(`Create New Project step notice: ${err.message}`, 'warn');
        }

        return await this._getStatusPayload(false);
    }

    async runAutoLogin({ email = '', password = '', flowUrl = GOOGLE_FX_URL, proxy = null } = {}) {
        this._touchIdleTimer();
        this.abortRequested = false;

        if (!this.context || !this.activePage || this.activePage.isClosed()) {
            await this.start({ url: flowUrl, proxy });
        }

        const page = this.activePage;
        this.automationState = 'automating';

        const cleanEmail = (email || '').trim();
        const cleanPassword = password || '';

        this._addLog('Starting automated Google Flow login sequence...');

        try {
            if (!page.url().includes('flow.google.com') && !page.url().includes('accounts.google.com')) {
                await page.goto(flowUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(2000);
            }

            if (this.abortRequested) throw new Error('Automation paused by admin');

            await this._dismissOverlays(page);

            // Check if already logged in on Flow
            if (!page.url().includes('accounts.google.com')) {
                const existingUser = await this._extractGoogleUser(page);
                if (existingUser || page.url().includes('/project/')) {
                    this._addLog(`Already signed in as ${existingUser?.email || existingUser?.name || 'Google user'}. Opening project...`);
                    return await this.runCreateNewProject();
                }

                // Look for Sign in / Create CTA button on Flow landing page
                const signInBtn = await page.$('a:has-text("Sign in"), button:has-text("Sign in"), button:has-text("Create with Flow"), a:has-text("Create with Flow"), button:has-text("Create")');
                if (signInBtn && (await signInBtn.isVisible().catch(() => false))) {
                    this._addLog('Clicking Sign in / Create on Google Flow...');
                    await signInBtn.click().catch(() => {});
                    await page.waitForTimeout(2500);
                }

                if (!page.url().includes('accounts.google.com') && !page.url().includes('/project/')) {
                    this._addLog('Navigating to Google Sign-In...');
                    await page.goto(GOOGLE_SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                    await page.waitForTimeout(1800);
                }
            }

            if (this.abortRequested) throw new Error('Automation paused by admin');

            // Handle Account Chooser if an existing account matches email
            if (page.url().includes('accountchooser') && cleanEmail) {
                const matchingAccount = await page.$(`[data-identifier="${cleanEmail}"], [data-email="${cleanEmail}"]`);
                if (matchingAccount && (await matchingAccount.isVisible().catch(() => false))) {
                    this._addLog(`Selecting account ${cleanEmail} from chooser...`);
                    await matchingAccount.click().catch(() => {});
                    await page.waitForTimeout(2500);
                } else {
                    const useAnother = await page.$('div:has-text("Use another account"), li:has-text("Use another account")');
                    if (useAnother && (await useAnother.isVisible().catch(() => false))) {
                        await useAnother.click().catch(() => {});
                        await page.waitForTimeout(2000);
                    }
                }
            }

            // Check if we are already on the password page before waiting on email
            const emailSelector = 'input#identifierId:visible, input[name="identifier"]:visible, input[type="email"]:visible';
            const passwordSelector = 'input[name="Passwd"]:visible, input[type="password"]:not([name="hiddenPassword"]):visible';

            const initialPasswordVisible = await page.locator(passwordSelector).first().isVisible().catch(() => false);

            if (!initialPasswordVisible) {
                const emailInput = page.locator(emailSelector).first();
                await emailInput.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {});
                if ((await emailInput.count()) > 0 && (await emailInput.isVisible().catch(() => false))) {
                    if (!cleanEmail) {
                        this.automationState = 'waiting_for_user';
                        this._addLog('Google Sign-In is waiting for Email.', 'warn');
                        return await this._getStatusPayload(false);
                    }
                    this._addLog(`Entering Google email: ${cleanEmail}...`);
                    await emailInput.click().catch(() => {});
                    await emailInput.fill(cleanEmail);
                    await page.waitForTimeout(300);
                    const nextBtn = page.locator('#identifierNext button, #identifierNext, button:has-text("Next")').first();
                    if ((await nextBtn.count()) > 0) {
                        await nextBtn.click().catch(() => emailInput.press('Enter'));
                    } else {
                        await emailInput.press('Enter').catch(() => {});
                    }
                    await page.waitForTimeout(2500);
                }
            }

            if (this.abortRequested) throw new Error('Automation paused by admin');

            const challengeAfterEmail = await this._detectAuthChallenge(page);
            if (challengeAfterEmail) {
                this.automationState = 'waiting_for_user';
                this._addLog(challengeAfterEmail, 'warn');
                return await this._getStatusPayload(false);
            }

            // Wait for the visible Google password input (explicitly ignoring hiddenPassword decoy)
            const passwordInput = page.locator(passwordSelector).first();
            await passwordInput.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});

            if ((await passwordInput.count()) > 0 && (await passwordInput.isVisible().catch(() => false))) {
                if (!cleanPassword) {
                    this.automationState = 'waiting_for_user';
                    this._addLog('Google Sign-In is waiting for Password.', 'warn');
                    return await this._getStatusPayload(false);
                }
                this._addLog('Entering password & submitting...');
                await passwordInput.click().catch(() => {});
                await passwordInput.fill('');
                await passwordInput.fill(cleanPassword);
                const filledVal = await passwordInput.inputValue().catch(() => '');
                if (!filledVal) {
                    await page.keyboard.type(cleanPassword, { delay: 25 });
                }
                await page.waitForTimeout(350);
                const pwdNextBtn = page.locator('#passwordNext button, #passwordNext, button:has-text("Next")').first();
                if ((await pwdNextBtn.count()) > 0 && (await pwdNextBtn.isVisible().catch(() => false))) {
                    await pwdNextBtn.click().catch(() => passwordInput.press('Enter'));
                } else {
                    await passwordInput.press('Enter').catch(() => {});
                }
                await page.waitForTimeout(4000);
            }

            if (this.abortRequested) throw new Error('Automation paused by admin');

            const challengeAfterPwd = await this._detectAuthChallenge(page);
            if (challengeAfterPwd) {
                this.automationState = 'waiting_for_user';
                this._addLog(challengeAfterPwd, 'warn');
                return await this._getStatusPayload(false);
            }

            // Wait for redirect out of accounts.google.com
            if (page.url().includes('accounts.google.com')) {
                this._addLog('Waiting for Google authentication redirect...');
                await page.waitForURL((u) => !u.href.includes('accounts.google.com'), { timeout: 15000 }).catch(() => {});
            }

            if (page.url().includes('accounts.google.com')) {
                this.automationState = 'waiting_for_user';
                this._addLog('Additional confirmation or 2FA may be required. Complete it in the live browser, then click "Create New Project" or "Save & Verify".', 'warn');
                return await this._getStatusPayload(false);
            }

            // Navigate to Flow and click New Project
            return await this.runCreateNewProject();
        } catch (err) {
            if (this.abortRequested) {
                this.automationState = 'running';
                this._addLog('Automation paused — manual control active.');
            } else {
                this.automationState = 'waiting_for_user';
                this._addLog(`Auto-login paused: ${err.message}. You can finish manually in the live browser.`, 'warn');
            }
            return await this._getStatusPayload(false);
        }
    }

    abortAutomation() {
        this.abortRequested = true;
        if (this.automationState === 'automating') {
            this.automationState = 'running';
        }
        this._addLog('Automation aborted — full manual browser control active.');
    }

    async saveAndClose() {
        const profileDir = config.browser.profileDir;
        if (!this.context) {
            throw new Error('No active live browser session to save.');
        }

        this._addLog('Saving browser session profile...');
        const cookieCount = await this._exportProfileState();
        this._addLog('Session profile saved. Closing live browser & releasing profile lock...');

        await this.stop({ skipExport: true });

        // Clean heavy temporary caches while preserving auth tokens, cookies, LocalStorage & IndexedDB
        try {
            const cacheDirs = [
                'Default/Cache',
                'Default/Code Cache',
                'Default/GPUCache',
                'Default/DawnCache',
                'GraphiteDawnCache',
                'Crashpad',
            ];
            for (const dir of cacheDirs) {
                const fullPath = path.join(profileDir, dir);
                if (existsSync(fullPath)) {
                    rmSync(fullPath, { recursive: true, force: true });
                }
            }
        } catch {
            // ignore
        }

        return { saved: true, cookieCount };
    }

    _cleanupState() {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.fallbackShotTimer) {
            clearInterval(this.fallbackShotTimer);
            this.fallbackShotTimer = null;
        }
        this.cdpSession = null;
        this.activePage = null;
        this.pages = [];
        this.context = null;
        this.activeProxyServer = null;
        if (this.automationState !== 'authenticated') {
            this.automationState = 'idle';
        }
        this._broadcastStatus();
    }

    async stop({ skipExport = false } = {}) {
        if (!this.context) {
            this._cleanupState();
            return { stopped: true };
        }

        if (!skipExport) {
            await this._exportProfileState().catch(() => {});
        }

        if (this.cdpSession) {
            try {
                await this.cdpSession.send('Page.stopScreencast').catch(() => {});
                await this.cdpSession.detach().catch(() => {});
            } catch {
                // ignore
            }
        }

        const ctx = this.context;
        this.context = null;
        try {
            await ctx.close();
        } catch (err) {
            logger.warn(`[LiveBrowser] Warning closing live context: ${err.message}`);
        }

        this._cleanupState();
        return { stopped: true };
    }
}

export const liveBrowserManager = new LiveBrowserManager();

export async function closeLiveBrowser() {
    if (liveBrowserManager.isActive()) {
        await liveBrowserManager.stop();
    }
}
