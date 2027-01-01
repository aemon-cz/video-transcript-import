'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { core } = require('../support/load.js');

const TOKEN = 'apify_api_TESTtokenTESTtokenTESTtoken0000';
const okRow = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'row-ok.json'), 'utf8'));

/** A scripted stand-in for requestUrl. Each step: { status, json } or { status, text } or { fail: true }. */
function script(steps) {
    const calls = [];
    const request = async (params) => {
        calls.push(params);
        const step = steps[calls.length - 1];
        if (!step) throw new Error('unexpected request ' + calls.length);
        if (step.fail) throw new Error('net::ERR_FAILED ' + params.headers.Authorization);
        return { status: step.status, text: step.text !== undefined ? step.text : JSON.stringify(step.json) };
    };
    return { calls, request };
}
function deps(s, clock) {
    const t = clock || { ms: 0 };
    return { request: s.request, sleep: async (ms) => { t.ms += ms; }, now: () => t.ms };
}
const run = (status, extra) => ({ data: Object.assign({ id: 'RUN123abc', status, defaultDatasetId: 'DS456def' }, extra) });

test('normalizeUrl accepts plain, <wrapped> and [text](link) forms', () => {
    assert.equal(core.normalizeUrl(' https://www.tiktok.com/@a/video/1 '), 'https://www.tiktok.com/@a/video/1');
    assert.equal(core.normalizeUrl('<https://youtu.be/abc>'), 'https://youtu.be/abc');
    assert.equal(core.normalizeUrl('[clip](https://www.instagram.com/reel/X1/)'), 'https://www.instagram.com/reel/X1/');
});

test('normalizeUrl refuses empty text, other schemes, two links and local names', () => {
    for (const bad of ['', '   ', 'tiktok video', 'file:///etc/passwd', 'javascript:alert(1)', 'ftp://a.b/c',
        'https://a.b/1 https://a.b/2', 'https://localhost/x', 'obsidian://open?vault=x']) {
        assert.throws(() => core.normalizeUrl(bad), core.UserError, bad);
    }
    assert.equal(core.looksLikeUrl('not a link'), false);
    assert.equal(core.looksLikeUrl('https://a.example/v.mp4'), true);
});

test('sanitizeSettings keeps good values and replaces bad ones with defaults', () => {
    assert.deepEqual(core.sanitizeSettings(null), core.DEFAULT_SETTINGS);
    const s = core.sanitizeSettings({ tokenSecret: ' apify ', folder: ' Clips ', timestamps: false,
        language: 'xx', onScreenText: 'yes', maxChargeUsd: '0,5', openNote: false, extra: 1 });
    assert.deepEqual(s, { tokenSecret: 'apify', folder: 'Clips', timestamps: false, language: 'auto',
        onScreenText: false, maxChargeUsd: 0.5, openNote: false });
});

test('parseCharge clamps to the allowed range and falls back on nonsense', () => {
    assert.equal(core.parseCharge('2.5', 1), 2.5);
    assert.equal(core.parseCharge(0.001, 1), core.MIN_CHARGE_USD);
    assert.equal(core.parseCharge(9999, 1), core.MAX_CHARGE_USD);
    for (const bad of ['', 'abc', -3, 0, null, undefined, NaN, Infinity]) assert.equal(core.parseCharge(bad, 1), 1);
});

test('buildInput asks for one video with segments', () => {
    assert.deepEqual(core.buildInput('https://a.example/v', core.sanitizeSettings({ language: 'de', onScreenText: true })),
        { urls: ['https://a.example/v'], maxVideosPerUrl: 1, includeSegments: true, language: 'de', extractOnScreenText: true });
});

test('fetchTranscript: start, two polls, dataset; the row comes back', async () => {
    const s = script([
        { status: 201, json: run('RUNNING') },
        { status: 200, json: run('RUNNING') },
        { status: 200, json: run('SUCCEEDED') },
        { status: 200, json: [okRow] },
    ]);
    const said = [];
    const row = await core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url,
        settings: { maxChargeUsd: 0.5 }, onStatus: (t) => said.push(t) });
    assert.equal(row.text, okRow.text);
    assert.equal(s.calls.length, 4);
    assert.equal(s.calls[0].method, 'POST');
    assert.equal(s.calls[0].url,
        'https://api.apify.com/v2/acts/aemon~video-to-text-for-ai/runs?maxTotalChargeUsd=0.5');
    assert.equal(s.calls[0].contentType, 'application/json');
    assert.deepEqual(JSON.parse(s.calls[0].body).urls, [okRow.url]);
    assert.equal(s.calls[1].url, 'https://api.apify.com/v2/actor-runs/RUN123abc?waitForFinish=60');
    assert.equal(s.calls[3].url, 'https://api.apify.com/v2/datasets/DS456def/items?clean=true&limit=10');
    assert.ok(said.length >= 3);
});

test('the token travels only in the Authorization header, only to api.apify.com', async () => {
    const s = script([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
    await core.fetchTranscript(deps(s), { token: '  ' + TOKEN + '\n', url: okRow.url, settings: {} });
    for (const c of s.calls) {
        assert.ok(c.url.startsWith('https://api.apify.com/v2/'), c.url);
        assert.equal(c.url.includes(TOKEN), false);
        assert.equal(String(c.body || '').includes(TOKEN), false);
        assert.deepEqual(c.headers, { Authorization: 'Bearer ' + TOKEN });
        assert.equal(c.throw, false);
    }
});

test('no token: no request is made', async () => {
    const s = script([]);
    await assert.rejects(core.fetchTranscript(deps(s), { token: ' ', url: okRow.url, settings: {} }), /Add your Apify token/);
    assert.equal(s.calls.length, 0);
});

test('a bad link: no request is made', async () => {
    const s = script([]);
    await assert.rejects(core.fetchTranscript(deps(s), { token: TOKEN, url: 'file:///x', settings: {} }), core.UserError);
    assert.equal(s.calls.length, 0);
});

test('HTTP errors become plain messages that never contain the token', async () => {
    const echo = { error: { type: 'x', message: 'Token ' + TOKEN + ' is not valid for user' } };
    const cases = [[401, /did not accept the token/], [402, /billing/], [403, /HTTP 403/], [404, /HTTP 404/],
        [429, /too many requests/], [500, /HTTP 500/]];
    for (const [status, pattern] of cases) {
        const s = script([{ status, json: echo }]);
        const err = await core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url, settings: {} }).catch((e) => e);
        assert.ok(err instanceof core.UserError, String(status));
        assert.match(err.message, pattern);
        assert.equal(err.message.includes(TOKEN), false, String(status));
        assert.equal(/apify_api_/.test(err.message), false, String(status));
    }
});

test('a network failure does not leak the transport error or the token', async () => {
    const s = script([{ fail: true }]);
    const err = await core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url, settings: {} }).catch((e) => e);
    assert.ok(err instanceof core.UserError);
    assert.match(err.message, /connection to api\.apify\.com failed/);
    assert.equal(err.message.includes('Bearer'), false);
    assert.equal(err.message.includes(TOKEN), false);
});

test('an answer that is not JSON is reported, not thrown raw', async () => {
    const s = script([{ status: 200, text: '<html>gateway</html>' }]);
    await assert.rejects(core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url, settings: {} }), /could not be read/);
});

test('a failed run reports its status and a redacted status message', async () => {
    const s = script([{ status: 201, json: run('FAILED', { statusMessage: 'bad ' + TOKEN }) }]);
    const err = await core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url, settings: {} }).catch((e) => e);
    assert.match(err.message, /status FAILED\. bad \[token\]/);
    assert.equal(s.calls.length, 1);
});

test('a strange run id or dataset id is never put into a request path', async () => {
    const s1 = script([{ status: 201, json: { data: { id: '../users/me', status: 'RUNNING' } } }]);
    await assert.rejects(core.fetchTranscript(deps(s1), { token: TOKEN, url: okRow.url, settings: {} }), /did not return a run/);
    assert.equal(s1.calls.length, 1);
    const s2 = script([{ status: 201, json: run('SUCCEEDED', { defaultDatasetId: 'a/b?x=1' }) }]);
    await assert.rejects(core.fetchTranscript(deps(s2), { token: TOKEN, url: okRow.url, settings: {} }), /no results/);
    assert.equal(s2.calls.length, 1);
});

test('waiting stops after 15 minutes and says the run goes on', async () => {
    const clock = { ms: 0 };
    const steps = [{ status: 201, json: run('RUNNING') }];
    for (let i = 0; i < 40; i++) steps.push({ status: 200, json: run('RUNNING') });
    const s = script(steps);
    const d = deps(s, clock);
    const inner = d.request;
    d.request = async (p) => { clock.ms += 60000; return inner(p); }; // each long poll takes a minute
    const err = await core.fetchTranscript(d, { token: TOKEN, url: okRow.url, settings: {} }).catch((e) => e);
    assert.match(err.message, /Still running after 15 minutes/);
    assert.match(err.message, /RUN123abc/);
    assert.ok(s.calls.length >= 15 && s.calls.length <= 17, 'calls: ' + s.calls.length);
});

test('pickRow: ok row wins; error row gives code and reason; empty and silent rows are refused', () => {
    assert.equal(core.pickRow([{ status: 'error', errorCode: 'PRIVATE', error: 'x' }, okRow]), okRow);
    assert.throws(() => core.pickRow([{ status: 'error', errorCode: 'PRIVATE', error: 'This video is private.' }]),
        /could not be transcribed \(PRIVATE\): This video is private\./);
    assert.throws(() => core.pickRow([]), /no rows/);
    assert.throws(() => core.pickRow({ error: 'x' }), /no rows/);
    assert.throws(() => core.pickRow([{ status: 'ok', text: '  ', hasSpeech: false }]), /No speech/);
    const screenOnly = { status: 'ok', text: '', onScreenText: ['SALE'] };
    assert.equal(core.pickRow([screenOnly]), screenOnly);
});

test('clock formats seconds', () => {
    assert.equal(core.clock(0), '0:00');
    assert.equal(core.clock(65.9), '1:05');
    assert.equal(core.clock(3725), '1:02:05');
    assert.equal(core.clock(-4), '0:00');
    assert.equal(core.clock('x'), '0:00');
});

test('timeLink only for YouTube watch and youtu.be links', () => {
    assert.equal(core.timeLink('https://www.youtube.com/watch?v=abc&t=1#x', 75.8), 'https://www.youtube.com/watch?v=abc&t=75');
    assert.equal(core.timeLink('https://youtu.be/abc', 5), 'https://youtu.be/abc?t=5');
    assert.equal(core.timeLink('https://m.youtube.com/watch?v=abc', 0), 'https://m.youtube.com/watch?v=abc&t=0');
    for (const other of ['https://www.youtube.com/shorts/abc', 'https://www.tiktok.com/@a/video/1',
        'http://www.youtube.com/watch?v=abc', 'https://youtube.com.evil.example/watch?v=abc', 'nope']) {
        assert.equal(core.timeLink(other, 5), null, other);
    }
});

test('escapeMd keeps transcript text from becoming links, tags, comments or HTML', () => {
    assert.equal(core.escapeMd('see [[Secret note]] and <script>x</script>'),
        'see \\[\\[Secret note\\]\\] and \\<script\\>x\\</script\\>');
    assert.equal(core.escapeMd('use #growth and %%hidden%% and *bold* `code`'),
        'use \\#growth and \\%\\%hidden\\%\\% and \\*bold\\* \\`code\\`');
    assert.equal(core.escapeMd('- not a list'), '\\- not a list');
    assert.equal(core.escapeMd('1. not a list'), '\\1. not a list');
    assert.equal(core.escapeMd('  two\n\nlines  '), 'two lines');
    assert.equal(core.escapeMd('price is # 5'), 'price is # 5');
});

test('paragraphs groups segments at sentence ends and caps length', () => {
    const segs = [];
    for (let i = 0; i < 30; i++) segs.push({ start: i * 3, end: i * 3 + 3, text: 'one two three four five six seven eight nine ten.' });
    const ps = core.paragraphs(segs);
    assert.equal(ps.length, 8); // 30 segments of 10 words: 7 paragraphs of 40 words and one of 20
    assert.equal(ps[0].start, 0);
    assert.equal(ps[1].start, 12);
    assert.equal(ps.map((p) => p.text.split(' ').length).join(','), '40,40,40,40,40,40,40,20');
    const noStops = [];
    for (let i = 0; i < 20; i++) noStops.push({ start: i, end: i + 1, text: 'a b c d e f g h i j' });
    assert.deepEqual(core.paragraphs(noStops).map((p) => p.text.split(' ').length), [90, 90, 20]);
    assert.deepEqual(core.paragraphs([null, { text: 5 }, { start: 1, end: 2, text: '  ' }]), []);
    assert.deepEqual(core.paragraphs(undefined), []);
});

test('splitText breaks untimed text into paragraphs', () => {
    const text = Array.from({ length: 25 }, (_, i) => 'Sentence number ' + i + ' has six words.').join(' ');
    const ps = core.splitText(text);
    assert.equal(ps.length, 3);
    assert.equal(ps.join(' '), text);
    assert.deepEqual(core.splitText(''), []);
    assert.deepEqual(core.splitText('no full stop here'), ['no full stop here']);
});

test('buildBody on the fixture row: link, timed transcript, on-screen text', () => {
    const body = core.buildBody(okRow, core.DEFAULT_SETTINGS);
    const expected = fs.readFileSync(path.join(__dirname, 'fixtures', 'row-ok.expected.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(body, expected);
});

test('a real YouTube row (run mBhRK5LQpgo4W0Pdn, 31 Dec 2026): body and properties', () => {
    const row = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'row-youtube-real.json'), 'utf8'));
    const expected = fs.readFileSync(path.join(__dirname, 'fixtures', 'row-youtube-real.expected.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(core.pickRow([row]), row);
    assert.equal(core.buildBody(row, core.DEFAULT_SETTINGS), expected);
    assert.equal((expected.match(/^\[\d+:\d\d\]\(<https:\/\/www\.youtube\.com\/watch\?v=nHBuVbGkmBY&t=\d+>\) /gm) || []).length, 3);
    assert.deepEqual(core.noteProperties(row), { source: 'https://www.youtube.com/watch?v=nHBuVbGkmBY', platform: 'youtube',
        author: 'NASA', title: "NASA's DART Mission to an Asteroid (Official Mission Trailer)", language: 'en',
        published: '2022-09-26', duration: '0:56', words: 98 });
    assert.equal(core.noteTitle(row), "NASA's DART Mission to an Asteroid (Official Mission Trailer)");
});

test('the README example is what the plugin writes for a real Instagram row (run XVR2S5mlfVzHveHE0, 1 Jan 2027)', () => {
    const row = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'row-instagram-real.json'), 'utf8'));
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
    const shown = core.buildBody(row, core.DEFAULT_SETTINGS).split(/\n\n/).filter((x) => /^\*\*0:(24|39)\*\* /.test(x));
    assert.equal(shown.length, 2);
    for (const part of shown) assert.ok(readme.includes(part), part.slice(0, 40));
    for (const [key, value] of Object.entries(core.noteProperties(row))) assert.ok(readme.includes(`\n${key}: ${value}\n`), key);
});

test('a real TikTok row without speech (run ZxPUMhZWY89MkvRem, 31 Dec 2026) is reported, not turned into an empty note', () => {
    const row = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'row-tiktok-silent-real.json'), 'utf8'));
    assert.equal(row.status, 'ok');
    assert.equal(row.hasSpeech, false);
    assert.throws(() => core.pickRow([row]), /No speech was found/);
});

test('buildBody without timestamps, and for a YouTube row with time links', () => {
    const plain = core.buildBody(okRow, Object.assign({}, core.DEFAULT_SETTINGS, { timestamps: false }));
    assert.equal(plain.includes('**0:00**'), false);
    assert.match(plain, /## Transcript\n\nHere are three things/);
    const yt = core.buildBody({ url: 'https://www.youtube.com/watch?v=abc', text: 'Hi there.',
        segments: [{ start: 61, end: 63, text: 'Hi there.' }] }, core.DEFAULT_SETTINGS);
    assert.match(yt, /\[1:01\]\(<https:\/\/www\.youtube\.com\/watch\?v=abc&t=61>\) Hi there\./);
});

test('buildBody with no segments falls back to the text; a hostile url is not linked', () => {
    const body = core.buildBody({ url: 'javascript:alert(1)', text: 'Only text here.' }, core.DEFAULT_SETTINGS);
    assert.equal(body, '## Transcript\n\nOnly text here.\n');
});

test('noteProperties keeps only real values', () => {
    assert.deepEqual(core.noteProperties(okRow), { source: okRow.url, platform: 'tiktok', author: 'creator',
        title: '3 tips for better sleep', language: 'en', published: '2026-11-10', duration: '0:47', words: 132 });
    assert.deepEqual(core.noteProperties({ url: 'x', author: '  ', durationSec: 'n', wordCount: 0, publishedAt: 'soon' }), {});
});

test('safeFileName and noteTitle give names every system accepts', () => {
    assert.equal(core.safeFileName('a/b\\c:d*e?f"g<h>i|j#k^l[m]n'), 'a b c d e f g h i j k l m n');
    assert.equal(core.safeFileName('  ..hidden. '), 'hidden');
    assert.equal(core.safeFileName('x'.repeat(200)).length, 80);
    assert.equal(core.safeFileName('line\nbreak\ttab'), 'line break tab');
    assert.equal(core.noteTitle(okRow), '3 tips for better sleep');
    assert.equal(core.noteTitle({ title: '///', caption: 'Save this #sleep' }), 'Save this sleep');
    assert.equal(core.noteTitle({ platform: 'tiktok', author: 'creator', videoId: '123' }), 'Transcript tiktok creator 123');
    assert.equal(core.noteTitle({}), 'Transcript');
});

test('freePath finds the first unused name', () => {
    const taken = new Set(['T/a.md', 'T/a 2.md']);
    assert.equal(core.freePath('T', 'a', (p) => taken.has(p)), 'T/a 3.md');
    assert.equal(core.freePath('', 'a', () => false), 'a.md');
});

test('redact removes the given token and anything shaped like an Apify token', () => {
    assert.equal(core.redact('x ' + TOKEN + ' y', TOKEN), 'x [token] y');
    assert.equal(core.redact('other apify_api_ABCdef123 here', ''), 'other [token] here');
    assert.equal(core.redact(null, TOKEN), '');
});

test('fetchTranscript tells the caller the run id and the dataset id as soon as they are known', async () => {
    const s = script([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
    const told = [];
    await core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url, settings: {}, onRun: (ids) => told.push(ids) });
    assert.deepEqual(told, [{ runId: 'RUN123abc' }, { runId: 'RUN123abc', datasetId: 'DS456def' }]);
});

test('marker: text, id, and how it is found', () => {
    let n = 0;
    const id = core.newMarkerId(() => [0, 0.5, 0.999, 0.1][n++ % 4]);
    assert.equal(id, '0iz30iz3');
    assert.match(id, /^[0-9a-z]{8}$/);
    assert.match(core.newMarkerId(), /^[0-9a-z]{8}$/);
    const m = core.markerText('abc12345');
    assert.equal(m, '%%video-transcript abc12345: on its way. If nothing arrives, delete this line.%%');
    assert.equal(core.markerInsert(m, false), '\n' + m + '\n');
    assert.equal(core.markerInsert(m, true), m + '\n');
    assert.deepEqual(core.findMarker('a\n' + m + '\nb', m), { count: 1, from: 2, to: 2 + m.length });
    assert.equal(core.findMarker('nothing', m).count, 0);
    assert.equal(core.findMarker(m + m, m).count, 2);
    assert.equal(core.findMarker(null, m).count, 0);
    assert.equal(core.findMarker(core.markerText('abc12346'), m).count, 0);
});

test('markerRemovalRange gives the note back as it was', () => {
    const m = core.markerText('abc12345');
    const cut = (text, atLineStart) => { const r = core.markerRemovalRange(text, m, atLineStart); return core.spliceText(text, r.from, r.to, ''); };
    assert.equal(cut('abc\n' + m + '\ndef', false), 'abcdef'); // put in mid-line
    assert.equal(cut('link\n' + m + '\n\nLast', false), 'link\nLast');
    assert.equal(cut(m + '\nabc', true), 'abc'); // put in at a line start
    assert.equal(cut('x\n' + m + '\nabc', true), 'x\nabc');
    assert.equal(cut('abc typed\nbefore ' + m + ' after\ndef', false), 'abc typed\nbefore  after\ndef'); // typed on the marker's line: only the marker goes
    assert.equal(cut('abc\n' + m, false), 'abc\n'); // no line break after it any more
    assert.equal(core.markerRemovalRange('none', m, false).count, 0);
    assert.equal(core.markerRemovalRange(m + '\n' + m, m, false).count, 2);
});

const go = (s) => core.fetchTranscript(deps(s), { token: TOKEN, url: okRow.url, settings: {} }).catch((e) => e);

test('the paid start is sent once and names the possible run when the answer is lost', async () => {
    for (const lost of [{ fail: true }, { status: 502, json: {} }, { status: 408, json: {} }, { status: 201, json: { data: {} } }]) {
        const s = script([lost]);
        const err = await go(s);
        assert.ok(err instanceof core.UserError);
        assert.match(err.message, /A run may have started all the same: look under Runs in Apify Console/);
        assert.equal(s.calls.length, 1);
        assert.equal(s.calls[0].url.includes('waitForFinish'), false);
    }
});

test('a clear refusal of the start does not speak of a possible run', async () => {
    for (const status of [401, 402, 403, 404, 429]) {
        const err = await go(script([{ status, json: {} }]));
        assert.ok(err instanceof core.UserError);
        assert.equal(/may have started/.test(err.message), false, String(status));
    }
});

test('a lost connection after the start is read again and no second run is started', async () => {
    const s = script([{ status: 201, json: run('RUNNING') }, { fail: true }, { status: 503, json: {} },
        { status: 429, json: {} }, { status: 200, json: run('SUCCEEDED') }, { fail: true }, { status: 200, json: [okRow] }]);
    const row = await go(s);
    assert.equal(row.text, okRow.text);
    assert.equal(s.calls.filter((c) => c.method === 'POST').length, 1);
    assert.equal(s.calls.length, 7);
});

test('when reading never works, the message names the run and warns about a second payment', async () => {
    const s = script([{ status: 201, json: run('RUNNING') }, { fail: true }, { fail: true }, { fail: true },
        { fail: true }, { fail: true }]);
    const err = await go(s);
    assert.ok(err instanceof core.UserError);
    assert.match(err.message, /run RUN123abc/);
    assert.match(err.message, /second paid run/);
    assert.equal(s.calls.length, 6);
    assert.equal(s.calls.filter((c) => c.method === 'POST').length, 1);
});

test('a clear refusal after the start is not read again, and the message still names the run', async () => {
    for (const status of [401, 403, 404]) {
        const s = script([{ status: 201, json: run('RUNNING') }, { status, json: {} }]);
        const err = await go(s);
        assert.match(err.message, /run RUN123abc/, String(status));
        assert.equal(s.calls.length, 2, String(status));
    }
});

test('too many requests after the start: five reads, and no advice to import again', async () => {
    const s = script([{ status: 201, json: run('RUNNING') }, ...Array(5).fill({ status: 429, json: {} })]);
    const err = await go(s);
    assert.match(err.message, /too many requests\. The run has started/);
    assert.equal(/Try again/.test(err.message), false);
    assert.equal(s.calls.length, 6);
});
