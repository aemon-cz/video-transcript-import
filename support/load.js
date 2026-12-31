'use strict';
// Loads main.js with the stand-in for `obsidian`.
const Module = require('node:module');
const path = require('node:path');
const stub = require('./obsidian-stub.js');

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'obsidian') return stub;
    // In the app this module is CodeMirror's; here only the one thing the plugin asks of it.
    if (request === '@codemirror/commands') return { isolateHistory: { of: (value) => ({ isolateHistory: value }) } };
    return realLoad.call(this, request, parent, isMain);
};
const Plugin = require(path.join(__dirname, '..', 'main.js'));
// The stand-ins stay in place: main.js asks for '@codemirror/commands' only when it edits a note.

module.exports = { Plugin, core: Plugin.core, stub };
