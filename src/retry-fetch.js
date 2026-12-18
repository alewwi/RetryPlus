// Retry Plus: the fetch wrapper. No DOM here either, so Node tests can drive it with a fake server.

import {
    StreamWatcher,
    classifyFinish,
    classifyHttpError,
    computeDelay,
    errorMessageFromBody,
    isChatCompletionUrl,
    isLongLimit,
    isGenerationUrl,
    isOpaqueError,
    judgeJson,
    parseCustomPhrases,
    parseRetryAfter,
    retryAfterFromText,
    shouldRetryKind,
} from './core.js';

const NO_BODY_STATUS = new Set([101, 204, 205, 304]);
const SKIP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding']);

function abortError(reason) {
    if (reason instanceof Error) return reason;
    try {
        return new DOMException(typeof reason === 'string' ? reason : 'The operation was aborted.', 'AbortError');
    } catch {
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        return e;
    }
}

function copyHeaders(src) {
    const h = new Headers();
    src?.forEach?.((value, key) => {
        if (!SKIP_HEADERS.has(key.toLowerCase())) h.append(key, value);
    });
    return h;
}

/** A fresh Response with the same status and headers: the original body was already read. */
function rebuild(res, body) {
    const init = { status: res.status, statusText: res.statusText, headers: copyHeaders(res.headers) };
    return new Response(NO_BODY_STATUS.has(res.status) ? null : body, init);
}

function concatBytes(chunks) {
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
}

function clampInt(v, lo, hi) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return lo;
    return Math.min(hi, Math.max(lo, n));
}

export const MAX_RETRIES = 30;
// With no limit, never hammer the API: at least this long between tries.
export const UNLIMITED_MIN_DELAY_MS = 1000;
// Errors that say nothing about their cause get at most this many retries.
export const OPAQUE_MAX_RETRIES = 2;

/** retries setting → total attempts. 0 means no limit: until the user stops it. */
export function attemptsFor(retries) {
    const n = clampInt(retries, 0, MAX_RETRIES);
    return n === 0 ? Infinity : 1 + n;
}

/** @param {(wake: () => void) => void} [onWake] receives a function that ends the wait early */
function sleep(ms, signals, onWake) {
    return new Promise((resolve, reject) => {
        const live = signals.filter(Boolean);
        if (live.some(s => s.aborted)) return reject(abortError());
        const done = () => { live.forEach(s => s.removeEventListener('abort', onAbort)); };
        const onAbort = () => { clearTimeout(timer); done(); reject(abortError()); };
        const timer = setTimeout(() => { done(); resolve(); }, ms);
        live.forEach(s => s.addEventListener('abort', onAbort, { once: true }));
        onWake?.(() => { clearTimeout(timer); done(); resolve(); });
    });
}

function shortDetail(text, max = 160) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * @param {typeof fetch} originalFetch
 * @param {object} options
 * @param {() => object} options.getSettings live settings, read on every call
 * @param {object} [options.events] onAttempt, onRetry, onRecovered, onGiveUp, onCut, onPass
 * @param {() => (string|null|undefined)} [options.currentGeneration] the type of SillyTavern's own
 *   chat generation running now (normal, swipe, continue, impersonate...), null when none is,
 *   undefined when unknown. Requests sent while none runs come from other extensions: background.
 */
export function createRetryFetch(originalFetch, { getSettings, events = {}, currentGeneration = () => undefined }) {
    let seq = 0;
    const emit = (name, ...args) => {
        try { events[name]?.(...args); } catch (e) { console.error('[Retry Plus] event handler failed', name, e); }
    };

    return async function retryPlusFetch(input, init) {
        const settings = getSettings() || {};
        const isRequest = typeof Request !== 'undefined' && input instanceof Request;
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input?.url);
        if (!settings.enabled || !url || !isGenerationUrl(url)) {
            return originalFetch.call(this, input, init);
        }

        // A request we can send again: the body must be plain text (SillyTavern sends JSON strings).
        let body = init?.body;
        const userSignal = init?.signal ?? (isRequest ? input.signal : undefined);
        const baseInit = { ...(init || {}) };
        if (isRequest) {
            if (body === undefined) body = await input.clone().text();
            baseInit.method ??= input.method;
            baseInit.headers ??= input.headers;
            for (const key of ['credentials', 'cache', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive']) {
                if (baseInit[key] === undefined && input[key] !== undefined) baseInit[key] = input[key];
            }
        }
        if (body !== undefined && body !== null && typeof body !== 'string') {
            return originalFetch.call(this, input, init);
        }
        if (userSignal?.aborted) return originalFetch.call(this, input, init);

        let req = null;
        try { req = body ? JSON.parse(body) : null; } catch { /* not JSON */ }
        // Text completions and other extensions send no "type": ask SillyTavern what it is doing.
        let gen;
        try { gen = currentGeneration(); } catch { gen = undefined; }
        const type = typeof req?.type === 'string' ? req.type : (gen || 'normal');
        const job = {
            id: ++seq,
            url,
            type,
            quiet: type === 'quiet' || gen === null || gen === 'quiet',
            stream: req?.stream === true || req?.streaming === true || req?.use_stream === true,
            // Straight to the provider. A proxy may have many keys: the next try can get another one.
            direct: typeof req?.chat_completion_source === 'string' && req.chat_completion_source !== 'custom' && !req.reverse_proxy,
            attempt: 0,
            maxAttempts: attemptsFor(settings.retries),
            cancelled: false,
            startedAt: Date.now(),
            failures: [],
        };
        const cancelCtl = new AbortController();
        job.cancel = () => { job.cancelled = true; cancelCtl.abort(); };
        let wake = null;
        job.retryNow = () => wake?.(); // the "Now" button: skip the rest of the pause
        const target = isRequest ? input.url : input;

        let last = null;
        for (let attempt = 1; attempt <= job.maxAttempts; attempt++) {
            job.attempt = attempt;
            if (attempt > 1) emit('onAttempt', job, last);
            const s = getSettings() || settings;
            const result = await runAttempt(originalFetch, this, target, baseInit, body, userSignal, cancelCtl.signal, job, s, emit);
            if (result.ok) {
                if (attempt > 1) emit('onRecovered', job, last);
                return result.response;
            }
            if (result.aborted) throw result.error;
            // A limit on the user's own key that will not come back soon: more tries only waste time.
            if (result.kind === 'rate' && job.direct && isLongLimit(result.raw)) result.kind = 'fatal';
            result.stream = job.stream;
            last = result;
            job.failures.push({ kind: result.kind, detail: result.detail, opaque: Boolean(result.opaque), at: Date.now() });

            const live = getSettings() || s;
            job.maxAttempts = Math.max(attempt, attemptsFor(live.retries));
            const retryable = live.enabled && shouldRetryKind(result.kind, live);
            if (!retryable || attempt >= job.maxAttempts || job.cancelled) break;
            // An error with no cause at all may be a wrong key: a couple of tries, never endless.
            if (result.opaque && job.failures.filter(f => f.opaque).length > OPAQUE_MAX_RETRIES) break;

            let wait = computeDelay(result.kind, attempt, live, result.retryAfter ?? null);
            if (job.maxAttempts === Infinity) wait = Math.max(wait, UNLIMITED_MIN_DELAY_MS);
            job.nextAt = Date.now() + wait;
            emit('onRetry', job, result, wait);
            try {
                await sleep(wait, [userSignal, cancelCtl.signal], (fn) => { wake = fn; });
            } catch {
                if (userSignal?.aborted) {
                    emit('onAbort', job);
                    throw abortError(userSignal.reason);
                }
                break; // cancelled from the indicator: give up now
            } finally {
                wake = null;
            }
        }

        const retried = job.attempt > 1;
        if (retried || job.cancelled) emit('onGiveUp', job, last);
        else emit('onPass', job, last);
        if (last?.response) return last.response;
        throw last?.error ?? new Error(last?.detail || 'Request failed');
    };
}

async function runAttempt(originalFetch, self, target, baseInit, body, userSignal, cancelSignal, job, s, emit) {
    const phrases = parseCustomPhrases(s.customPhrases);
    const ac = new AbortController();
    let timedOut = null;
    let answered = false; // the server has replied: a later break is not "no connection to SillyTavern"
    let startTimer = null;
    let stallTimer = null;
    const onUser = () => ac.abort(userSignal.reason);
    const onCancel = () => ac.abort('retry-plus-cancel');
    userSignal?.addEventListener('abort', onUser, { once: true });
    cancelSignal.addEventListener('abort', onCancel, { once: true });

    const startMs = Math.max(0, Number(s.startTimeoutSec) || 0) * 1000;
    const stallMs = Math.max(0, Number(s.stallTimeoutSec) || 0) * 1000;
    const useTimers = job.stream && s.retryStall !== false;
    const armStart = () => {
        clearTimeout(startTimer);
        if (useTimers && startMs > 0) startTimer = setTimeout(() => { timedOut = 'timeout'; ac.abort('retry-plus-timeout'); }, startMs);
    };
    const armStall = () => {
        clearTimeout(stallTimer);
        if (useTimers && stallMs > 0) stallTimer = setTimeout(() => { timedOut = 'stall'; ac.abort('retry-plus-stall'); }, stallMs);
    };
    const clearStart = () => { clearTimeout(startTimer); startTimer = null; };
    const clearStall = () => { clearTimeout(stallTimer); stallTimer = null; };
    const stopTimers = () => { clearTimeout(startTimer); clearTimeout(stallTimer); startTimer = stallTimer = null; };
    const detach = () => {
        stopTimers();
        userSignal?.removeEventListener('abort', onUser);
        cancelSignal.removeEventListener('abort', onCancel);
    };

    const failFromError = (err) => {
        detach();
        if (userSignal?.aborted) return { ok: false, aborted: true, error: abortError(userSignal.reason ?? err) };
        if (timedOut === 'timeout') return { ok: false, kind: 'timeout', detail: `no answer in ${Math.round(startMs / 1000)} s`, seconds: Math.round(startMs / 1000), error: err };
        if (timedOut === 'stall') return { ok: false, kind: 'stall', detail: `stream silent for ${Math.round(stallMs / 1000)} s`, seconds: Math.round(stallMs / 1000), error: err };
        if (job.cancelled) return { ok: false, kind: 'cancelled', detail: 'cancelled', error: abortError('cancelled') };
        return { ok: false, kind: 'network', detail: shortDetail(err?.message || String(err)), answered, error: err };
    };

    try {
        armStart();
        const res = await originalFetch.call(self, target, { ...baseInit, body, signal: ac.signal });
        answered = true;

        if (!res.ok) {
            const text = await res.text().catch(() => '');
            detach();
            const kind = classifyHttpError(res.status, text, phrases);
            const msg = errorMessageFromBody(text) || res.statusText;
            return {
                ok: false,
                kind,
                opaque: kind === 'server' && isOpaqueError(text),
                status: res.status,
                statusText: res.statusText,
                raw: text,
                detail: shortDetail(`HTTP ${res.status}${msg ? ' · ' + msg : ''}`),
                response: rebuild(res, text),
                retryAfter: parseRetryAfter(res.headers.get('retry-after')) ?? retryAfterFromText(text),
            };
        }

        // SillyTavern pipes provider streams without copying their headers,
        // so a streamed reply often has no content-type at all: trust the request first.
        const ctype = (res.headers.get('content-type') || '').toLowerCase();
        const isStream = ctype.includes('text/event-stream') || (job.stream && !ctype.includes('json'));
        if (isStream && res.body) {
            return await watchStream(res, { ac, userSignal, job, s, phrases, armStall, clearStall, clearStart, detach, failFromError, emit, timed: () => timedOut });
        }

        const text = await res.text();
        detach();
        let data;
        try { data = JSON.parse(text); } catch { return { ok: true, response: rebuild(res, text) }; }
        const v = judgeJson(data, { phrases, checkShort: s.checkShort, minChars: Number(s.minChars) || 0, quiet: job.quiet });
        if (v.kind === 'ok') return { ok: true, response: rebuild(res, text) };
        return { ok: false, kind: v.kind, opaque: Boolean(v.opaque), status: res.status, raw: text, detail: shortDetail(v.detail), response: rebuild(res, text) };
    } catch (err) {
        return failFromError(err);
    }
}

async function watchStream(res, ctx) {
    const { ac, userSignal, job, s, phrases, armStall, clearStall, clearStart, detach, failFromError, emit } = ctx;
    const reader = res.body.getReader();
    const watcher = new StreamWatcher({ phrases });
    const held = [];
    const holdReasoning = s.holdReasoning !== false;
    const expectTerminator = isChatCompletionUrl(job.url);

    const failedEarly = () => watcher.error || watcher.block || watcher.custom || classifyFinish(watcher.finish) === 'censor';

    // Phase 1: hold everything back until the answer really starts.
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) { watcher.flush(); break; }
            held.push(value);
            watcher.feed(value);
            armStall();
            // Thoughts or text are coming: the model is alive, only silence counts from now on.
            if (watcher.hasContent || watcher.hasReasoning) clearStart();
            if (watcher.hasContent && !failedEarly()) break;
            if (!holdReasoning && watcher.hasReasoning && !failedEarly()) break;
            // Failed, or over with nothing in it: some proxies keep the connection open after [DONE].
            if (failedEarly() || watcher.done) {
                reader.cancel().catch(() => { });
                break;
            }
        }
    } catch (err) {
        reader.cancel().catch(() => { });
        return failFromError(err);
    }

    const started = (watcher.hasContent || (!holdReasoning && watcher.hasReasoning)) && !failedEarly();
    if (!started) {
        detach();
        const v = watcher.verdict(false);
        const kind = v.kind === 'ok' ? 'empty' : v.kind;
        return { ok: false, kind, status: res.status, raw: watcher.raw, detail: shortDetail(v.detail), retryAfter: retryAfterFromText(watcher.error), response: rebuild(res, concatBytes(held)) };
    }

    // Phase 2: the answer is flowing. Pass it on and watch for a cut.
    clearStart();
    clearStall();
    const s2 = s;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; detach(); } };
    const report = (forced) => {
        let v = forced || watcher.verdict(expectTerminator);
        if (v.kind === 'ok' && s2.checkShort && !job.quiet && Number(s2.minChars) > 0 && watcher.contentChars < Number(s2.minChars)) {
            v = { kind: 'short', detail: `${watcher.contentChars} < ${s2.minChars}` };
        }
        if (v.kind !== 'ok') {
            // Without an error inside the stream there is only story text: nothing to show in "Details".
            const raw = watcher.error || watcher.block ? watcher.raw : '';
            emit('onCut', job, { kind: v.kind, detail: shortDetail(v.detail), raw, seconds: v.seconds, stream: true, answered: true });
        }
        else emit('onStreamDone', job);
    };

    const stream = new ReadableStream({
        start(controller) {
            for (const chunk of held) controller.enqueue(chunk);
            held.length = 0;
        },
        async pull(controller) {
            if (finished) return;
            if (watcher.sawDone) {
                // The reply is complete. Waiting for a proxy that holds the line would look like a stall.
                finish();
                reader.cancel().catch(() => { });
                controller.close();
                report();
                return;
            }
            try {
                // Count silence only while we are actually waiting on the network: SillyTavern's
                // smooth streaming reads slowly on purpose, and that is not a stall.
                armStall();
                const { done, value } = await reader.read();
                clearStall();
                if (done) {
                    watcher.flush();
                    finish();
                    controller.close();
                    report();
                    return;
                }
                watcher.feed(value);
                controller.enqueue(value);
            } catch (err) {
                const timed = ctx.timed();
                finish();
                if (userSignal?.aborted) {
                    controller.error(abortError(userSignal.reason ?? err));
                    return;
                }
                // Keep what already arrived: end the stream quietly, then report the cut.
                try { controller.close(); } catch { /* already closed */ }
                if (watcher.done) { report(); return; } // the reply had already ended by itself
                report({
                    kind: timed === 'stall' ? 'stall' : 'network',
                    detail: timed === 'stall' ? `stream silent for ${s2.stallTimeoutSec} s` : (err?.message || String(err)),
                    seconds: s2.stallTimeoutSec,
                });
            }
        },
        cancel(reason) {
            finish();
            reader.cancel(reason).catch(() => { });
            try { ac.abort(reason); } catch { /* ignore */ }
        },
    });

    return { ok: true, response: new Response(stream, { status: res.status, statusText: res.statusText, headers: copyHeaders(res.headers) }) };
}
