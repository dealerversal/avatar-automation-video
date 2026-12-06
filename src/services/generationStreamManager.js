// src/services/generationStreamManager.js
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;

/**
 * Passive, read-only CDP screencast manager for active video generation browsers.
 * Exposes zero input/navigation/control methods — strictly observes frames from
 * the generation Playwright context only while at least one viewer is subscribed.
 */
class GenerationStreamManager {
    constructor() {
        this.context = null;
        this.activePage = null;
        this.screencastPage = null;
        this.cdpSession = null;
        this.subscribers = new Set();
        this.lastFrameBase64 = null;
        this.lastFrameAt = 0;
        this.lastBroadcastAt = 0;
        this.activeJobId = null;
        this.fallbackShotTimer = null;
        this._attaching = false;
    }

    setActiveJob(itemId) {
        this.activeJobId = itemId || null;
        this._broadcastStatus();
    }

    clearActiveJob(itemId) {
        if (!itemId || this.activeJobId === itemId) {
            this.activeJobId = null;
            this._broadcastStatus();
        }
    }

    attachContext(context, page = null) {
        if (context && this.context !== context) {
            this.context = context;
            try {
                context.on('close', () => {
                    if (this.context === context) {
                        this.clearContext();
                    }
                });
                context.on('page', (newPage) => {
                    this.setActivePage(newPage);
                });
            } catch {
                // ignore listener errors on closing context
            }
        }

        if (page) {
            this.setActivePage(page);
        } else if (this.context && (!this.activePage || this.activePage.isClosed())) {
            const openPages = this._getOpenPages();
            if (openPages.length > 0) {
                this.setActivePage(openPages[openPages.length - 1]);
            }
        }
    }

    setActivePage(page) {
        if (!page || page.isClosed()) return;

        if (!page._genStreamCloseWired) {
            page._genStreamCloseWired = true;
            try {
                page.on('close', () => {
                    if (this.activePage === page) {
                        const openPages = this._getOpenPages().filter((p) => p !== page);
                        this.activePage = openPages.length > 0 ? openPages[openPages.length - 1] : null;
                        if (this.subscribers.size > 0 && this.activePage) {
                            this._attachScreencast(this.activePage);
                        } else {
                            this._detachScreencast().catch(() => {});
                            this._broadcastStatus();
                        }
                    }
                });
                page.on('framenavigated', (frame) => {
                    try {
                        if (frame === page.mainFrame() && page === this.activePage) {
                            this._broadcastStatus();
                        }
                    } catch {
                        // ignore
                    }
                });
            } catch {
                // ignore
            }
        }

        const pageChanged = this.activePage !== page;
        this.activePage = page;

        if (this.subscribers.size > 0 && (pageChanged || this.screencastPage !== page || !this.cdpSession)) {
            this._attachScreencast(page);
        } else if (pageChanged) {
            this._broadcastStatus();
        }
    }

    async clearContext() {
        await this._detachScreencast();
        this.context = null;
        this.activePage = null;
        this.lastFrameBase64 = null;
        this.lastFrameAt = 0;
        this._broadcastStatus();
    }

    _getOpenPages() {
        if (!this.context) return [];
        try {
            return this.context.pages().filter((p) => p && !p.isClosed());
        } catch {
            return [];
        }
    }

    _resolveActivePage() {
        if (this.activePage && !this.activePage.isClosed()) {
            return this.activePage;
        }
        const openPages = this._getOpenPages();
        if (openPages.length > 0) {
            this.activePage = openPages[openPages.length - 1];
            return this.activePage;
        }
        return null;
    }

    async _detachScreencast() {
        const cdp = this.cdpSession;
        this.cdpSession = null;
        this.screencastPage = null;
        if (cdp) {
            try {
                await cdp.send('Page.stopScreencast').catch(() => {});
                await cdp.detach().catch(() => {});
            } catch {
                // ignore
            }
        }
    }

    async _attachScreencast(page) {
        if (!this.context || !page || page.isClosed() || this.subscribers.size === 0) return;
        if (this._attaching && this.screencastPage === page) return;

        this._attaching = true;
        try {
            await this._detachScreencast();
            if (!this.context || page.isClosed() || this.subscribers.size === 0) return;

            const cdp = await this.context.newCDPSession(page);
            this.cdpSession = cdp;
            this.screencastPage = page;

            cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
                cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
                if (data) {
                    this._broadcastFrame(data);
                }
            });

            await cdp.send('Page.startScreencast', {
                format: 'jpeg',
                quality: 72,
                maxWidth: VIEWPORT_WIDTH,
                maxHeight: VIEWPORT_HEIGHT,
                everyNthFrame: 1,
            });

            const shot = await cdp.send('Page.captureScreenshot', {
                format: 'jpeg',
                quality: 72,
            }).catch(() => null);
            if (shot?.data) {
                this._broadcastFrame(shot.data);
            }
        } catch (err) {
            logger.warn(`[GenerationStream] Could not attach passive screencast: ${err.message}`);
            await this._detachScreencast();
        } finally {
            this._attaching = false;
        }

        this._broadcastStatus();
    }

    _ensureFallbackTimer() {
        if (this.fallbackShotTimer) return;
        this.fallbackShotTimer = setInterval(async () => {
            if (this.subscribers.size === 0) {
                clearInterval(this.fallbackShotTimer);
                this.fallbackShotTimer = null;
                return;
            }
            const page = this._resolveActivePage();
            if (!this.context || !page || page.isClosed()) return;

            if (!this.cdpSession || this.screencastPage !== page) {
                await this._attachScreencast(page);
                return;
            }

            if (Date.now() - this.lastFrameAt > 2500) {
                const shot = await this.cdpSession
                    .send('Page.captureScreenshot', { format: 'jpeg', quality: 70 })
                    .catch(() => null);
                if (shot?.data) {
                    this._broadcastFrame(shot.data);
                }
            }
        }, 2500);
    }

    _sendSseEvent(res, eventName, data) {
        try {
            if (res.writableEnded || res.destroyed) {
                this.subscribers.delete(res);
                return;
            }
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
            this.subscribers.delete(res);
        }
    }

    async getStatusPayload(includeFrame = false) {
        const page = this._resolveActivePage();
        let url = '';
        let title = '';
        if (page && !page.isClosed()) {
            try {
                url = page.url() || '';
                title = await page.title().catch(() => '');
            } catch {
                // ignore
            }
        }

        const active = Boolean(this.context && page && !page.isClosed());

        // If caller explicitly asks for a fresh frame and browser is active but no recent frame is cached
        if (includeFrame && active && (!this.lastFrameBase64 || Date.now() - this.lastFrameAt > 3000)) {
            try {
                if (this.cdpSession && this.screencastPage === page) {
                    const shot = await this.cdpSession.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }).catch(() => null);
                    if (shot?.data) {
                        this.lastFrameBase64 = shot.data;
                        this.lastFrameAt = Date.now();
                    }
                } else {
                    const tempCdp = await this.context.newCDPSession(page);
                    const shot = await tempCdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }).catch(() => null);
                    await tempCdp.detach().catch(() => {});
                    if (shot?.data) {
                        this.lastFrameBase64 = shot.data;
                        this.lastFrameAt = Date.now();
                    }
                }
            } catch {
                // ignore screenshot failure
            }
        }

        const payload = {
            active,
            hasBrowser: Boolean(this.context),
            activeJobId: this.activeJobId,
            instanceId: config.instanceId,
            url,
            title,
            readOnly: true,
            viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
            hasFrame: Boolean(this.lastFrameBase64),
            timestamp: Date.now(),
        };

        if (includeFrame && active && this.lastFrameBase64) {
            payload.frame = this.lastFrameBase64;
        }

        return payload;
    }

    async _broadcastStatus() {
        if (this.subscribers.size === 0) return;
        const payload = await this.getStatusPayload(false);
        for (const res of this.subscribers) {
            this._sendSseEvent(res, 'status', payload);
        }
    }

    _broadcastFrame(base64Data) {
        this.lastFrameBase64 = base64Data;
        this.lastFrameAt = Date.now();
        if (this.subscribers.size === 0) return;

        const now = Date.now();
        if (now - this.lastBroadcastAt < 65) return; // cap ~15 fps to preserve generation performance
        this.lastBroadcastAt = now;

        let url = '';
        try {
            const page = this._resolveActivePage();
            url = page && !page.isClosed() ? page.url() : '';
        } catch {
            // ignore
        }

        const payload = {
            image: base64Data,
            url,
            activeJobId: this.activeJobId,
            timestamp: now,
        };

        for (const res of this.subscribers) {
            this._sendSseEvent(res, 'frame', payload);
        }
    }

    async subscribe(req, res) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        this.subscribers.add(res);

        const page = this._resolveActivePage();
        if (this.context && page && !page.isClosed()) {
            await this._attachScreencast(page);
        }
        this._ensureFallbackTimer();

        const initialStatus = await this.getStatusPayload(true);
        this._sendSseEvent(res, 'status', initialStatus);

        if (initialStatus.active && initialStatus.frame) {
            this._sendSseEvent(res, 'frame', {
                image: initialStatus.frame,
                url: initialStatus.url,
                activeJobId: this.activeJobId,
                timestamp: Date.now(),
            });
        }

        const pingTimer = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
                clearInterval(pingTimer);
                this.subscribers.delete(res);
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
            if (this.subscribers.size === 0) {
                if (this.fallbackShotTimer) {
                    clearInterval(this.fallbackShotTimer);
                    this.fallbackShotTimer = null;
                }
                this._detachScreencast().catch(() => {});
            }
        });
    }
}

export const generationStreamManager = new GenerationStreamManager();
