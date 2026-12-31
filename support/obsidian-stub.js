'use strict';
// A stand-in for the app's `obsidian` module, just enough to load main.js under Node.
// It records what the plugin does so the tests can look at it.

const notices = [];
const state = { requestUrl: async () => { throw new Error('requestUrl not set'); } };

class Notice {
    constructor(message, timeout) {
        this.messages = [String(message)];
        this.timeout = timeout;
        this.hidden = false;
        notices.push(this);
    }
    setMessage(message) { this.messages.push(String(message)); return this; }
    hide() { this.hidden = true; }
}

class Plugin {
    constructor(app, manifest) {
        this.app = app;
        this.manifest = manifest;
        this.commands = [];
        this.settingTabs = [];
        this.saved = [];
        this.stored = null;
    }
    addCommand(cmd) { this.commands.push(cmd); return cmd; }
    addSettingTab(tab) { this.settingTabs.push(tab); }
    async loadData() { return this.stored; }
    async saveData(data) { this.saved.push(JSON.parse(JSON.stringify(data))); this.stored = data; }
}

class Modal {
    constructor(app) { this.app = app; this.contentEl = el('div'); }
    setTitle(t) { this.shownTitle = t; return this; }
    open() { Modal.opened.push(this); }
    close() { this.closed = true; }
}
Modal.opened = [];

class PluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = el('div'); }
}
// A tiny stand-in for DOM elements: remembers the text and children put into it.
function el(tag) {
    const node = {
        tag, text: '', href: undefined, children: [], listeners: {},
        empty() { node.children.length = 0; node.text = ''; },
        appendText(t) { node.text += t; },
        createEl(childTag, opts) {
            const child = el(childTag);
            if (opts && opts.text) child.text = opts.text;
            if (opts && opts.href) child.href = opts.href;
            node.children.push(child);
            return child;
        },
        addEventListener(type, fn) { node.listeners[type] = fn; },
        allText() { return node.text + node.children.map((c) => c.allText()).join(''); },
    };
    return node;
}

class Control {
    constructor(kind) { this.kind = kind; this.value = undefined; this.options = {}; this.inputEl = el('input'); }
    setPlaceholder(v) { this.placeholder = v; return this; }
    setValue(v) { this.value = v; return this; }
    onChange(fn) { this.change = fn; return this; }
    addOption(k, v) { this.options[k] = v; return this; }
    setButtonText(v) { this.text = v; return this; }
    setCta() { this.cta = true; return this; }
    onClick(fn) { this.click = fn; return this; }
}

class Setting {
    constructor(containerEl) { this.containerEl = containerEl; this.controls = []; Setting.made.push(this); }
    setName(v) { this.name = v; return this; }
    setDesc(v) { this.desc = v; return this; }
    add(kind, cb) { const c = new Control(kind); this.controls.push(c); cb(c); return this; }
    addText(cb) { return this.add('text', cb); }
    addToggle(cb) { return this.add('toggle', cb); }
    addDropdown(cb) { return this.add('dropdown', cb); }
    addButton(cb) { return this.add('button', cb); }
    addComponent(cb) { this.controls.push(cb(el('div'))); return this; }
}
Setting.made = [];

class SecretComponent extends Control {
    constructor(app, containerEl) { super('secret'); this.app = app; this.containerEl = containerEl; }
}

function normalizePath(path) {
    return String(path).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '') || '/';
}

module.exports = {
    Notice, Plugin, Modal, PluginSettingTab, Setting, SecretComponent, normalizePath,
    requestUrl: (params) => state.requestUrl(params),
    __notices: notices,
    __el: el,
    __state: state,
};
