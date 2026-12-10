// src/routes/fxFlow.route.js
import { Router } from 'express';
import Joi from 'joi';
import { v4 as uuidv4 } from 'uuid';
import { getJobsCollection } from '../db.js';
import { generationQueue } from '../queue/generationQueue.js';
import { logger } from '../utils/logger.js';
import { authenticateAuth } from '../middlewares/superAdminAuth.js';
import { generationStreamManager } from '../services/generationStreamManager.js';
import { closeSharedContext } from '../tools/googleFxFlow.js';
import { triggerServerRestart } from '../utils/restart.js';

// Public API endpoints for avatar video generation (used by backend-dealerversal)
const router = Router();

const generateAvatarSchema = Joi.object({
    prompt: Joi.string().min(1).required().messages({
        'string.empty': 'Prompt cannot be empty',
        'any.required': 'prompt field is required',
    }),
    type: Joi.string().valid('video', 'avatar_video').optional().default('avatar_video'),
    avatarName: Joi.string().optional().allow(null, '').default('me').messages({
        'string.base': 'avatarName must be a string',
    }),
    settings: Joi.object().optional().default({}),
    mediaUrl: Joi.string().uri().optional().allow(null, '').messages({
        'string.uri': 'mediaUrl must be a valid URL',
    }),
    imageUrl: Joi.string().uri().optional().allow(null, '').messages({
        'string.uri': 'imageUrl must be a valid URL',
    }),
    storyboardUrl: Joi.string().uri().optional().allow(null, '').messages({
        'string.uri': 'storyboardUrl must be a valid URL',
    }),
    fallbackFullPrompt: Joi.string().optional().allow(null, ''),
    proxy: Joi.object({
        server: Joi.string().optional().allow(null, ''),
        username: Joi.string().optional().allow(null, ''),
        password: Joi.string().optional().allow(null, ''),
        proxyId: Joi.string().optional().allow(null, ''),
        countryCode: Joi.string().optional().allow(null, ''),
    }).unknown(true).optional().allow(null),
    sceneNumber: Joi.number().integer().min(1).optional().default(1),
    totalScenes: Joi.number().integer().min(1).optional().default(1),
    previousSceneLastFrameUrl: Joi.string().uri().optional().allow(null, ''),
    previousSceneVideoUrl: Joi.string().uri().optional().allow(null, ''),
    isFirstScene: Joi.boolean().optional().default(true),
    sessionId: Joi.string().optional().allow(null, ''),
    projectUrl: Joi.string().uri().optional().allow(null, ''),
}).unknown(true);

/**
 * POST /api/fx-flow/generate-avatar-video
 * Submits a new avatar video generation job.
 *
 * Full automation flow:
 *   1. Navigate to Google Flow → Create New Project
 *   2. Enable Agent mode
 *   3. Add account avatar ("me") to prompt
 *   4. Upload reference image (mediaUrl/imageUrl), wait for upload to finish, add to prompt
 *   5. Open Agent Settings → configure (aspect ratio, model, duration, confirm=Never) → Save
 *   6. Submit prompt → monitor generation → return result
 */
const handleGenerateAvatarVideo = async (req, res) => {
    const requestId = req.requestId;

    const { error, value } = generateAvatarSchema.validate(req.body);
    if (error) {
        return res.status(400).json({
            success: false,
            error: error.details[0].message,
            request_id: requestId,
        });
    }

    const { prompt, settings } = value;
    const type = value.type || 'avatar_video';
    const avatarName = (value.avatarName && String(value.avatarName).trim()) || 'me';
    const mediaUrl = value.mediaUrl || value.imageUrl || null;
    const storyboardUrl = value.storyboardUrl || null;
    const fallbackFullPrompt = value.fallbackFullPrompt || null;
    const proxy = value.proxy || null; // Webshare proxy config { server, username, password }
    const sceneNumber = value.sceneNumber || 1;
    const totalScenes = value.totalScenes || 1;
    const previousSceneLastFrameUrl = value.previousSceneLastFrameUrl || null;
    const previousSceneVideoUrl = value.previousSceneVideoUrl || null;
    const isFirstScene = value.isFirstScene !== false && sceneNumber === 1;
    const sessionId = value.sessionId ? String(value.sessionId).trim() : null;
    const projectUrl = value.projectUrl ? String(value.projectUrl).trim() : null;
    const itemId = `gen_${uuidv4().replace(/-/g, '').substring(0, 12)}`;

    console.log('\n' + '📥 '.repeat(25));
    console.log(`📥 [FxFlowRoute] NEW AVATAR SCENE CREATION REQUEST RECEIVED (Request ID: ${requestId})`);
    console.log(`🆔 Item ID     : ${itemId}`);
    console.log(`👤 Avatar Name : ${avatarName}`);
    console.log(`🖼️ Media URL    : ${mediaUrl || 'None'}`);
    console.log(`⚙️ Settings     : ${JSON.stringify(settings, null, 2)}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📦 FULL RAW API REQUEST BODY (req.body):');
    console.log(JSON.stringify(req.body, null, 2));
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`💬 EXACT FULL PROMPT RECEIVED IN API REQUEST (${prompt.length} chars):`);
    console.log(prompt);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    logger.info(`[FxFlowRoute] [${requestId}] New avatar video request queued (avatarName: "${avatarName}", itemId: ${itemId}): "${prompt}"`);

    try {
        const jobsCol = getJobsCollection();
        const now = new Date();
        const jobDoc = {
            itemId,
            type,
            prompt,
            fallbackFullPrompt,
            settings,
            mediaUrl,
            imageUrl: mediaUrl,
            storyboardUrl,
            avatarName,
            sceneNumber,
            totalScenes,
            previousSceneLastFrameUrl,
            previousSceneVideoUrl,
            isFirstScene,
            sessionId,
            projectUrl,
            status: 'pending',
            retryCount: 0,
            result: {
                videoUrl: null,
                imageUrl: null,
                mediaUrls: [],
                text: '',
                rawHtml: '',
            },
            error: null,
            durationMs: 0,
            createdAt: now,
            updatedAt: now,
        };

        await jobsCol.insertOne(jobDoc);

        // Add to background in-memory queue
        generationQueue.addJob({
            itemId,
            type,
            prompt,
            fallbackFullPrompt,
            settings,
            mediaUrl,
            imageUrl: mediaUrl,
            storyboardUrl,
            avatarName,
            sceneNumber,
            totalScenes,
            previousSceneLastFrameUrl,
            previousSceneVideoUrl,
            isFirstScene,
            sessionId,
            projectUrl,
            retryCount: 0,
            proxy, // forwarded to Playwright launchOptions
        });

        return res.status(202).json({
            success: true,
            itemId,
            status: 'pending',
            type,
            avatarName,
            genratedUrl: '',
            settings,
            request_id: requestId,
        });
    } catch (err) {
        logger.error(`[FxFlowRoute] [${requestId}] Avatar DB/Queue Error:`, err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Failed to enqueue avatar video generation job',
            request_id: requestId,
        });
    }
};

router.post('/generate-avatar-video', handleGenerateAvatarVideo);

/**
 * POST /api/fx-flow/finalize-session
 * Called by backend-dealerversal ONLY AFTER all scenes (including the last scene)
 * have passed consistency QA (or after permanent failure with all retries exhausted).
 * Cleanly closes the open browser & Flow project session, then schedules a server restart.
 */
router.post('/finalize-session', async (req, res) => {
    const requestId = req.requestId;
    const {
        sessionId = null,
        sceneNumber = null,
        totalScenes = null,
        isLastScene = true,
        reason = 'last_scene_consistency_passed',
        restart = true,
    } = req.body || {};

    try {
        // Strict last-scene guard: NEVER close browser or restart on intermediate scenes!
        const isFailureCleanup = reason === 'video_generation_failed' || reason === 'cancelled';
        const isIntermediateScene =
            !isFailureCleanup &&
            (isLastScene === false ||
                (sceneNumber !== null && totalScenes !== null && Number(sceneNumber) < Number(totalScenes)));

        if (isIntermediateScene) {
            logger.info(`[FxFlowRoute] [${requestId}] Finalize-session ignored for intermediate scene ${sceneNumber}/${totalScenes} — browser & session stay OPEN until last scene consistency QA passes.`);
            return res.json({
                success: true,
                finalized: false,
                restarting: false,
                reason: 'not_last_scene',
                request_id: requestId,
            });
        }

        const isBusy = generationQueue.isProcessing || generationQueue.getQueueLength() > 0;
        if (isBusy) {
            logger.info(`[FxFlowRoute] [${requestId}] Finalize-session skipped — queue still active (processing=${generationQueue.isProcessing}, queued=${generationQueue.getQueueLength()}).`);
            return res.json({
                success: true,
                finalized: false,
                restarting: false,
                reason: 'queue_busy',
                request_id: requestId,
            });
        }

        console.log(`\n🏁 [FxFlowRoute] FINALIZE SESSION RECEIVED (sessionId=${sessionId || 'default'}, scene=${sceneNumber || 'last'}/${totalScenes || 'last'}, reason=${reason}, restart=${restart})`);
        logger.info(`[FxFlowRoute] [${requestId}] Finalizing last-scene session (sessionId=${sessionId || 'default'}, reason=${reason}) — closing browser immediately & scheduling restart=${restart}`);

        await closeSharedContext();

        if (restart !== false) {
            triggerServerRestart(2000, () => !generationQueue.isProcessing && generationQueue.getQueueLength() === 0);
        }

        return res.json({
            success: true,
            finalized: true,
            restarting: restart !== false,
            reason,
            request_id: requestId,
        });
    } catch (err) {
        logger.error(`[FxFlowRoute] [${requestId}] Finalize session error:`, err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Failed to finalize avatar session',
            request_id: requestId,
        });
    }
});

/**
 * POST /api/fx-flow/cancel
 * Immediately stops an active/queued video generation job, closes the Playwright browser,
 * prevents internal retries, and marks matching job(s) as 'cancelled' in MongoDB.
 */
router.post('/cancel', async (req, res) => {
    const requestId = req.requestId;
    const {
        itemId = null,
        sessionId = null,
        stopActive = true,
        reason = 'Cancelled by user',
    } = req.body || {};

    try {
        console.log(`\n🛑 [FxFlowRoute] CANCEL GENERATION REQUEST RECEIVED (itemId=${itemId || 'any'}, sessionId=${sessionId || 'any'}, stopActive=${stopActive}, reason="${reason}")`);
        const cancelResult = await generationQueue.cancelJobs({
            itemId,
            sessionId,
            stopActive: stopActive !== false,
            reason,
        });

        return res.json({
            success: true,
            ...cancelResult,
            request_id: requestId,
        });
    } catch (err) {
        logger.error(`[FxFlowRoute] [${requestId}] Cancel generation error:`, err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Failed to cancel avatar generation job',
            request_id: requestId,
        });
    }
});

/**
 * GET /api/fx-flow/live/status
 * Read-only status (+ optional frame snapshot) of active video generation browser
 */
router.get('/live/status', authenticateAuth, async (req, res) => {
    try {
        const includeFrame = req.query.includeFrame === 'true';
        const status = await generationStreamManager.getStatusPayload(includeFrame);
        return res.json({ success: true, ...status });
    } catch (error) {
        logger.error('[FxFlowRoute] Live status error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

/**
 * GET /api/fx-flow/live/stream
 * Read-only SSE screencast stream of active video generation browser
 */
router.get('/live/stream', authenticateAuth, async (req, res) => {
    try {
        await generationStreamManager.subscribe(req, res);
    } catch (error) {
        logger.error('[FxFlowRoute] Live stream error:', error);
        if (!res.headersSent) {
            return res.status(500).json({ success: false, error: error.message });
        }
    }
});

/**
 * GET /api/fx-flow/status
 * GET /api/fx-flow/status/:itemId
 * Checks job status and retrieves results from MongoDB (supports 'latest' or omit itemId for latest job)
 */
router.get(['/status', '/status/:itemId'], async (req, res) => {
    const { itemId } = req.params;
    const requestId = req.requestId;

    try {
        const jobsCol = getJobsCollection();
        let job = null;

        if (itemId && itemId !== 'latest') {
            job = await jobsCol.findOne({ itemId });
        } else {
            job = await jobsCol.find({}).sort({ updatedAt: -1, createdAt: -1 }).limit(1).next();
        }

        if (!job) {
            return res.status(404).json({
                success: false,
                error: itemId ? `Job with itemId "${itemId}" not found` : 'No generation jobs found in database',
                request_id: requestId,
            });
        }

        const isVideo = job.type === 'video' || job.type === 'avatar_video';
        let genratedUrl = '';
        if (isVideo) {
            genratedUrl = job.result?.videoUrl || job.result?.r2Url || (job.r2Url && !/\.(png|jpe?g|webp|gif)($|\?)/i.test(job.r2Url) ? job.r2Url : '') || '';
        } else {
            genratedUrl = job.result?.imageUrl || job.result?.r2Url || job.r2Url || '';
        }

        const responseObj = {
            success: true,
            itemId: job.itemId,
            status: job.status,
            progressPct: job.progressPct ?? null,
            progressStatus: job.progressStatus || null,
            updatedAt: job.updatedAt || null,
            type: job.type,
            avatarName: job.avatarName || 'me',
            retryCount: job.retryCount || 0,
            genratedUrl,
            projectUrl: job.result?.projectUrl || job.projectUrl || null,
            lastFrameUrl: job.result?.lastFrameUrl || null,
            settings: job.settings,
            request_id: requestId,
        };

        if ((job.status === 'failed' || job.status === 'cancelled') && job.error) {
            responseObj.error = job.error;
        }

        return res.json(responseObj);
    } catch (err) {
        logger.error(`[FxFlowRoute] Status fetch error:`, err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Internal server error fetching job status',
            request_id: requestId,
        });
    }
});

export default router;
