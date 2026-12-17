// == SillyTavern extension: Retry Plus ==
// Retries failed generations: network and server errors, censorship blocks, empty replies,
// hanging requests, and repairs replies that break off midway.
// Started from the idea of Fetch Retry by Jxxy / Hikarushmz (GPL-3.0); rewritten from scratch.

import { createRetryFetch } from './src/retry-fetch.js';
import { setLanguage, tr } from './src/i18n.js';
import { Indicator, Journal, renderPanel } from './src/ui.js';

const KEY = 'RetryPlus';
const DEFAULTS = Object.freeze({
    enabled: true,
    retries: 3,
    delaySec: 3,
    backoff: true,
    rateDelaySec: 10,
    retryNetwork: true,
    retryCensor: true,
    retryEmpty: true,
    retryStall: true,
    startTimeoutSec: 180,
    stallTimeoutSec: 45,
    holdReasoning: true,
    cutAction: 'swipe',
    checkShort: false,
    minChars: 20,
    customPhrases: '',
    showIndicator: true,
    debug: false,
});

const ctx = () => SillyTavern.getContext();

function getSettings() {
    const all = ctx().extensionSettings;
    if (!all[KEY] || typeof all[KEY] !== 'object') all[KEY] = {};
    const s = all[KEY];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined || typeof s[k] !== typeof v) s[k] = v;
    }
    if (!['swipe', 'continue', 'notify'].includes(s.cutAction)) s.cutAction = DEFAULTS.cutAction;
    return s;
}

const log = (...a) => { if (getSettings().debug) console.log('[Retry Plus]', ...a); };

const journal = new Journal();
const indicator = new Indicator(getSettings);

/* ---------- what happens on each event ---------- */

let cutStreak = 0;
let cutPending = null;

const events = {
    onRetry(job, failure, delay) {
        log(`attempt ${job.attempt} failed:`, failure.kind, failure.detail, `→ retry in ${delay} ms`);
        journal.fail(job, failure);
        indicator.show({
            state: 'wait',
            title: tr('iRetry', capital(tr(failure.kind)), job.attempt + 1, job.maxAttempts),
            countdownMs: delay,
            subFn: (left) => (left > 0 ? tr('iIn', left) : tr('iNow')),
            actions: [{ label: tr('iStop'), fn: () => { job.cancel(); indicator.hide(); } }],
        });
    },
    onAttempt(job) {
        log(`attempt ${job.attempt} of ${job.maxAttempts}`);
    },
    onRecovered(job) {
        log(`recovered on attempt ${job.attempt}`);
        journal.finish(job, 'saved');
        indicator.show({ state: 'ok', title: tr('iRecovered', job.attempt), hideAfter: 2600 });
    },
    onGiveUp(job, failure) {
        log('gave up:', failure);
        journal.finish(job, job.cancelled ? 'stopped' : 'lost', failure);
        if (job.cancelled) { indicator.hide(); return; }
        indicator.show({ state: 'bad', title: tr('iGaveUp', job.attempt, tr(failure?.kind || 'fatal')), sub: failure?.detail || '', hideAfter: 6000 });
    },
    onPass(job, failure) {
        // First try failed with something retrying will not fix (wrong key, bad request) or a switched-off kind.
        log('not retried:', failure);
        journal.finish(job, 'pass', failure);
    },
    onAbort(job) {
        log('stopped by the user');
        journal.finish(job, 'stopped');
        indicator.hide();
    },
    onStreamDone(job) {
        if (!job.quiet) cutStreak = 0;
    },
    onCut(job, info) {
        log('reply broke off:', info);
        journal.cut(job, info);
        if (job.quiet || job.type === 'impersonate' || info.kind === 'fatal') return;
        handleCut(info);
    },
};

function capital(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

function isGenerating() {
    const stop = document.getElementById('mes_stop');
    return Boolean(stop && getComputedStyle(stop).display !== 'none');
}

async function waitIdle(maxMs = 15000) {
    const end = Date.now() + maxMs;
    while (isGenerating() && Date.now() < end) await new Promise(r => setTimeout(r, 150));
    await new Promise(r => setTimeout(r, 400));
}

async function runCutAction(action) {
    await waitIdle();
    if (isGenerating()) return;
    const c = ctx();
    if (action === 'continue') {
        if (typeof c.executeSlashCommandsWithOptions === 'function') {
            await c.executeSlashCommandsWithOptions('/continue');
        } else {
            document.getElementById('option_continue')?.click();
        }
    } else if (typeof c.swipe?.right === 'function') {
        await c.swipe.right();
    } else {
        document.querySelector('#chat .last_mes .swipe_right')?.click();
    }
}

function handleCut(info) {
    const s = getSettings();
    const reason = tr(info.kind);
    cutStreak++;
    if (cutPending) { clearTimeout(cutPending); cutPending = null; }

    const manual = [
        { label: tr('iDoSwipe'), fn: () => { indicator.hide(); runCutAction('swipe'); } },
        { label: tr('iDoContinue'), fn: () => { indicator.hide(); runCutAction('continue'); } },
    ];

    if (s.cutAction === 'notify' || !s.enabled) {
        indicator.show({ state: 'cut', title: tr('iCut', reason), actions: manual, hideAfter: 12000 });
        return;
    }
    if (cutStreak > Math.max(1, s.retries)) {
        indicator.show({ state: 'cut', title: tr('iCut', reason), sub: tr('iCutLimit'), actions: manual, hideAfter: 12000 });
        cutStreak = 0;
        return;
    }
    const action = s.cutAction;
    const wait = 3000;
    indicator.show({
        state: 'cut',
        title: tr('iCut', reason),
        countdownMs: wait,
        subFn: (left) => tr(action === 'continue' ? 'iCutContinue' : 'iCutSwipe', left),
        actions: [{ label: tr('iCancel'), fn: () => { clearTimeout(cutPending); cutPending = null; indicator.hide(); } }],
    });
    cutPending = setTimeout(() => {
        cutPending = null;
        indicator.hide();
        runCutAction(action).catch(e => console.error('[Retry Plus] repair failed', e));
    }, wait);
}

/* ---------- patch fetch once ---------- */

if (!window.__retryPlusPatched) {
    window.__retryPlusPatched = true;
    const original = window.fetch.bind(window);
    window.fetch = createRetryFetch(original, { getSettings, events });
}

/* ---------- panel ---------- */

function init() {
    const c = ctx();
    setLanguage(c.getCurrentLocale?.() || localStorage.getItem('language') || navigator.language);
    const settings = getSettings();
    c.saveSettingsDebounced();

    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || container.querySelector('.rp-panel')) return;
    const panel = renderPanel(container, {
        settings,
        save: () => ctx().saveSettingsDebounced(),
        journal,
        conflict: Boolean(window._fetchRetryPatched),
    });
    // The old extension may load after us.
    setTimeout(() => panel.setConflict(Boolean(window._fetchRetryPatched)), 3000);
    window.addEventListener('resize', () => indicator.place());
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
