// src/queue/generationQueue.js
import { getJobsCollection } from '../db.js';
import { registry } from '../mcp/registry.js';
import { logger } from '../utils/logger.js';
import { triggerServerRestart, cancelScheduledRestart } from '../utils/restart.js';
import {
    closeSharedContext,
    markJobCancelled,
    isJobCancelled,
    isCancelledError,
    stopActiveFlowGenerationIfOpen,
} from '../tools/googleFxFlow.js';


class GenerationQueue {
    constructor() {
        this.queue = [];
        this.isProcessing = false;
        this.currentJob = null;
    }

    /**
     * Immediately cancels queued and/or actively running generation jobs,
     * updates MongoDB status to 'cancelled', and closes the active Playwright browser.
     */
    async cancelJobs({ itemId = null, sessionId = null, stopActive = true, reason = 'Cancelled by user' } = {}) {
        const cleanItemId = itemId ? String(itemId).trim() : null;
        const cleanSessionId = sessionId ? String(sessionId).trim() : null;
        const cancelReason = String(reason || 'Cancelled by user').trim();

        const matchesJob = (j) => {
            if (!j) return false;
            if (cleanItemId && j.itemId === cleanItemId) return true;
            if (cleanSessionId && j.sessionId && String(j.sessionId).trim() === cleanSessionId) return true;
            if (!cleanItemId && !cleanSessionId && stopActive) return true;
            return false;
        };

        const activeMatches = Boolean(
            this.currentJob && (matchesJob(this.currentJob) || (stopActive && (!cleanItemId || this.currentJob.itemId === cleanItemId)))
        );

        // 1. Mark cancelled in-memory so googleFxFlow & processNext abort immediately without retrying
        markJobCancelled({
            itemId: cleanItemId || this.currentJob?.itemId || null,
            sessionId: cleanSessionId || this.currentJob?.sessionId || null,
            stopAllActive: Boolean(stopActive && (activeMatches || (!cleanItemId && !cleanSessionId))),
        });

        // 2. Remove any matching jobs waiting in queue
        const removedItemIds = [];
        this.queue = this.queue.filter((j) => {
            if (matchesJob(j)) {
                removedItemIds.push(j.itemId);
                return false;
            }
            return true;
        });

        // 3. Update MongoDB jobs collection to status: 'cancelled'
        const now = new Date();
        let dbModifiedCount = 0;
        try {
            const jobsCol = getJobsCollection();
            const orClauses = [];
            if (cleanItemId) orClauses.push({ itemId: cleanItemId });
            if (cleanSessionId) orClauses.push({ sessionId: cleanSessionId });
            if (removedItemIds.length > 0) orClauses.push({ itemId: { $in: removedItemIds } });
            if (activeMatches && this.currentJob?.itemId) orClauses.push({ itemId: this.currentJob.itemId });

            const filter = orClauses.length > 0
                ? { $or: orClauses, status: { $in: ['pending', 'processing', 'retrying'] } }
                : (stopActive ? { status: { $in: ['pending', 'processing', 'retrying'] } } : null);

            if (filter) {
                const res = await jobsCol.updateMany(
                    filter,
                    {
                        $set: {
                            status: 'cancelled',
                            progressStatus: cancelReason,
                            error: cancelReason,
                            cancelledAt: now,
                            updatedAt: now,
                        },
                    }
                );
                dbModifiedCount = res.modifiedCount || 0;
            }
        } catch (dbErr) {
            logger.warn(`[Queue] Failed updating cancelled job status in DB: ${dbErr.message}`);
        }

        // 4. Stop active Flow generation & close Playwright browser immediately
        let stoppedActive = false;
        if (stopActive || activeMatches) {
            stoppedActive = Boolean(this.isProcessing || activeMatches);
            await stopActiveFlowGenerationIfOpen();
            await closeSharedContext();
        }

        logger.info(`[Queue] Cancelled generation job(s): itemId=${cleanItemId || 'any'}, sessionId=${cleanSessionId || 'any'}, removedFromQueue=${removedItemIds.length}, dbModified=${dbModifiedCount}, stoppedActive=${stoppedActive}`);
        return {
            cancelled: true,
            itemId: cleanItemId || this.currentJob?.itemId || null,
            sessionId: cleanSessionId || this.currentJob?.sessionId || null,
            removedFromQueue: removedItemIds.length,
            dbModifiedCount,
            stoppedActive,
        };
    }

    /**
     * Add a job to the in-memory processing queue
     * @param {object} jobData - { itemId, type, prompt, settings }
     */
    addJob(jobData) {
        cancelScheduledRestart();
        this.queue.push(jobData);
        logger.info(`[Queue] Added job ${jobData.itemId} to queue. Current length: ${this.queue.length}`);
        console.log(`📥 [Queue] Job ${jobData.itemId} added. Total in queue: ${this.queue.length}`);
        
        // Start processing asynchronously in background
        setImmediate(() => this.processNext());
    }

    async processNext() {
        if (this.isProcessing || this.queue.length === 0) {
            return;
        }

        this.isProcessing = true;
        const currentJobData = this.queue.shift();
        this.currentJob = currentJobData;
        const { itemId, type, prompt, settings, avatarName } = currentJobData;
        const effectiveAvatarName = (avatarName && String(avatarName).trim()) || 'me';
        const mediaUrl = currentJobData.mediaUrl || currentJobData.imageUrl || null;
        const storyboardUrl = currentJobData.storyboardUrl || null;
        const fallbackFullPrompt = currentJobData.fallbackFullPrompt || null;
        const proxy = currentJobData.proxy || null; // Webshare proxy config (may be null = direct)
        const sceneNumber = currentJobData.sceneNumber || 1;
        const totalScenes = currentJobData.totalScenes || 1;
        const previousSceneLastFrameUrl = currentJobData.previousSceneLastFrameUrl || null;
        const previousSceneVideoUrl = currentJobData.previousSceneVideoUrl || null;
        const isFirstScene = currentJobData.isFirstScene !== false && sceneNumber === 1;
        const sessionId = currentJobData.sessionId || null;
        const projectUrl = currentJobData.projectUrl || null;

        console.log('\n' + '═'.repeat(60));
        console.log(`⚙️  [Queue Worker] Processing Scene Creation Job: ${itemId}`);
        console.log(`🎬  Type: ${type} | Avatar: ${effectiveAvatarName} (REQUIRED) | Prompt Length: ${prompt ? prompt.length : 0} chars`);
        if (mediaUrl) console.log(`🖼️   Media URL: ${mediaUrl}`);
        console.log(`👤  Avatar Name: ${effectiveAvatarName} (REQUIRED)`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('📦 FULL JOB PAYLOAD DATA:');
        console.log(JSON.stringify(currentJobData, null, 2));
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('💬 FULL QUEUED PROMPT TO BE EXECUTED:');
        console.log(prompt);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('═'.repeat(60) + '\n');

        const startTime = Date.now();

        try {
            // Update MongoDB status to processing (unless already cancelled)
            const jobsCol = getJobsCollection();
            if (isJobCancelled(itemId, sessionId)) {
                console.warn(`🛑 [Queue Worker] Job ${itemId} was already cancelled before start — skipping.`);
                await jobsCol.updateOne(
                    { itemId, status: { $nin: ['completed', 'failed'] } },
                    { $set: { status: 'cancelled', error: 'Cancelled by user', cancelledAt: new Date(), updatedAt: new Date() } }
                );
                return;
            }
            const existingDoc = await jobsCol.findOne({ itemId }, { projection: { status: 1 } });
            if (existingDoc?.status === 'cancelled') {
                console.warn(`🛑 [Queue Worker] Job ${itemId} is marked cancelled in DB — skipping.`);
                return;
            }
            await jobsCol.updateOne(
                { itemId, status: { $ne: 'cancelled' } },
                { $set: { status: 'processing', updatedAt: new Date() } }
            );
            logger.info(`[Queue] Job ${itemId} status set to processing.`);

            // Get automation tool
            const tool = registry.getTool('google_fx_flow');
            const result = await tool.execute({ itemId, prompt, fallbackFullPrompt, type, settings, mediaUrl, imageUrl: mediaUrl, storyboardUrl, avatarName: effectiveAvatarName, proxy, sceneNumber, totalScenes, previousSceneLastFrameUrl, previousSceneVideoUrl, isFirstScene, sessionId, projectUrl });

            const durationMs = Date.now() - startTime;
            const isVideoType = type === 'video' || type === 'avatar_video';

            // Strict URL isolation: Video job NEVER falls back to image thumbnails in mediaUrls
            const primaryVideoUrl = isVideoType
                ? (result.videoUrl || (result.mediaUrls && result.mediaUrls.find(url => url.includes('.mp4') || url.includes('.webm') || url.includes('video'))) || null)
                : null;
            const primaryImageUrl = type === 'image'
                ? (result.imageUrl || (result.mediaUrls && result.mediaUrls[0]) || null)
                : null;

            if (isVideoType && !result.r2Url && !primaryVideoUrl) {
                throw new Error(`[Queue Worker] Video generation job ${itemId} finished without a valid video asset (only video assets can complete video jobs).`);
            }

            if (isJobCancelled(itemId, sessionId)) {
                console.warn(`🛑 [Queue Worker] Job ${itemId} was cancelled during execution — preserving cancelled status.`);
                await jobsCol.updateOne(
                    { itemId, status: { $ne: 'completed' } },
                    { $set: { status: 'cancelled', error: 'Cancelled by user', updatedAt: new Date() } }
                );
                await closeSharedContext();
                return;
            }

            // Update DB with completed result & R2 cloud storage URLs
            await jobsCol.updateOne(
                { itemId, status: { $ne: 'cancelled' } },
                {
                    $set: {
                        status: 'completed',
                        genratedUrl: isVideoType ? (result.r2Url || primaryVideoUrl || '') : (result.r2Url || primaryImageUrl || ''),
                        projectUrl: result.projectUrl || projectUrl || null,
                        result: {
                            videoUrl: isVideoType ? (result.r2Url || primaryVideoUrl) : null,
                            imageUrl: isVideoType ? null : (result.r2Url || primaryImageUrl),
                            r2Url: result.r2Url || null,
                            r2Key: result.r2Key || null,
                            downloadPath: result.downloadPath || null,
                            downloadUrl: result.downloadUrl || null,
                            filename: result.filename || null,
                            mediaUrls: result.mediaUrls || [],
                            projectUrl: result.projectUrl || projectUrl || null,
                            lastFrameUrl: result.lastFrameUrl || null,
                            text: result.text || '',
                            rawHtml: result.html || '',
                        },
                        durationMs,
                        error: null,
                        updatedAt: new Date(),
                    },
                }
            );

            logger.info(`[Queue] Job ${itemId} completed successfully in ${durationMs}ms.`);
            console.log(`✅ [Queue Worker] Job ${itemId} COMPLETED in ${durationMs}ms`);

            // IMPORTANT: NEVER restart immediately after the last scene finishes!
            // Backend runs Vision Consistency QA AFTER this scene returns — if QA fails on the last scene,
            // backend must retry inside this EXACT SAME open Google Flow project without browser/server restart.
            // Backend explicitly calls POST /api/fx-flow/finalize-session once all scenes pass consistency QA.
            // Keep only a generous safety idle fallback timer (default 10 minutes) in case the caller disconnects.
            const idleFallbackMs = Math.max(60000, parseInt(process.env.AVATAR_IDLE_FINALIZE_TIMEOUT_MS || '600000', 10) || 600000);
            const isLastScene = sceneNumber >= totalScenes;
            if (isLastScene) {
                console.log(`📌 [Queue Worker] Final scene ${sceneNumber}/${totalScenes} finished. Keeping browser & Flow project OPEN for backend consistency QA (will restart ONLY after /api/fx-flow/finalize-session or ${Math.round(idleFallbackMs / 60000)}m idle timeout).`);
                triggerServerRestart(
                    idleFallbackMs,
                    () => !this.isProcessing && this.queue.length === 0,
                    async () => {
                        console.log(`⏱️ [Queue Worker] Idle safety timeout reached — closing browser before restart...`);
                        await closeSharedContext();
                    }
                );
            } else {
                console.log(`📌 [Queue Worker] Scene ${sceneNumber}/${totalScenes} finished. Keeping server and Flow project session active for consistency QA & next scene.`);
            }
        } catch (err) {
            const durationMs = Date.now() - startTime;
            const currentRetryCount = currentJobData.retryCount || 0;
            const maxRetries = 2;
            const jobsCol = getJobsCollection();

            // ── CANCELLED GUARD: Never retry or overwrite status with 'failed'/'retrying' ──
            if (isCancelledError(err) || isJobCancelled(itemId, sessionId)) {
                logger.info(`[Queue Worker] Job ${itemId} cancelled — stopping without retry.`);
                console.warn(`\n🛑 [Queue Worker] Job ${itemId} CANCELLED (${err?.message || 'Cancelled by user'}) — no retry will be scheduled.\n`);
                await jobsCol.updateOne(
                    { itemId, status: { $ne: 'completed' } },
                    {
                        $set: {
                            status: 'cancelled',
                            progressStatus: err?.message || 'Cancelled by user',
                            error: err?.message || 'Cancelled by user',
                            durationMs,
                            cancelledAt: new Date(),
                            updatedAt: new Date(),
                        },
                    }
                );
                await closeSharedContext();
                return;
            }

            if (currentRetryCount < maxRetries) {
                const nextRetryCount = currentRetryCount + 1;
                const errMsgLower = (err.message || '').toLowerCase();
                const isBrowserDead =
                    errMsgLower.includes('target page, context or browser has been closed') ||
                    errMsgLower.includes('target closed') ||
                    errMsgLower.includes('browser has been closed') ||
                    errMsgLower.includes('context has been closed') ||
                    errMsgLower.includes('session closed') ||
                    errMsgLower.includes('page has been closed') ||
                    errMsgLower.includes('protocol error') ||
                    errMsgLower.includes('crashed');

                logger.warn(`[Queue Worker] Job ${itemId} failed (Attempt ${currentRetryCount + 1}/${maxRetries + 1}). ${isBrowserDead ? 'Tearing down dead browser context &' : 'Preserving browser session &'} scheduling retry #${nextRetryCount}/${maxRetries} in 5s. Error: ${err.message}`);
                console.error(`\n⚠️  [Queue Worker] Job ${itemId} FAILED (Attempt ${currentRetryCount + 1}/${maxRetries + 1}): ${err.message}`);

                await jobsCol.updateOne(
                    { itemId },
                    {
                        $set: {
                            status: 'retrying',
                            retryCount: nextRetryCount,
                            lastError: err.message || 'Generation failed',
                            updatedAt: new Date(),
                        },
                    }
                );

                if (isBrowserDead) {
                    console.log(`🔄 [Queue Worker] Closing broken browser context & scheduling Retry #${nextRetryCount} in 5 seconds...\n`);
                    await closeSharedContext();
                } else {
                    console.log(`♻️ [Queue Worker] Preserving browser context & project session for retry #${nextRetryCount} (same session, no new project)...`);
                }

                // Wait 5 seconds for resources to settle
                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Re-enqueue request for retry
                if (!this.queue.some(j => j.itemId === itemId)) {
                    this.addJob({
                        ...currentJobData,
                        retryCount: nextRetryCount,
                    });
                }
            } else {
                logger.error(`[Queue Worker] Job ${itemId} failed permanently after ${maxRetries} retries:`, err);
                console.error(`\n❌ [Queue Worker] Job ${itemId} FAILED permanently after ${maxRetries} retries: ${err.message}\n`);


                await jobsCol.updateOne(
                    { itemId },
                    {
                        $set: {
                            status: 'failed',
                            error: err.message || 'Generation failed after max retries',
                            retryCount: currentRetryCount,
                            durationMs,
                            updatedAt: new Date(),
                        },
                    }
                );

                const errMsgLower = (err.message || '').toLowerCase();
                const isBrowserDead =
                    errMsgLower.includes('target page, context or browser has been closed') ||
                    errMsgLower.includes('target closed') ||
                    errMsgLower.includes('browser has been closed') ||
                    errMsgLower.includes('context has been closed') ||
                    errMsgLower.includes('session closed') ||
                    errMsgLower.includes('page has been closed') ||
                    errMsgLower.includes('protocol error') ||
                    errMsgLower.includes('crashed');

                if (isBrowserDead) {
                    console.log(`🔄 [Queue Worker] Browser context is dead on permanent failure — closing broken context.`);
                    await closeSharedContext();
                } else {
                    console.log(`♻️ [Queue Worker] Preserving healthy Flow project session after internal retries so backend's outer scene retry can reuse the SAME project (waiting for finalize-session or idle timeout).`);
                }

                // Safety idle fallback timer (default 10m) — cancelled immediately if backend submits outer retry
                const idleFallbackMs = Math.max(60000, parseInt(process.env.AVATAR_IDLE_FINALIZE_TIMEOUT_MS || '600000', 10) || 600000);
                triggerServerRestart(
                    idleFallbackMs,
                    () => !this.isProcessing && this.queue.length === 0,
                    async () => { await closeSharedContext(); }
                );
            }
        } finally {
            this.currentJob = null;
            this.isProcessing = false;
            // Process remaining jobs in queue if any remain before restart executes
            if (this.queue.length > 0) {
                setImmediate(() => this.processNext());
            }
        }
    }

    /**
     * Recovers pending or retrying jobs from MongoDB on server startup
     */
    async recoverPendingJobs() {
        try {
            const jobsCol = getJobsCollection();

            // Mark any zombie jobs left in 'processing' status from a prior crash/restart as failed
            const zombieProcessing = await jobsCol.updateMany(
                { status: 'processing' },
                {
                    $set: {
                        status: 'failed',
                        error: 'Process restarted while job was in processing',
                        updatedAt: new Date(),
                    }
                }
            );
            if (zombieProcessing.modifiedCount > 0) {
                logger.warn(`[Queue] Marked ${zombieProcessing.modifiedCount} zombie processing job(s) as failed on startup.`);
            }

            const unfinishedJobs = await jobsCol
                .find({ status: { $in: ['pending', 'retrying'] } })
                .sort({ createdAt: 1 })
                .toArray();

            if (!unfinishedJobs || unfinishedJobs.length === 0) {
                return;
            }

            logger.info(`[Queue] Found ${unfinishedJobs.length} pending/retrying job(s) in DB to recover.`);
            console.log(`🔄 [Queue] Recovering ${unfinishedJobs.length} pending/retrying job(s) from database...`);

            for (const job of unfinishedJobs) {
                const jobData = {
                    itemId: job.itemId,
                    type: job.type,
                    prompt: job.prompt,
                    fallbackFullPrompt: job.fallbackFullPrompt || null,
                    settings: job.settings,
                    mediaUrl: job.mediaUrl || job.imageUrl || null,
                    imageUrl: job.mediaUrl || job.imageUrl || null,
                    storyboardUrl: job.storyboardUrl || null,
                    avatarName: job.avatarName || 'me',
                    sceneNumber: job.sceneNumber || 1,
                    totalScenes: job.totalScenes || 1,
                    previousSceneLastFrameUrl: job.previousSceneLastFrameUrl || null,
                    isFirstScene: job.isFirstScene !== false && (job.sceneNumber || 1) === 1,
                    sessionId: job.sessionId || null,
                    projectUrl: job.projectUrl || job.result?.projectUrl || null,
                    retryCount: job.retryCount || 0,
                };

                if (job.status === 'retrying') {
                    const elapsedMs = Date.now() - new Date(job.updatedAt || job.createdAt).getTime();
                    const remainingWaitMs = Math.max(0, 10000 - elapsedMs);
                    console.log(`⏳ [Queue Recovery] Job ${job.itemId} (Retry #${job.retryCount || 1}/2) waiting ${Math.round(remainingWaitMs / 1000)}s before executing retry...`);
                    setTimeout(() => {
                        if (!this.queue.some(j => j.itemId === job.itemId)) {
                            this.addJob(jobData);
                        }
                    }, remainingWaitMs);
                } else {
                    if (!this.queue.some(j => j.itemId === job.itemId)) {
                        this.addJob(jobData);
                    }
                }
            }
        } catch (err) {
            logger.error(`[Queue] Error recovering pending/retrying jobs:`, err);
        }
    }

    getQueueLength() {
        return this.queue.length;
    }
}

export const generationQueue = new GenerationQueue();
