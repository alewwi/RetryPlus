// Retry Plus: settings panel, session journal and the indicator above the input.

import { tr } from './i18n.js';
import { explainFailure, rawReport } from './explain.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const timeOf = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const ICONS = {
    key: 'fa-key', balance: 'fa-wallet', daily: 'fa-calendar-day', ban: 'fa-ban', region: 'fa-earth-europe',
    model: 'fa-cube', context: 'fa-book-open', param: 'fa-sliders', prefill: 'fa-pen', forbidden: 'fa-lock',
    notfound: 'fa-map-location-dot', refused: 'fa-circle-exclamation', unknown: 'fa-circle-question', offline: 'fa-plug',
    pool: 'fa-users', rate: 'fa-gauge-high', server: 'fa-server', network: 'fa-wifi', broken: 'fa-link-slash',
    timeout: 'fa-hourglass-end', stall: 'fa-hourglass-half', censor: 'fa-eye-slash', empty: 'fa-comment-slash',
    short: 'fa-ruler', custom: 'fa-quote-left', cut: 'fa-scissors',
    csrf: 'fa-rotate-right', thoughts: 'fa-brain', thinking: 'fa-brain', streamon: 'fa-water', noclient: 'fa-ban',
    symbols: 'fa-font', blank: 'fa-file', privacy: 'fa-user-shield', feature: 'fa-puzzle-piece', group: 'fa-users-slash',
    verify: 'fa-user-check', project: 'fa-folder-open', terms: 'fa-gavel', upstream: 'fa-server', link: 'fa-link-slash',
    nofree: 'fa-tag', reset: 'fa-clock', penalty: 'fa-sliders', both: 'fa-sliders',
};

/** 34 478 000 ms → "9 h 35 min" */
function span(ms) {
    const min = Math.max(1, Math.round(ms / 60_000));
    const [d, h, m] = [Math.floor(min / 1440), Math.floor(min / 60) % 24, min % 60];
    const parts = [[d, 'uDay'], [h, 'uHour'], [m, 'uMin']].filter(([n]) => n);
    return parts.slice(0, 2).map(([n, unit]) => n + '\u00a0' + tr(unit)).join(' ');
}

/** A failure in plain words: what happened, what to do, and the error itself for "Details". */
export function describe(failure) {
    const { id, args: found, partial } = explainFailure(failure);
    const args = id === 'reset' ? [span(found[0])] : found;
    return {
        icon: ICONS[id],
        title: tr('x_' + id, ...args),
        // "The reason is in the text" would be a lie when SillyTavern kept the text to itself.
        tip: id === 'refused' && partial ? tr('nConsole') : tr('x_' + id + '_tip', ...args),
        note: partial ? [tr('nPartial'), failure.stream ? '' : tr('nPartialStream')].filter(Boolean).join(' ') : '',
        raw: rawReport(failure),
    };
}

/* ---------------- Journal ---------------- */

export class Journal {
    constructor(limit = 40) {
        this.limit = limit;
        this.items = [];
        this.listeners = new Set();
    }

    entry(job) {
        let e = this.items.find(x => x.id === job.id);
        if (!e) {
            e = { id: job.id, at: job.startedAt || Date.now(), quiet: job.quiet, type: job.type, marks: [], outcome: null, failure: null };
            this.items.unshift(e);
            if (this.items.length > this.limit) this.items.length = this.limit;
        }
        return e;
    }

    fail(job, failure) {
        const e = this.entry(job);
        e.marks.push(failure.kind);
        this.keep(e, failure);
        this.emit();
    }

    finish(job, outcome, failure) {
        const e = this.entry(job);
        // The last failure was already recorded by fail(); add it only if it came straight here.
        if (failure && e.marks.length < job.attempt) e.marks.push(failure.kind);
        if (failure) this.keep(e, failure);
        e.outcome = outcome;
        e.attempts = job.attempt;
        this.emit();
    }

    cut(job, info) {
        const e = this.entry(job);
        e.outcome = 'cut';
        e.cutKind = info.kind;
        this.keep(e, info);
        this.emit();
    }

    /** Only what the explanation needs: no Response objects, and not the whole of a huge body. */
    keep(e, { kind, detail, raw, status, statusText, seconds, stream, answered }) {
        e.failure = { kind, detail, raw: String(raw || '').slice(0, 20_000), status, statusText, seconds, stream, answered };
    }

    clear() { this.items = []; this.emit(); }
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit() { this.listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } }); }

    stats() {
        const s = { saved: 0, lost: 0, cut: 0 };
        for (const e of this.items) {
            if (e.outcome === 'saved') s.saved++;
            else if (e.outcome === 'lost') s.lost++;
            else if (e.outcome === 'cut') s.cut++;
        }
        return s;
    }
}

function outcomeText(e) {
    switch (e.outcome) {
        case 'saved': return tr('rSaved', e.attempts);
        case 'lost': return tr('rLost');
        case 'cut': return tr('rCut');
        case 'pass': return tr('rPass');
        case 'stopped': return tr('rStopped');
        default: return tr('iNow');
    }
}

function renderTrack(e) {
    const marks = e.marks.map(k => `<i class="rp-mark rp-mark--fail" title="${esc(tr(k))}"></i>`);
    if (e.outcome === 'saved') marks.push('<i class="rp-mark rp-mark--ok"></i>');
    else if (e.outcome === 'cut') marks.push(`<i class="rp-mark rp-mark--cut" title="${esc(tr(e.cutKind || 'cut'))}"></i>`);
    else if (e.outcome === 'lost') marks.push('<i class="rp-mark rp-mark--lost"></i>');
    else if (!e.outcome) marks.push('<i class="rp-mark rp-mark--live"></i>');
    return marks.join('<b class="rp-link" aria-hidden="true"></b>');
}

function renderJournal(root, journal) {
    const list = root.querySelector('.rp-journal__list');
    const stats = journal.stats();
    root.querySelector('[data-stat="saved"]').textContent = stats.saved;
    root.querySelector('[data-stat="lost"]').textContent = stats.lost;
    root.querySelector('[data-stat="cut"]').textContent = stats.cut;
    root.querySelector('.rp-journal__clear').hidden = journal.items.length === 0;

    if (!journal.items.length) {
        list.innerHTML = `<p class="rp-journal__empty">${esc(tr('journalEmpty'))}</p>`;
        return;
    }
    const open = new Set([...list.querySelectorAll('details[open]')].map(d => d.dataset.id));
    list.innerHTML = journal.items.slice(0, 12).map(e => {
        const why = e.failure ? describe(e.failure) : null;
        const kinds = [...new Set(e.marks.concat(e.outcome === 'cut' ? [e.cutKind || 'cut'] : []))].map(k => tr(k)).join(', ');
        return `
        <details class="rp-row rp-row--${esc(e.outcome || 'live')}" data-id="${e.id}" ${open.has(String(e.id)) ? 'open' : ''}>
            <summary>
                <time>${timeOf(e.at)}</time>
                <span class="rp-track">${renderTrack(e)}</span>
                <span class="rp-row__what">${esc(outcomeText(e))}</span>
            </summary>
            <div class="rp-row__more">
                <div><span>${esc(e.quiet ? tr('typeQuiet') : tr('typeChat'))}</span>${kinds ? ` · ${esc(kinds)}` : ''}</div>
                ${why ? `
                <div class="rp-why">
                    <i class="fa-solid ${why.icon}" aria-hidden="true"></i>
                    <div><b>${esc(why.title)}</b>${e.outcome === 'saved' ? '' : `<span>${esc(why.tip)}</span>`}</div>
                </div>
                ${why.raw ? `<code tabindex="0">${esc(why.raw)}</code>` : ''}
                ${why.note ? `<div>${esc(why.note)}</div>` : ''}` : ''}
            </div>
        </details>`;
    }).join('');
}

/* ---------------- Panel ---------------- */

function switchRow(id, checked, label, hint = '', icon = '') {
    return `
    <label class="rp-switchrow" for="rp-${id}">
        ${icon ? `<i class="fa-solid ${icon} rp-switchrow__icon" aria-hidden="true"></i>` : ''}
        <span class="rp-switchrow__text">
            <span class="rp-switchrow__label">${esc(label)}</span>
            ${hint ? `<span class="rp-switchrow__hint" data-hint="${id}">${esc(hint)}</span>` : ''}
        </span>
        <input type="checkbox" role="switch" class="rp-switch" id="rp-${id}" data-key="${id}" ${checked ? 'checked' : ''}>
    </label>`;
}

function stepper(id, value, min, max, step, unit, label) {
    return `
    <div class="rp-stepper" data-key="${id}" data-min="${min}" data-max="${max}" data-step="${step}" role="group" aria-label="${esc(label)}">
        <button type="button" class="rp-stepper__btn" data-dir="-1" aria-label="${esc(tr('stepLess'))}: ${esc(label)}"><i class="fa-solid fa-minus" aria-hidden="true"></i></button>
        <output class="rp-stepper__val" aria-live="polite"><span>${value}</span>${unit ? `<small>${esc(unit)}</small>` : ''}</output>
        <button type="button" class="rp-stepper__btn" data-dir="1" aria-label="${esc(tr('stepMore'))}: ${esc(label)}"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>
    </div>`;
}

function numberField(id, value, label, unit, min, max) {
    return `
    <label class="rp-num" for="rp-${id}">
        <span>${esc(label)}</span>
        <span class="rp-num__box"><input type="number" class="text_pole" id="rp-${id}" data-key="${id}" min="${min}" max="${max}" step="1" value="${value}" inputmode="numeric"><small>${esc(unit)}</small></span>
    </label>`;
}

export function renderPanel(container, { settings, save, journal, onCutChoice, conflict }) {
    const s = settings;
    const root = document.createElement('div');
    root.className = 'rp-panel';
    root.innerHTML = `
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b><i class="fa-solid fa-repeat rp-headicon" aria-hidden="true"></i> ${esc(tr('title'))}</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content"><div class="rp-body">
            <header class="rp-hero ${s.enabled ? '' : 'is-off'}">
                <div class="rp-hero__mark" aria-hidden="true"><i class="fa-solid fa-repeat"></i></div>
                <div class="rp-hero__text">
                    <p class="rp-hero__tagline">${esc(tr('tagline'))}</p>
                </div>
                <label class="rp-hero__toggle" for="rp-enabled">
                    <span class="sr-only">${esc(tr('enable'))}</span>
                    <input type="checkbox" role="switch" class="rp-switch rp-switch--big" id="rp-enabled" data-key="enabled" ${s.enabled ? 'checked' : ''}>
                </label>
            </header>
            <p class="rp-conflict" ${conflict ? '' : 'hidden'}><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> ${esc(tr('conflict'))}</p>

            <section class="rp-journal" aria-label="${esc(tr('journal'))}">
                <div class="rp-journal__head">
                    <h4>${esc(tr('journal'))}</h4>
                    <button type="button" class="rp-journal__clear rp-ghost" hidden>${esc(tr('clear'))}</button>
                    <div class="rp-stats">
                        <span class="rp-stat rp-stat--ok">${esc(tr('statSaved'))} <b data-stat="saved">0</b></span>
                        <span class="rp-stat rp-stat--cut">${esc(tr('statCut'))} <b data-stat="cut">0</b></span>
                        <span class="rp-stat rp-stat--lost">${esc(tr('statLost'))} <b data-stat="lost">0</b></span>
                    </div>
                </div>
                <div class="rp-journal__list"></div>
            </section>

            <section class="rp-group rp-tries">
                <div class="rp-tries__cell">
                    <span class="rp-label">${esc(tr('attempts'))}</span>
                    ${stepper('retries', s.retries, 0, 30, 1, '', tr('attempts'))}
                    <span class="rp-sub" data-hint="retries"></span>
                </div>
                <div class="rp-tries__cell">
                    <span class="rp-label">${esc(tr('pause'))}</span>
                    ${stepper('delaySec', s.delaySec, 0, 60, 1, tr('sec'), tr('pause'))}
                    <span class="rp-sub">${esc(tr('pauseHint'))}</span>
                </div>
                <div class="rp-tries__wide">${switchRow('backoff', s.backoff, tr('backoff'), tr('backoffHint'))}</div>
            </section>

            <section class="rp-group">
                <h4>${esc(tr('catchTitle'))}</h4>
                <div class="rp-list">
                    ${switchRow('retryNetwork', s.retryNetwork, tr('kNetwork'), tr('kNetworkHint'), 'fa-tower-broadcast')}
                    ${switchRow('retryCensor', s.retryCensor, tr('kCensor'), tr('kCensorHint'), 'fa-eye-slash')}
                    ${switchRow('retryEmpty', s.retryEmpty, tr('kEmpty'), tr('kEmptyHint'), 'fa-message')}
                    ${switchRow('retryStall', s.retryStall, tr('kStall'), tr('kStallHint', s.startTimeoutSec, s.stallTimeoutSec), 'fa-hourglass-half')}
                </div>
            </section>

            <section class="rp-group">
                <h4 id="rp-cut-title">${esc(tr('cutTitle'))}</h4>
                <div class="rp-seg" role="radiogroup" aria-labelledby="rp-cut-title">
                    ${['swipe', 'continue', 'notify'].map(v => `
                    <label class="rp-seg__opt">
                        <input type="radio" name="rp-cut" value="${v}" ${s.cutAction === v ? 'checked' : ''}>
                        <span><i class="fa-solid ${v === 'swipe' ? 'fa-shuffle' : v === 'continue' ? 'fa-forward' : 'fa-bell'}" aria-hidden="true"></i>${esc(tr(v === 'swipe' ? 'cutSwipe' : v === 'continue' ? 'cutContinue' : 'cutNotify'))}</span>
                    </label>`).join('')}
                </div>
                <p class="rp-sub" data-hint="cut" aria-live="polite"></p>
            </section>

            <details class="rp-more">
                <summary><i class="fa-solid fa-sliders" aria-hidden="true"></i> ${esc(tr('more'))}<i class="fa-solid fa-chevron-down rp-more__chev" aria-hidden="true"></i></summary>
                <div class="rp-more__body">
                    <div class="rp-nums">
                        ${numberField('startTimeoutSec', s.startTimeoutSec, tr('startTimeout'), tr('sec'), 0, 900)}
                        ${numberField('stallTimeoutSec', s.stallTimeoutSec, tr('stallTimeout'), tr('sec'), 0, 600)}
                        ${numberField('rateDelaySec', s.rateDelaySec, tr('rateDelay'), tr('sec'), 0, 120)}
                    </div>
                    <p class="rp-sub">${esc(tr('zeroOff'))}</p>
                    <div class="rp-list">
                        ${switchRow('holdReasoning', s.holdReasoning, tr('holdReasoning'), tr('holdReasoningHint'))}
                        ${switchRow('checkShort', s.checkShort, tr('checkShort'), tr('checkShortHint'))}
                    </div>
                    <div class="rp-short" ${s.checkShort ? '' : 'hidden'}>
                        ${numberField('minChars', s.minChars, tr('minChars'), tr('chars'), 1, 2000)}
                    </div>
                    <label class="rp-phrases" for="rp-customPhrases">
                        <span class="rp-label">${esc(tr('phrases'))}</span>
                        <textarea class="text_pole" id="rp-customPhrases" data-key="customPhrases" rows="3" spellcheck="false" placeholder="empty_content">${esc(s.customPhrases)}</textarea>
                        <span class="rp-sub">${esc(tr('phrasesHint'))}</span>
                    </label>
                    <div class="rp-list">
                        ${switchRow('showIndicator', s.showIndicator, tr('showIndicator'))}
                        ${switchRow('debug', s.debug, tr('debug'))}
                    </div>
                </div>
            </details>
        </div></div>
    </div>`;
    container.append(root);

    const painters = [];
    const refreshHints = () => {
        painters.forEach(p => p());
        const hint = root.querySelector('[data-hint="retryStall"]');
        if (hint) hint.textContent = tr('kStallHint', s.startTimeoutSec || '∞', s.stallTimeoutSec || '∞');
        const cutKey = { swipe: 'cutHintSwipe', continue: 'cutHintContinue', notify: 'cutHintNotify' }[s.cutAction] || 'cutHintSwipe';
        root.querySelector('[data-hint="cut"]').textContent = tr(cutKey);
        const unlimited = Number(s.retries) === 0;
        root.querySelector('[data-hint="retries"]').textContent = tr(unlimited ? 'attemptsHintZero' : 'attemptsHint');
        root.querySelector('.rp-stepper[data-key="retries"]').classList.toggle('is-unlimited', unlimited);
        root.querySelector('.rp-hero').classList.toggle('is-off', !s.enabled);
        root.querySelector('.rp-short').hidden = !s.checkShort;
        root.querySelector('.rp-body').classList.toggle('is-off', !s.enabled);
    };
    refreshHints();

    root.addEventListener('change', (ev) => {
        const el = ev.target;
        if (el.matches('input[type=checkbox][data-key]')) {
            s[el.dataset.key] = el.checked;
        } else if (el.matches('input[type=number][data-key]')) {
            const min = Number(el.min), max = Number(el.max);
            let v = Math.round(Number(el.value));
            if (!Number.isFinite(v)) v = min;
            v = Math.min(max, Math.max(min, v));
            el.value = String(v);
            s[el.dataset.key] = v;
        } else if (el.matches('input[name=rp-cut]')) {
            s.cutAction = el.value;
        } else {
            return;
        }
        save();
        refreshHints();
    });

    root.querySelector('#rp-customPhrases').addEventListener('input', (ev) => {
        s.customPhrases = ev.target.value;
        save();
    });

    root.querySelectorAll('.rp-stepper').forEach(box => {
        const key = box.dataset.key;
        const min = Number(box.dataset.min), max = Number(box.dataset.max), step = Number(box.dataset.step);
        const out = box.querySelector('.rp-stepper__val span');
        const btns = box.querySelectorAll('.rp-stepper__btn');
        const paint = () => {
            out.textContent = s[key];
            btns[0].disabled = s[key] <= min;
            btns[1].disabled = s[key] >= max;
        };
        painters.push(paint);
        paint();
        box.addEventListener('click', (ev) => {
            const b = ev.target.closest('.rp-stepper__btn');
            if (!b) return;
            const next = Math.min(max, Math.max(min, Number(s[key]) + step * Number(b.dataset.dir)));
            if (next === s[key]) return;
            s[key] = next;
            paint();
            out.parentElement.classList.remove('is-bump');
            void out.parentElement.offsetWidth;
            out.parentElement.classList.add('is-bump');
            save();
            refreshHints();
        });
    });

    root.querySelector('.rp-journal__clear').addEventListener('click', () => journal.clear());

    const paintJournal = () => renderJournal(root, journal);
    journal.on(paintJournal);
    paintJournal();

    return {
        root,
        setConflict(on) { root.querySelector('.rp-conflict').hidden = !on; },
    };
}

/* ---------------- Indicator ---------------- */

const RING = 2 * Math.PI * 9;

export class Indicator {
    constructor(getSettings) {
        this.getSettings = getSettings;
        this.el = null;
        this.timer = null;
        this.tick = null;
        this.sticky = false;
    }

    ensure() {
        if (this.el?.isConnected) return this.el;
        const el = document.createElement('div');
        el.id = 'rp-indicator';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.innerHTML = `
            <span class="rp-ind__ring" aria-hidden="true">
                <svg viewBox="0 0 22 22"><circle class="rp-ind__track" cx="11" cy="11" r="9"/><circle class="rp-ind__arc" cx="11" cy="11" r="9"/></svg>
                <i class="fa-solid fa-repeat rp-ind__icon rp-ind__icon--wait"></i>
                <i class="fa-solid fa-check rp-ind__icon rp-ind__icon--ok"></i>
                <i class="fa-solid fa-xmark rp-ind__icon rp-ind__icon--bad"></i>
                <i class="fa-solid fa-scissors rp-ind__icon rp-ind__icon--cut"></i>
            </span>
            <span class="rp-ind__text"><b class="rp-ind__title"></b><small class="rp-ind__sub"></small></span>
            <span class="rp-ind__actions"></span>
            <div class="rp-ind__more" id="rp-ind-more" aria-live="off" hidden><pre tabindex="0"></pre><p></p></div>`;
        document.body.append(el);
        this.el = el;
        this.follow();
        return el;
    }

    /** A long message makes the input field grow: the bar moves up with it instead of covering the text. */
    follow() {
        const form = document.getElementById('send_form') || document.getElementById('form_sheld');
        if (!form || this.watcher || typeof ResizeObserver === 'undefined') return;
        this.watcher = new ResizeObserver(() => { if (this.el?.classList.contains('is-visible')) this.place(); });
        this.watcher.observe(form);
    }

    place() {
        const el = this.el;
        const form = document.getElementById('send_form') || document.getElementById('form_sheld');
        if (!el) return;
        // Measured from the top: SillyTavern puts a transform on <html>, which breaks `bottom` for fixed elements.
        // The bar spans the input field: same left edge, same width, same corner rounding.
        const r = form?.getBoundingClientRect();
        if (r && r.height > 0 && r.width > 0) {
            el.style.setProperty('--rp-top', `${Math.max(8, r.top - 8)}px`);
            el.style.setProperty('--rp-left', `${r.left}px`);
            el.style.setProperty('--rp-width', `${r.width}px`);
            const radius = parseFloat(getComputedStyle(form).borderTopLeftRadius) || 0;
            el.style.setProperty('--rp-radius', `${Math.min(24, Math.max(12, radius))}px`);
        } else {
            el.style.setProperty('--rp-top', `${window.innerHeight - 96}px`);
            el.style.removeProperty('--rp-left');
            el.style.removeProperty('--rp-width');
            el.style.removeProperty('--rp-radius');
        }
    }

    clearTimers() {
        clearTimeout(this.timer);
        clearInterval(this.tick);
        this.timer = this.tick = null;
    }

    /**
     * @param {object} o
     * @param {'wait'|'ok'|'bad'|'cut'} o.state
     * @param {string} o.title
     * @param {string} [o.sub]
     * @param {number} [o.countdownMs] ring empties over this time
     * @param {(left:number)=>string} [o.subFn] live subtitle while counting down
     * @param {{label:string, fn:()=>void, primary?:boolean}[]} [o.actions]
     * @param {number} [o.hideAfter]
     * @param {string} [o.icon] the icon of the cause, instead of the cross
     * @param {{text: string, note?: string}} [o.more] adds a "Details" button that unfolds this text
     * @param {boolean} [o.sticky] stays until closed: background requests must not push it out
     * @param {boolean} [o.force] show even when the indicator is switched off (endless retries need a way out)
     */
    show(o) {
        // Switched off: still take down a forced message that is on screen, so no stale "Stop" stays behind.
        if (this.getSettings().showIndicator === false && !o.force) { this.hide(); return; }
        const el = this.ensure();
        this.clearTimers();
        this.place();
        this.sticky = Boolean(o.sticky);
        el.dataset.state = o.state;
        el.classList.toggle('is-note', Boolean(o.sticky));
        el.querySelector('.rp-ind__icon--bad').className = `fa-solid ${o.icon || 'fa-xmark'} rp-ind__icon rp-ind__icon--bad`;
        const more = el.querySelector('.rp-ind__more');
        more.hidden = true;
        more.querySelector('pre').textContent = o.more?.text || '';
        more.querySelector('p').textContent = o.more?.note || '';
        more.querySelector('p').hidden = !o.more?.note;
        el.querySelector('.rp-ind__title').textContent = o.title;
        const sub = el.querySelector('.rp-ind__sub');
        sub.textContent = o.sub || '';
        sub.hidden = !o.sub && !o.subFn;

        const acts = el.querySelector('.rp-ind__actions');
        acts.innerHTML = '';
        if (o.more?.text) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'rp-ind__btn is-primary';
            b.textContent = tr('iMore');
            b.setAttribute('aria-controls', more.id);
            b.setAttribute('aria-expanded', 'false');
            b.addEventListener('click', () => {
                more.hidden = !more.hidden;
                b.textContent = tr(more.hidden ? 'iMore' : 'iLess');
                b.setAttribute('aria-expanded', String(!more.hidden));
            });
            acts.append(b);
        }
        for (const a of o.actions || []) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'rp-ind__btn' + (a.primary ? ' is-primary' : '');
            b.textContent = a.label;
            b.addEventListener('click', () => a.fn());
            acts.append(b);
        }

        const arc = el.querySelector('.rp-ind__arc');
        arc.style.transition = 'none';
        arc.style.strokeDasharray = String(RING);
        if (o.countdownMs > 0) {
            arc.style.strokeDashoffset = '0';
            void arc.getBoundingClientRect();
            arc.style.transition = `stroke-dashoffset ${o.countdownMs}ms linear`;
            arc.style.strokeDashoffset = String(RING);
            const end = Date.now() + o.countdownMs;
            const paint = () => {
                const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
                // Only on change: screen readers would announce every rewrite.
                const next = o.subFn ? o.subFn(left) : null;
                if (next !== null && sub.textContent !== next) sub.textContent = next;
            };
            paint();
            this.tick = setInterval(paint, 250);
        } else {
            arc.style.strokeDashoffset = o.state === 'wait' ? String(RING * 0.72) : '0';
        }

        el.classList.add('is-visible');
        if (o.hideAfter) this.timer = setTimeout(() => this.hide(), o.hideAfter);
    }

    hide() {
        this.clearTimers();
        this.sticky = false;
        this.el?.classList.remove('is-visible');
    }

    /** Hide only if it is showing this state (so a stale repair never hides a live retry). */
    hideIf(state) {
        if (this.el?.classList.contains('is-visible') && this.el.dataset.state === state) this.hide();
    }
}
