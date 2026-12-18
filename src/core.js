// Retry Plus: pure logic (no DOM). Works in the browser and in Node tests.
// Decides whether a generation reply is a failure worth retrying.

/** Generation endpoints of SillyTavern. Images, voices and other calls are left alone. */
export const GENERATION_PATHS = [
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/backends/koboldhorde/generate',
    '/api/horde/generate-text',
    '/api/novelai/generate',
];

export function isGenerationUrl(url) {
    try {
        const path = new URL(String(url), 'http://local.invalid').pathname.replace(/\/+$/, '');
        return GENERATION_PATHS.some(p => path === p || path.endsWith(p));
    } catch {
        return false;
    }
}

export function isChatCompletionUrl(url) {
    return /\/api\/backends\/chat-completions\/generate\/?(?:[?#]|$)/.test(String(url));
}

/** Kinds of failure. Each maps to a switch in the settings. */
export const KIND_GROUP = {
    network: 'retryNetwork',
    server: 'retryNetwork',
    rate: 'retryNetwork',
    censor: 'retryCensor',
    empty: 'retryEmpty',
    timeout: 'retryStall',
    stall: 'retryStall',
    short: 'checkShort',
    custom: null, // user's own phrases: always retried
    fatal: false, // wrong key, bad request: retrying will not help
};

export function shouldRetryKind(kind, settings) {
    const group = KIND_GROUP[kind];
    if (group === false || group === undefined) return false;
    if (group === null) return true;
    return Boolean(settings[group]);
}

// The cause is named so clearly that it decides everything: the same request will fail again, whatever
// status a proxy wrapped it in. The names are ids of explanations (explain.js, i18n.js).
const SURE_CAUSES = [
    ['csrf', /invalid csrf token/i], // not just "csrf": many error pages carry such a <meta> tag
    ['key', /ERR_INVALID_CHAR|invalid character in header|ISO-8859-1 code point|Cannot convert argument to a ByteString/i],
    ['prefill', /does not support (?:assistant )?(?:message )?prefill|(?:ending|ends|end) with (?:a |an )?(?:model|assistant)\b|must end with (?:a |an )?user|(?:last|final) (?:message|turn|content)\b.{0,30}(?:must|should|has to)\b.{0,40}\buser\b/i],
    ['thoughts', /reasoning_content\b.{0,80}passed back|thought_?signature/i],
    ['thinking', /thinking[\s_]level\b.{0,60}not supported|thinking_budget and thinking_level|always engages in thinking|reasoning is mandatory|only works in thinking mode|不支持关闭思考/i],
    ['streamon', /only (?:streaming requests|supports? stream)|stream must be (?:set to )?true|set stream(?: parameter)? to true|streaming is (?:required|strongly recommended)/i],
    ['noclient', /role-?play frontend|only available for coding agents/i],
    ['symbols', /forbidden control characters/i],
    ['blank', /must contain non-?whitespace|(?:trailing|ending) (?:with )?whitespace|(?:contents?|messages?) (?:is|are) (?:required|not specified)|(?:content|text|messages?|parts?)\b.{0,30}(?:must not|cannot|can't|should not) be empty|must (?:be|have) non-?empty/i],
    ['privacy', /matching your (?:data policy|guardrail)|guardrail restrictions and data policy/i],
    ['feature', /does not support (?:one or more|images?\b|vision|tools?\b|function|response_format)|role '?\w+'? is not supported|"name" is not supported|system messages are only supported at|no endpoints found that support|function call turn comes/i],
    ['group', /无权访问.{0,20}分组|所属专属分组/],
];

/** @returns {string|null} id of the explanation */
export function sureCause(text) {
    const s = String(text || '');
    return SURE_CAUSES.find(([, re]) => re.test(s))?.[0] ?? null;
}

// A proxy whose own database fell over: the text may mention quota or access, but the user has nothing to do with it.
const PROXY_DB_RE = /too many clients already|database error|failed to connect to .{0,80}\bdatabase=/i;

// Retrying cannot help: no money left, a banned account, a prompt over the context limit.
// Checked first, because some of these come with "retryable" statuses (502, 429) from proxy pools,
// and a ban message also says "Prohibited Use Policy".
const FATAL_RE = /insufficient[\s_-]?(?:(?:user|account)[\s_-]?)?(?:quota|balance|credits?|funds)|余额不足|额度不足|not enough (?:quota|balance|credits?)|quota to pre-consume|exceeds your available credits|payment required|upstream_balance|account restrictions|\(PUP\)|account (?:has been |was |is )?(?:suspended|banned|disabled|deactivated|flagged)|disabled in this account|TOS_VIOLATION|封禁|not available to this account|input token count exceeds|maximum context length|context[\s_-]?length[\s_-]?exceeded|prompt is too long|model[\s_-]?not[\s_-]?found|no available channel for model|no usable channel|暂无支持模型|下没有模型|not available in group|not supported by any configured account|unknown model|requested entity was not found|resource not found|unknown provider for model|no longer available to new users|not available for this group|model \S+ (?:does not exist|is not supported)/i;

// Overloaded proxy pools and gateways. Worth another try whatever HTTP status they came with:
// pools answer "All available accounts exhausted" with 403 or 400 as often as with 502.
const RATE_RE = /all available accounts|no available accounts?|rate[\s_-]?limit|too many requests|concurrency limit|exhausted|retry later/i;
const BUSY_RE = /no available channel|upstream (?:service|request|access)|temporarily unavailable|currently unavailable|model is unavailable|high demand|overload|负载|暂无|bad_response_status_code|gateway time-?out|bad gateway|service unavailable|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|try again later|user account is not active|upstream account error|no healthy provider|cannot be represented by this/i;

// Censorship / safety blocks. Matched against error texts only, never against the story itself.
const CENSOR_CI = /prohibited|prompt (?:was )?blocked|response (?:was )?blocked|blocked (?:due to|by|for)|blocked request|block_?reason|content[\s_-]?filter|content[\s_-]?policy|content[\s_-]?management|content safety|sensitive words|inappropriate content|content exists risk|recitation|blocklist|moderation|flagged|safety (?:reasons?|filters?|system|block)|harm_category|image_safety|refus(?:ed|al) to/i;
const CENSOR_CS = /\b(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY)\b/;
// Empty answers and "no candidates".
const EMPTY_RE = /no candidates?\b|candidate text empty|empty[\s_-]?(?:content|response|reply|output|text|message|completion|candidate|choices?)|returned (?:no|an empty|empty) (?:content|text|response|reply|output)|response (?:was|is) empty|no (?:content|text|output) (?:was )?(?:generated|returned|received)|model returned nothing/i;

const NORMAL_FINISH = new Set([
    'stop', 'length', 'tool_calls', 'function_call', 'end_turn', 'max_tokens', 'stop_sequence',
    'eos', 'eos_token', 'complete', 'completed', 'finish', 'finished', 'tool_use', 'pause_turn',
    'model_length', 'max_output_tokens', 'stopped', 'abort', 'aborted', 'cancelled',
]);
const CENSOR_FINISH = new Set([
    'content_filter', 'safety', 'prohibited_content', 'blocklist', 'spii', 'recitation',
    'image_safety', 'refusal', 'other', 'language', 'content_filtered', 'filtered',
    'blocked', 'malformed_response',
]);

/** @returns {'normal'|'censor'|'unknown'|null} */
export function classifyFinish(reason) {
    if (reason === null || reason === undefined || reason === '') return null;
    const r = String(reason).toLowerCase();
    if (NORMAL_FINISH.has(r)) return 'normal';
    if (CENSOR_FINISH.has(r)) return 'censor';
    return 'unknown';
}

/** Parse the user's own phrases: one per line, /regex/flags allowed. */
export function parseCustomPhrases(text) {
    return String(text || '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => {
            const m = /^\/(.+)\/([a-z]*)$/.exec(s);
            if (m) {
                try { return new RegExp(m[1], m[2].replace(/[gy]/g, '')); } catch { /* fall through to plain text */ }
            }
            return s.toLowerCase();
        });
}

export function matchesCustom(text, phrases) {
    if (!text || !phrases?.length) return false;
    const lower = String(text).toLowerCase();
    return phrases.some(p => (p instanceof RegExp ? p.test(text) : lower.includes(p)));
}

/** Classify an error message. @returns {'custom'|'fatal'|'censor'|'empty'|'rate'|'server'|null} */
export function classifyErrorText(text, phrases = []) {
    if (!text) return null;
    const s = String(text);
    if (matchesCustom(s, phrases)) return 'custom';
    if (PROXY_DB_RE.test(s)) return 'server';
    if (sureCause(s) || FATAL_RE.test(s)) return 'fatal';
    if (CENSOR_CI.test(s) || CENSOR_CS.test(s)) return 'censor';
    if (EMPTY_RE.test(s)) return 'empty';
    if (RATE_RE.test(s)) return 'rate';
    if (BUSY_RE.test(s)) return 'server';
    return null;
}

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529, 598, 599]);

/** Classify a non-2xx HTTP answer. */
export function classifyHttpError(status, bodyText, phrases = []) {
    const info = payloadOf(bodyText);
    const byText = classifyErrorText(info?.error || bodyText, phrases);
    if (byText === 'server' && status === 429) return 'rate';
    if (byText) return byText;
    if (status === 429) return 'rate';
    // SillyTavern re-sends many upstream errors as 500 with the provider's own body
    // (Gemini, Mistral, NovelAI...): the code inside says what really happened.
    const inner = info?.errorCode;
    if (status === 500 && inner && inner !== 500) {
        if (inner === 429) return 'rate';
        return RETRY_STATUS.has(inner) ? 'server' : 'fatal';
    }
    if (RETRY_STATUS.has(status)) return 'server';
    return 'fatal';
}

function payloadOf(bodyText) {
    if (!bodyText) return null;
    try { return inspectPayload(JSON.parse(bodyText)); } catch { return null; }
}

/**
 * An error that says nothing about its cause: SillyTavern's bare {error: true} (Claude non-stream)
 * or "Unknown error occurred". It may be an overload worth a retry or a wrong key that never heals,
 * so it is retried only a couple of times, even with no limit set.
 */
export function isOpaqueError(bodyText) {
    const info = payloadOf(bodyText);
    if (!info?.error || info.errorCode) return false;
    return info.error === 'error' || statusFromReason(info.error) === 'unknown';
}

/**
 * "Limit for today is used up": waiting a minute will not help. Takes the whole error body, because
 * Gemini names the day only in its details ("quotaId": "GenerateRequestsPerDay...").
 * A text that also speaks of minutes is not clear enough, so it stays an ordinary limit.
 */
export function isDailyLimit(bodyText) {
    const s = String(bodyText || '');
    if (/PerDay/.test(s)) return true;
    return /\bper[\s_-]day\b|\(RPD\)|\(TPD\)|\bdaily (?:\w+ ){0,2}(?:limit|quota|allowance)/i.test(s)
        && !/\bper[\s_-]min(?:ute)?\b|PerMinute|\(RPM\)|\(TPM\)/i.test(s);
}

/** Gemini's way to say "this model is not free at all": not a limit that comes back tomorrow. */
export function isNoFreeTier(bodyText) {
    return /free_?tier/i.test(String(bodyText || '')) && /\blimit: 0(?![\d.])/.test(String(bodyText || ''));
}

const LONG_RESET_MS = 10 * 60_000;

/** "Your quota will reset after 9h4m38s": a wait too long for retries. @returns {number} ms, 0 when there is none */
export function longReset(bodyText) {
    const m = /(?:retryDelay\\?"\s*:\s*\\?"|(?:resets? (?:after|in)|(?:re)?try(?: again)? (?:after|in)) )((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*)+)/i.exec(String(bodyText || ''));
    if (!m) return 0;
    const UNIT = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
    let ms = 0;
    for (const [, num, unit] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(num) * UNIT[unit.toLowerCase()];
    return ms >= LONG_RESET_MS ? ms : 0;
}

/** The limit will not come back soon: on the user's own key every further try is wasted. */
export function isLongLimit(bodyText) {
    return isDailyLimit(bodyText) || isNoFreeTier(bodyText) || longReset(bodyText) > 0;
}

function partsText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(p => (typeof p === 'string' ? p : (p?.type === 'thinking' || p?.thought ? '' : (p?.text ?? '')))).join('');
    }
    return '';
}

function errorToString(err) {
    if (!err) return '';
    if (typeof err === 'string') return err;
    if (err === true) return 'error';
    if (typeof err === 'object') {
        const parts = [err.message, err.status, err.type, err.code, err.metadata?.raw]
            .filter(v => v !== undefined && v !== null && v !== '')
            .map(v => (typeof v === 'string' ? v : JSON.stringify(v)));
        return parts.join(' ') || JSON.stringify(err);
    }
    return String(err);
}

export function errorMessageFromBody(bodyText) {
    if (!bodyText) return '';
    try {
        const data = JSON.parse(bodyText);
        const info = inspectPayload(data);
        return info.error || '';
    } catch {
        return '';
    }
}

/**
 * Pull the useful facts out of one JSON payload: a whole non-stream reply or one stream event.
 * Knows OpenAI-style chat and text completions, Gemini, Claude, Cohere, the Responses API,
 * KoboldCpp, llama.cpp and NovelAI shapes.
 */
export function inspectPayload(data) {
    const info = {
        text: '', reasoning: '', finish: null, error: null, errorCode: null,
        block: null, done: false, tool: false, media: false,
    };
    if (data === null || data === undefined) return info;
    if (typeof data === 'string') { info.text = data; return info; }
    if (typeof data !== 'object') return info;

    // Errors
    const err = data.error ?? data.detail?.error ?? (data.type === 'error' ? (data.error ?? data) : null);
    if (err === true && (data.response !== undefined || data.status !== undefined)) {
        // SillyTavern text completions: {error: true, status: 403 | 'ECONNREFUSED', response: provider body}
        const body = typeof data.response === 'string' ? (errorMessageFromBody(data.response) || data.response) : errorToString(data.response);
        info.error = [body, typeof data.status === 'string' ? data.status : ''].filter(Boolean).join(' ') || 'error';
        const code = Number(data.status);
        if (Number.isFinite(code) && code >= 100) info.errorCode = code;
    } else if (err) {
        info.error = errorToString(err);
        const code = Number(err?.code ?? err?.status ?? data.status);
        if (Number.isFinite(code) && code >= 100) info.errorCode = code;
    } else if (typeof data.detail === 'string' && !data.choices && !data.candidates) {
        info.error = data.detail;
    } else if (typeof data.message === 'string' && !data.choices && !data.candidates && !data.type && !data.content) {
        info.error = data.message;
    }
    if (data.quota_error) info.error = info.error || 'quota_error';

    // OpenAI-style chat and text completions
    if (Array.isArray(data.choices) && data.choices.length) {
        const c = data.choices[0] || {};
        const msg = c.message || c.delta || {};
        info.text += partsText(msg.content) + (typeof c.text === 'string' ? c.text : '');
        info.reasoning += (msg.reasoning_content || msg.reasoning || '') + (typeof msg.thinking === 'string' ? msg.thinking : '');
        // Text completions (Ollama, OpenRouter) put thoughts on the choice itself.
        if (!c.message && !c.delta) info.reasoning += (typeof c.reasoning === 'string' ? c.reasoning : '') + (typeof c.thinking === 'string' ? c.thinking : '');
        if (msg.refusal) { info.block = 'refusal'; }
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) info.tool = true;
        if (msg.function_call) info.tool = true;
        if (Array.isArray(msg.images) && msg.images.length) info.media = true;
        if (c.finish_reason) info.finish = c.finish_reason;
    }

    // Gemini
    if (Array.isArray(data.candidates)) {
        const c = data.candidates[0];
        if (c) {
            const parts = c.content?.parts || [];
            for (const p of parts) {
                if (p?.thought) info.reasoning += p.text || '';
                else if (typeof p?.text === 'string') info.text += p.text;
                if (p?.functionCall) info.tool = true;
                if (p?.inlineData) info.media = true;
            }
            if (c.finishReason) info.finish = c.finishReason;
        }
    }
    if (data.promptFeedback?.blockReason) info.block = data.promptFeedback.blockReason;

    // Claude
    if (data.type === 'content_block_delta') {
        info.text += data.delta?.text || '';
        info.reasoning += data.delta?.thinking || '';
    }
    if (data.type === 'message_delta' && data.delta?.stop_reason) info.finish = data.delta.stop_reason;
    if (data.type === 'message_stop') info.done = true;
    if (Array.isArray(data.content) && data.type === 'message') {
        info.text += partsText(data.content);
        if (data.content.some(p => p?.type === 'tool_use')) info.tool = true;
    }
    if (data.stop_reason && data.type === 'message') info.finish = data.stop_reason;

    // Cohere
    if (data.delta?.message?.content?.text) info.text += data.delta.message.content.text;
    if (data.message?.content && Array.isArray(data.message.content) && !data.choices) info.text += partsText(data.message.content);
    if (data.delta?.finish_reason) info.finish = data.delta.finish_reason;
    if (data.finish_reason && !data.choices) info.finish = data.finish_reason;

    // OpenAI Responses API
    if (typeof data.output_text === 'string') info.text += data.output_text;
    if (Array.isArray(data.output)) {
        for (const item of data.output) {
            if (item?.type === 'reasoning') continue;
            info.text += partsText(item?.content);
        }
    }
    if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') info.text += data.delta;
    if (data.type === 'response.reasoning_text.delta' && typeof data.delta === 'string') info.reasoning += data.delta;
    if (data.type === 'response.completed') info.done = true;
    if (data.type === 'response.failed' || data.type === 'response.incomplete') {
        info.error = info.error || errorToString(data.response?.error || data.response?.incomplete_details || data.type);
    }

    // KoboldCpp, llama.cpp, NovelAI, Kobold non-stream
    if (typeof data.token === 'string') info.text += data.token;
    if (typeof data.content === 'string' && !data.choices) info.text += data.content;
    if (typeof data.output === 'string') info.text += data.output;
    if (Array.isArray(data.results) && typeof data.results[0]?.text === 'string') info.text += data.results[0].text;
    if (data.stop === true || data.final === true) info.done = true;

    return info;
}

const REASON_CODE = {
    'bad request': 400, 'unauthorized': 401, 'payment required': 402, 'forbidden': 403, 'not found': 404,
    'request timeout': 408, 'conflict': 409, 'too early': 425, 'too many requests': 429,
    'internal server error': 500, 'bad gateway': 502, 'service unavailable': 503, 'gateway timeout': 504,
    'web server returned an unknown error': 520, 'web server is down': 521, 'connection timed out': 522,
    'origin is unreachable': 523, 'a timeout occurred': 524, 'site is overloaded': 529,
};

/** An HTTP status from a bare reason phrase; 'unknown' for SillyTavern's "Unknown error occurred". */
export function statusFromReason(text) {
    const t = String(text || '').trim().toLowerCase();
    if (t === 'unknown error occurred') return 'unknown';
    return REASON_CODE[t] ?? null;
}

/**
 * Judge a whole non-stream JSON reply.
 * @returns {{kind: string, detail: string}} kind 'ok' when the reply is fine
 */
export function judgeJson(data, { phrases = [], checkShort = false, minChars = 0, quiet = false } = {}) {
    const info = inspectPayload(data);
    if (info.error) {
        // OpenAI's own "no money" flag, passed on by SillyTavern.
        if (data?.quota_error === true) return { kind: 'fatal', detail: info.error };
        const k = classifyErrorText(info.error, phrases);
        if (k) return { kind: k, detail: info.error };
        // SillyTavern answers a failed non-stream OpenAI-compatible request with 200 and only the
        // status text ({error:{message:'Internal Server Error'}}): recover the status from it.
        const code = info.errorCode ?? statusFromReason(info.error);
        if (code === 429) return { kind: 'rate', detail: info.error };
        if (code && RETRY_STATUS.has(code)) return { kind: 'server', detail: info.error };
        if (code === 'unknown') return { kind: 'server', detail: info.error, opaque: true };
        return { kind: 'fatal', detail: info.error };
    }
    if (info.block) return { kind: 'censor', detail: String(info.block) };
    const fin = classifyFinish(info.finish);
    const text = info.text.trim();
    if (fin === 'censor') return { kind: 'censor', detail: `finish_reason: ${info.finish}` };
    if (matchesCustom(text, phrases)) return { kind: 'custom', detail: text.slice(0, 120) };
    if (!text && !info.tool && !info.media) return { kind: 'empty', detail: info.reasoning ? 'reasoning only, no answer' : 'empty reply' };
    if (checkShort && !quiet && minChars > 0 && !info.tool && text.length < minChars) {
        return { kind: 'short', detail: `${text.length} < ${minChars}` };
    }
    return { kind: 'ok', detail: '' };
}

/**
 * Watches a Server-Sent Events stream chunk by chunk.
 * Remembers whether the answer has started and how the stream ended.
 */
const TAIL_CHARS = 400;

export class StreamWatcher {
    constructor({ phrases = [] } = {}) {
        this.phrases = phrases;
        this.decoder = new TextDecoder('utf-8');
        this.buffer = '';
        this.contentChars = 0;
        this.reasoningChars = 0;
        this.tool = false;
        this.finish = null;
        this.done = false;
        this.sawDone = false; // the literal [DONE]: nothing can follow it
        this.error = null;
        this.errorCode = null;
        this.block = null;
        this.custom = null;
        this.events = 0;
        this.rawHead = '';
        this.lastRaw = ''; // the last event as it came, or the one that carried the error
        this.tail = '';
    }

    get hasContent() { return this.contentChars > 0 || this.tool; }
    get hasReasoning() { return this.reasoningChars > 0; }
    get terminated() { return this.done || this.finish !== null; }
    /** The text of the failure for "Details": what the provider really sent. */
    get raw() { return this.lastRaw || this.rawHead; }

    /** @param {Uint8Array|string} chunk */
    feed(chunk) {
        const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
        if (this.rawHead.length < 2000) this.rawHead += text.slice(0, 2000 - this.rawHead.length);
        this.buffer += text;
        const events = this.buffer.split(/\r\n\r\n|\r\r|\n\n/g);
        this.buffer = events.pop() ?? '';
        for (const ev of events) this._event(ev);
    }

    /** Call when the stream is over: handles a last event without the blank line. */
    flush() {
        const rest = this.buffer + this.decoder.decode();
        this.buffer = '';
        if (rest.trim()) this._event(rest);
    }

    _event(chunk) {
        let data = '';
        for (const line of chunk.split(/\r\n|\n|\r/g)) {
            const m = /^([^:]+)(?:: ?(.*))?$/.exec(line);
            if (m && m[1] === 'data') data += (m[2] || '') + '\n';
        }
        if (!data) {
            // Not SSE at all: maybe a bare JSON error.
            const trimmed = chunk.trim();
            if (trimmed.startsWith('{')) data = trimmed;
            else return;
        }
        data = data.replace(/\n$/, '');
        this.events++;
        if (data.trim() === '[DONE]') { this.done = this.sawDone = true; return; }
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        const info = inspectPayload(parsed);
        if (info.error || info.block || !(this.error || this.block || this.finish)) this.lastRaw = data;
        if (info.error) {
            this.error = info.error;
            this.errorCode = info.errorCode;
        }
        if (info.block) this.block = info.block;
        if (info.text) {
            this.contentChars += info.text.length;
            if (this.phrases.length && !this.custom) {
                // A phrase arrives split into tokens: look at the recent text, not one piece.
                this.tail = (this.tail + info.text).slice(-TAIL_CHARS);
                if (matchesCustom(this.tail, this.phrases)) this.custom = this.tail.slice(-120);
            }
        }
        if (info.reasoning) this.reasoningChars += info.reasoning.length;
        if (info.tool || info.media) this.tool = true;
        if (info.finish) this.finish = info.finish;
        if (info.done) this.done = true;
    }

    /**
     * What went wrong, if anything.
     * @param {boolean} expectTerminator chat completions always end with finish_reason or [DONE]
     * @returns {{kind: string, detail: string}}
     */
    verdict(expectTerminator = false) {
        if (this.custom) return { kind: 'custom', detail: this.custom };
        if (this.error) {
            const k = classifyErrorText(this.error, this.phrases);
            if (k) return { kind: k, detail: this.error };
            if (this.errorCode === 429) return { kind: 'rate', detail: this.error };
            if (this.errorCode && RETRY_STATUS.has(this.errorCode)) return { kind: 'server', detail: this.error };
            return { kind: 'fatal', detail: this.error };
        }
        if (this.block) return { kind: 'censor', detail: String(this.block) };
        if (classifyFinish(this.finish) === 'censor') return { kind: 'censor', detail: `finish_reason: ${this.finish}` };
        if (!this.hasContent) {
            if (!this.events && this.rawHead.trim()) {
                const k = classifyErrorText(this.rawHead, this.phrases);
                if (k) return { kind: k, detail: this.rawHead.slice(0, 200) };
            }
            return { kind: 'empty', detail: this.hasReasoning ? 'reasoning only, no answer' : 'empty stream' };
        }
        if (expectTerminator && !this.terminated) return { kind: 'cut', detail: 'stream ended without finish' };
        return { kind: 'ok', detail: '' };
    }
}

/** Parse Retry-After (seconds or HTTP date). @returns {number|null} ms */
export function parseRetryAfter(value, now = Date.now()) {
    if (!value) return null;
    const secs = Number(value);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
    return null;
}

/**
 * The pause a provider asks for inside the error itself: SillyTavern does not pass the Retry-After
 * header on, but Gemini ("retryDelay": "34s", "Please retry in 34.07s") and OpenAI-style APIs
 * ("Please try again in 1m20s") also write it in the body.
 * @returns {number|null} ms
 */
export function retryAfterFromText(text) {
    if (!text) return null;
    const m = /(?:retryDelay\\?"\s*:\s*\\?"|(?:re)?try(?: again)? (?:in|after) )((?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|hours?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*)+)/i.exec(String(text));
    if (!m) return null;
    let ms = 0;
    for (const [, num, unit] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|milli|h|m|s)/gi)) {
        const u = unit.toLowerCase();
        ms += Number(num) * (u === 'ms' || u === 'milli' ? 1 : u === 'h' ? 3_600_000 : u === 'm' ? 60_000 : 1000);
    }
    return Math.ceil(ms);
}

// The server is alive and answered at once: waiting changes nothing, so try again right away.
const INSTANT_KINDS = new Set(['empty', 'censor', 'short']);
const INSTANT_TRIES = 3; // after that at least a second, not to run into the request limit
const MIN_POLITE_MS = 1000;
const MAX_ASKED_MS = 120_000;
const GROWTH_CAP_MS = 15_000;
const RATE_GROWTH_CAP_MS = 60_000; // request limits are mostly counted per minute

/**
 * Delay before the next attempt.
 * @param {string} kind failure kind
 * @param {number} failedAttempt 1 for the first failed try
 * @param {number|null} retryAfterMs the pause the server asked for: used as is, it never grows
 */
export function computeDelay(kind, failedAttempt, settings, retryAfterMs = null) {
    if (retryAfterMs !== null && retryAfterMs !== undefined) {
        return Math.min(Math.max(Math.round(retryAfterMs), MIN_POLITE_MS), MAX_ASKED_MS);
    }
    if (INSTANT_KINDS.has(kind)) return failedAttempt <= INSTANT_TRIES ? 0 : MIN_POLITE_MS;
    let base = Math.max(0, Number(settings.delaySec) || 0) * 1000;
    if (kind === 'rate') base = Math.max(base, (Number(settings.rateDelaySec) || 0) * 1000);
    if (!settings.backoff) return Math.round(base);
    // Growth stops at the cap; a longer pause set by the user is kept.
    const cap = Math.max(base, kind === 'rate' ? RATE_GROWTH_CAP_MS : GROWTH_CAP_MS);
    return Math.round(Math.min(base * Math.pow(1.5, Math.max(0, failedAttempt - 1)), cap));
}
