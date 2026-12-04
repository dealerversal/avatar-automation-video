import express from 'express';
import { existsSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { config } from '../config.js';
import { SessionManager } from '../services/sessionManager.js';
import { liveBrowserManager } from '../services/liveBrowserManager.js';
import { logger } from '../utils/logger.js';
import { authenticateSuperAdmin } from '../middlewares/superAdminAuth.js';

const router = express.Router();

// Apply Super Admin / User authentication
router.use(authenticateSuperAdmin);

// GET /api/session/status
router.get('/status', async (req, res) => {
    try {
        const force = req.query.force === 'true';
        const result = await SessionManager.checkStatus({ force });
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[SessionRoute] Status check error:', error);
        res.status(500).json({ success: false, authenticated: false, message: error.message });
    }
});

// POST /api/session/cookies - Import or update cookies directly
router.post('/cookies', async (req, res) => {
    try {
        const { cookies, storageState } = req.body || {};
        const result = await SessionManager.importSession({ cookies: cookies || req.body, storageState });
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[SessionRoute] Import cookies error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/verify - Run a live headless verification on Google FX Flow
router.post('/verify', async (req, res) => {
    try {
        const result = await SessionManager.checkStatus({ force: true });
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[SessionRoute] Verify session error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/import - Backward compatible import endpoint
router.post('/import', async (req, res) => {
    try {
        const result = await SessionManager.importSession(req.body);
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[SessionRoute] Import session error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/upload-zip - Direct ZIP extraction into profile
router.post('/upload-zip', express.raw({ type: ['application/zip', 'application/x-zip-compressed', 'multipart/form-data', 'application/octet-stream', '*/*'], limit: '500mb' }), async (req, res) => {
    try {
        let zipBuffer = req.body;
        if (req.body && req.body.zipBase64) {
            zipBuffer = Buffer.from(req.body.zipBase64, 'base64');
        }

        if (!zipBuffer || zipBuffer.length === 0) {
            return res.status(400).json({ success: false, error: 'No zip file data received' });
        }
        const result = await SessionManager.uploadProfileZip(zipBuffer);
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[SessionRoute] Upload zip error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/reset or POST /api/session/clear
router.post(['/reset', '/clear'], async (req, res) => {
    try {
        const result = await SessionManager.clearSession();
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[SessionRoute] Clear/Reset session error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ── Live Interactive Browser & Flow Automation Routes (Admin Only) ────────────

// POST /api/session/live/start
router.post('/live/start', async (req, res) => {
    try {
        const { url, proxy, autoLogin, email, password } = req.body || {};
        const status = await liveBrowserManager.start({ url, proxy });
        if (autoLogin) {
            liveBrowserManager.runAutoLogin({ email, password, flowUrl: url, proxy }).catch((err) => {
                logger.warn('[SessionRoute] Background autoLogin error:', err.message);
            });
        }
        res.json({ success: true, ...status });
    } catch (error) {
        logger.error('[SessionRoute] Live browser start error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// GET /api/session/live/stream (SSE screencast + status stream)
router.get('/live/stream', async (req, res) => {
    try {
        await liveBrowserManager.subscribe(req, res);
    } catch (error) {
        logger.error('[SessionRoute] Live browser stream error:', error);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: error.message });
        }
    }
});

// GET /api/session/live/status
router.get('/live/status', async (req, res) => {
    try {
        const includeFrame = req.query.includeFrame === 'true';
        const status = await liveBrowserManager._getStatusPayload(includeFrame);
        res.json({ success: true, ...status });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/input
router.post('/live/input', async (req, res) => {
    try {
        const result = await liveBrowserManager.handleInput(req.body || {});
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/navigate
router.post('/live/navigate', async (req, res) => {
    try {
        const result = await liveBrowserManager.navigate(req.body || {});
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/auto-login
router.post('/live/auto-login', async (req, res) => {
    try {
        const { email, password, flowUrl, proxy } = req.body || {};
        // Run async so SSE streams live progress without HTTP request timeout
        liveBrowserManager.runAutoLogin({ email, password, flowUrl, proxy }).catch((err) => {
            logger.warn('[SessionRoute] autoLogin error:', err.message);
        });
        res.json({ success: true, message: 'Automated Flow login started', started: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/new-project
router.post('/live/new-project', async (_req, res) => {
    try {
        const status = await liveBrowserManager.runCreateNewProject();
        res.json({ success: true, ...status });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/abort
router.post('/live/abort', async (_req, res) => {
    try {
        liveBrowserManager.abortAutomation();
        const status = await liveBrowserManager._getStatusPayload(false);
        res.json({ success: true, ...status });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/save
router.post('/live/save', async (_req, res) => {
    try {
        const { verification } = await liveBrowserManager.saveAndClose();
        const statusCacheFile = path.join(config.browser.profileDir, 'session-status.json');

        if (verification?.authenticated) {
            try {
                writeFileSync(statusCacheFile, JSON.stringify(verification, null, 2), 'utf8');
                SessionManager._cachedStatus = verification;
                SessionManager._cachedStatusTimestamp = Date.now();
            } catch {
                // ignore cache write failure
            }
            return res.json({ success: true, ...verification });
        }

        SessionManager._cachedStatus = null;
        SessionManager._cachedStatusTimestamp = 0;
        if (existsSync(statusCacheFile)) {
            try { rmSync(statusCacheFile, { force: true }); } catch {}
        }
        const statusResult = await SessionManager.checkStatus({ force: true });
        res.json({ success: true, ...statusResult });
    } catch (error) {
        logger.error('[SessionRoute] Live browser save error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/session/live/stop
router.post('/live/stop', async (_req, res) => {
    try {
        const result = await liveBrowserManager.stop();
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

export default router;
