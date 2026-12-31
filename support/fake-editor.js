'use strict';
// An editor stand-in with CodeMirror's line and column rules: a position outside the text is a
// RangeError, as in CodeMirror itself. (The app's wrapper is more forgiving and clamps; this
// stand-in is stricter on purpose, so that a stale position fails here.)

class FakeEditor {
    constructor(text, options) {
        this.text = String(text);
        this.cursor = { line: 0, ch: 0 };
        this.edits = []; // [origin or 'cm', from offset, to offset, inserted text]
        this.failNext = 0; // how many of the next edits throw
        // The app's own wrapper clamps a wrong offset instead of throwing; with this option the stand-in does too.
        this.clamps = !!(options && options.clamps);
        if (options && options.cm) {
            this.cm = { dispatch: (spec) => {
                if (this.failNext > 0) { this.failNext -= 1; throw new Error('editor refused the change'); }
                const { from, to, insert } = spec.changes;
                this.check(from); this.check(to);
                this.text = this.text.slice(0, from) + insert + this.text.slice(to);
                this.edits.push(['cm', from, to, insert, spec.annotations, spec.userEvent]);
            } };
        }
    }
    check(offset) {
        if (!Number.isInteger(offset) || offset < 0 || offset > this.text.length) throw new RangeError('Invalid position ' + offset);
    }
    lines() { return this.text.split('\n'); }
    lineCount() { return this.lines().length; }
    getLine(n) { const l = this.lines(); if (n < 0 || n >= l.length) throw new RangeError('Invalid line number ' + n); return l[n]; }
    getValue() { return this.text; }
    setValue(v) { this.text = String(v); }
    getSelection() { return ''; }
    getCursor() { return Object.assign({}, this.cursor); }
    setCursor(pos) { this.posToOffset(pos); this.cursor = { line: pos.line, ch: pos.ch }; }
    posToOffset(pos) {
        const l = this.lines();
        if (!pos || !Number.isInteger(pos.line) || pos.line < 0 || pos.line >= l.length) throw new RangeError('Invalid line number ' + (pos && pos.line));
        if (!Number.isInteger(pos.ch) || pos.ch < 0 || pos.ch > l[pos.line].length) throw new RangeError('Invalid column ' + pos.ch + ' in line ' + pos.line);
        let offset = pos.ch;
        for (let i = 0; i < pos.line; i++) offset += l[i].length + 1;
        return offset;
    }
    offsetToPos(offset) {
        if (this.clamps) offset = Math.min(this.text.length, Math.max(0, offset));
        this.check(offset);
        const before = this.text.slice(0, offset).split('\n');
        return { line: before.length - 1, ch: before[before.length - 1].length };
    }
    replaceRange(text, from, to, origin) {
        if (this.failNext > 0) { this.failNext -= 1; throw new Error('editor refused the change'); }
        const a = this.posToOffset(from);
        const b = to ? this.posToOffset(to) : a;
        this.text = this.text.slice(0, a) + text + this.text.slice(b);
        this.edits.push([origin, a, b, text]);
    }
    /** What a person does: type at an offset, or delete a range. */
    type(offset, text) { this.check(offset); this.text = this.text.slice(0, offset) + text + this.text.slice(offset); }
    remove(from, to) { this.check(from); this.check(to); this.text = this.text.slice(0, from) + this.text.slice(to); }
}

module.exports = { FakeEditor };
