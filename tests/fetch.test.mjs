// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRetryFetch } from '../src/retry-fetch.js';
import { computeDelay, judgeJson, classifyHttpError, StreamWatcher, isGenerationUrl, parseRetryAfter, parseCustomPhrases, classifyErrorText } from '../src/core.js';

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

function setup(replies, settings = {}) {
    const server = fakeServer(replies);
    const log = [];
    const s = { ...base, ...settings };
    const events = {};
    for (const name of ['onAttempt', 'onRetry', 'onRecovered', 'onGiveUp', 'onCut', 'onPass', 'onStreamDone', 'onAbort']) {
        events[name] = (job, info) => log.push({ name, kind: info?.kind, attempt: job.attempt });
    }
    const f = createRetryFetch(server.fetchFn, { getSettings: () => s, events });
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
