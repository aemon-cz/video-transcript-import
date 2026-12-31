'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Plugin, core, stub } = require('../support/load.js');
const { FakeEditor } = require('../support/fake-editor.js');

const TOKEN = 'apify_api_TESTtokenTESTtokenTESTtoken0000';
const okRow = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'row-ok.json'), 'utf8'));
const run = (status) => ({ data: { id: 'RUN123abc', status, defaultDatasetId: 'DS456def' } });

globalThis.window = { setTimeout: (fn) => setTimeout(fn, 0) };
globalThis.createFragment = (fill) => { const frag = stub.__el('fragment'); fill(frag); return frag; };

function fakeApp(secrets) {
    const files = new Map(); // path -> { path, content, frontmatter } ; folders have folder: true
    const opened = [];
    const secretReads = [];
    const leaves = [];
    const app = {
        files, opened, secretReads, leaves,
        vault: {
            getAbstractFileByPath: (p) => files.get(p) || null,
            createFolder: async (p) => { files.set(p, { path: p, folder: true }); },
            process: async (file, fn) => {
                if (files.get(file.path) !== file) throw new Error('File not found.');
                file.content = fn(file.content);
                return file.content;
            },
            create: async (p, content) => {
                if (files.has(p)) throw new Error('File already exists.');
                const file = { path: p, content, frontmatter: {} };
                files.set(p, file);
                return file;
            },
        },
        // as in the app: the file object stays the same when a note is renamed
        rename: (file, to) => { files.delete(file.path); file.path = to; files.set(to, file); },
        fileManager: { processFrontMatter: async (file, fn) => { fn(file.frontmatter); } },
        workspace: { activeEditor: null, getLeavesOfType: (type) => (type === 'markdown' ? leaves : []), getLeaf: () => ({ openFile: async (f) => { opened.push(f.path); } }) },
        secretStorage: { getSecret: (id) => { secretReads.push(id); return Object.prototype.hasOwnProperty.call(secrets, id) ? secrets[id] : null; } },
    };
    return app;
}

function answers(steps) {
    const calls = [];
    stub.__state.requestUrl = async (params) => {
        calls.push(params);
        const step = steps[calls.length - 1];
        if (!step) throw new Error('unexpected request');
        return { status: step.status, text: JSON.stringify(step.json) };
    };
    return calls;
}

async function loaded(app, stored) {
    stub.__notices.length = 0;
    const plugin = new Plugin(app, { id: 'video-transcript-import' });
    plugin.stored = stored === undefined ? { tokenSecret: 'apify-token' } : stored;
    await plugin.onload();
    return plugin;
}
const shown = () => stub.__notices.flatMap((n) => n.messages).join('\n');

test('onload registers two commands without hotkeys and one settings tab', async () => {
    const plugin = await loaded(fakeApp({}));
    assert.deepEqual(plugin.commands.map((c) => c.id), ['create-note', 'insert-at-cursor']);
    for (const c of plugin.commands) {
        assert.equal(c.hotkeys, undefined);
        assert.equal(c.id.includes('video-transcript-import'), false);
    }
    assert.equal(typeof plugin.commands[0].callback, 'function');
    assert.equal(typeof plugin.commands[1].editorCallback, 'function');
    assert.equal(plugin.settingTabs.length, 1);
});

test('create note: the file, its properties and the opened note', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    const calls = answers([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
    const file = await plugin.run('note', okRow.url, null);
    assert.equal(file.path, 'Transcripts/3 tips for better sleep.md');
    assert.equal(app.files.get('Transcripts').folder, true);
    assert.equal(file.content, core.buildBody(okRow, core.DEFAULT_SETTINGS));
    assert.deepEqual(file.frontmatter, core.noteProperties(okRow));
    assert.deepEqual(app.opened, ['Transcripts/3 tips for better sleep.md']);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.Authorization, 'Bearer ' + TOKEN);
    assert.match(shown(), /Transcript added\./);
    assert.equal(plugin.busy, false);
});

test('the token is nowhere but the request header: not in settings, notes, notices or on the plugin', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    answers([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
    await plugin.run('note', okRow.url, null);
    await plugin.saveSettings();
    const everything = JSON.stringify([plugin.saved, plugin.settings, [...app.files.values()], stub.__notices,
        Object.keys(plugin).map((k) => (typeof plugin[k] === 'string' ? plugin[k] : ''))]);
    assert.equal(everything.includes(TOKEN), false);
    assert.equal(plugin.saved.at(-1).tokenSecret, 'apify-token');
    assert.deepEqual(Object.keys(plugin.saved.at(-1)).sort(),
        ['folder', 'language', 'maxChargeUsd', 'onScreenText', 'openNote', 'timestamps', 'tokenSecret']);
});

test('no console output during a successful and a failed import', async () => {
    const seen = [];
    const original = {};
    for (const k of ['log', 'info', 'warn', 'error', 'debug']) { original[k] = console[k]; console[k] = (...a) => seen.push([k, ...a]); }
    try {
        const plugin = await loaded(fakeApp({ 'apify-token': TOKEN }));
        answers([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
        await plugin.run('note', okRow.url, null);
        answers([{ status: 401, json: { error: { message: 'bad ' + TOKEN } } }]);
        await plugin.run('note', okRow.url, null);
    } finally {
        for (const k of Object.keys(original)) console[k] = original[k];
    }
    assert.deepEqual(seen, []);
});

test('no secret chosen, or an empty secret: a notice and no request', async () => {
    for (const [stored, secrets] of [[{}, {}], [{ tokenSecret: 'apify-token' }, {}], [{ tokenSecret: 'apify-token' }, { 'apify-token': '  ' }]]) {
        const app = fakeApp(secrets);
        const plugin = await loaded(app, stored);
        const calls = answers([]);
        assert.equal(await plugin.run('note', okRow.url, null), null);
        assert.equal(calls.length, 0);
        assert.match(shown(), /Add your Apify token first/);
        assert.equal(app.files.size, 0);
    }
});

test('a bad link: a notice, no request, no file', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    const calls = answers([]);
    assert.equal(await plugin.run('note', 'not a link', null), null);
    assert.equal(calls.length, 0);
    assert.equal(app.files.size, 0);
    assert.match(shown(), /does not look like/);
});

test('an API error shows a redacted notice and leaves the vault alone', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    answers([{ status: 403, json: { error: { message: 'token ' + TOKEN + ' lacks permission' } } }]);
    assert.equal(await plugin.run('note', okRow.url, null), null);
    assert.equal(app.files.size, 0);
    assert.match(shown(), /HTTP 403/);
    assert.equal(shown().includes(TOKEN), false);
    assert.equal(plugin.busy, false);
    assert.equal(stub.__notices[0].hidden, true);
});

test('a failed link reports the Actor\'s error code', async () => {
    const plugin = await loaded(fakeApp({ 'apify-token': TOKEN }));
    answers([{ status: 201, json: run('SUCCEEDED') },
        { status: 200, json: [{ status: 'error', url: okRow.url, errorCode: 'PRIVATE', error: 'This video is private.' }] }]);
    assert.equal(await plugin.run('note', okRow.url, null), null);
    assert.match(shown(), /\(PRIVATE\): This video is private\./);
});

test('an existing note is never overwritten', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    for (let i = 0; i < 3; i++) {
        answers([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
        await plugin.run('note', okRow.url, null);
    }
    assert.deepEqual([...app.files.keys()].sort(), ['Transcripts', 'Transcripts/3 tips for better sleep 2.md',
        'Transcripts/3 tips for better sleep 3.md', 'Transcripts/3 tips for better sleep.md']);
});

test('folder setting: nested folders are created, an empty folder means the top of the vault', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app, { tokenSecret: 'apify-token', folder: 'Inbox\\Video//Clips/', openNote: false });
    answers([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
    const file = await plugin.run('note', okRow.url, null);
    assert.equal(file.path, 'Inbox/Video/Clips/3 tips for better sleep.md');
    for (const folder of ['Inbox', 'Inbox/Video', 'Inbox/Video/Clips']) assert.equal(app.files.get(folder).folder, true);
    assert.deepEqual(app.opened, []);

    const app2 = fakeApp({ 'apify-token': TOKEN });
    const plugin2 = await loaded(app2, { tokenSecret: 'apify-token', folder: '' });
    answers([{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }]);
    assert.equal((await plugin2.run('note', okRow.url, null)).path, '3 tips for better sleep.md');
});

// ---------- insert at the cursor: the marker ----------

const BODY = core.buildBody(okRow, core.DEFAULT_SETTINGS).replace(/\n$/, '');
const MARKER = /%%video-transcript [0-9a-z]{8}: on its way\. If nothing arrives, delete this line\.%%/g;
const START = 'First line\nhttps://example.org/v\nLast line\n';

/** A note that is open for editing: its file, its editor, its view. */
function openNote(app, path, text, options) {
    const file = { path, content: text, frontmatter: {} };
    app.files.set(path, file);
    const editor = new FakeEditor(text, options);
    const view = { file, editor, mode: 'source', getMode: () => view.mode };
    const leaf = { view };
    app.leaves.push(leaf);
    app.workspace.activeEditor = { editor, file };
    return { file, editor, view, leaf, close: () => { file.content = editor.getValue(); app.leaves.splice(app.leaves.indexOf(leaf), 1); app.workspace.activeEditor = null; } };
}

/**
 * Runs the insert command with the cursor at the end of the link line and submits the link box.
 * The first request waits until finish() is called, so the test can change the note during the run.
 */
async function startInsert(plugin, note, steps, cursor) {
    note.editor.setCursor(cursor || { line: 1, ch: 'https://example.org/v'.length });
    stub.Modal.opened.length = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const calls = [];
    stub.__state.requestUrl = async (params) => {
        calls.push(params);
        if (calls.length === 1) await gate;
        const step = steps[calls.length - 1];
        if (!step) throw new Error('unexpected request');
        return { status: step.status, text: JSON.stringify(step.json) };
    };
    let running;
    const realRun = plugin.run.bind(plugin);
    plugin.run = (...args) => { running = realRun(...args); return running; };
    plugin.commands[1].editorCallback(note.editor, { editor: note.editor, file: note.file });
    stub.Modal.opened[0].onSubmit(okRow.url);
    plugin.run = realRun;
    await new Promise((r) => setTimeout(r, 0));
    const marker = (note.editor.getValue().match(MARKER) || [])[0];
    return { marker, calls, finish: () => { release(); return running; } };
}
const OK = [{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [okRow] }];
async function insertSetup(text, options) {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    const note = openNote(app, 'Note.md', text === undefined ? START : text, options);
    return { app, plugin, note };
}

test('the marker goes in on a line of its own when the run starts; the cursor moves below it', async () => {
    const { app, plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    assert.equal(note.editor.getValue(), 'First line\nhttps://example.org/v\n' + job.marker + '\n\nLast line\n');
    assert.deepEqual(note.editor.getCursor(), { line: 3, ch: 0 });
    assert.equal(note.editor.edits.length, 1);
    assert.equal(note.editor.edits[0][0], 'video-transcript');
    assert.equal(job.calls.length, 1);
    assert.equal(await job.finish(), null);
    assert.equal(note.editor.getValue(), 'First line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
    assert.equal(app.files.size, 1);
    assert.match(shown(), /Transcript added\./);
});

test('two imports get two different markers; at the start of a line no empty line is added', async () => {
    const { plugin, note } = await insertSetup('\nabc\n');
    const one = await startInsert(plugin, note, OK, { line: 0, ch: 0 });
    assert.equal(note.editor.getValue(), one.marker + '\n\nabc\n');
    await one.finish();
    const two = await startInsert(plugin, note, OK, { line: 0, ch: 0 });
    assert.notEqual(one.marker, two.marker);
    await two.finish();
});

test('typed above during the run: two new lines at the top, the transcript still follows the link', async () => {
    const { plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.editor.type(0, 'New first\nNew second\n');
    await job.finish();
    assert.equal(note.editor.getValue(), 'New first\nNew second\nFirst line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
});

test('deleted above during the run, past the line the cursor was on: right place, no error', async () => {
    const { app, plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.editor.remove(0, note.editor.getValue().indexOf(job.marker));
    note.editor.remove(job.marker.length, note.editor.getValue().length);
    assert.equal(note.editor.lineCount(), 1); // the cursor was on line 1; that line no longer exists
    assert.throws(() => note.editor.posToOffset({ line: 1, ch: 21 }), RangeError);
    await job.finish();
    assert.equal(note.editor.getValue(), BODY);
    assert.equal(app.files.size, 1);
    assert.match(shown(), /Transcript added\./);
});

test('typing on the same lines during the run stays exactly where it was typed', async () => {
    const { plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    const v = () => note.editor.getValue();
    note.editor.type(v().indexOf(job.marker) - 1, ' typed after the link');
    note.editor.type(v().indexOf(job.marker), 'before ');
    note.editor.type(v().indexOf(job.marker) + job.marker.length, ' after');
    note.editor.type(v().indexOf(job.marker) + job.marker.length + ' after'.length + 1, 'on the next line');
    await job.finish();
    assert.equal(v(), 'First line\nhttps://example.org/v typed after the link\nbefore ' + BODY + ' after\non the next line\nLast line\n');
});

test('the note is closed during the run: the transcript is written into the file', async () => {
    const { app, plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.close();
    const editsBefore = note.editor.edits.length;
    assert.equal(await job.finish(), null);
    assert.equal(note.file.content, 'First line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
    assert.equal(note.editor.edits.length, editsBefore);
    assert.equal(app.files.size, 1);
});

test('the note is switched to reading view during the run: the file is changed, not the hidden editor', async () => {
    const { plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.file.content = note.editor.getValue();
    note.view.mode = 'preview';
    const editsBefore = note.editor.edits.length;
    await job.finish();
    assert.equal(note.file.content, 'First line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
    assert.equal(note.editor.edits.length, editsBefore);
});

test('the note is renamed and moved during the run, open or closed: it is followed by its file, not its old path', async () => {
    for (const closeIt of [false, true]) {
        const { app, plugin, note } = await insertSetup();
        const job = await startInsert(plugin, note, OK);
        app.rename(note.file, 'Archive/Renamed.md');
        if (closeIt) note.close();
        assert.equal(await job.finish(), null);
        const text = closeIt ? note.file.content : note.editor.getValue();
        assert.equal(text, 'First line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
        assert.deepEqual([...app.files.keys()], ['Archive/Renamed.md']);
    }
});

test('another note opened in the same tab (same editor object) gets nothing', async () => {
    const { app, plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    // one tab, one editor object: it now shows Other.md
    note.file.content = note.editor.getValue();
    const other = { path: 'Other.md', content: 'Other note\n', frontmatter: {} };
    app.files.set('Other.md', other);
    note.view.file = other;
    note.editor.setValue('Other note\n');
    assert.equal(await job.finish(), null);
    assert.equal(note.editor.getValue(), 'Other note\n');
    assert.equal(other.content, 'Other note\n');
    assert.equal(note.file.content, 'First line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
});

test('the marker was deleted by the person: a new note, and the old note is left as it is', async () => {
    const { app, plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.editor.setValue('I deleted it\n');
    const file = await job.finish();
    assert.equal(file.path, 'Transcripts/3 tips for better sleep.md');
    assert.equal(file.content, BODY + '\n');
    assert.equal(note.editor.getValue(), 'I deleted it\n');
    assert.match(shown(), /no longer there, so it is in a new note/);
});

test('the marker is there twice (copied): a new note, nothing guessed', async () => {
    const { plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.editor.type(0, job.marker + '\n');
    const before = note.editor.getValue();
    const file = await job.finish();
    assert.equal(file.path, 'Transcripts/3 tips for better sleep.md');
    assert.equal(note.editor.getValue(), before);
});

test('marker deleted or doubled in an editor that clamps wrong positions, as the app does: the note is not touched', async () => {
    for (const change of ['deleted', 'doubled']) {
        const { plugin, note } = await insertSetup(START, { clamps: true });
        const job = await startInsert(plugin, note, OK);
        if (change === 'deleted') note.editor.setValue('I deleted it\n'); else note.editor.type(0, job.marker + '\n');
        const before = note.editor.getValue();
        const edits = note.editor.edits.length;
        assert.equal((await job.finish()).path, 'Transcripts/3 tips for better sleep.md');
        assert.equal(note.editor.getValue(), before);
        assert.equal(note.editor.edits.length, edits);
    }
});

test('marker deleted or doubled in a closed note: the file is not touched, a new note is made', async () => {
    for (const change of ['deleted', 'doubled']) {
        const { plugin, note } = await insertSetup();
        const job = await startInsert(plugin, note, OK);
        if (change === 'deleted') note.editor.setValue('I deleted it\n'); else note.editor.type(0, job.marker + '\n');
        note.close();
        const before = note.file.content;
        const file = await job.finish();
        assert.equal(file.path, 'Transcripts/3 tips for better sleep.md');
        assert.equal(file.content, BODY + '\n');
        assert.equal(note.file.content, before);
    }
});

test('the note was deleted during the run: a new note', async () => {
    const { app, plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.close();
    app.files.delete('Note.md');
    const file = await job.finish();
    assert.equal(file.path, 'Transcripts/3 tips for better sleep.md');
    assert.equal(file.content, BODY + '\n');
});

test('an editor that throws when the transcript arrives: the paid transcript goes into a new note', async () => {
    const { plugin, note } = await insertSetup();
    const job = await startInsert(plugin, note, OK);
    note.editor.failNext = 1;
    const file = await job.finish();
    assert.equal(file.path, 'Transcripts/3 tips for better sleep.md');
    assert.equal(file.content, BODY + '\n');
    assert.match(shown(), /it is in a new note/);
    assert.equal(note.editor.getValue(), START, 'the marker is taken out once the editor works again');
    assert.equal(plugin.busy, false);
});

test('an editor that throws when the marker should go in: the import still runs and ends in a new note', async () => {
    const { plugin, note } = await insertSetup();
    note.editor.failNext = 1;
    const job = await startInsert(plugin, note, OK);
    assert.equal(job.marker, undefined);
    assert.equal(note.editor.getValue(), START);
    assert.equal((await job.finish()).path, 'Transcripts/3 tips for better sleep.md');
});

test('nothing can be written at all: the notice names the run and the dataset and stays until clicked', async () => {
    for (const mode of ['insert', 'note']) {
        const { app, plugin, note } = await insertSetup();
        app.vault.create = async () => { throw new Error('disk full ' + TOKEN); };
        let result;
        if (mode === 'insert') {
            const job = await startInsert(plugin, note, OK);
            note.editor.failNext = 5;
            result = await job.finish();
        } else {
            answers(OK);
            result = await plugin.run('note', okRow.url, null);
        }
        assert.equal(result, null);
        const last = stub.__notices.at(-1);
        assert.match(last.messages[0], /not lost/);
        assert.match(last.messages[0], /run RUN123abc, dataset DS456def/);
        assert.equal(last.timeout, 0);
        assert.equal(shown().includes(TOKEN), false);
        assert.equal(plugin.busy, false);
    }
});

test('a failed import takes the marker out again and leaves the note as it was, with what was typed meanwhile', async () => {
    const failures = [
        [{ status: 401, json: { error: { message: 'no' } } }],
        [{ status: 201, json: run('FAILED') }],
        [{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [{ status: 'error', errorCode: 'PRIVATE', error: 'This video is private.' }] }],
        [{ status: 201, json: run('SUCCEEDED') }, { status: 200, json: [{ status: 'ok', text: '', hasSpeech: false }] }],
    ];
    for (const steps of failures) {
        const { app, plugin, note } = await insertSetup();
        const job = await startInsert(plugin, note, steps);
        assert.ok(job.marker);
        note.editor.type(0, 'typed meanwhile\n');
        assert.equal(await job.finish(), null);
        assert.equal(note.editor.getValue(), 'typed meanwhile\n' + START);
        assert.equal(app.files.size, 1);
    }
});

test('a failed import takes the marker out of a closed note too; mid-line it joins the line again', async () => {
    const { plugin, note } = await insertSetup('abcdef\n');
    const job = await startInsert(plugin, note, [{ status: 402, json: { error: { message: 'no credit' } } }], { line: 0, ch: 3 });
    assert.equal(note.editor.getValue(), 'abc\n' + job.marker + '\ndef\n');
    note.close();
    await job.finish();
    assert.equal(note.file.content, 'abcdef\n');
    assert.match(shown(), /billing/);
});

test('no marker for a bad link, a missing token or a second import', async () => {
    const { app, plugin, note } = await insertSetup();
    stub.__state.requestUrl = async () => { throw new Error('no request expected'); };
    const place = { editor: note.editor, file: note.file, pos: { line: 0, ch: 0 } };
    await plugin.run('insert', 'not a link', place);
    plugin.settings.tokenSecret = 'nothing-here';
    await plugin.run('insert', okRow.url, place);
    plugin.settings.tokenSecret = 'apify-token';
    plugin.busy = true;
    await plugin.run('insert', okRow.url, place);
    plugin.busy = false;
    assert.equal(note.editor.getValue(), START);
    assert.equal(note.editor.edits.length, 0);
    assert.equal(app.files.size, 1);
});

test('our changes are steps of their own in the undo history (CodeMirror path and plain path)', async () => {
    const withCm = await insertSetup(START, { cm: true });
    const a = await startInsert(withCm.plugin, withCm.note, OK);
    await a.finish();
    assert.equal(withCm.note.editor.getValue(), 'First line\nhttps://example.org/v\n' + BODY + '\n\nLast line\n');
    assert.equal(withCm.note.editor.edits.length, 2);
    for (const e of withCm.note.editor.edits) {
        assert.equal(e[0], 'cm');
        assert.deepEqual(e[4], { isolateHistory: 'full' });
        assert.equal(e[5], 'video-transcript');
    }
    const plain = await insertSetup();
    const b = await startInsert(plain.plugin, plain.note, OK);
    await b.finish();
    assert.deepEqual(plain.note.editor.edits.map((e) => e[0]), ['video-transcript', 'video-transcript']);
});

test('the editor stand-in refuses positions outside the text, as CodeMirror does', () => {
    const ed = new FakeEditor('ab\ncd');
    assert.throws(() => ed.replaceRange('x', { line: 2, ch: 0 }), RangeError);
    assert.throws(() => ed.replaceRange('x', { line: 1, ch: 3 }), RangeError);
    assert.throws(() => ed.offsetToPos(6), RangeError);
    assert.throws(() => ed.setCursor({ line: -1, ch: 0 }), RangeError);
    assert.deepEqual(ed.offsetToPos(3), { line: 1, ch: 0 });
    assert.equal(ed.posToOffset({ line: 1, ch: 2 }), 5);
    ed.replaceRange('X', { line: 0, ch: 2 }, { line: 1, ch: 0 });
    assert.equal(ed.getValue(), 'abXcd');
});

test('a second import while one is running is refused and makes no request', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    let release;
    const calls = [];
    stub.__state.requestUrl = async (params) => {
        calls.push(params);
        if (calls.length === 1) await new Promise((r) => { release = r; });
        return { status: calls.length === 1 ? 201 : 200, text: JSON.stringify(calls.length === 1 ? run('SUCCEEDED') : [okRow]) };
    };
    const first = plugin.run('note', okRow.url, null);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(await plugin.run('note', okRow.url, null), null);
    assert.match(shown(), /already on its way/);
    assert.equal(calls.length, 1);
    release();
    assert.equal((await first).path, 'Transcripts/3 tips for better sleep.md');
    assert.equal(calls.length, 2);
});

test('the command prefills the box only with a selected link', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    stub.Modal.opened.length = 0;
    plugin.commands[1].editorCallback({ getSelection: () => ' <https://youtu.be/abc> ', getCursor: () => ({ line: 0, ch: 0 }) }, { file: { path: 'a.md' } });
    plugin.commands[1].editorCallback({ getSelection: () => 'some words', getCursor: () => ({ line: 0, ch: 0 }) }, { file: { path: 'a.md' } });
    plugin.commands[0].callback();
    assert.deepEqual(stub.Modal.opened.map((m) => m.value), ['https://youtu.be/abc', '', '']);
});

test('settings: the token control is a secret picker; only the secret name is saved; payment is stated', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    stub.Setting.made.length = 0;
    const tab = plugin.settingTabs[0];
    tab.display();
    const byName = Object.fromEntries(stub.Setting.made.map((s) => [s.name, s]));
    assert.deepEqual(Object.keys(byName), ['Apify token', 'Spending limit for one import', 'Folder for new notes',
        'Timestamps', 'Spoken language', 'Read on-screen text', 'Open the note after import']);
    const secret = byName['Apify token'].controls[0];
    assert.ok(secret instanceof stub.SecretComponent);
    assert.equal(secret.value, 'apify-token');
    await secret.change(' my-other-secret ');
    assert.equal(plugin.saved.at(-1).tokenSecret, 'my-other-secret');
    await secret.change(null);
    assert.equal(plugin.saved.at(-1).tokenSecret, '');
    assert.equal(app.secretReads.length, 0, 'opening the settings does not read the secret');

    const intro = tab.containerEl.allText();
    assert.match(intro, /published by Aemon, the author of this plugin/);
    assert.match(intro, /Apify charges that account/);
    assert.equal(tab.containerEl.children[0].children[0].href, core.PRICING_PAGE);
    assert.equal(JSON.stringify(stub.Setting.made.map((s) => [s.name, !s.desc || typeof s.desc === 'string' ? s.desc : s.desc.allText()])).includes(TOKEN), false);

    await byName['Spending limit for one import'].controls[0].change('abc');
    assert.equal(plugin.settings.maxChargeUsd, 1);
    await byName['Spending limit for one import'].controls[0].change('2,5');
    assert.equal(plugin.settings.maxChargeUsd, 2.5);
    assert.deepEqual(Object.keys(byName['Spoken language'].controls[0].options), Object.keys(core.LANGUAGES));
    await byName['Spoken language'].controls[0].change('zz');
    assert.equal(plugin.settings.language, 'auto');
    await byName['Read on-screen text'].controls[0].change(true);
    assert.equal(plugin.saved.at(-1).onScreenText, true);
});

test('the link box: Enter or the button sends the typed link once and says that the run is paid', async () => {
    const app = fakeApp({ 'apify-token': TOKEN });
    const plugin = await loaded(app);
    stub.Modal.opened.length = 0;
    stub.Setting.made.length = 0;
    const got = [];
    plugin.run = async (mode, value) => { got.push([mode, value]); };
    plugin.commands[0].callback();
    const modal = stub.Modal.opened[0];
    modal.onOpen();
    assert.equal(modal.shownTitle, 'Create note from video link');
    assert.match(modal.contentEl.allText(), /paid run of the Video to Text Actor in your own Apify account/);
    const input = stub.Setting.made[0].controls[0];
    input.change('https://youtu.be/abc');
    let prevented = false;
    input.inputEl.listeners.keydown({ key: 'a', isComposing: false, preventDefault() { prevented = true; } });
    assert.deepEqual(got, []);
    input.inputEl.listeners.keydown({ key: 'Enter', isComposing: true, preventDefault() { prevented = true; } });
    assert.deepEqual(got, []);
    input.inputEl.listeners.keydown({ key: 'Enter', isComposing: false, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(modal.closed, true);
    assert.deepEqual(got, [['note', 'https://youtu.be/abc']]);
    const button = stub.Setting.made[1].controls[0];
    assert.equal(button.text, 'Get transcript');
});

test('manifest, versions.json and package.json agree and follow the directory rules', () => {
    const root = path.join(__dirname, '..');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    const versions = JSON.parse(fs.readFileSync(path.join(root, 'versions.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(pkg.version, manifest.version);
    assert.equal(versions[manifest.version], manifest.minAppVersion);
    assert.equal(manifest.minAppVersion, '1.11.4'); // secret storage exists since this version
    assert.equal(/obsidian|plugin/i.test(manifest.id + manifest.name + manifest.description), false);
    assert.ok(manifest.description.length <= 250 && manifest.description.endsWith('.'));
    assert.equal(manifest.fundingUrl, undefined);
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
});

test('the source has no logging, no fetch, no HTML injection, no other host, no referral code', () => {
    const root = path.join(__dirname, '..');
    const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
    for (const banned of [/\bconsole\.(log|info|warn|error|debug|trace)\b/, /\bfetch\(/, /XMLHttpRequest/, /innerHTML|outerHTML|insertAdjacentHTML/, /\beval\(/,
        /localStorage/, /process\.env/, /child_process|require\('(fs|os|path|electron)'\)/, /fpr=|utm_/]) {
        assert.equal(banned.test(src), false, String(banned));
    }
    const hosts = new Set((src.match(/https?:\/\/[a-z0-9.-]+/gi) || []).map((u) => u.replace(/^https?:\/\//, '')));
    assert.deepEqual([...hosts].sort(), ['api.apify.com', 'apify.com', 'console.apify.com']);
    assert.deepEqual(src.match(/require\('[^']+'\)/g).sort(), ["require('@codemirror/commands')", "require('obsidian')"]);
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    assert.equal(/fpr=|utm_/.test(readme), false);
    assert.equal(/\$\s?\d|\d\s?(USD|cents?)\b/i.test(readme), false, 'no price figure in the README');
    for (const must of ['https://apify.com/aemon/video-to-text-for-ai/pricing', 'Payment is required', 'An account is required',
        'Network use', 'api.apify.com']) assert.ok(readme.includes(must), must);
});

test('a warning about a run that may cost money stays until it is clicked; other errors close by themselves', async () => {
    const cases = [
        [[{ status: 502, json: {} }], /may have started/, 0],
        [[{ status: 201, json: run('RUNNING') }, { status: 401, json: {} }], /run RUN123abc/, 0],
        [[{ status: 402, json: {} }], /billing/, 12000],
        [[{ status: 201, json: run('FAILED') }], /status FAILED/, 12000],
    ];
    for (const [steps, pattern, timeout] of cases) {
        const plugin = await loaded(fakeApp({ 'apify-token': TOKEN }));
        answers(steps);
        assert.equal(await plugin.run('note', okRow.url, null), null);
        const last = stub.__notices.at(-1);
        assert.match(last.messages[0], pattern);
        assert.equal(last.timeout, timeout, String(pattern));
        assert.equal(/Click this message to close it/.test(last.messages[0]), timeout === 0, String(pattern));
        assert.equal(last.messages[0].includes(TOKEN), false);
    }
});
