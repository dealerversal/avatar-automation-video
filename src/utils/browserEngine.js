// src/utils/browserEngine.js
import { existsSync, mkdirSync, rmSync, readFileSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { createRequire } from 'module';
import path from 'path';
import { logger } from './logger.js';

const require = createRequire(import.meta.url);

const LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort'];

/**
 * Remove stale Chromium lock files before launching a persistent profile.
 */
export function cleanStaleLocks(profileDir) {
    if (!existsSync(profileDir)) return;
    for (const file of LOCK_FILES) {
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

/**
 * Normalize a cookie object into Playwright/Patchright compatible format.
 */
export function normalizeCookie(cookie) {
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

function isPackageNodeCompatible(pkg) {
    try {
        const pkgJsonPath = require.resolve(`${pkg}/package.json`);
        const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
        const reqNode = pkgJson?.engines?.node || '';
        const match = reqNode.match(/>=\s*(\d+)/);
        if (match) {
            const minMajor = parseInt(match[1], 10);
            const curMajor = parseInt(process.versions.node.split('.')[0], 10);
            if (curMajor < minMajor) {
                logger.warn(`[BrowserEngine] Skipping ${pkg}: requires Node >=${minMajor}, running ${process.versions.node}`);
                return false;
            }
        }
    } catch {
        // package not installed or resolvable
    }
    return true;
}

/**
 * Load available Playwright-compatible Chromium engines in stealth priority order.
 */
export async function getBrowserEngines() {
    const engines = [];
    for (const pkg of ['patchright', 'rebrowser-playwright', 'playwright']) {
        if (!isPackageNodeCompatible(pkg)) continue;
        try {
            const mod = await import(pkg);
            if (mod?.chromium) {
                engines.push({ pkg, chromium: mod.chromium });
            }
        } catch {
            // package not installed
        }
    }
    return engines;
}

function findXvfbBinary() {
    try {
        const out = execSync('command -v Xvfb', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        if (out) return out;
    } catch {
        // ignore
    }
    return existsSync('/usr/bin/Xvfb') ? '/usr/bin/Xvfb' : null;
}

async function waitForXSocket(displayNum, proc, timeoutMs = 2500) {
    const socketPath = `/tmp/.X11-unix/X${displayNum}`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (proc.exitCode !== null) return false;
        if (existsSync(socketPath)) return true;
        await new Promise((r) => setTimeout(r, 50));
    }
    return existsSync(socketPath);
}

/**
 * Ensure an X11 display is available on Linux so Chrome can run in headed mode
 * without HeadlessChrome fingerprints. Returns { display, xvfbProc }.
 */
export async function startVirtualDisplay(width = 1280, height = 800) {
    if (process.platform !== 'linux') {
        return { display: null, xvfbProc: null };
    }
    if (process.env.DISPLAY) {
        return { display: process.env.DISPLAY, xvfbProc: null };
    }

    const xvfbBin = findXvfbBinary();
    if (!xvfbBin) {
        return { display: null, xvfbProc: null };
    }

    for (let num = 99; num <= 149; num++) {
        if (existsSync(`/tmp/.X${num}-lock`) || existsSync(`/tmp/.X11-unix/X${num}`)) {
            continue;
        }
        const display = `:${num}`;
        let proc;
        try {
            proc = spawn(xvfbBin, [display, '-screen', '0', `${width}x${height}x24`, '-ac', '-nolisten', 'tcp'], {
                stdio: 'ignore',
                detached: false,
            });
            proc.on('error', () => {});
        } catch {
            continue;
        }

        const ready = await waitForXSocket(num, proc);
        if (ready) {
            const onExit = () => stopVirtualDisplay(proc);
            proc._exitCleanup = onExit;
            process.once('exit', onExit);
            logger.info(`[BrowserEngine] Started Xvfb virtual display on ${display} (${width}x${height})`);
            return { display, xvfbProc: proc };
        }

        try {
            proc.kill('SIGKILL');
        } catch {
            // ignore
        }
    }

    return { display: null, xvfbProc: null };
}

/**
 * Stop a spawned Xvfb process safely.
 */
export function stopVirtualDisplay(xvfbProc) {
    if (!xvfbProc) return;
    if (xvfbProc._exitCleanup) {
        process.removeListener('exit', xvfbProc._exitCleanup);
        xvfbProc._exitCleanup = null;
    }
    try {
        if (xvfbProc.exitCode === null) {
            xvfbProc.kill('SIGTERM');
        }
    } catch {
        // ignore
    }
}

/**
 * Launch a persistent browser context trying stealth engines and real Chrome channels first.
 */
export async function launchStealthPersistentContext(profileDir, {
    headless = true,
    viewport = { width: 1280, height: 800 },
    proxy = null,
    display = null,
    extraArgs = [],
    channels = ['chrome', 'chromium', null],
} = {}) {
    if (!existsSync(profileDir)) {
        mkdirSync(profileDir, { recursive: true });
    }
    cleanStaleLocks(profileDir);

    const engines = await getBrowserEngines();
    if (engines.length === 0) {
        throw new Error('No Playwright-compatible browser engine found.');
    }

    const errors = [];
    const headlessModes = headless ? [true] : [false, true];
    for (const tryHeadless of headlessModes) {
        for (const { pkg, chromium } of engines) {
            const isPatchright = pkg === 'patchright';
            const args = [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--no-first-run',
                '--no-default-browser-check',
                '--password-store=basic',
                '--lang=en-US',
                `--window-size=${viewport.width},${viewport.height}`,
                ...extraArgs,
            ];

            if (!isPatchright) {
                args.push('--disable-blink-features=AutomationControlled');
            }
            if (proxy?.server) {
                args.push('--webrtc-ip-handling-policy=disable_non_proxied_udp');
            }

            const baseOptions = {
                headless: tryHeadless,
                viewport,
                args,
            };

            if (!isPatchright) {
                baseOptions.ignoreDefaultArgs = ['--enable-automation'];
            }
            if (!tryHeadless && display) {
                baseOptions.env = { ...process.env, DISPLAY: display };
            }
            if (proxy?.server) {
                baseOptions.proxy = {
                    server: proxy.server,
                    username: proxy.username || undefined,
                    password: proxy.password || undefined,
                };
            }

            for (const ch of channels) {
                try {
                    const opts = ch ? { ...baseOptions, channel: ch } : baseOptions;
                    const context = await chromium.launchPersistentContext(profileDir, opts);
                    logger.info(`[BrowserEngine] Launched persistent context via ${pkg} (channel=${ch || 'default'}, headless=${tryHeadless})`);
                    return { context, engine: pkg, channel: ch || 'default' };
                } catch (err) {
                    errors.push(`${pkg}/${ch || 'default'}/headless=${tryHeadless}: ${err.message}`);
                }
            }
        }
    }

    throw new Error(`Could not launch Chrome or Chromium browser context. ${errors.slice(-2).join(' | ')}`);
}

/**
 * Strip HeadlessChrome tokens only when the browser is actually running in headless mode.
 * Headed Chrome already emits authentic User-Agent and Sec-CH-UA client hints.
 */
export async function applyCleanUserAgentIfHeadless(cdp) {
    try {
        const { userAgent, product } = await cdp.send('Browser.getVersion');
        if (!userAgent || !userAgent.includes('HeadlessChrome')) {
            return;
        }

        const cleanUA = userAgent.replace(/HeadlessChrome\//g, 'Chrome/');
        const fullVersion = (product?.match(/\/(\d+\.\d+\.\d+\.\d+)/) || cleanUA.match(/Chrome\/(\d+\.\d+\.\d+\.\d+)/) || [])[1];
        const major = (fullVersion || cleanUA.match(/Chrome\/(\d+)\./)?.[1] || '134').split('.')[0];
        const exactFull = fullVersion || `${major}.0.0.0`;

        const isLinux = process.platform === 'linux';
        const isMac = process.platform === 'darwin';
        const arch = process.arch === 'arm64' ? 'arm' : 'x86';

        await cdp.send('Emulation.setUserAgentOverride', {
            userAgent: cleanUA,
            acceptLanguage: 'en-US,en',
            platform: isLinux ? 'Linux x86_64' : isMac ? 'MacIntel' : 'Win32',
            userAgentMetadata: {
                brands: [
                    { brand: 'Chromium', version: major },
                    { brand: 'Not.A/Brand', version: '24' },
                    { brand: 'Google Chrome', version: major },
                ],
                fullVersionList: [
                    { brand: 'Chromium', version: exactFull },
                    { brand: 'Not.A/Brand', version: '24.0.0.0' },
                    { brand: 'Google Chrome', version: exactFull },
                ],
                platform: isLinux ? 'Linux' : isMac ? 'macOS' : 'Windows',
                platformVersion: isLinux ? '6.5.0' : isMac ? '15.0.0' : '15.0.0',
                architecture: arch,
                model: '',
                mobile: false,
                bitness: '64',
                wow64: false,
            },
        });
    } catch (err) {
        logger.warn(`[BrowserEngine] Could not apply clean UA override: ${err.message}`);
    }
}
