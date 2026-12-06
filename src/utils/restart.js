// src/utils/restart.js
import { exec } from 'child_process';
import { utimesSync, existsSync } from 'fs';
import path from 'path';
import { logger } from './logger.js';

let pendingRestartTimer = null;

/**
 * Cancels any pending scheduled server restart (e.g., when a new job arrives in the queue).
 */
export function cancelScheduledRestart() {
    if (pendingRestartTimer) {
        clearTimeout(pendingRestartTimer);
        pendingRestartTimer = null;
        logger.info('[Restart] Cancelled pending scheduled server restart because a new job arrived.');
    }
}

/**
 * Triggers process restart after project completion, browser close, and DB/R2 updates.
 * Supports both PM2 on VPS and local npm run dev (node --watch).
 *
 * @param {number} delayMs Delay in milliseconds before triggering restart (default: 3000)
 * @param {() => boolean} [shouldProceedFn] Optional guard evaluated right before restarting
 * @param {() => Promise<void>|void} [beforeRestartFn] Optional async cleanup hook (e.g. closeSharedContext)
 */
export function triggerServerRestart(delayMs = 3000, shouldProceedFn = null, beforeRestartFn = null) {
    cancelScheduledRestart();

    const appName = process.env.PM2_APP_NAME ||
        (process.env.INSTANCE_ID ? `avatar-inst-${process.env.INSTANCE_ID}` : 'video-gen.dealerversal.com');

    logger.info(`[Restart] Scheduling server restart in ${Math.round(delayMs / 1000)}s (PM2 App: "${appName}")...`);
    console.log(`\n🔄 [Server Restart] Scheduled in ${Math.round(delayMs / 1000)} seconds...`);

    pendingRestartTimer = setTimeout(async () => {
        pendingRestartTimer = null;

        if (typeof shouldProceedFn === 'function' && !shouldProceedFn()) {
            logger.info('[Restart] Skipping scheduled restart — active or queued jobs detected.');
            console.log('ℹ️  [Server Restart] Skipped — new job is active/queued.');
            return;
        }

        if (typeof beforeRestartFn === 'function') {
            try {
                await beforeRestartFn();
            } catch (cleanErr) {
                logger.warn(`[Restart] beforeRestart cleanup warning: ${cleanErr.message}`);
            }
        }

        if (typeof shouldProceedFn === 'function' && !shouldProceedFn()) {
            logger.info('[Restart] Aborting restart after cleanup — active or queued jobs detected.');
            return;
        }

        logger.info(`[Restart] Initiating server restart now...`);
        console.log(`🔄 [Server Restart] Initiating server restart now...`);

        // 1. Attempt PM2 restart for VPS environment
        const pm2Cmd = `/usr/bin/pm2 restart ${appName} || pm2 restart ${appName} || pm2 restart avatar-automation-video`;
        exec(pm2Cmd, (err, stdout) => {
            if (!err) {
                logger.info(`[Restart] PM2 restart command executed successfully for "${appName}".`);
                console.log(`✅ [Restart] PM2 restart command executed successfully: ${stdout?.trim() || 'OK'}`);
            } else {
                logger.info(`[Restart] PM2 command not active/failed (${err.message}). Triggering local dev restart...`);
            }

            // 2. Trigger local dev node --watch restart by touching src/server.js
            try {
                const serverPath = path.resolve(process.cwd(), 'src/server.js');
                if (existsSync(serverPath)) {
                    const now = new Date();
                    utimesSync(serverPath, now, now);
                    logger.info(`[Restart] Touched ${serverPath} for node --watch restart.`);
                    console.log(`✅ [Restart] Touched ${serverPath} for local npm run dev restart.`);
                }
            } catch (touchErr) {
                logger.error(`[Restart] Error touching server file: ${touchErr.message}`);
            }

            // 3. Fallback exit for standalone process supervisors (only when running under PM2 or supervisor)
            const isPM2 = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
            const enableExit = process.env.ENABLE_LOCAL_RESTART === 'true' || isPM2;
            if (enableExit) {
                setTimeout(() => {
                    if (typeof shouldProceedFn === 'function' && !shouldProceedFn()) {
                        logger.info('[Restart] Aborting process exit — active or queued jobs detected.');
                        return;
                    }
                    logger.info('[Restart] Exiting process cleanly for supervisor restart...');
                    process.exit(0);
                }, 1000);
            } else {
                logger.info('[Restart] Local standalone environment detected — keeping server process alive.');
            }
        });
    }, delayMs);
}
