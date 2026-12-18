// == SillyTavern extension: Retry Plus ==
// Retries failed generations: network and server errors, censorship blocks, empty replies,
// hanging requests, and repairs replies that break off midway.
// Started from the idea of Fetch Retry by Jxxy / Hikarushmz (GPL-3.0); rewritten from scratch.

import { createRetryFetch } from './src/retry-fetch.js';
import { setLanguage, tr } from './src/i18n.js';
import { Indicator, Journal, describe, renderPanel } from './src/ui.js';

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
        if (delay > 0) showRetry(job, failure.kind, job.attempt + 1, delay);
    },
    onAttempt(job, failure) {
        log(`attempt ${job.attempt} of ${job.maxAttempts}`);
        showRetry(job, failure.kind, job.attempt, 0);
    },
    onRecovered(job) {
        log(`recovered on attempt ${job.attempt}`);
        journal.finish(job, 'saved');
        show(job, { state: 'ok', title: tr('iRecovered', job.attempt), hideAfter: 2600 });
    },
    onGiveUp(job, failure) {
        log('gave up:', failure);
        // "Stop" in the middle of a try is not a cause: the journal keeps the real one.
        journal.finish(job, job.cancelled ? 'stopped' : 'lost', failure?.kind === 'cancelled' ? undefined : failure);
        if (job.cancelled) { hide(job); return; }
        if (!job.quiet) { explain(failure, failure?.kind === 'fatal' ? tr('nNoHelp') : tr('nTried', job.attempt)); return; }
        show(job, { state: 'bad', title: tr('iGaveUp', job.attempt, tr(failure?.kind || 'fatal')), sub: failure?.detail || '', hideAfter: 6000 });
    },
    onPass(job, failure) {
        // First try failed with something retrying will not fix (wrong key, bad request) or a switched-off kind.
        log('not retried:', failure);
        journal.finish(job, 'pass', failure);
        // Background requests of other extensions are explained only in the journal.
        if (!job.quiet) explain(failure, tr(failure?.kind === 'fatal' ? 'nNoHelp' : 'nOff'));
    },
    onAbort(job) {
        log('stopped by the user');
        journal.finish(job, 'stopped');
        hide(job);
    },
    onStreamDone(job) {
        if (!job.quiet) cutStreak = 0;
    },
    onCut(job, info) {
        log('reply broke off:', info);
        journal.cut(job, info);
        // Only SillyTavern's own reply in the chat gets a swipe or "continue".
        if (job.quiet || job.type === 'quiet') return;
        if (info.kind === 'fatal') { explain(info, tr('nNoHelp')); return; }
        if (job.type === 'impersonate') return;
        handleCut(info);
    },
};

/** A background request must not push out an explanation the user has not closed yet. */
function show(job, o) {
    if (job.quiet && indicator.sticky && !o.force) return;
    indicator.show(o);
}

function hide(job) {
    if (!(job.quiet && indicator.sticky)) indicator.hide();
}

/** What happened, in plain words. Stays until closed, or until the next message or another chat. */
function explain(failure, lead) {
    if (!failure) return;
    const why = describe(failure);
    indicator.show({
        state: 'bad',
        icon: why.icon,
        title: why.title,
        sub: `${lead} ${why.tip}`,
        more: { text: why.raw, note: why.note },
        actions: [{ label: tr('iClose'), fn: () => indicator.hide() }],
        sticky: true,
    });
}

/** The bar of a retry: a countdown with "Now", or "trying…" while the request is on its way (delay 0). */
function showRetry(job, kind, attempt, delay) {
    const stop = { label: tr('iStop'), fn: () => { job.cancel(); indicator.hide(); } };
    show(job, {
        state: 'wait',
        title: job.maxAttempts === Infinity
            ? tr('iRetryNoLimit', capital(tr(kind)), attempt)
            : tr('iRetry', capital(tr(kind)), attempt, job.maxAttempts),
        ...(delay > 0
            ? { countdownMs: delay, subFn: (left) => (left > 0 ? tr('iIn', left) : tr('iNow')) }
            : { sub: tr('iNow') }),
        actions: delay > 0 ? [{ label: tr('iGoNow'), fn: () => job.retryNow(), primary: true }, stop] : [stop],
        force: job.maxAttempts === Infinity,
    });
}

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

const currentChatId = () => { try { return ctx().getCurrentChatId?.() ?? ctx().chatId ?? null; } catch { return null; } };

// A repair belongs to the chat where the reply broke. Anything the user does there in the meantime
// (switching chats, deleting or swiping the message, sending a new one, starting another
// generation) makes it stale: a swipe now would hit a different message.
let cutChat = null;
let cutEpoch = 0;

function dropPendingCut() {
    cutEpoch++;
    if (cutPending) { clearTimeout(cutPending); cutPending = null; }
    if (cutChat !== null) { cutChat = null; indicator.hideIf('cut'); }
}

function watchChat() {
    const c = ctx();
    const es = c.eventSource;
    const et = c.eventTypes || c.event_types;
    if (!es?.on || !et) return;
    eventsSeen = Boolean(et.GENERATION_STARTED);
    for (const name of ['CHAT_CHANGED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SENT']) {
        if (et[name]) es.on(et[name], dropPendingCut);
    }
    if (et.CHAT_CHANGED) es.on(et.CHAT_CHANGED, () => { cutStreak = 0; });
    // The next message makes an old explanation stale.
    for (const name of ['CHAT_CHANGED', 'MESSAGE_SENT']) {
        if (et[name]) es.on(et[name], () => indicator.hideIf('bad'));
    }
    if (et.GENERATION_STARTED) {
        es.on(et.GENERATION_STARTED, (type, _opts, dryRun) => {
            if (dryRun) return; // token counting only
            genType = typeof type === 'string' && type ? type : 'normal';
            if (genType === 'quiet') return; // a background summary does not touch the chat
            dropPendingCut();
            indicator.hideIf('bad');
        });
    }
}

// What SillyTavern itself is generating now. Requests that arrive while it is idle come from
// other extensions (summaries, trackers): they are retried, but never "repaired" with a swipe.
let genType = null;
let eventsSeen = false;
function currentGeneration() {
    if (!eventsSeen) return undefined;
    return isGenerating() ? (genType || 'normal') : null;
}

async function runCutAction(action, epoch = cutEpoch, chatId = cutChat) {
    await waitIdle();
    if (isGenerating()) return;
    if (epoch !== cutEpoch || (chatId !== null && chatId !== currentChatId())) return;
    cutChat = null;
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
    dropPendingCut();
    cutChat = currentChatId();
    const epoch = cutEpoch;
    const chatId = cutChat;
    const run = (action) => runCutAction(action, epoch, chatId).catch(e => console.error('[Retry Plus] repair failed', e));

    const manual = [
        { label: tr('iDoSwipe'), fn: () => { indicator.hide(); run('swipe'); } },
        { label: tr('iDoContinue'), fn: () => { indicator.hide(); run('continue'); } },
    ];

    if (s.cutAction === 'notify' || !s.enabled) {
        indicator.show({ state: 'cut', title: tr('iCut', reason), actions: manual, hideAfter: 12000 });
        return;
    }
    // 0 attempts = no limit: keep repairing until the user cancels the countdown.
    if (Number(s.retries) !== 0 && cutStreak > Math.max(1, s.retries)) {
        indicator.show({ state: 'cut', title: tr('iCut', reason), sub: tr('iCutLimit'), actions: manual, hideAfter: 12000 });
        cutStreak = 0;
        return;
    }
    const action = s.cutAction;
    const wait = 3000;
    const start = () => {
        clearTimeout(cutPending);
        cutPending = null;
        indicator.hide();
        run(action);
    };
    indicator.show({
        state: 'cut',
        title: tr('iCut', reason),
        countdownMs: wait,
        subFn: (left) => tr(action === 'continue' ? 'iCutContinue' : 'iCutSwipe', left),
        actions: [
            { label: tr('iGoNow'), fn: start, primary: true },
            { label: tr('iCancel'), fn: () => dropPendingCut() },
        ],
        force: true, // it is about to change the chat: always leave a way to cancel
    });
    cutPending = setTimeout(start, wait);
}

/* ---------- patch fetch once ---------- */

if (!window.__retryPlusPatched) {
    window.__retryPlusPatched = true;
    const original = window.fetch.bind(window);
    window.fetch = createRetryFetch(original, { getSettings, events, currentGeneration: () => currentGeneration() });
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
    watchChat();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
