// src/queue/generationQueue.js
import { getJobsCollection } from '../db.js';
import { registry } from '../mcp/registry.js';
import { logger } from '../utils/logger.js';
import { triggerServerRestart, cancelScheduledRestart } from '../utils/restart.js';
import { closeSharedContext } from '../tools/googleFxFlow.js';


class GenerationQueue {
    constructor() {
        this.queue = [];
        this.isProcessing = false;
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
        const { itemId, type, prompt, settings, avatarName } = currentJobData;
        const effectiveAvatarName = (avatarName && String(avatarName).trim()) || 'me';
        const mediaUrl = currentJobData.mediaUrl || currentJobData.imageUrl || null;
        const storyboardUrl = currentJobData.storyboardUrl || null;
        const fallbackFullPrompt = currentJobData.fallbackFullPrompt || null;
        const proxy = currentJobData.proxy || null; // Webshare proxy config (may be null = direct)
        const sceneNumber = currentJobData.sceneNumber || 1;
        const totalScenes = currentJobData.totalScenes || 1;
        const previousSceneLastFrameUrl = currentJobData.previousSceneLastFrameUrl || null;
        const isFirstScene = currentJobData.isFirstScene !== false && sceneNumber === 1;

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
            // Update MongoDB status to processing
            const jobsCol = getJobsCollection();
            await jobsCol.updateOne(
                { itemId },
                { $set: { status: 'processing', updatedAt: new Date() } }
            );
            logger.info(`[Queue] Job ${itemId} status set to processing.`);

            // Get automation tool
            const tool = registry.getTool('google_fx_flow');
            const result = await tool.execute({ itemId, prompt, fallbackFullPrompt, type, settings, mediaUrl, imageUrl: mediaUrl, storyboardUrl, avatarName: effectiveAvatarName, proxy, sceneNumber, totalScenes, previousSceneLastFrameUrl, isFirstScene });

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

            // Update DB with completed result & R2 cloud storage URLs
            await jobsCol.updateOne(
                { itemId },
                {
                    $set: {
                        status: 'completed',
                        genratedUrl: isVideoType ? (result.r2Url || primaryVideoUrl || '') : (result.r2Url || primaryImageUrl || ''),
                        result: {
                            videoUrl: isVideoType ? (result.r2Url || primaryVideoUrl) : null,
                            imageUrl: isVideoType ? null : (result.r2Url || primaryImageUrl),
                            r2Url: result.r2Url || null,
                            r2Key: result.r2Key || null,
                            downloadPath: result.downloadPath || null,
                            downloadUrl: result.downloadUrl || null,
                            filename: result.filename || null,
                            mediaUrls: result.mediaUrls || [],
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

            // Only trigger restart on the final scene of the project or single-scene jobs
            const isLastScene = sceneNumber >= totalScenes;
            if (isLastScene) {
                // Schedule server restart (PM2 on VPS / node --watch locally) 3s after browser closed & DB updated
                triggerServerRestart(3000, () => !this.isProcessing && this.queue.length === 0);
            } else {
                console.log(`📌 [Queue Worker] Scene ${sceneNumber}/${totalScenes} finished. Keeping server and session active for next scene.`);
            }
        } catch (err) {
            const durationMs = Date.now() - startTime;
            const currentRetryCount = currentJobData.retryCount || 0;
            const maxRetries = 2;
            const jobsCol = getJobsCollection();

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

                // Close dead context on permanent failure and schedule restart only if idle
                await closeSharedContext();
                triggerServerRestart(3000, () => !this.isProcessing && this.queue.length === 0);
            }
        } finally {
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
