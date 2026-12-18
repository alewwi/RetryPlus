// Retry Plus: names the cause of a failure so it can be explained in plain words (texts are in i18n.js).
// Pure logic. When the cause is not clear it says so: a wrong advice is worse than none.

import { errorMessageFromBody, inspectPayload, isDailyLimit, isNoFreeTier, isOpaqueError, longReset, statusFromReason, sureCause } from './core.js';

const BAN_RE = /account restrictions|\(PUP\)|disabled in this account|TOS_VIOLATION|封禁|account has been flagged|(?:account|organization|consumer|project|user|key)\b.{0,80}?(?:suspended|deactivated|banned(?! (?:words?|content|phrases?|topics?)))|(?:account|organization|key)\b.{0,40}?(?:has been|was|is) disabled/i;
// Google wants the owner to prove it is really them. Not a ban.
const VERIFY_RE = /verify your account|VALIDATION_REQUIRED/i;
const PROJECT_RE = /denied on resource|cloudaicompanion|has not been used in project|discover project id|valid license of this product|gemini code assist/i;
// OpenRouter says this about models whose owner does not serve the user's country, as well as about texts.
const TERMS_RE = /violation of provider terms/i;
const REGION_RE = /user location is not supported|in a supported (?:country|region)|unsupported_country|(?:country|region|territory)\b.{0,40}(?:not supported|not available|unsupported)|(?:not (?:currently )?(?:available|supported)|unsupported) in (?:your|this) (?:country|region|location)/i;
const BALANCE_RE = /insufficient[\s_-]?(?:(?:user|account)[\s_-]?)?(?:quota|balance|credits?|funds)|余额不足|额度不足|not enough (?:quota|balance|credits?)|quota to pre-consume|exceeds your available credits|payment required|upstream_balance|credit balance is too low|quota_error/i;
const CONTEXT_RE = /input token count exceeds|sum of prompt length|maximum context length|context[\s_-]?(?:length|window|limit|size)|prompt is too long|maximum number of tokens allowed/i;
const MODEL_RE = /model[\s_-]?not[\s_-]?found|no available channel for model|no usable channel|暂无支持模型|下没有模型|not available in group|not supported by any configured account|not available to this account|not available for this group|unknown model|invalid model\b|unknown provider for model|publisher model|supported api model names|model is required|no longer available to new users|for api version v\d|requested entity was not found|no endpoints found for|not a valid model|model\b.{0,80}(?:does not exist|is not supported|not found|is not available)/i;
const KEY_RE = /\b(?:invalid|incorrect|wrong|missing|no|expired|malformed)\b[\s\w'"-]{0,20}(?:api[\s_-]?key|\btoken\b|credentials)|api[\s_-]?key\b[\s\w]{0,20}(?:not valid|invalid|expired|missing|not found|required|incorrect)|invalid x-api-key|authentication[\s_-]?(?:error|failed|fails)|\bunauthorized\b|unauthenticated|无效的令牌/i;
const PREFILL_RE = /prefill/i;
const OFFLINE_RE = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|getaddrinfo|connection refused|failed host lookup|could not be reached/i;
// The way to the service broke, not the service: VPN, the provider's blocks, or a proxy that hung up.
const LINK_RE = /ECONNRESET|ECONNABORTED|ETIMEDOUT|socket hang up|socket disconnected|SSL routines|\bEOF\b|max retries exceeded|connection aborted|premature close/i;
const UPSTREAM_RE = /upstream (?:access forbidden|authentication failed|account error)|user account is not active|no healthy provider|cannot be represented by this/i;
const POOL_RE = /available accounts?|available channel|concurrency limit|上游/i;

// Settings a user can change in SillyTavern. Only distinctive names: "stop" or "seed" may be plain words.
const PARAM_RE = /(?<![\w.])(temperature|top_?p|top_?k|top_?a|min_?p|frequency_?penalty|presence_?penalty|repetition_?penalty|max_?(?:completion_?|output_?)?tokens|logit_?bias|verbosity)(?!\w)/i;
const PARAM_FIELDS = new Set(['stop', 'seed', 'n']);
const THINKING_RE = /(?<![\w.])(?:reasoning[_.]?effort|thinking[_.]?budget|budget_?tokens|thinking_?level|enable_thinking)(?!\w)/i;
const PENALTY_RE = /penalty is not enabled|(?:frequency|presence)_?penalty/i; // the repetition one is off at 1, not at 0
const BOTH_RE = /temperature and top_p\b.{0,30}\bboth|temperature\b.{0,20}top_p\b.{0,40}only one/i;
// A long text may echo the whole request back: every setting is named there.
const PARAM_TEXT_MAX = 600;

const PAGE_RE = /^\s*<(?:!doctype html|html)\b/i;

const RAW_MAX = 4000;

function parse(raw) {
    try { return JSON.parse(raw); } catch { return null; }
}

/** The upstream HTTP status, as far as SillyTavern lets us see it. */
function statusOf(f, info, message) {
    if (info?.errorCode) return info.errorCode;
    // SillyTavern turns a streamed 401 into 400 but leaves the words "Unauthorized";
    // without streaming it answers 200 with nothing but the status words.
    const named = statusFromReason(f.statusText) ?? statusFromReason(message);
    if (typeof named === 'number' && (!f.status || f.status === 400 || f.status === 200)) return named;
    return f.status ?? null;
}

/**
 * @param {object} f a failure from retry-fetch.js: {kind, raw, detail, status, statusText, seconds, stream, answered}
 * @returns {{id: string, args: any[], partial: boolean}} id of the explanation;
 *   partial: SillyTavern passed on only a part of the error, its console has the rest
 */
export function explainFailure(f) {
    const raw = String(f?.raw || '');
    const data = parse(raw);
    const info = data ? inspectPayload(data) : null;
    // An unknown JSON shape is still read as text: the reason may be in there.
    const said = /^\s*(?:null|\{\s*(?:"error"\s*:\s*(?:null|\{\s*\}|\[\s*\])\s*)?\})?\s*$/.test(raw) ? '' : (data && errorMessageFromBody(raw)) || raw;
    const message = said || f?.detail || '';
    const opaque = isOpaqueError(raw);
    const partial = opaque || (!f?.stream && statusFromReason(info?.error) !== null);
    const out = (id, ...args) => ({ id, args, partial });

    // The limit comes back late, or never: "wait a minute" would be a lie.
    const limit = () => {
        if (isNoFreeTier(raw)) return out('nofree');
        const ms = longReset(message) || longReset(raw);
        if (ms) return out('reset', ms);
        return isDailyLimit(raw) ? out('daily') : null;
    };
    // Trouble with the account itself. A proxy may wrap it into any status.
    const account = () => {
        if (VERIFY_RE.test(message)) return out('verify');
        if (BAN_RE.test(message)) return out('ban');
        if (REGION_RE.test(message)) return out('region');
        return PROJECT_RE.test(message) ? out('project') : null;
    };

    switch (f?.kind) {
        case 'timeout':
        case 'stall': return out(f.kind, f.seconds ?? 0);
        case 'censor': return out(TERMS_RE.test(message) ? 'terms' : 'censor');
        // A web page instead of a reply: the address is of a site, not of its API.
        case 'empty': return out(PAGE_RE.test(raw) ? 'notfound' : 'empty');
        case 'short':
        case 'custom':
        case 'cut': return out(f.kind);
        case 'network': return out(f.answered ? 'broken' : 'network');
        case 'rate':
            return limit() || out(POOL_RE.test(message) ? 'pool' : 'rate');
        case 'server':
            if (OFFLINE_RE.test(message)) return out('offline');
            if (opaque) return out('unknown');
            if (UPSTREAM_RE.test(message)) return out('upstream');
            if (LINK_RE.test(message)) return out('link');
            return account() || out(POOL_RE.test(message) ? 'pool' : 'server');
        default:
    }

    const status = statusOf(f || {}, info, message);
    const found = account() || limit();
    if (found) return found;
    const sure = sureCause(message);
    if (sure) return out(sure);
    if (data?.quota_error || BALANCE_RE.test(message) || status === 402) return out('balance');
    if (CONTEXT_RE.test(message)) return out('context');
    if (status === 401) return out('key');
    if (PREFILL_RE.test(message)) return out('prefill');
    const field = typeof data?.error?.param === 'string' ? data.error.param : '';
    const short = message.length <= PARAM_TEXT_MAX;
    if (/^(?:thinking|reasoning)\b/.test(field) || (short && THINKING_RE.test(message))) return out('thinking');
    if (PENALTY_RE.test(field) || (short && PENALTY_RE.test(message))) return out('penalty');
    if (short && BOTH_RE.test(message)) return out('both');
    const param = PARAM_RE.exec(field)?.[1]
        || (PARAM_FIELDS.has(field) ? field : '')
        || (short && PARAM_RE.exec(message)?.[1]);
    if (param) return out('param', param);
    if (MODEL_RE.test(message)) return out('model');
    if (KEY_RE.test(message)) return out('key');
    if (status === 403) return out('forbidden');
    if (status === 404) return out('notfound');
    return out(opaque || !said ? 'unknown' : 'refused');
}

/** The error as SillyTavern's console prints it: the status line, then the untouched answer. */
export function rawReport(f) {
    const raw = String(f?.raw || '').trim();
    const data = parse(raw);
    const body = data && typeof data === 'object' ? JSON.stringify(data, null, 2) : raw;
    // 200 says nothing about the error: SillyTavern wraps failed answers into it.
    const head = f?.status && f.status !== 200 ? `HTTP ${f.status}${f.statusText ? ' ' + f.statusText : ''}` : '';
    const text = [head, body].filter(Boolean).join('\n') || String(f?.detail || '');
    return text.length > RAW_MAX ? text.slice(0, RAW_MAX) + '…' : text;
}
