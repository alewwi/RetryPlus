// Run: node --test tests/fetch.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRetryFetch, attemptsFor, UNLIMITED_MIN_DELAY_MS, OPAQUE_MAX_RETRIES } from '../src/retry-fetch.js';
import { isLongLimit, longReset, computeDelay, judgeJson, classifyHttpError, StreamWatcher, isGenerationUrl, parseRetryAfter, retryAfterFromText, parseCustomPhrases, classifyErrorText, inspectPayload, isDailyLimit } from '../src/core.js';
import { explainFailure, rawReport } from '../src/explain.js';
import { _strings } from '../src/i18n.js';

const GEN = '/api/backends/chat-completions/generate';
const enc = new TextEncoder();

const base = {
    enabled: true, retries: 3, delaySec: 0, rateDelaySec: 0, backoff: false,
    retryNetwork: true, retryCensor: true, retryEmpty: true, retryStall: true,
    startTimeoutSec: 0, stallTimeoutSec: 0, holdReasoning: true,
    checkShort: false, minChars: 20, customPhrases: '',
};

function json(data, status = 200, headers = {}) {
    return () => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}
const sseLine = d => `data: ${typeof d === 'string' ? d : JSON.stringify(d)}\n\n`;
const delta = (content, finish = null) => ({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] });

/** A stream reply: steps are strings to send, numbers to wait (ms), 'ERROR' to break the connection, 'HANG' to go silent. */
function stream(steps, { headers = { 'content-type': 'text/event-stream' } } = {}) {
    return (signal) => {
        let i = 0;
        let hangTimer;
        const body = new ReadableStream({
            start(controller) {
                signal?.addEventListener('abort', () => {
                    clearTimeout(hangTimer);
                    try { controller.error(new DOMException('aborted', 'AbortError')); } catch { }
                }, { once: true });
            },
            async pull(controller) {
                while (i < steps.length) {
                    const step = steps[i++];
                    if (typeof step === 'number') { await new Promise(r => setTimeout(r, step)); continue; }
                    if (step === 'ERROR') { controller.error(new TypeError('network error')); return; }
                    if (step === 'HANG') { await new Promise(r => { hangTimer = setTimeout(r, 60_000); }); return; }
                    controller.enqueue(enc.encode(step));
                    return;
                }
                controller.close();
            },
            cancel() { clearTimeout(hangTimer); },
        });
        return new Response(body, { status: 200, headers });
    };
}

function fakeServer(replies) {
    const calls = [];
    const fetchFn = async (url, init) => {
        calls.push({ url, body: init?.body });
        const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
        if (reply === 'NETWORK') throw new TypeError('Failed to fetch');
        if (reply === 'NEVER') {
            return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
        }
        return reply(init?.signal);
    };
    return { fetchFn, calls };
}

function setup(replies, settings = {}, extra = {}) {
    const server = fakeServer(replies);
    const log = [];
    const s = { ...base, ...settings };
    const events = {};
    for (const name of ['onAttempt', 'onRetry', 'onRecovered', 'onGiveUp', 'onCut', 'onPass', 'onStreamDone', 'onAbort']) {
        events[name] = (job, info) => log.push({ name, kind: info?.kind, attempt: job.attempt, why: info?.kind && explainFailure(info).id, raw: info?.raw });
    }
    const f = createRetryFetch(server.fetchFn, { getSettings: () => s, events, ...extra });
    return { f, calls: server.calls, log, s };
}

const req = (extra = {}) => ({ method: 'POST', body: JSON.stringify({ type: 'normal', stream: false, messages: [], ...extra }) });

async function readAll(res) {
    return await res.text();
}

test('test message: short polite reply is accepted at once (old bug)', async () => {
    const { f, calls } = setup([json({ choices: [{ message: { content: 'Hello! How can I help?' }, finish_reason: 'stop' }] })]);
    const res = await f(GEN, req({ type: 'quiet' }));
    assert.equal(calls.length, 1);
    assert.equal((await res.json()).choices[0].message.content, 'Hello! How can I help?');
});

test('429 then success: retried and recovered', async () => {
    const { f, calls, log } = setup([json({ error: { message: 'Too many' } }, 429), json({ choices: [{ message: { content: 'Hi there, all good now.' }, finish_reason: 'stop' }] })]);
    const res = await f(GEN, req());
    assert.equal(calls.length, 2);
    assert.equal(res.status, 200);
    assert.ok(log.some(e => e.name === 'onRecovered'));
});

test('body is replayed identically on every attempt', async () => {
    const { f, calls } = setup([json({}, 503), json({}, 503), json({ choices: [{ message: { content: 'ok text' } }] })]);
    const init = req({ messages: [{ role: 'user', content: 'привет' }] });
    await f(GEN, init);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(c => c.body === init.body));
});

test('400 bad request is not retried and reaches Tavern as is', async () => {
    const { f, calls, log } = setup([json({ error: { message: 'max_tokens is too large' } }, 400)]);
    const res = await f(GEN, req());
    assert.equal(calls.length, 1);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.message, 'max_tokens is too large');
    assert.ok(log.some(e => e.name === 'onPass'));
});

test('401 wrong key is not retried', async () => {
    const { f, calls } = setup([json({ error: { message: 'Invalid API key' } }, 401)]);
    await f(GEN, req());
    assert.equal(calls.length, 1);
});

test('Google AI Studio block (200 + error) is retried as censorship', async () => {
    const { f, calls, log } = setup([
        json({ error: { message: 'Google AI Studio API returned no candidate\nPrompt was blocked due to : PROHIBITED_CONTENT' } }),
        json({ choices: [{ message: { content: 'A proper long answer here.' } }] }),
    ]);
    await f(GEN, req());
    assert.equal(calls.length, 2);
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'censor');
});

test('Candidate text empty is retried as empty', async () => {
    const { f, log } = setup([json({ error: { message: 'Google AI Studio Candidate text empty' } }), json({ choices: [{ message: { content: 'text' } }] })]);
    await f(GEN, req());
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'empty');
});

test('OpenAI-compatible: empty content and content_filter', async () => {
    let t = setup([json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }), json({ choices: [{ message: { content: 'x y z' } }] })]);
    await t.f(GEN, req());
    assert.equal(t.log.find(e => e.name === 'onRetry').kind, 'empty');

    t = setup([json({ choices: [{ message: { content: null }, finish_reason: 'content_filter' }] }), json({ choices: [{ message: { content: 'fine' } }] })]);
    await t.f(GEN, req());
    assert.equal(t.log.find(e => e.name === 'onRetry').kind, 'censor');
});

test('censorship switch off: block is passed to Tavern without retries', async () => {
    const { f, calls } = setup([json({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] })], { retryCensor: false });
    await f(GEN, req());
    assert.equal(calls.length, 1);
});

test('all attempts fail: last response returned, give-up reported once', async () => {
    const { f, calls, log } = setup([json({ error: true }, 500)], { retries: 2 });
    const res = await f(GEN, req());
    assert.equal(calls.length, 3);
    assert.equal(res.status, 500);
    assert.equal(log.filter(e => e.name === 'onGiveUp').length, 1);
});

test('network failure on every attempt throws the error', async () => {
    const { f, calls } = setup(['NETWORK'], { retries: 1 });
    await assert.rejects(() => f(GEN, req()), /Failed to fetch/);
    assert.equal(calls.length, 2);
});

test('user phrase (empty_content) triggers a retry', async () => {
    const { f, calls, log } = setup([json({ error: { message: 'upstream: empty_content' } }), json({ choices: [{ message: { content: 'ok' } }] })], { customPhrases: 'empty_content' });
    await f(GEN, req());
    assert.equal(calls.length, 2);
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'custom');
});

test('disabled or not a generation url: plain pass-through', async () => {
    let t = setup([json({}, 500)], { enabled: false });
    await t.f(GEN, req());
    assert.equal(t.calls.length, 1);
    t = setup([json({}, 500)]);
    await t.f('/api/settings/save', req());
    assert.equal(t.calls.length, 1);
    t = setup([json({}, 500)]);
    await t.f('/api/sd/generate', req());
    assert.equal(t.calls.length, 1);
});

test('other extensions and Tavern itself are never retried (old Fetch Retry bug)', async () => {
    const urls = [
        'https://wewwaistyping.github.io/slayimagespromts/', // SillyWardrobe "Browse"
        '/api/extensions/update', // updating an extension
        '/api/images/list',
        '/api/novelai/generate-image',
        '/api/settings/save',
        '/api/ping',
    ];
    for (const url of urls) {
        const t = setup(['NETWORK'], { retries: 10, startTimeoutSec: 1 });
        await assert.rejects(() => t.f(url, { method: 'GET', headers: { 'If-None-Match': '"x"' } }), /Failed to fetch/);
        assert.equal(t.calls.length, 1, url);
        assert.equal(t.log.length, 0, `no events, no indicator: ${url}`);
    }
});

test('stream: empty stream is retried before Tavern sees anything', async () => {
    const { f, calls, log } = setup([
        stream([sseLine(delta('', 'stop')), sseLine('[DONE]')]),
        stream([sseLine(delta('Hello ')), sseLine(delta('world', 'stop')), sseLine('[DONE]')]),
    ]);
    const res = await f(GEN, req({ stream: true }));
    const text = await readAll(res);
    assert.equal(calls.length, 2);
    assert.ok(text.includes('Hello ') && text.includes('world'));
    assert.ok(!text.includes('"finish_reason":"stop"}]}\n\ndata: {"choices":[{"index":0,"delta":{"content":"Hello'), 'no leftovers of the failed stream');
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'empty');
    assert.ok(log.some(e => e.name === 'onStreamDone'));
});

test('stream: Tavern forwards streams without content-type (found live)', async () => {
    const { f, calls, log } = setup([
        stream([sseLine(delta('', 'content_filter')), sseLine('[DONE]')], { headers: {} }),
        stream([sseLine(delta('Fine', 'stop')), sseLine('[DONE]')], { headers: {} }),
    ]);
    const text = await readAll(await f(GEN, req({ stream: true })));
    assert.equal(calls.length, 2);
    assert.ok(text.includes('Fine'));
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'censor');
});

test('stream requested but JSON error came back: judged as JSON', async () => {
    const { f, calls } = setup([json({ error: { message: 'Prompt was blocked due to : PROHIBITED_CONTENT' } }), stream([sseLine(delta('ok', 'stop'))], { headers: {} })]);
    await readAll(await f(GEN, req({ stream: true })));
    assert.equal(calls.length, 2);
});

test('stream: reasoning then content_filter before the answer is retried', async () => {
    const { f, calls, log } = setup([
        stream([sseLine({ choices: [{ delta: { reasoning_content: 'thinking...' } }] }), sseLine(delta('', 'content_filter'))]),
        stream([sseLine(delta('Answer', 'stop')), sseLine('[DONE]')]),
    ]);
    const res = await f(GEN, req({ stream: true }));
    const text = await readAll(res);
    assert.equal(calls.length, 2);
    assert.ok(!text.includes('thinking...'), 'thoughts of the failed try are not shown');
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'censor');
});

test('stream: error event at start is retried', async () => {
    const { f, calls } = setup([
        stream([sseLine({ error: { message: 'Resource has been exhausted', code: 429 } })]),
        stream([sseLine(delta('ok', 'stop'))]),
    ]);
    await readAll(await f(GEN, req({ stream: true })));
    assert.equal(calls.length, 2);
});

test('stream: cut in the middle keeps the text and reports a cut', async () => {
    const { f, calls, log } = setup([stream([sseLine(delta('Начало ответа ')), sseLine(delta('и ещё')), 'ERROR'])]);
    const res = await f(GEN, req({ stream: true }));
    const text = await readAll(res);
    assert.equal(calls.length, 1);
    assert.ok(text.includes('Начало ответа') && text.includes('и ещё'));
    assert.equal(log.find(e => e.name === 'onCut').kind, 'network');
});

test('stream: content_filter in the middle is reported as censorship cut', async () => {
    const { f, log } = setup([stream([sseLine(delta('Some text ')), sseLine(delta('', 'content_filter')), sseLine('[DONE]')])]);
    await readAll(await f(GEN, req({ stream: true })));
    assert.equal(log.find(e => e.name === 'onCut').kind, 'censor');
});

test('stream: chat completion that ends without finish is a cut', async () => {
    const { f, log } = setup([stream([sseLine(delta('Some text '))])]);
    await readAll(await f(GEN, req({ stream: true })));
    assert.equal(log.find(e => e.name === 'onCut').kind, 'cut');
});

test('stream: text completion without [DONE] is fine (no false alarm)', async () => {
    const { f, log } = setup([stream([sseLine({ choices: [{ text: 'tok' }] })])]);
    await readAll(await f('/api/backends/text-completions/generate', req({ stream: true })));
    assert.ok(!log.some(e => e.name === 'onCut'));
});

test('stream: silence in the middle ends the stream and reports a stall', async () => {
    const { f, log } = setup([stream([sseLine(delta('Hello')), 'HANG'])], { stallTimeoutSec: 0.2 });
    const t0 = Date.now();
    const text = await readAll(await f(GEN, req({ stream: true })));
    assert.ok(Date.now() - t0 < 3000);
    assert.ok(text.includes('Hello'));
    assert.equal(log.find(e => e.name === 'onCut').kind, 'stall');
});

test('stream: no answer at all within start timeout is retried', async () => {
    const { f, calls, log } = setup(['NEVER', stream([sseLine(delta('ok', 'stop'))])], { startTimeoutSec: 0.2 });
    await readAll(await f(GEN, req({ stream: true })));
    assert.equal(calls.length, 2);
    assert.equal(log.find(e => e.name === 'onRetry').kind, 'timeout');
});

test('stream: long thinking with streamed thoughts is not killed by start timeout', async () => {
    const steps = [];
    for (let i = 0; i < 6; i++) { steps.push(sseLine({ choices: [{ delta: { reasoning_content: 'hmm ' } }] })); steps.push(100); }
    steps.push(sseLine(delta('Answer', 'stop')));
    const { f, calls } = setup([stream(steps)], { startTimeoutSec: 0.3, stallTimeoutSec: 1 });
    const text = await readAll(await f(GEN, req({ stream: true })));
    assert.equal(calls.length, 1);
    assert.ok(text.includes('Answer'));
});

test('user presses Stop while waiting between attempts', async () => {
    const { f, calls } = setup([json({}, 503)], { delaySec: 5 });
    const ac = new AbortController();
    const p = f(GEN, { ...req(), signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    await assert.rejects(p, e => e.name === 'AbortError');
    assert.ok(Date.now() - t0 < 1500, 'does not wait the whole delay');
    assert.equal(calls.length, 1);
});

test('user presses Stop in the middle of a stream', async () => {
    const { f, log } = setup([stream([sseLine(delta('Hello')), 'HANG'])]);
    const ac = new AbortController();
    const res = await f(GEN, { ...req({ stream: true }), signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(res.text(), e => e.name === 'AbortError');
    assert.ok(!log.some(e => e.name === 'onCut'), 'a user stop is not a cut');
});

test('cancel from the indicator stops retrying and returns the last error', async () => {
    let job;
    const server = fakeServer([json({ error: { message: 'busy' } }, 503)]);
    const s = { ...base, delaySec: 5 };
    const f = createRetryFetch(server.fetchFn, { getSettings: () => s, events: { onRetry: j => { job = j; setTimeout(() => j.cancel(), 50); } } });
    const res = await f(GEN, req());
    assert.equal(res.status, 503);
    assert.equal(server.calls.length, 1);
    assert.ok(job.cancelled);
});

test('settings change applies to the request in flight', async () => {
    const server = fakeServer([json({}, 503)]);
    const s = { ...base, retries: 5 };
    let n = 0;
    const f = createRetryFetch(server.fetchFn, { getSettings: () => s, events: { onRetry: () => { if (++n === 1) s.retries = 1; } } });
    await f(GEN, req());
    assert.equal(server.calls.length, 2);
});

test('Request object input works and its body is replayed', async () => {
    const { f, calls } = setup([json({}, 502), json({ choices: [{ message: { content: 'ok' } }] })]);
    const r = new Request('http://localhost' + GEN, { method: 'POST', body: JSON.stringify({ type: 'normal', messages: [] }) });
    const res = await f(r);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body, calls[0].body);
});

test('short reply check: only for normal chat replies, when switched on', async () => {
    let t = setup([json({ choices: [{ message: { content: 'Ok.' } }] }), json({ choices: [{ message: { content: 'A much longer reply than twenty characters.' } }] })], { checkShort: true });
    await t.f(GEN, req());
    assert.equal(t.calls.length, 2);
    t = setup([json({ choices: [{ message: { content: 'Ok.' } }] })], { checkShort: true });
    await t.f(GEN, req({ type: 'quiet' }));
    assert.equal(t.calls.length, 1);
});

// ---- core ----

test('computeDelay: backoff, rate limit and Retry-After', () => {
    const s = { delaySec: 2, rateDelaySec: 10, backoff: true };
    assert.equal(computeDelay('server', 1, s), 2000);
    assert.equal(computeDelay('server', 2, s), 3000);
    assert.equal(computeDelay('rate', 1, s), 10000);
    assert.equal(computeDelay('server', 1, s, 7000), 7000);
    assert.equal(computeDelay('server', 1, s, 10 * 60 * 1000), 120000);
    assert.equal(parseRetryAfter('3'), 3000);
    assert.ok(parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) > 3000);
});

test('classifiers do not cry wolf', () => {
    assert.equal(classifyHttpError(400, '{"error":{"message":"Invalid value for safety_settings"}}'), 'fatal');
    assert.equal(classifyHttpError(403, '{"error":{"message":"User location is not supported"}}'), 'fatal');
    assert.equal(classifyHttpError(502, 'Bad gateway'), 'server');
    assert.equal(classifyHttpError(400, '{"error":{"message":"Response was blocked due to PROHIBITED_CONTENT"}}'), 'censor');
    assert.equal(judgeJson({ choices: [{ message: { content: 'Да.' }, finish_reason: 'stop' }] }).kind, 'ok');
    assert.equal(judgeJson({ choices: [{ message: { content: 'cut', }, finish_reason: 'length' }] }).kind, 'ok');
    assert.equal(judgeJson({ choices: [{ message: { content: '', tool_calls: [{ id: 'x' }] } }] }).kind, 'ok');
    assert.equal(judgeJson({ candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] }).kind, 'ok');
    assert.equal(judgeJson({ candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] }).kind, 'censor');
    assert.equal(judgeJson({ promptFeedback: { blockReason: 'OTHER' } }).kind, 'censor');
    assert.equal(judgeJson({ results: [{ text: 'kobold text' }] }).kind, 'ok');
    assert.equal(judgeJson({ output: 'novel text' }).kind, 'ok');
    assert.equal(classifyErrorText('story text mentions blood and safety gear'), null);
});

test('real provider and proxy errors from the community are sorted right', () => {
    const body = (message, extra = {}) => JSON.stringify({ error: { message, ...extra } });
    // Proxy pools: busy, worth another try even when the status says otherwise
    assert.equal(classifyHttpError(403, body('All available accounts exhausted', { type: 'server_error', code: null })), 'rate');
    assert.equal(classifyHttpError(502, body('All available accounts exhausted')), 'rate');
    assert.equal(classifyHttpError(429, body('Upstream rate limit exceeded, please retry later', { type: 'upstream_error', code: 429 })), 'rate');
    assert.equal(classifyHttpError(429, body('All available accounts are currently rate-limited. Please retry later.')), 'rate');
    assert.equal(classifyHttpError(429, body('TPM quota exhausted. No spare capacity is currently available to serve over-limit requests.')), 'rate');
    assert.equal(classifyHttpError(502, body('Upstream service temporarily unavailable', { type: 'upstream_error', code: 502 })), 'server');
    assert.equal(classifyHttpError(503, body('No available channel for model gemini-x under group default (distributor)', { code: 'model_not_found' })), 'fatal');
    assert.equal(classifyHttpError(503, body('No available accounts: no available accounts')), 'rate');
    assert.equal(classifyHttpError(503, body('system cpu overloaded (current: 99.7%, threshold: 90%)', { code: 'system_cpu_overloaded' })), 'server');
    assert.equal(classifyHttpError(503, body('当前分组上游负载已饱和，请稍后再试')), 'server');
    assert.equal(classifyHttpError(400, body('openai_error', { type: 'bad_response_status_code', code: 'bad_response_status_code' })), 'server');
    assert.equal(classifyHttpError(429, body('Free models are not available to this account yet.', { code: 'free_rate_limited' })), 'fatal');
    assert.equal(classifyHttpError(500, body('Upstream request failed: Model is unavailable.')), 'server');
    assert.equal(judgeJson({ type: 'error', error: { type: 'rate_limit_error', code: 'gateway_concurrency_limit', message: 'Concurrency limit exceeded for account, please retry later' } }).kind, 'rate');
    assert.equal(judgeJson({ type: 'error', error: { type: 'upstream_error', message: 'Upstream request failed' } }).kind, 'server');
    assert.equal(classifyHttpError(500, body('read ECONNRESET')), 'server');
    assert.equal(classifyHttpError(500, body('Error calling LLM: timed out after 300s')), 'server');
    // Censorship
    assert.equal(classifyHttpError(400, body("A response attempt was blocked by content safety filters: The prompt could not be submitted. The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy.")), 'censor');
    assert.equal(classifyHttpError(400, body("400 - LLM Module: VertexAI blocked request to model 'gemini-x'. The prompt could not be submitted.")), 'censor');
    assert.equal(classifyHttpError(400, 'PROXY ERROR 400: Input data may contain inappropriate content'), 'censor');
    assert.equal(classifyHttpError(400, body('Content Exists Risk', { type: 'invalid_request_error' })), 'censor');
    assert.equal(judgeJson({ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_RESPONSE' }] }).kind, 'censor');
    // No retry: money, bans, too-long prompts, broken requests
    assert.equal(classifyHttpError(403, body('用户额度不足, 剩余额度: ¥-0.07', { code: 'insufficient_user_quota' })), 'fatal');
    assert.equal(classifyHttpError(502, body('Insufficient user quota, remaining quota: $-0.10')), 'fatal');
    assert.equal(classifyHttpError(403, body('余额不足：当前余额 ¥-3.17，请充值后重试。')), 'fatal');
    assert.equal(classifyHttpError(403, body('Not enough quota to pre-consume for this request: ¥0.004 remaining, ¥0.013 required')), 'fatal');
    assert.equal(classifyHttpError(402, body("This request's maximum cost exceeds your available credits. Add credits, or lower max_tokens.")), 'fatal');
    assert.equal(classifyHttpError(503, body('mochi_route_skip: upstream_balance:403')), 'fatal');
    assert.equal(classifyHttpError(400, body('Request is blocked due to the account restrictions for Prohibited Use Policy (PUP) violations.')), 'fatal');
    assert.equal(classifyHttpError(500, body('Request contains an invalid argument: input token count exceeds the maximum number of tokens allowed 131072')), 'fatal');
    assert.equal(classifyHttpError(400, body('Invalid request parameter', { type: 'invalid_request_error' })), 'fatal');
    assert.equal(classifyHttpError(400, body('temperature: Input should be less than or equal to 1, got 1.1')), 'fatal');
    assert.equal(classifyHttpError(401, body('Invalid token (request id: 123)')), 'fatal');
    assert.equal(classifyHttpError(403, body('Management key does not have permission for this request')), 'fatal');
    assert.equal(classifyHttpError(404, body('Resource not found', { type: 'not_found_error' })), 'fatal');
    // The model is not in the proxy's pool: proxies say so with 503 and 500 too, retrying will not help
    assert.equal(classifyHttpError(503, body('当前分组暂无支持模型 gemini-x 的线路')), 'fatal');
    assert.equal(classifyHttpError(503, body('Model gemini-x is not available in group pool. Switch your token group.')), 'fatal');
    assert.equal(classifyHttpError(500, body('获取分组 G 下模型 gemini-x 的可用渠道失败（retry）: no usable channel')), 'fatal');
    assert.equal(classifyHttpError(503, body('Model "gemini-x" is not supported by any configured account in this group')), 'fatal');
    assert.equal(classifyHttpError(404, body('Unknown model route "google/gemini-x@0512"')), 'fatal');
    assert.equal(judgeJson({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }).kind, 'fatal');
    // ...but "every channel just failed" is a busy pool, not a missing model
    assert.equal(classifyHttpError(429, body('no available channel after excluding failed channels', { code: 'get_channel_failed' })), 'rate');
    // Gemini's per-minute limit says "exceeded your current quota" too: that one is retried
    assert.equal(classifyHttpError(429, body('You exceeded your current quota, please check your plan and billing details.', { status: 'RESOURCE_EXHAUSTED' })), 'rate');
});

test('busy proxy pool behind a 403 is retried; an empty balance is not', async () => {
    const ok = json({ choices: [{ message: { content: 'Ответ пришёл со второй попытки.' }, finish_reason: 'stop' }] });
    const busy = setup([json({ error: { message: 'All available accounts exhausted', type: 'server_error', code: null } }, 403), ok], { rateDelaySec: 0 });
    const res = await busy.f(GEN, req());
    assert.equal(busy.calls.length, 2);
    assert.equal(res.status, 200);

    const broke = setup([json({ error: { message: 'Insufficient user quota, remaining quota: $-0.1' } }, 502), ok]);
    const res2 = await broke.f(GEN, req());
    assert.equal(broke.calls.length, 1);
    assert.equal(res2.status, 502, 'Tavern shows the real error at once');
});

test('isGenerationUrl and phrases', () => {
    assert.ok(isGenerationUrl('/api/backends/chat-completions/generate'));
    assert.ok(isGenerationUrl('http://127.0.0.1:8000/api/backends/text-completions/generate'));
    assert.ok(!isGenerationUrl('/api/backends/chat-completions/status'));
    assert.ok(!isGenerationUrl('/api/openai/generate-image'));
    const p = parseCustomPhrases('empty_content\n/quota.*exceeded/i\n\n');
    assert.equal(classifyErrorText('Your quota was EXCEEDED today', p), 'custom');
    assert.equal(classifyErrorText('EMPTY_CONTENT', p), 'custom');
});

test('StreamWatcher handles events split across chunks and CRLF', () => {
    const w = new StreamWatcher();
    const full = 'data: {"choices":[{"delta":{"content":"При' + 'вет"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    const bytes = enc.encode(full);
    for (let i = 0; i < bytes.length; i += 7) w.feed(bytes.slice(i, i + 7));
    w.flush();
    assert.equal(w.contentChars, 6);
    assert.ok(w.done);
    assert.equal(w.verdict(true).kind, 'ok');
});

test('attempts: up to 30 retries, 0 means no limit', () => {
    assert.equal(attemptsFor(3), 4);
    assert.equal(attemptsFor(30), 31);
    assert.equal(attemptsFor(999), 31);
    assert.equal(attemptsFor(0), Infinity);
});

test('no limit: keeps going past 30 tries until success, with a minimum pause', async () => {
    const replies = Array.from({ length: 35 }, () => 'NETWORK');
    replies.push(json({ choices: [{ message: { content: 'Наконец-то ответ.' }, finish_reason: 'stop' }] }));
    const server = fakeServer(replies);
    const waits = [];
    const f = createRetryFetch(server.fetchFn, {
        getSettings: () => ({ ...base, retries: 0 }),
        events: { onRetry: (job, r, wait) => { waits.push(wait); assert.equal(job.maxAttempts, Infinity); } },
    });
    // Shrink only the 1 s pauses so the test runs fast; the pause values themselves are checked below.
    const realSet = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => realSet(fn, ms === UNLIMITED_MIN_DELAY_MS ? 0 : ms, ...a);
    try {
        const res = await f(GEN, req());
        assert.equal(res.status, 200);
    } finally {
        globalThis.setTimeout = realSet;
    }
    assert.equal(server.calls.length, 36);
    assert.ok(waits.every(w => w >= UNLIMITED_MIN_DELAY_MS), 'never hammers the API with zero pause');
});

test('no limit: the indicator button stops it', async () => {
    const server = fakeServer(['NETWORK']);
    let n = 0;
    const f = createRetryFetch(server.fetchFn, {
        getSettings: () => ({ ...base, retries: 0 }),
        events: { onRetry: (job) => { if (++n === 3) job.cancel(); } },
    });
    await assert.rejects(() => f(GEN, req()), /Failed to fetch/);
    assert.equal(server.calls.length, 3);
});

test('non-stream OpenAI-compatible errors: Tavern sends 200 with only the status text', async () => {
    const st = (message, quota = false) => ({ error: { message }, quota_error: quota });
    assert.equal(judgeJson(st('Internal Server Error')).kind, 'server');
    assert.equal(judgeJson(st('Bad Gateway')).kind, 'server');
    assert.equal(judgeJson(st('A Timeout Occurred')).kind, 'server');
    assert.equal(judgeJson(st('Unknown error occurred')).kind, 'server');
    assert.equal(judgeJson(st('Too Many Requests')).kind, 'rate');
    assert.equal(judgeJson(st('Too Many Requests', true)).kind, 'fatal', 'OpenAI insufficient_quota');
    assert.equal(judgeJson(st('Bad Request')).kind, 'fatal');
    assert.equal(judgeJson(st('Forbidden')).kind, 'fatal');
    assert.equal(judgeJson(st('Not Found')).kind, 'fatal');
    assert.equal(judgeJson(st('Unauthorized')).kind, 'fatal');

    const { f, calls } = setup([json(st('Internal Server Error')), json({ choices: [{ message: { content: 'Со второй попытки.' }, finish_reason: 'stop' }] })]);
    const res = await f(GEN, req());
    assert.equal(calls.length, 2);
    assert.equal((await res.json()).choices[0].message.content, 'Со второй попытки.');
});

/* ---------- found in the full review ---------- */

test('500 wrapping a provider error: the inner code decides (Gemini, Mistral)', () => {
    const gem = (code, message, status) => JSON.stringify({ error: { code, message, status } });
    assert.equal(classifyHttpError(500, gem(400, 'API key not valid. Please pass a valid API key.', 'INVALID_ARGUMENT')), 'fatal');
    assert.equal(classifyHttpError(500, gem(403, 'Permission denied', 'PERMISSION_DENIED')), 'fatal');
    assert.equal(classifyHttpError(500, gem(429, 'Resource has been exhausted', 'RESOURCE_EXHAUSTED')), 'rate');
    assert.equal(classifyHttpError(500, gem(503, 'The model is overloaded.', 'UNAVAILABLE')), 'server');
    assert.equal(classifyHttpError(500, gem(500, 'Internal error', 'INTERNAL')), 'server');
    assert.equal(classifyHttpError(500, '{"error":true}'), 'server', 'no cause: a few tries');
});

test('error with no cause: a couple of retries, even with no limit', async () => {
    const bare = () => new Response('{"error":true}', { status: 500, headers: { 'content-type': 'application/json' } });
    const { f, calls, log } = setup([bare], { retries: 0 });
    const res = await f(GEN, req());
    assert.equal(res.status, 500);
    assert.equal(calls.length, 1 + OPAQUE_MAX_RETRIES);
    assert.ok(log.some(e => e.name === 'onGiveUp'));

    const unknown = json({ error: { message: 'Unknown error occurred' } });
    const two = setup([unknown], { retries: 10 });
    await two.f(GEN, req());
    assert.equal(two.calls.length, 1 + OPAQUE_MAX_RETRIES);
});

test('text completions: Tavern error shape keeps the provider text', async () => {
    const tc = (status, response) => ({ error: true, status, response });
    assert.equal(judgeJson(tc('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5000')).kind, 'server');
    assert.equal(judgeJson(tc(403, '{"error":{"message":"All available accounts exhausted"}}')).kind, 'rate');
    assert.equal(judgeJson(tc(401, '{"error":{"message":"Invalid API key"}}')).kind, 'fatal');
    assert.equal(judgeJson(tc(503, 'Service Unavailable')).kind, 'server');
    assert.match(inspectPayload(tc(403, '{"error":{"message":"All available accounts exhausted"}}')).error, /accounts exhausted/);

    const { f, calls } = setup([json(tc('ECONNREFUSED', 'connect ECONNREFUSED')), json({ choices: [{ text: 'Backend is back, the story goes on.' }] })]);
    const res = await f('/api/backends/text-completions/generate', req());
    assert.equal(calls.length, 2);
    assert.equal((await res.json()).choices[0].text, 'Backend is back, the story goes on.');
});

test('text completions: thoughts on the choice count as thinking, not silence', () => {
    const w = new StreamWatcher();
    w.feed(sseLine({ choices: [{ index: 0, text: '', reasoning: 'Let me think about the scene...' }] }));
    assert.equal(w.hasReasoning, true);
    assert.equal(w.hasContent, false);
    const w2 = new StreamWatcher();
    w2.feed(sseLine({ choices: [{ index: 0, text: '', thinking: 'hmm' }] }));
    assert.equal(w2.hasReasoning, true);
});

test('custom phrase split into tokens is still caught', () => {
    const phrases = parseCustomPhrases('I cannot continue');
    const w = new StreamWatcher({ phrases });
    for (const t of ['I', ' cannot', ' continue', ' this story.']) w.feed(sseLine(delta(t)));
    assert.ok(w.custom, 'phrase across three tokens');
    const ok = new StreamWatcher({ phrases });
    for (const t of ['I', ' can', ' continue.']) ok.feed(sseLine(delta(t)));
    assert.equal(ok.custom, null);
});

test('slow reader (smooth streaming) is not a stall', async () => {
    const steps = [sseLine(delta('One. ')), sseLine(delta('Two. ')), sseLine(delta('Three. ')), sseLine(delta('', 'stop')), sseLine('[DONE]')];
    const { f, log } = setup([stream(steps)], { stallTimeoutSec: 0.3 });
    const res = await f(GEN, req({ stream: true }));
    const reader = res.body.getReader();
    let text = '';
    const dec = new TextDecoder();
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(value);
        await new Promise(r => setTimeout(r, 500)); // the page takes its time, the network is fine
    }
    assert.match(text, /Three/);
    assert.ok(!log.some(e => e.name === 'onCut'), 'no false cut');
    assert.ok(log.some(e => e.name === 'onStreamDone'));
});

test('a real stall is still caught while we wait on the network', async () => {
    const { f, log } = setup([stream([sseLine(delta('Начало ответа. ')), 'HANG'])], { stallTimeoutSec: 0.3 });
    const res = await f(GEN, req({ stream: true }));
    await res.text();
    assert.ok(log.some(e => e.name === 'onCut' && e.kind === 'stall'));
});

test('no "type" in the body: the request takes the kind of Tavern\'s own generation', async () => {
    // The job reaches the page through onCut: break a stream and look at it.
    const jobs = [];
    const brk = (gen) => createRetryFetch(fakeServer([stream([sseLine(delta('Half a reply')), 'ERROR'])]).fetchFn, {
        getSettings: () => base, events: { onCut: (job) => jobs.push(job) }, currentGeneration: () => gen,
    });
    const body = { method: 'POST', body: JSON.stringify({ stream: true, prompt: 'x' }) };
    for (const gen of [null, 'impersonate', 'normal', undefined]) {
        const res = await brk(gen)('/api/backends/text-completions/generate', body);
        await res.text();
    }
    assert.deepEqual(jobs.map(j => [j.type, j.quiet]), [['normal', true], ['impersonate', false], ['normal', false], ['normal', false]]);
});

/* ---------- faster retries ---------- */

test('computeDelay: empty and censored replies go right away, growth is capped', () => {
    const s = { delaySec: 3, rateDelaySec: 10, backoff: true };
    for (const kind of ['empty', 'censor', 'short']) {
        assert.deepEqual([1, 2, 3, 4, 30].map(n => computeDelay(kind, n, s)), [0, 0, 0, 1000, 1000], kind);
    }
    assert.deepEqual([1, 2, 3, 4, 5, 6, 30].map(n => computeDelay('server', n, s)), [3000, 4500, 6750, 10125, 15000, 15000, 15000]);
    assert.deepEqual([1, 2, 5, 6, 30].map(n => computeDelay('rate', n, s)), [10000, 15000, 50625, 60000, 60000]);
    // A longer pause set by the user is never cut down.
    assert.equal(computeDelay('server', 4, { ...s, delaySec: 40 }), 40000);
    assert.equal(computeDelay('rate', 4, { ...s, rateDelaySec: 90 }), 90000);
    assert.equal(computeDelay('server', 9, { ...s, backoff: false }), 3000);
    assert.equal(computeDelay('server', 3, { ...s, delaySec: 0 }), 0);
});

test('computeDelay: the pause the server asks for is used as is', () => {
    const s = { delaySec: 3, rateDelaySec: 10, backoff: true };
    assert.deepEqual([1, 2, 6].map(n => computeDelay('rate', n, s, 30000)), [30000, 30000, 30000], 'never grows');
    assert.equal(computeDelay('rate', 1, s, 4000), 4000, 'shorter than our own pause');
    assert.equal(computeDelay('rate', 1, s, 0), 1000, 'but at least a second');
});

test('retryAfterFromText: pauses written inside the error', () => {
    const gemini = JSON.stringify({ error: { code: 429, message: 'Quota exceeded. Please retry in 34.07s.', details: [{ retryDelay: '34s' }] } });
    assert.equal(retryAfterFromText(gemini), 34070);
    assert.equal(retryAfterFromText('{"retryDelay": "12s"}'), 12000);
    assert.equal(retryAfterFromText(JSON.stringify(JSON.stringify({ retryDelay: '12s' }))), 12000, 'escaped JSON inside JSON');
    assert.equal(retryAfterFromText('Rate limit reached. Please try again in 1m20s.'), 80000);
    assert.equal(retryAfterFromText('Please try again in 350ms.'), 350);
    assert.equal(retryAfterFromText('Retry after 5 seconds'), 5000);
    assert.equal(retryAfterFromText('try again in 2 minutes'), 120000);
    assert.equal(retryAfterFromText('Please try again later.'), null);
    assert.equal(retryAfterFromText('try again in 5 models'), null);
    assert.equal(retryAfterFromText(''), null);
    assert.equal(retryAfterFromText(undefined), null);
    const t0 = Date.now();
    retryAfterFromText('try in ' + '1 '.repeat(50000) + '9'.repeat(50000));
    assert.ok(Date.now() - t0 < 500, 'no runaway on junk');
});

test('the pause from the error body reaches the wait', async () => {
    const waits = [];
    const run = async (reply, r) => {
        const server = fakeServer([reply]);
        const f = createRetryFetch(server.fetchFn, { getSettings: () => ({ ...base, rateDelaySec: 10 }), events: { onRetry: (job, res, wait) => { waits.push(wait); job.cancel(); } } });
        await f(GEN, r);
    };
    await run(json({ error: { message: 'Too many requests. Please try again in 42s.' } }, 429), req());
    await run(stream([sseLine({ error: { message: 'rate limit, retry in 7s', code: 429 } })]), req({ stream: true }));
    await run(json({ error: { message: 'slow down' } }, 429, { 'retry-after': '20' }), req());
    assert.deepEqual(waits, [42000, 7000, 20000]);
});

test('"Now": skips the rest of the pause, a late click does nothing', async () => {
    const server = fakeServer([json({}, 503), json({}, 503), json({ choices: [{ message: { content: 'Готово, вот ответ.' }, finish_reason: 'stop' }] })]);
    let job;
    const f = createRetryFetch(server.fetchFn, {
        getSettings: () => ({ ...base, delaySec: 20 }),
        events: { onRetry: (j) => { job = j; setTimeout(() => { j.retryNow(); j.retryNow(); }, 30); } },
    });
    const t0 = Date.now();
    const res = await f(GEN, req());
    assert.equal(res.status, 200);
    assert.equal(server.calls.length, 3);
    assert.ok(Date.now() - t0 < 1500);
    job.retryNow();
    assert.equal(server.calls.length, 3);
});

test('stop after "Now" still stops the request in flight', async () => {
    const server = fakeServer([json({}, 503), 'NEVER']);
    const f = createRetryFetch(server.fetchFn, {
        getSettings: () => ({ ...base, delaySec: 20 }),
        events: { onRetry: (j) => { setTimeout(() => j.retryNow(), 20); setTimeout(() => j.cancel(), 80); } },
    });
    await assert.rejects(f(GEN, req()));
    assert.equal(server.calls.length, 2);
});

test('no limit: empty replies still keep a second between tries', async () => {
    const server = fakeServer([json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] })]);
    let wait;
    const f = createRetryFetch(server.fetchFn, { getSettings: () => ({ ...base, retries: 0 }), events: { onRetry: (j, r, w) => { wait = w; j.cancel(); } } });
    await f(GEN, req());
    assert.equal(wait, UNLIMITED_MIN_DELAY_MS);
});

test('empty stream whose connection stays open after [DONE]: retried at once', async () => {
    const { f, calls, log } = setup([
        stream([sseLine(delta('', 'stop')), sseLine('[DONE]'), 'HANG']),
        stream([sseLine(delta('Ответ.', 'stop')), sseLine('[DONE]')]),
    ], { stallTimeoutSec: 5 });
    const t0 = Date.now();
    const text = await readAll(await f(GEN, req({ stream: true })));
    assert.ok(text.includes('Ответ.'));
    assert.equal(calls.length, 2);
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(log.some(e => e.name === 'onRetry' && e.kind === 'empty'));
});

test('a complete reply whose connection stays open is not a stall', async () => {
    for (const steps of [
        [sseLine(delta('Целый ответ.')), sseLine(delta('', 'stop')), sseLine('[DONE]'), 'HANG'],
        [sseLine(delta('Целый ответ.', 'stop')) + sseLine('[DONE]'), 'HANG'],
        [sseLine({ type: 'content_block_delta', delta: { text: 'Целый ответ.' } }), sseLine({ type: 'message_stop' }), 'HANG'],
        [sseLine(delta('Целый ответ.', 'stop')), sseLine('[DONE]'), 'ERROR'],
    ]) {
        const { f, log } = setup([stream(steps)], { stallTimeoutSec: 0.3 });
        const text = await readAll(await f(GEN, req({ stream: true })));
        assert.ok(text.includes('Целый ответ.'));
        assert.ok(!log.some(e => e.name === 'onCut'), JSON.stringify(steps).slice(0, 80));
        assert.equal(log.filter(e => e.name === 'onStreamDone').length, 1);
    }
});

/* ---------- explanations ---------- */

const errBody = (message, extra = {}) => JSON.stringify({ error: { message, ...extra } });
/** Classify like the wrapper does, then explain. */
const why = (status, raw, extra = {}) => explainFailure({ kind: classifyHttpError(status, raw), status, raw, stream: true, ...extra });

test('real errors are explained by their cause', () => {
    const cases = [
        ['key', 401, errBody('Invalid token (request id: 123)')],
        ['key', 400, errBody('Incorrect API key provided: sk-abc.', { code: 'invalid_api_key' })],
        ['key', 400, errBody('API key not valid. Please pass a valid API key.', { code: 400, status: 'INVALID_ARGUMENT' })],
        ['key', 400, JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })],
        ['key', 400, errBody('No auth credentials found', { code: 401 })],
        ['balance', 403, errBody('用户额度不足, 剩余额度: ¥-0.07', { code: 'insufficient_user_quota' })],
        ['balance', 502, errBody('Insufficient user quota, remaining quota: $-0.10')],
        ['balance', 402, errBody("This request's maximum cost exceeds your available credits. Add credits, or lower max_tokens.")],
        ['balance', 400, errBody('Your credit balance is too low to access the Anthropic API.', { type: 'invalid_request_error' })],
        ['balance', 403, errBody('Not enough quota to pre-consume for this request: ¥0.004 remaining')],
        ['ban', 400, errBody('Request is blocked due to the account restrictions for Prohibited Use Policy (PUP) violations.')],
        ['ban', 403, errBody("Permission denied: Consumer 'api_key:x' has been suspended.", { code: 403 })],
        ['ban', 403, errBody('This organization has been disabled.')],
        ['region', 400, errBody('User location is not supported for the API use.', { code: 400, status: 'FAILED_PRECONDITION' })],
        ['region', 403, errBody('Country, region, or territory not supported', { code: 'unsupported_country_region_territory' })],
        ['model', 503, errBody('当前分组暂无支持模型 gemini-x 的线路')],
        ['model', 503, errBody('No available channel for model gemini-x under group default (distributor)', { code: 'model_not_found' })],
        ['model', 404, errBody('The model `gpt-x` does not exist or you do not have access to it.')],
        ['model', 404, errBody('No endpoints found for google/gemini-x.', { code: 404 })],
        ['context', 400, errBody("This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.")],
        ['context', 400, errBody('input length and `max_tokens` exceed context limit: 190000 + 20000 > 200000')],
        ['context', 500, errBody('Request contains an invalid argument: input token count exceeds the maximum number of tokens allowed 131072')],
        ['param', 400, errBody('temperature: Input should be less than or equal to 1, got 1.1')],
        ['param', 400, errBody("Unsupported parameter: 'top_p' is not supported with this model.", { param: 'top_p' })],
        ['param', 400, errBody('max_tokens is too large: 100000. This model supports at most 8192 completion tokens.')],
        ['param', 400, errBody('Invalid value.', { param: 'stop' })],
        ['prefill', 400, errBody('This model does not support assistant message prefill. The conversation must end with a user message.')],
        ['forbidden', 403, errBody('Management key does not have permission for this request')],
        ['project', 403, errBody('Generative Language API has not been used in project 1 before or it is disabled.')],
        ['project', 403, errBody('Permission denied on resource project demo.', { status: 'PERMISSION_DENIED' })],
        ['project', 500, errBody("Proxy error: Failed to discover project ID: Could not find 'cloudaicompanionProject'")],
        ['verify', 403, errBody('Verify your account to continue.', { status: 'PERMISSION_DENIED' })],
        ['verify', 502, errBody('Verify your account to continue.')],
        ['ban', 403, errBody('This service has been disabled in this account for violation of Terms of Service.')],
        ['ban', 403, errBody('用户已被封禁')],
        ['ban', 403, errBody('Your account has been flagged for suspicious activity.')],
        ['balance', 403, errBody('Insufficient account balance', { code: 'bad_response_status_code' })],
        ['region', 403, errBody('Your account is not eligible, because it is not currently available in your location.')],
        ['region', 403, errBody('Access requires an eligible paid billing account in a supported region.')],
        ['model', 400, errBody('unknown provider for model demo-1')],
        ['model', 400, errBody('The supported API model names are demo-1 or demo-2, but you passed demo-3.')],
        ['model', 404, errBody('This model models/demo-1 is no longer available to new users.')],
        ['context', 400, errBody('The sum of prompt length (8425), query length (0) should not exceed max_num_tokens (8192)')],
        ['prefill', 400, errBody('Requests ending with a model turn are not supported.')],
        ['prefill', 502, errBody('contents[26]: requests ending with a model turn are not supported by Gemini')],
        ['prefill', 400, errBody('last message must be user')],
        ['thoughts', 400, errBody('The reasoning_content in the thinking mode must be passed back to the API.')],
        ['thinking', 400, errBody('Thinking level MINIMAL is not supported for this model.')],
        ['thinking', 400, errBody('thinking_budget and thinking_level are not supported together.')],
        ['thinking', 400, errBody('Invalid value for reasoning_effort')],
        ['penalty', 400, errBody('Penalty is not enabled for this model')],
        ['both', 400, errBody('temperature and top_p cannot both be specified for this model. Please use only one.')],
        ['streamon', 502, errBody('Upstream request failed: Only streaming requests are supported. Set stream to true.')],
        ['noclient', 400, errBody('role-play frontend requests (SillyTavern and similar presets) are not supported on this channel')],
        ['symbols', 400, errBody('contents[0].parts[0].text exceeds size or contains forbidden control characters')],
        ['blank', 400, errBody('messages: text content blocks must contain non-whitespace text')],
        ['blank', 400, errBody('messages: final assistant content cannot end with trailing whitespace')],
        ['blank', 400, errBody('all messages must have non-empty content')],
        ['privacy', 404, errBody('No endpoints found matching your data policy (Free model publication).')],
        ['feature', 400, errBody('Model does not support one or more capabilities in your request (images, PDF, tools).')],
        ['feature', 404, errBody('No endpoints found that support tool use.')],
        ['group', 403, errBody('API Key 所属专属分组不再允许当前用户使用', { code: 'bad_response_status_code' })],
        ['csrf', 403, '<pre>ForbiddenError: Invalid CSRF token. Please refresh the page and try again.</pre>'],
        ['key', 502, errBody('Invalid character in header content ["Authorization"]', { code: 'ERR_INVALID_CHAR' })],
        ['upstream', 502, errBody('Upstream access forbidden, please contact administrator')],
        ['upstream', 403, errBody('User account is not active')],
        ['server', 403, errBody('insufficient quota check: failed to connect to user=demo database=demo: too many clients already')],
        ['link', 502, errBody('request to https://api.invalid failed, reason: read ECONNRESET')],
        ['link', 500, errBody('HTTPSConnectionPool: Max retries exceeded with url: /v1')],
        ['terms', 403, errBody('The request is prohibited due to a violation of provider Terms Of Service.')],
        ['nofree', 429, errBody('Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: demo-pro')],
        ['reset', 429, errBody('Individual quota reached. Resets in 41h48m27s.')],
        ['rate', 429, errBody('Quota exceeded for metric: generate_content_free_tier_requests, limit: 10. Please retry in 34s.')],
        ['notfound', 404, '<html>404 page not found</html>'],
        ['refused', 400, errBody('Invalid request parameter', { type: 'invalid_request_error' })],
        ['pool', 403, errBody('All available accounts exhausted')],
        ['pool', 429, errBody('All available accounts are currently rate-limited. Please retry later.')],
        ['rate', 429, errBody('Upstream rate limit exceeded, please retry later')],
        ['server', 503, errBody('The model is overloaded. Please try again later.')],
        ['offline', 502, errBody('Connection refused: request to http://127.0.0.1:5000/v1 failed, reason: connect ECONNREFUSED')],
        ['censor', 400, errBody('Response was blocked due to PROHIBITED_CONTENT')],
    ];
    for (const [id, status, raw] of cases) assert.equal(why(status, raw).id, id, `${status} ${raw}`);
    assert.deepEqual(why(400, errBody('temperature: Input should be less than 1')).args, ['temperature']);
});

test('what cannot be fixed by a repeat is not repeated, whatever the status; what can, is', () => {
    const kind = (status, message, extra) => classifyHttpError(status, errBody(message, extra));
    assert.equal(kind(502, 'Requests ending with a model turn are not supported.'), 'fatal');
    assert.equal(kind(502, 'Only streaming requests are supported.'), 'fatal');
    assert.equal(kind(403, 'Insufficient account balance', { code: 'bad_response_status_code' }), 'fatal');
    assert.equal(kind(403, 'User account is not active'), 'server');
    assert.equal(kind(403, 'failed to connect to user=demo database=demo: too many clients already'), 'server');
    assert.equal(kind(502, 'empty response from upstream'), 'empty');
});

test('an error page is not read as its markup', () => {
    const page = (title) => `<!DOCTYPE html><html><head><meta name="csrf-token" content="x"><title>${title}</title></head><body>${title}</body></html>`;
    assert.equal(classifyHttpError(502, page('502 Bad Gateway')), 'server');
    assert.equal(why(403, page('Just a moment...')).id, 'forbidden');
    assert.equal(why(404, page('404 Not Found')).id, 'notfound');
    assert.equal(why(403, page('ForbiddenError: Invalid CSRF token. Please refresh the page and try again.')).id, 'csrf');
    // The address of a site instead of its API: a page arrives where a reply should be
    assert.equal(explainFailure({ kind: 'empty', status: 200, raw: page('Welcome') }).id, 'notfound');
    assert.equal(explainFailure({ kind: 'empty', status: 200, raw: '{"choices":[]}' }).id, 'empty');
});

test('a penalty that is off at 1 is not sent to 0', () => {
    assert.equal(why(400, errBody('repetition_penalty must be at least 1')).id, 'param');
    assert.equal(why(400, errBody('frequency_penalty is not supported')).id, 'penalty');
});

test('a limit that comes back late', () => {
    // The time may sit next to the message, not in it
    assert.equal(longReset('"retryDelay": "34478s"'), 34_478_000);
    const aside = JSON.stringify({ error: { message: 'Quota exceeded.', details: [{ retryDelay: '34478s' }] } });
    assert.equal(explainFailure({ kind: 'fatal', status: 429, raw: aside }).id, 'reset');
    assert.equal(longReset('Your quota will reset after 9h4m38s.'), ((9 * 60 + 4) * 60 + 38) * 1000);
    assert.equal(longReset('Resets in 2 days'), 172_800_000);
    assert.equal(longReset('Please retry in 34.07s'), 0);
    assert.equal(longReset('Please try again in 350ms'), 0);
    assert.equal(longReset('Please try again in 5 months'), 0);
    assert.equal(longReset(null), 0);
    assert.equal(isLongLimit('free_tier_requests, limit: 0, model: demo'), true);
    assert.equal(isLongLimit('free_tier_requests, limit: 0.5'), false);
});

test('an unclear error is never given a made-up cause', () => {
    assert.equal(explainFailure({ kind: 'server', status: 500, raw: '{"error":true}' }).id, 'unknown');
    assert.equal(explainFailure({ kind: 'fatal', status: 400, raw: '' }).id, 'unknown');
    assert.equal(explainFailure({ kind: 'fatal', raw: 'null' }).id, 'unknown');
    assert.equal(why(400, '{"error":{}}').id, 'unknown');
    assert.equal(why(400, '{"error": null}').id, 'unknown');
    assert.equal(explainFailure({}).id, 'unknown');
    assert.equal(explainFailure(undefined).id, 'unknown');
    // Banned words are about the text, not about the account
    assert.notEqual(why(400, errBody('The user prompt contains banned words')).id, 'ban');
    // A long answer that echoes the request names every setting
    assert.equal(why(400, errBody('Bad things happened. ' + 'x '.repeat(400) + ' temperature')).id, 'refused');
});

test('without streaming SillyTavern passes on only the status words: said openly', () => {
    const short = (message) => explainFailure({ ...judgeJson({ error: { message } }), status: 200, raw: errBody(message), stream: false });
    assert.deepEqual([short('Unauthorized').id, short('Unauthorized').partial], ['key', true]);
    assert.deepEqual([short('Payment Required').id, short('Forbidden').id, short('Not Found').id], ['balance', 'forbidden', 'notfound']);
    assert.deepEqual([short('Bad Request').id, short('Bad Request').partial], ['refused', true]);
    assert.equal(explainFailure({ kind: 'fatal', status: 400, statusText: 'Unauthorized', raw: '', stream: true }).id, 'key');
    assert.equal(explainFailure({ kind: 'fatal', status: 200, raw: JSON.stringify({ error: { message: 'Too Many Requests' }, quota_error: true }) }).id, 'balance');
});

test('"Details" shows the untouched error', () => {
    const raw = errBody('temperature: bad', { type: 'invalid_request_error' });
    const report = rawReport({ status: 400, statusText: 'Bad Request', raw });
    assert.ok(report.startsWith('HTTP 400 Bad Request'));
    assert.deepEqual(JSON.parse(report.slice(report.indexOf('{'))), JSON.parse(raw));
    assert.equal(rawReport({ status: 502, raw: '<html>Bad gateway</html>' }), 'HTTP 502' + String.fromCharCode(10) + '<html>Bad gateway</html>');
    assert.equal(rawReport({ detail: 'Failed to fetch' }), 'Failed to fetch');
    assert.ok(rawReport({ raw: 'x'.repeat(50_000) }).length < 5000);
});

test('every explanation has a title and an advice in both languages', () => {
    const ids = (lang) => Object.keys(_strings[lang]).filter(k => k.startsWith('x_')).sort();
    assert.deepEqual(ids('ru'), ids('en'));
    for (const lang of ['ru', 'en']) {
        for (const id of ids(lang)) assert.ok(_strings[lang][id.replace(/_tip$/, '')] && _strings[lang][id.replace(/(_tip)?$/, '_tip')], `${lang} ${id}`);
    }
    assert.deepEqual(Object.keys(_strings.ru).sort(), Object.keys(_strings.en).sort());
});

const DAILY = { error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details. Please retry in 34s.', status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } };

test('the limit for today: no waste of tries on your own key, but a proxy may have another one', async () => {
    const ok = json({ choices: [{ message: { content: 'Ответ пришёл с другого ключа.' }, finish_reason: 'stop' }] });
    const send = (extra) => ({ method: 'POST', body: JSON.stringify({ type: 'normal', stream: false, messages: [], ...extra }) });

    const own = setup([json(DAILY, 429), ok]);
    assert.equal((await own.f(GEN, send({ chat_completion_source: 'makersuite' }))).status, 429);
    assert.equal(own.calls.length, 1);
    assert.equal(own.log.at(-1).name, 'onPass');
    assert.equal(own.log.at(-1).why, 'daily');

    for (const proxied of [{ chat_completion_source: 'custom' }, { chat_completion_source: 'makersuite', reverse_proxy: 'http://proxy.invalid' }, {}]) {
        const p = setup([json({ error: { ...DAILY.error, message: 'quota' } }, 429), ok]);
        assert.equal((await p.f(GEN, send(proxied))).status, 200);
        assert.equal(p.calls.length, 2, JSON.stringify(proxied));
    }
    assert.equal(isDailyLimit(errBody('Rate limit exceeded: free-models-per-day. Add 10 credits')), true);
    assert.equal(isDailyLimit(errBody('Limit: 10 requests per minute, 500 per day')), false, 'not clear which one');
    assert.equal(isDailyLimit(errBody('Rate limit reached on requests per min (RPM): Limit 3')), false);
});

test('the failure carries its raw text from every path', async () => {
    const seen = async (replies, settings = {}, body = req()) => { const s = setup(replies, { retries: 1, ...settings }); await s.f(GEN, body).then(r => r.text()).catch(() => null); await new Promise(r => setTimeout(r, 20)); return s.log.findLast(x => x.why); };
    const streamReq = { method: 'POST', body: JSON.stringify({ type: 'normal', stream: true, messages: [] }) };

    const http = await seen([json({ error: { message: 'temperature: too big' } }, 400)]);
    assert.deepEqual([http.why, JSON.parse(http.raw).error.message], ['param', 'temperature: too big']);

    const inStream = await seen([stream([sseLine({ error: { message: 'Invalid API key' } })])], {}, streamReq);
    assert.deepEqual([inStream.why, JSON.parse(inStream.raw).error.message], ['key', 'Invalid API key']);

    const blocked = await seen([stream([sseLine({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }), sseLine({ usageMetadata: {} })])], {}, streamReq);
    assert.equal(blocked.why, 'censor');
    assert.match(blocked.raw, /PROHIBITED_CONTENT/);

    // A broken-off reply: the story itself never gets into "Details"
    const cut = await seen([stream([sseLine(delta('Секретный кусок истории'))])], {}, streamReq);
    assert.deepEqual([cut.name, cut.why, cut.raw], ['onCut', 'cut', '']);

    assert.equal((await seen(['NETWORK'])).why, 'network');
    assert.equal((await seen([stream(['ERROR'])], {}, streamReq)).why, 'broken', 'the server had answered: SillyTavern is alive');
});
