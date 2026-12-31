'use strict';

/*
 * Video Transcript Import
 *
 * One plain JavaScript file, no build step and no bundled libraries.
 * `core` holds everything that does not need the app, so it runs under
 * `node --test`. The plugin class at the bottom is the only part that
 * talks to the app.
 *
 * The only network host is api.apify.com. The token is read from the
 * app's secret storage at the moment of a request, is sent only in the
 * Authorization header, and is never written to a file, a note or a log.
 */

const API = 'https://api.apify.com/v2';
const ACTOR = 'aemon~video-to-text-for-ai';
const ACTOR_PAGE = 'https://apify.com/aemon/video-to-text-for-ai';
const PRICING_PAGE = 'https://apify.com/aemon/video-to-text-for-ai/pricing';
const TOKEN_PAGE = 'https://console.apify.com/settings/integrations';

const LANGUAGES = {
    auto: 'Detect automatically',
    en: 'English',
    es: 'Spanish',
    pt: 'Portuguese',
    fr: 'French',
    de: 'German',
    it: 'Italian',
    nl: 'Dutch',
};

const DEFAULT_SETTINGS = Object.freeze({
    tokenSecret: '',
    folder: 'Transcripts',
    timestamps: true,
    language: 'auto',
    onScreenText: false,
    maxChargeUsd: 1,
    openNote: true,
});

const WAIT_SECS = 60; // one long poll, the most the API allows
const MAX_WAIT_MS = 15 * 60 * 1000; // then we stop waiting; the run goes on
const POLL_PAUSE_MS = 1000;
const READ_TRIES = 5; // reads after the start are free, so they are repeated; the paid start never is
const READ_PAUSE_MS = 2000;
const MIN_CHARGE_USD = 0.05;
const MAX_CHARGE_USD = 50;
const UNFINISHED = new Set(['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING']);

/** An error whose message is written for the person and safe to show. */
class UserError extends Error {
    constructor(message) {
        super(message);
        this.name = 'UserError';
    }
}

/** The same, for an answer that leaves open what Apify did with the request. */
function unsure(message) {
    return Object.assign(new UserError(message), { unsure: true });
}

/** An error about a run that may cost money: its notice stays until it is clicked. */
function aboutPaidRun(message) {
    return Object.assign(new UserError(message), { keep: true });
}

/** Takes the token out of any text before it is shown. */
function redact(text, token) {
    let out = String(text == null ? '' : text);
    if (token) out = out.split(token).join('[token]');
    return out.replace(/apify_api_[A-Za-z0-9]+/g, '[token]');
}

function normalizeUrl(input) {
    let raw = String(input == null ? '' : input).trim();
    const wrapped = raw.match(/^<(.+)>$/) || raw.match(/^\[[^\]]*\]\((.+)\)$/);
    if (wrapped) raw = wrapped[1].trim();
    if (!raw) throw new UserError('Paste a video link first.');
    if (raw.length > 2000 || /\s/.test(raw)) throw new UserError('That does not look like one link.');
    let url;
    try {
        url = new URL(raw);
    } catch (e) {
        throw new UserError('That does not look like a link. It should start with https://');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new UserError('Only http and https links can be transcribed.');
    }
    if (!url.hostname.includes('.')) throw new UserError('That does not look like a public link.');
    return url.href;
}

function looksLikeUrl(text) {
    try {
        normalizeUrl(text);
        return true;
    } catch (e) {
        return false;
    }
}

function sanitizeSettings(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS);
    const r = raw && typeof raw === 'object' ? raw : {};
    if (typeof r.tokenSecret === 'string') s.tokenSecret = r.tokenSecret.trim();
    if (typeof r.folder === 'string') s.folder = r.folder.trim();
    if (typeof r.timestamps === 'boolean') s.timestamps = r.timestamps;
    if (typeof r.onScreenText === 'boolean') s.onScreenText = r.onScreenText;
    if (typeof r.openNote === 'boolean') s.openNote = r.openNote;
    if (typeof r.language === 'string' && Object.prototype.hasOwnProperty.call(LANGUAGES, r.language)) {
        s.language = r.language;
    }
    s.maxChargeUsd = parseCharge(r.maxChargeUsd, DEFAULT_SETTINGS.maxChargeUsd);
    return s;
}

/** A spending limit between MIN and MAX, or the fallback when the text is not a number. */
function parseCharge(value, fallback) {
    const n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).replace(',', '.'));
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.round(Math.min(MAX_CHARGE_USD, Math.max(MIN_CHARGE_USD, n)) * 100) / 100;
}

function buildInput(url, settings) {
    return {
        urls: [url],
        maxVideosPerUrl: 1,
        includeSegments: true,
        language: settings.language,
        extractOnScreenText: settings.onScreenText === true,
    };
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch (e) {
        return null;
    }
}

function apiError(status, bodyText, token) {
    const body = parseJson(bodyText);
    const detail = body && body.error && typeof body.error.message === 'string'
        ? ' Apify says: ' + redact(body.error.message, token).slice(0, 200)
        : '';
    if (status === 401) return new UserError('Apify did not accept the token. Check the secret chosen in the settings.');
    if (status === 402) return new UserError('Apify refused the run for billing reasons (HTTP 402).' + detail);
    if (status === 403) return new UserError('Apify refused the request (HTTP 403).' + detail);
    if (status === 404) return new UserError('Apify could not find the Actor or the run (HTTP 404).' + detail);
    if (status === 429) return Object.assign(new UserError('Apify is receiving too many requests. Try again in a minute.'), { busy: true });
    const other = 'Apify answered HTTP ' + status + '.' + detail;
    return status >= 500 || status === 408 || !status ? unsure(other) : new UserError(other);
}

/**
 * Sends one request. `request` is the app's requestUrl (or a stand-in):
 * it gets { url, method, headers, contentType, body, throw: false } and
 * resolves to { status, text }.
 */
async function call(request, token, method, path, body) {
    const params = {
        url: API + path,
        method,
        headers: { Authorization: 'Bearer ' + token },
        throw: false,
    };
    if (body !== undefined) {
        params.contentType = 'application/json';
        params.body = JSON.stringify(body);
    }
    let res;
    try {
        res = await request(params);
    } catch (e) {
        throw unsure('The connection to api.apify.com failed.');
    }
    const status = Number(res && res.status);
    const text = res && typeof res.text === 'string' ? res.text : '';
    if (!(status >= 200 && status < 300)) throw apiError(status, text, token);
    const json = parseJson(text);
    if (json === null) throw unsure('Apify sent an answer that could not be read.');
    return json;
}

/**
 * Starts the paid run, once. The request does not wait for the end of the run,
 * so it is short. If it still fails without a clear refusal, the run may exist.
 */
async function startRun(deps, token, path, input) {
    const hint = ' A run may have started all the same: look under Runs in Apify Console before you import this link again, '
        + 'because a second run is paid again.';
    let run;
    try {
        run = (await call(deps.request, token, 'POST', path, input)).data;
    } catch (e) {
        throw e && e.unsure ? aboutPaidRun(e.message + hint) : e;
    }
    if (!run || typeof run.id !== 'string' || !/^[A-Za-z0-9]+$/.test(run.id)) {
        throw aboutPaidRun('Apify did not return a run.' + hint);
    }
    return run;
}

/** Reads something about a run that has started. Reading is free, so a failed connection or a 429 is tried again. */
async function readAfterStart(deps, token, path, runId) {
    for (let i = 1; ; i++) {
        try {
            return await call(deps.request, token, 'GET', path);
        } catch (e) {
            if (e && (e.unsure || e.busy) && i < READ_TRIES) {
                await deps.sleep(READ_PAUSE_MS * i);
                continue;
            }
            const why = e && e.busy ? 'Apify is receiving too many requests.' : e instanceof UserError ? e.message : 'The run could not be read.';
            throw aboutPaidRun(why
                + ' The run has started and may be charged (run ' + runId
                + '). Its result is under Runs in Apify Console; importing the link again starts a second paid run.');
        }
    }
}

/**
 * Starts one run of the Actor for one link, waits for it and returns the row.
 * deps: { request, sleep(ms), now() } ; args: { token, url, settings, onStatus }
 */
async function fetchTranscript(deps, args) {
    const token = String(args.token || '').trim();
    if (!token) {
        throw new UserError('Add your Apify token first: Settings, Video Transcript Import, Apify token.');
    }
    const url = normalizeUrl(args.url);
    const settings = sanitizeSettings(args.settings);
    const say = typeof args.onStatus === 'function' ? args.onStatus : () => {};
    const now = deps.now || (() => Date.now());
    const started = now();

    say('Starting the transcript run…');
    const startPath = '/acts/' + ACTOR + '/runs?maxTotalChargeUsd=' + settings.maxChargeUsd;
    let run = await startRun(deps, token, startPath, buildInput(url, settings));
    const runId = run.id;
    const tell = typeof args.onRun === 'function' ? args.onRun : () => {};
    tell({ runId });

    while (UNFINISHED.has(run.status)) {
        if (now() - started > MAX_WAIT_MS) {
            throw aboutPaidRun('Still running after ' + Math.round(MAX_WAIT_MS / 60000)
                + ' minutes. The run goes on in your Apify account (run ' + runId
                + '); its result is under Runs in Apify Console.');
        }
        say('Transcribing… ' + clock((now() - started) / 1000));
        await deps.sleep(POLL_PAUSE_MS);
        run = (await readAfterStart(deps, token, '/actor-runs/' + runId + '?waitForFinish=' + WAIT_SECS, runId)).data;
        if (!run) throw new UserError('Apify did not return the run.');
    }
    if (run.status !== 'SUCCEEDED') {
        const why = typeof run.statusMessage === 'string' && run.statusMessage
            ? ' ' + redact(run.statusMessage, token).slice(0, 200)
            : '';
        throw new UserError('The run ended with status ' + redact(run.status, token) + '.' + why);
    }
    const datasetId = run.defaultDatasetId;
    if (typeof datasetId !== 'string' || !/^[A-Za-z0-9]+$/.test(datasetId)) {
        throw new UserError('The run has no results.');
    }
    tell({ runId, datasetId });
    say('Reading the transcript…');
    const rows = await readAfterStart(deps, token, '/datasets/' + datasetId + '/items?clean=true&limit=10', runId);
    return pickRow(rows);
}

function pickRow(rows) {
    if (!Array.isArray(rows) || rows.length === 0) throw new UserError('The run returned no rows for this link.');
    const ok = rows.find((r) => r && r.status === 'ok');
    if (ok) {
        const hasText = typeof ok.text === 'string' && ok.text.trim() !== '';
        const hasScreen = Array.isArray(ok.onScreenText) && ok.onScreenText.length > 0;
        if (!hasText && !hasScreen) throw new UserError('No speech was found in this video.');
        return ok;
    }
    const bad = rows.find((r) => r && typeof r === 'object') || {};
    const code = typeof bad.errorCode === 'string' && bad.errorCode ? ' (' + bad.errorCode.slice(0, 40) + ')' : '';
    const msg = typeof bad.error === 'string' && bad.error ? bad.error.slice(0, 200) : 'No reason was given.';
    throw new UserError('This link could not be transcribed' + code + ': ' + msg);
}

// ---------- turning a row into a note ----------

function clock(seconds) {
    let s = Number(seconds);
    if (!Number.isFinite(s) || s < 0) s = 0;
    const total = Math.floor(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor(total / 60) % 60;
    const sec = String(total % 60).padStart(2, '0');
    return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec;
}

/** For a YouTube watch or youtu.be link: the same link at that second. Otherwise null. */
function timeLink(videoUrl, seconds) {
    let u;
    try {
        u = new URL(String(videoUrl));
    } catch (e) {
        return null;
    }
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    const isWatch = host === 'youtube.com' && u.pathname === '/watch' && u.searchParams.has('v');
    const isShort = host === 'youtu.be' && u.pathname.length > 1;
    if (u.protocol !== 'https:' || (!isWatch && !isShort)) return null;
    u.searchParams.set('t', String(Math.max(0, Math.floor(Number(seconds) || 0))));
    u.hash = '';
    return u.href;
}

/** Keeps transcript text from turning into links, tags, comments or HTML in a note. */
function escapeMd(text) {
    return String(text == null ? '' : text)
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\\/g, '\\\\')
        .replace(/([<>[\]*_`|~$^=])/g, '\\$1')
        .replace(/%%/g, '\\%\\%')
        .replace(/#(?=[^\s#])/g, '\\#')
        .replace(/^([-+]|\d+[.)])(?=\s)/, '\\$1')
        .replace(/^#/, '\\#');
}

function countWords(text) {
    const t = String(text).trim();
    return t ? t.split(/\s+/).length : 0;
}

/** Groups timed segments into paragraphs of roughly 40 to 90 words. */
function paragraphs(segments) {
    const out = [];
    let cur = null;
    let lastEnd = 0;
    for (const seg of Array.isArray(segments) ? segments : []) {
        if (!seg || typeof seg.text !== 'string') continue;
        const text = seg.text.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const start = Number.isFinite(Number(seg.start)) ? Number(seg.start) : lastEnd;
        if (cur) {
            const words = countWords(cur.text);
            const sentenceEnd = /[.!?…]["')\]]?$/.test(cur.text);
            const longGap = start - lastEnd > 4;
            if (words >= 90 || (words >= 40 && (sentenceEnd || longGap))) {
                out.push(cur);
                cur = null;
            }
        }
        if (!cur) cur = { start, text };
        else cur.text += ' ' + text;
        lastEnd = Number.isFinite(Number(seg.end)) ? Number(seg.end) : start;
    }
    if (cur) out.push(cur);
    return out;
}

/** Splits untimed text into paragraphs of roughly 60 to 90 words at sentence ends. */
function splitText(text) {
    const sentences = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().match(/[^.!?…]+[.!?…]*["')\]]?\s*/g) || [];
    const out = [];
    let cur = '';
    for (const s of sentences) {
        cur += s;
        if (countWords(cur) >= 60) {
            out.push(cur.trim());
            cur = '';
        }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function httpLink(value) {
    try {
        const u = new URL(String(value));
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch (e) {
        return null;
    }
}

/** The Markdown that goes into the note, without properties. */
function buildBody(row, settings) {
    const lines = [];
    const link = httpLink(row.url);
    if (link) lines.push('[Open the video](<' + link.replace(/[<>]/g, encodeURIComponent) + '>)', '');

    const timed = paragraphs(row.segments);
    const useTimes = settings.timestamps !== false && timed.length > 0;
    const blocks = [];
    if (useTimes) {
        for (const p of timed) {
            const at = link ? timeLink(link, p.start) : null;
            const stamp = at ? '[' + clock(p.start) + '](<' + at + '>)' : '**' + clock(p.start) + '**';
            blocks.push(stamp + ' ' + escapeMd(p.text));
        }
    } else {
        const source = timed.length > 0 ? timed.map((p) => p.text) : splitText(row.text);
        for (const p of source) blocks.push(escapeMd(p));
    }
    if (blocks.length > 0) {
        lines.push('## Transcript', '');
        for (const b of blocks) lines.push(b, '');
    }

    const screen = (Array.isArray(row.onScreenText) ? row.onScreenText : [])
        .filter((t) => typeof t === 'string' && t.trim() !== '');
    if (screen.length > 0) {
        lines.push('## On-screen text', '');
        for (const t of screen) lines.push('- ' + escapeMd(t));
        lines.push('');
    }
    return lines.join('\n');
}

function cleanValue(value, max) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** The note's properties. Only values the row really has. */
function noteProperties(row) {
    const p = {};
    const link = httpLink(row.url);
    if (link) p.source = link;
    for (const key of ['platform', 'author', 'title', 'language']) {
        const v = cleanValue(row[key], 300);
        if (v) p[key] = v;
    }
    const published = cleanValue(row.publishedAt, 40);
    if (/^\d{4}-\d{2}-\d{2}/.test(published)) p.published = published.slice(0, 10);
    if (Number.isFinite(row.durationSec) && row.durationSec > 0) p.duration = clock(row.durationSec);
    if (Number.isFinite(row.wordCount) && row.wordCount > 0) p.words = Math.round(row.wordCount);
    return p;
}

/** A file name that every desktop and mobile system accepts. */
function safeFileName(name) {
    const cleaned = String(name == null ? '' : name)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/[\\/:*?"<>|#^[\]]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
        .replace(/[. ]+$/, '')
        .replace(/^[. ]+/, '');
    return cleaned;
}

function noteTitle(row) {
    const fromTitle = safeFileName(row.title) || safeFileName(row.caption);
    if (fromTitle) return fromTitle;
    const parts = ['Transcript', cleanValue(row.platform, 30), cleanValue(row.author, 40), cleanValue(row.videoId, 40)];
    return safeFileName(parts.filter(Boolean).join(' ')) || 'Transcript';
}

/** First free path "folder/name.md", "folder/name 2.md", … ; exists(path) answers true or false. */
function freePath(folder, name, exists) {
    const dir = folder ? folder + '/' : '';
    let path = dir + name + '.md';
    for (let n = 2; exists(path) && n < 1000; n++) path = dir + name + ' ' + n + '.md';
    return path;
}

// ---------- the marker that holds the place in a note ----------

/** A short id of our own for one import (the Apify run does not exist yet when the marker goes in). */
function newMarkerId(random) {
    const r = typeof random === 'function' ? random : Math.random;
    let id = '';
    while (id.length < 8) id += Math.floor(r() * 36).toString(36);
    return id;
}

/** A comment line: hidden in reading view, and it says what to do if it is ever left behind. */
function markerText(id) {
    return '%%video-transcript ' + id + ': on its way. If nothing arrives, delete this line.%%';
}

/** What goes into the note at the cursor: the marker on a line of its own. */
function markerInsert(marker, atLineStart) {
    return (atLineStart ? '' : '\n') + marker + '\n';
}

/** Where the marker is now. count is how often it occurs; from and to are set only when it occurs once. */
function findMarker(text, marker) {
    const value = String(text == null ? '' : text);
    const first = value.indexOf(marker);
    if (first < 0) return { count: 0, from: -1, to: -1 };
    if (value.indexOf(marker, first + marker.length) >= 0) return { count: 2, from: -1, to: -1 };
    return { count: 1, from: first, to: first + marker.length };
}

/**
 * The range to delete when an import fails: the marker and the line breaks that were put in with it,
 * as far as they are still there, so the note reads as it did before.
 */
function markerRemovalRange(text, marker, atLineStart) {
    const value = String(text == null ? '' : text);
    const found = findMarker(value, marker);
    if (found.count !== 1) return found;
    let { from, to } = found;
    const lineEndsAfter = value[to] === '\n';
    const lineStartsBefore = from === 0 || value[from - 1] === '\n';
    if (lineEndsAfter && lineStartsBefore) {
        to += 1;
        if (!atLineStart && from > 0) from -= 1;
    }
    return { count: 1, from, to };
}

/** The same edit on plain text, for a note that is not open in an editor. */
function spliceText(text, from, to, insert) {
    return text.slice(0, from) + insert + text.slice(to);
}

const core = {
    API, ACTOR, ACTOR_PAGE, PRICING_PAGE, TOKEN_PAGE, LANGUAGES, DEFAULT_SETTINGS,
    MAX_WAIT_MS, WAIT_SECS, MIN_CHARGE_USD, MAX_CHARGE_USD,
    UserError, redact, normalizeUrl, looksLikeUrl, sanitizeSettings, parseCharge, buildInput,
    apiError, call, fetchTranscript, pickRow, clock, timeLink, escapeMd, paragraphs, splitText,
    buildBody, noteProperties, safeFileName, noteTitle, freePath,
    newMarkerId, markerText, markerInsert, findMarker, markerRemovalRange, spliceText,
};

// ---------- the plugin ----------

const obsidian = require('obsidian');

/**
 * One change to an open note, kept apart from the person's own typing in the undo history:
 * one Undo takes back our change and nothing they typed just before or after it.
 * The app's editor is CodeMirror; where its history module can be reached the change is marked
 * as a step of its own, otherwise an origin of our own does most of that.
 */
function editAlone(editor, from, to, text) {
    let alone = null;
    try {
        const commands = require('@codemirror/commands');
        alone = commands && commands.isolateHistory ? commands.isolateHistory.of('full') : null;
    } catch (e) {
        alone = null;
    }
    if (alone && editor.cm && typeof editor.cm.dispatch === 'function') {
        try {
            editor.cm.dispatch({ changes: { from, to, insert: text }, annotations: alone, userEvent: 'video-transcript' });
            return;
        } catch (e) {
            // Use the documented way below.
        }
    }
    editor.replaceRange(text, editor.offsetToPos(from), editor.offsetToPos(to), 'video-transcript');
}

class LinkModal extends obsidian.Modal {
    constructor(app, title, prefill, onSubmit) {
        super(app);
        this.title = title;
        this.value = prefill || '';
        this.onSubmit = onSubmit;
    }

    onOpen() {
        const { contentEl } = this;
        this.setTitle(this.title);
        const submit = () => {
            const value = this.value;
            this.close();
            this.onSubmit(value);
        };
        new obsidian.Setting(contentEl)
            .setName('Video link')
            .setDesc('TikTok, Instagram, YouTube, X, Facebook, or a direct audio or video file.')
            .addText((text) => {
                text.setPlaceholder('https://').setValue(this.value).onChange((v) => {
                    this.value = v;
                });
                text.inputEl.addEventListener('keydown', (evt) => {
                    if (evt.key === 'Enter' && !evt.isComposing) {
                        evt.preventDefault();
                        submit();
                    }
                });
            });
        contentEl.createEl('p', {
            cls: 'setting-item-description',
            text: 'This starts a paid run of the Video to Text Actor in your own Apify account.',
        });
        new obsidian.Setting(contentEl).addButton((btn) => btn.setButtonText('Get transcript').setCta().onClick(submit));
    }

    onClose() {
        this.contentEl.empty();
    }
}

class SettingsTab extends obsidian.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        const plugin = this.plugin;
        containerEl.empty();

        const intro = containerEl.createEl('p', { cls: 'setting-item-description' });
        intro.appendText('Transcripts are made by the Video to Text Actor on Apify, which is published by Aemon, '
            + 'the author of this plugin. Each import is a run in your own Apify account and Apify charges that account for it. ');
        intro.createEl('a', { text: 'Pricing', href: PRICING_PAGE });
        intro.appendText('.');

        const tokenDesc = createFragment((frag) => {
            frag.appendText('Choose or create a secret that holds your Apify API token. '
                + 'Only the name of the secret is saved with the settings. ');
            frag.createEl('a', { text: 'Where to find the token', href: TOKEN_PAGE });
            frag.appendText('.');
        });
        new obsidian.Setting(containerEl)
            .setName('Apify token')
            .setDesc(tokenDesc)
            .addComponent((el) => new obsidian.SecretComponent(this.app, el)
                .setValue(plugin.settings.tokenSecret)
                .onChange(async (value) => {
                    plugin.settings.tokenSecret = typeof value === 'string' ? value.trim() : '';
                    await plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('Spending limit for one import')
            .setDesc('In US dollars. Apify stops the run when its charges reach this amount. '
                + 'Between ' + MIN_CHARGE_USD + ' and ' + MAX_CHARGE_USD + '.')
            .addText((text) => text
                .setValue(String(plugin.settings.maxChargeUsd))
                .onChange(async (value) => {
                    plugin.settings.maxChargeUsd = parseCharge(value, DEFAULT_SETTINGS.maxChargeUsd);
                    await plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('Folder for new notes')
            .setDesc('Created when it does not exist. Leave empty for the top of the vault.')
            .addText((text) => text
                .setPlaceholder('Transcripts')
                .setValue(plugin.settings.folder)
                .onChange(async (value) => {
                    plugin.settings.folder = value.trim();
                    await plugin.saveSettings();
                }));

        new obsidian.Setting(containerEl)
            .setName('Timestamps')
            .setDesc('Start each paragraph with its time. On YouTube the time links to that moment.')
            .addToggle((toggle) => toggle.setValue(plugin.settings.timestamps).onChange(async (value) => {
                plugin.settings.timestamps = value;
                await plugin.saveSettings();
            }));

        new obsidian.Setting(containerEl)
            .setName('Spoken language')
            .setDesc('Pick a language only when automatic detection gets it wrong.')
            .addDropdown((drop) => {
                for (const code of Object.keys(LANGUAGES)) drop.addOption(code, LANGUAGES[code]);
                drop.setValue(plugin.settings.language).onChange(async (value) => {
                    plugin.settings.language = value;
                    plugin.settings = sanitizeSettings(plugin.settings);
                    await plugin.saveSettings();
                });
            });

        new obsidian.Setting(containerEl)
            .setName('Read on-screen text')
            .setDesc('Also list the text shown in the video, such as captions and titles. '
                + 'The Actor charges for this separately.')
            .addToggle((toggle) => toggle.setValue(plugin.settings.onScreenText).onChange(async (value) => {
                plugin.settings.onScreenText = value;
                await plugin.saveSettings();
            }));

        new obsidian.Setting(containerEl)
            .setName('Open the note after import')
            .addToggle((toggle) => toggle.setValue(plugin.settings.openNote).onChange(async (value) => {
                plugin.settings.openNote = value;
                await plugin.saveSettings();
            }));
    }
}

class VideoTranscriptImport extends obsidian.Plugin {
    async onload() {
        this.settings = sanitizeSettings(await this.loadData());
        this.busy = false;

        this.addCommand({
            id: 'create-note',
            name: 'Create note from video link',
            callback: () => this.ask('note', null),
        });
        this.addCommand({
            id: 'insert-at-cursor',
            name: 'Insert transcript at cursor',
            editorCallback: (editor, ctx) => this.ask('insert', editor, ctx),
        });
        this.addSettingTab(new SettingsTab(this.app, this));
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    /** The token, read from secret storage each time it is needed. Never kept on the plugin. */
    readToken() {
        const name = this.settings.tokenSecret;
        const store = this.app.secretStorage;
        if (!name || !store) return '';
        const value = store.getSecret(name);
        return typeof value === 'string' ? value.trim() : '';
    }

    ask(mode, editor, ctx) {
        const active = editor || (this.app.workspace.activeEditor && this.app.workspace.activeEditor.editor) || null;
        const selection = active ? String(active.getSelection() || '').trim() : '';
        const prefill = looksLikeUrl(selection) ? normalizeUrl(selection) : '';
        const title = mode === 'insert' ? 'Insert transcript at cursor' : 'Create note from video link';
        // The cursor is read now, because the link box takes it away. Nothing can change the note
        // while the box is open, so the place is still right when the marker goes in.
        const file = ctx && ctx.file ? ctx.file : null;
        const place = mode === 'insert' && editor && file ? { editor, file, pos: editor.getCursor('to') } : null;
        new LinkModal(this.app, title, prefill, (value) => {
            void this.run(mode, value, place);
        }).open();
    }

    /**
     * Puts the marker line into the note. From here on the place is found by the marker's text,
     * so it follows everything the person types, deletes, renames or closes during the run.
     * Returns what is needed to find it again, or null when it could not be put in.
     */
    placeMarker(place) {
        try {
            const { editor, file, pos } = place;
            const marker = markerText(newMarkerId());
            const atLineStart = pos.ch === 0;
            const insert = markerInsert(marker, atLineStart);
            const at = editor.posToOffset(pos);
            editAlone(editor, at, at, insert);
            // The cursor goes to the line below the marker, so further typing is not glued to it.
            editor.setCursor(editor.offsetToPos(at + insert.length));
            return { file, marker, atLineStart };
        } catch (e) {
            return null;
        }
    }

    /** The editor that shows this note for editing right now, if any. A renamed note keeps its file object. */
    editorFor(file) {
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const view = leaf.view;
            if (view && view.file === file && view.editor && typeof view.getMode === 'function' && view.getMode() === 'source') {
                return view.editor;
            }
        }
        return null;
    }

    /**
     * Replaces the marker (or, for a removal, the range around it) by text: in the open editor,
     * or in the file when the note is closed or shown for reading only. True when exactly one marker was replaced.
     */
    async swapMarker(target, text, removal) {
        const range = (value) => (removal
            ? markerRemovalRange(value, target.marker, target.atLineStart)
            : findMarker(value, target.marker));
        const editor = this.editorFor(target.file);
        if (editor) {
            const found = range(editor.getValue());
            if (found.count !== 1) return false;
            editAlone(editor, found.from, found.to, text);
            return true;
        }
        let done = false;
        await this.app.vault.process(target.file, (data) => {
            const found = range(data);
            if (found.count !== 1) return data;
            done = true;
            return spliceText(data, found.from, found.to, text);
        });
        return done;
    }

    /** Takes the marker out again after a failed import. Never throws. */
    async clearMarker(target) {
        if (!target) return;
        try {
            await this.swapMarker(target, '', true);
        } catch (e) {
            // The marker's own text says that it may be deleted.
        }
    }

    async run(mode, link, place) {
        if (this.busy) {
            new obsidian.Notice('One transcript is already on its way. Wait for it to finish.');
            return null;
        }
        const token = this.readToken();
        let notice = null;
        let target = null;
        const ids = {};
        this.busy = true;
        try {
            const url = normalizeUrl(link);
            if (!token) {
                throw new UserError('Add your Apify token first: Settings, Video Transcript Import, Apify token.');
            }
            notice = new obsidian.Notice('Starting the transcript run…', 0);
            if (mode === 'insert' && place) target = this.placeMarker(place);
            const row = await fetchTranscript(
                {
                    request: (params) => obsidian.requestUrl(params),
                    sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
                    now: () => Date.now(),
                },
                {
                    token,
                    url,
                    settings: this.settings,
                    onStatus: (text) => notice && notice.setMessage(text),
                    onRun: (found) => Object.assign(ids, found),
                },
            );
            // From here on the run is paid for: the text must end up somewhere.
            const file = await this.deliver(mode, row, target);
            notice.hide();
            if (file === undefined) {
                new obsidian.Notice('The transcript could not be written into the vault, but it is not lost. '
                    + 'It is in your Apify Console: run ' + ids.runId + ', dataset ' + ids.datasetId
                    + '. Click this message to close it.', 0);
                return null;
            }
            new obsidian.Notice(mode === 'insert' && file
                ? 'The place for the transcript was no longer there, so it is in a new note.'
                : 'Transcript added.', mode === 'insert' && file ? 8000 : undefined);
            return file;
        } catch (err) {
            if (notice) notice.hide();
            await this.clearMarker(target);
            const message = err instanceof UserError
                ? err.message
                : 'The transcript could not be added: ' + (err && err.message ? err.message : 'unknown error');
            const keep = err instanceof UserError && err.keep === true;
            new obsidian.Notice(redact(message, token) + (keep ? ' Click this message to close it.' : ''), keep ? 0 : 12000);
            return null;
        } finally {
            this.busy = false;
        }
    }

    /**
     * Writes the transcript. Returns null when it went into the note at the marker, the new file when a
     * note was made, and undefined when nothing could be written at all. Never throws.
     */
    async deliver(mode, row, target) {
        let body = '';
        try {
            body = buildBody(row, this.settings);
            if (mode === 'insert' && target && await this.swapMarker(target, body.replace(/\n$/, ''), false)) return null;
        } catch (e) {
            // Fall through to a new note.
        }
        try {
            const file = await this.createNote(row, body);
            if (mode === 'insert') await this.clearMarker(target);
            return file;
        } catch (e) {
            return undefined;
        }
    }

    async createNote(row, body) {
        const vault = this.app.vault;
        const folder = this.settings.folder ? obsidian.normalizePath(this.settings.folder) : '';
        if (folder && folder !== '/') {
            let path = '';
            for (const part of folder.split('/')) {
                path = path ? path + '/' + part : part;
                if (!vault.getAbstractFileByPath(path)) await vault.createFolder(path);
            }
        }
        const dir = folder === '/' ? '' : folder;
        const path = freePath(dir, noteTitle(row), (p) => vault.getAbstractFileByPath(p) !== null);
        const file = await vault.create(path, body);
        const props = noteProperties(row);
        if (Object.keys(props).length > 0) {
            await this.app.fileManager.processFrontMatter(file, (fm) => {
                for (const key of Object.keys(props)) fm[key] = props[key];
            });
        }
        if (this.settings.openNote) {
            // Not awaited: in the app, opening can take seconds, and the import is already done.
            Promise.resolve(this.app.workspace.getLeaf(false).openFile(file)).catch(() => {});
        }
        return file;
    }
}

module.exports = VideoTranscriptImport;
module.exports.default = VideoTranscriptImport;
module.exports.core = core;
