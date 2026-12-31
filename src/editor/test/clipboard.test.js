// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Olha Stefanishyna

import test from 'node:test';
import { Window } from 'happy-dom';
import assert from 'node:assert/strict';
import { createEditor, makePasteHandler, parseMarkdown, serializeMarkdown } from '../index.js';
import { EditorState, TextSelection } from '../state.js';
import { applyInputRules, inputRulesPlugin, keymapPlugin, undoInputRule } from '../rules.js';
import { insertTextIn } from '../commands.js';
import { EditorView } from '../view.js';
import { CopyButtonController } from '../copy-button.js';
import { serializeClipboardSelection, serializeHtmlSelection, serializePlainSelection } from '../clipboard-selection.js';
import { schema } from '../schema.js';

function stubController(host, copied) {
    const controller = new CopyButtonController({
        root: null,
        copyText: async (text) => { copied.push(text); },
        getState: () => host.state,
        isComposing: () => host.composing,
    });
    return controller;
}

const FAKE_RECT = { top: 0, bottom: 10, left: 0, right: 100, width: 100, height: 10 };

function fakeBlockEl(node, pos) {
    return { _node: node, _pos: pos, isConnected: true, getBoundingClientRect: () => FAKE_RECT };
}

test('the code block copy button copies only the code, without Markdown fences', async () => {
    const copied = [];
    const host = {
        state: EditorState.create({ doc: parseMarkdown('```js\nconst answer = 42;\nconsole.log(answer);\n```\n\nafter') }),
        composing: false,
    };
    const controller = stubController(host, copied);
    controller.onHover(fakeBlockEl(host.state.doc.child(0), 0), FAKE_RECT);
    let prevented = false;
    await controller.onClick({ preventDefault() { prevented = true; } });
    assert.deepEqual(copied, ['const answer = 42;\nconsole.log(answer);']);
    assert.equal(prevented, true);
    assert.equal(serializeMarkdown(host.state.doc), '```js\nconst answer = 42;\nconsole.log(answer);\n```\n\nafter');
});

test('the code block copy button is inert outside a code block or while composing', async () => {
    const copied = [];
    for (const [index, pos, composing] of [[0, 0, false], [1, 9, false], [1, 9, true]]) {
        const host = {
            state: EditorState.create({ doc: parseMarkdown('opening\n\n```\ncode\n```') }),
            composing: false,
        };
        const controller = stubController(host, copied);
        controller.onHover(fakeBlockEl(host.state.doc.child(index), pos), FAKE_RECT);
        host.composing = composing;
        await controller.onClick({ preventDefault() {} });
    }
    const idle = stubController({
        state: EditorState.create({ doc: parseMarkdown('opening\n\n```\ncode\n```') }),
        composing: false,
    }, copied);
    await idle.onClick({ preventDefault() {} });
    assert.deepEqual(copied, ['code']);
});

test('a clipboard completion for one block does not label another block Copied', async (t) => {
    const copied = [];
    let resolveCopy;
    const { view, dom } = mountCopyView(t, '```\naaa\n```\n\n```\nbbb\n```', copied, (text) => {
        copied.push(text);
        return new Promise((resolve) => { resolveCopy = resolve; });
    });
    const controller = view.copyButtonController;
    const [elA, elB] = dom.childNodes;
    elA.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    elB.getBoundingClientRect = () => ({ top: 300, bottom: 360, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });

    view.onHoverBlock({ target: elA.firstChild, clientY: 120 });
    const pending = controller.onClick({ preventDefault() {} });
    // The real hover transition must invalidate the pending request.
    view.onHoverBlock({ target: elB.firstChild, clientY: 320 });
    resolveCopy();
    assert.equal(await pending, true);
    assert.deepEqual(copied, ['aaa']);
    assert.equal(controller.button.textContent, 'Copy');
});

test('editing the targeted block while a copy is pending suppresses its feedback but keeps the button', async (t) => {
    const copied = [];
    let resolveCopy;
    const { view, dom } = mountCopyView(t, '```\none\n```', copied, (text) => {
        copied.push(text);
        return new Promise((resolve) => { resolveCopy = resolve; });
    });
    const controller = view.copyButtonController;
    // Selection-driven from the start, and the edit keeps the
    // selection inside the same block: the source never changes,
    // so only document-change invalidation can suppress feedback.
    view.updateState(view.state.apply(view.state.tr().setSelection(new TextSelection(2))));
    assert.equal(controller.target.source, 'selection');
    const pending = controller.onClick({ preventDefault() {} });
    const tr = view.state.tr().insert(4, [view.state.schema.text(' two')]);
    tr.setSelection(new TextSelection(8));
    view.updateState(view.state.apply(tr));
    assert.equal(controller.target.source, 'selection');
    assert.equal(controller.button.style.display, 'block');
    assert.equal(controller.button.textContent, 'Copy');

    resolveCopy();
    assert.equal(await pending, true);
    assert.deepEqual(copied, ['one']);
    assert.equal(controller.button.style.display, 'block');
    assert.equal(controller.button.textContent, 'Copy');
    assert.equal(controller.feedbackTimer, null);
});

test('hiding an already hidden copy button mutates nothing', async (t) => {
    const copied = [];
    const { view, dom, window } = mountCopyView(t, '```\naaa\n```', copied);
    const el = dom.childNodes[0];
    el.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });
    view.onHoverBlock({ target: el.firstChild, clientY: 120 });
    const controller = view.copyButtonController;

    let mutations = 0;
    const observer = new window.MutationObserver(() => { mutations++; });
    observer.observe(controller.button, { attributes: true, childList: true, characterData: true, subtree: true });
    controller.onMouseLeave(null);
    assert.equal(controller.button.style.display, 'none');
    await new Promise((resolve) => setTimeout(resolve, 0));
    mutations = 0;
    controller.onMouseLeave(null);
    controller.onMouseLeave(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    assert.equal(mutations, 0);
});

test('moving the caret into a code block shows the copy button, and leaving hides it', (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const view = new EditorView(dom, {
        state: EditorState.create({ doc: parseMarkdown('intro\n\n```js\nconst a = 1;\n```') }),
        dispatchTransaction(tr) { this.state = this.state.apply(tr); },
    });
    t.after(() => {
        view.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });
    const select = (pos) => view.updateState(view.state.apply(view.state.tr().setSelection(new TextSelection(pos))));
    select(9);
    const button = document.querySelector('.code-copy-button');
    assert(button, 'copy button exists');
    assert.equal(button.style.display, 'block');
    assert.equal(view.copyButtonController.target.source, 'selection');
    select(2);
    assert.equal(button.style.display, 'none');
});

function mountCopyView(t, markdown, copied, copyTextImpl) {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const view = new EditorView(dom, {
        state: EditorState.create({ doc: parseMarkdown(markdown) }),
        dispatchTransaction(tr) { this.state = this.state.apply(tr); },
        copyText: copyTextImpl || (async (text) => { copied.push(text); }),
    });
    t.after(() => {
        view.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });
    return { view, dom, window };
}

test('a click after layout moved the block from under the button copies nothing', async (t) => {
    const copied = [];
    const { view, dom } = mountCopyView(t, '```\naaa\n```\n\n```\nbbb\n```', copied);
    const holder = { rect: { top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 } };
    const elA = dom.childNodes[0];
    elA.getBoundingClientRect = () => holder.rect;
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });
    const hoverA = () => view.onHoverBlock({ target: elA.firstChild, clientY: 120 });
    const click = () => view.copyButtonController.onClick({ preventDefault() {} });

    hoverA();
    assert.equal(await click(), true);
    assert.deepEqual(copied, ['aaa']);

    hoverA();
    holder.rect = { ...holder.rect, top: 300, bottom: 360 };
    assert.equal(await click(), false);
    assert.deepEqual(copied, ['aaa']);
    assert.equal(view.copyButtonController.button.style.display, 'none');

    holder.rect = { top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 };
    hoverA();
    elA.remove();
    assert.equal(await click(), false);
    assert.deepEqual(copied, ['aaa']);
});

test('hover does not retarget or hide a keyboard-focused copy button', async (t) => {
    const copied = [];
    const { view, dom } = mountCopyView(t, '```\naaa\n```\n\n```\nbbb\n```', copied);
    const [elA, elB] = dom.childNodes;
    elA.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    elB.getBoundingClientRect = () => ({ top: 300, bottom: 360, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });

    view.onHoverBlock({ target: elA.firstChild, clientY: 120 });
    const controller = view.copyButtonController;
    const button = controller.button;
    button.focus();
    assert.equal(document.activeElement, button);
    const posA = controller.target.pos;

    view.onHoverBlock({ target: elB.firstChild, clientY: 320 });
    assert.equal(controller.target.pos, posA);
    assert.equal(button.style.display, 'block');
    assert.equal(await controller.onClick({ preventDefault() {} }), true);
    assert.deepEqual(copied, ['aaa']);
});

test('editing inside the targeted block keeps the same copy target', async (t) => {
    const copied = [];
    const { view, dom } = mountCopyView(t, 'intro\n\n```js\nconst a = 1;\n```', copied);
    view.updateState(view.state.apply(view.state.tr().setSelection(new TextSelection(9))));
    const controller = view.copyButtonController;

    const tr = view.state.tr().insert(9, [view.state.schema.text('x')]);
    tr.setSelection(new TextSelection(10));
    view.updateState(view.state.apply(tr));

    assert.equal(controller.button.style.display, 'block');
    assert.equal(await controller.onClick({ preventDefault() {} }), true);
    assert.deepEqual(copied, ['cxonst a = 1;']);
});

test('mouse-leave hides the drag handle and the copy button independently', (t) => {
    const copied = [];
    const { view, dom, window } = mountCopyView(t, '```\naaa\n```', copied);
    const el = dom.childNodes[0];
    el.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });
    view.onHoverBlock({ target: el.firstChild, clientY: 120 });
    const controller = view.copyButtonController;
    assert.equal(view.dragHandle.style.display, 'block');
    assert.equal(controller.button.style.display, 'block');

    controller.button.focus();
    dom.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: null }));
    assert.equal(view.dragHandle.style.display, 'none');
    assert.equal(controller.button.style.display, 'block');

    controller.button.blur();
    dom.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: null }));
    assert.equal(controller.button.style.display, 'none');
});

test('repeated bind and unbind are harmless and stop scroll invalidation', (t) => {
    const copied = [];
    const { view, dom, window } = mountCopyView(t, '```\naaa\n```', copied);
    const el = dom.childNodes[0];
    el.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });
    const controller = view.copyButtonController;
    const scroll = () => document.body.dispatchEvent(new window.Event('scroll', { bubbles: true }));

    view.onHoverBlock({ target: el.firstChild, clientY: 120 });
    controller.bind();
    controller.bind();
    controller.unbind();
    controller.unbind();
    scroll();
    assert.equal(controller.button.style.display, 'block');

    controller.bind();
    scroll();
    assert.equal(controller.button.style.display, 'none');
});

test('destroying during a pending copy prevents delayed feedback and removes the controls', async (t) => {
    const copied = [];
    let resolveCopy;
    const { view, dom } = mountCopyView(t, '```\naaa\n```', copied, (text) => {
        copied.push(text);
        return new Promise((resolve) => { resolveCopy = resolve; });
    });
    const controller = view.copyButtonController;
    const el = dom.childNodes[0];
    el.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });

    view.onHoverBlock({ target: el.firstChild, clientY: 120 });
    const pending = controller.onClick({ preventDefault() {} });
    view.destroy();
    resolveCopy();
    assert.equal(await pending, true);
    assert.deepEqual(copied, ['aaa']);
    assert.equal(document.querySelector('.code-copy-button'), null);
    assert.equal(document.querySelector('.code-copy-live'), null);
});

test('clipboard failure announces Copy failed and expires back to Copy', async (t) => {
    const copied = [];
    const { view, dom } = mountCopyView(t, '```\naaa\n```', copied, async () => { throw new Error('refused'); });
    const controller = view.copyButtonController;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const el = dom.childNodes[0];
        view.onHoverBlock({ target: el.firstChild, clientY: 120 });
        assert.equal(await controller.onClick({ preventDefault() {} }), false);
        assert.equal(controller.button.textContent, 'Copy failed');
        assert.equal(document.querySelector('.code-copy-live').textContent, 'Copy failed');
        t.mock.timers.tick(1600);
        assert.equal(controller.button.textContent, 'Copy');
        assert.equal(document.querySelector('.code-copy-live').textContent, '');
    } finally {
        t.mock.timers.reset();
    }
});

test('re-rendering unchanged state mutates no DOM', async (t) => {
    const copied = [];
    const { view, dom, window } = mountCopyView(t, '```\naaa\n```', copied);
    const el = dom.childNodes[0];
    el.getBoundingClientRect = () => ({ top: 100, bottom: 160, left: 40, right: 420, width: 380, height: 60 });
    dom.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 60, right: 700, width: 640, height: 600 });
    view.onHoverBlock({ target: el.firstChild, clientY: 120 });
    const controller = view.copyButtonController;

    let mutations = 0;
    const observer = new window.MutationObserver(() => { mutations++; });
    observer.observe(controller.button, { attributes: true, childList: true, characterData: true, subtree: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    mutations = 0;
    view.onHoverBlock({ target: el.firstChild, clientY: 120 });
    controller.onDocumentChange();
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    assert.equal(mutations, 0);
});

test('multiple controllers operate independently', async () => {
    const copiedA = [];
    const copiedB = [];
    const hostA = { state: EditorState.create({ doc: parseMarkdown('```\naaa\n```') }), composing: false };
    const hostB = { state: EditorState.create({ doc: parseMarkdown('```\nbbb\n```') }), composing: false };
    const controllerA = stubController(hostA, copiedA);
    const controllerB = stubController(hostB, copiedB);
    controllerA.onHover(fakeBlockEl(hostA.state.doc.child(0), 0), FAKE_RECT);
    controllerB.onHover(fakeBlockEl(hostB.state.doc.child(0), 0), FAKE_RECT);

    assert.equal(await controllerA.onClick({ preventDefault() {} }), true);
    assert.deepEqual(copiedA, ['aaa']);
    assert.deepEqual(copiedB, []);

    controllerA.onHover(null, null);
    assert.equal(await controllerA.onClick({ preventDefault() {} }), false);
    assert.equal(await controllerB.onClick({ preventDefault() {} }), true);
    assert.deepEqual(copiedB, ['bbb']);
});

test('hovering a code block shows the copy button at its top-right, outside the editor content', (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const view = new EditorView(dom, {
        state: EditorState.create({ doc: parseMarkdown('intro\n\n```js\nconst a = 1;\n```\n\noutro') }),
        dispatchTransaction(tr) { this.state = this.state.apply(tr); },
    });
    t.after(() => {
        view.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });
    const rect = { top: 100, bottom: 180, left: 40, right: 420, width: 380, height: 80 };
    const codeBlockEl = dom.childNodes[1];
    codeBlockEl.getBoundingClientRect = () => rect;
    dom.getBoundingClientRect = () => ({ ...rect, left: 60 });
    view.onHoverBlock({ target: codeBlockEl.firstChild, clientY: 120 });
    const button = document.querySelector('.code-copy-button');
    assert(button, 'copy button exists');
    assert.equal(button.parentNode, document.body);
    assert.equal(button.style.display, 'block');
    assert.equal(button.style.top, '106px');
    assert.equal(button.style.left, '414px');
    assert.equal(dom.textContent.includes('Copy'), false);
    view.onHoverBlock({ target: dom.childNodes[0], clientY: 120 });
    assert.equal(button.style.display, 'none');
});

test('copy preserves markup in a backward selection and pastes it as Markdown', () => {
    const source = EditorState.create({ doc: parseMarkdown('Before *italic* after') });
    const flavors = new Map();
    let prevented = 0;
    const event = {
        clipboardData: {
            setData: (type, value) => flavors.set(type, value),
            getData: (type) => flavors.get(type) ?? '',
        },
        preventDefault() { prevented++; },
    };

    const view = Object.assign(Object.create(EditorView.prototype), {
        state: source,
        readDOMSelection: () => ({ anchor: 14, head: 8 }),
    });
    view.onCopy(event);
    assert.equal(flavors.get('text/plain'), 'italic');
    assert.equal(flavors.get('text/x-soirvu-markdown'), '*italic*');

    const destination = EditorState.create({ doc: parseMarkdown('') });
    let pasted;
    EditorView.prototype.onPaste.call({
        state: destination,
        editable: () => true,
        onPasteText: makePasteHandler(),
        onSelectionChange() {},
        dispatch(transaction) { pasted = destination.apply(transaction); },
    }, event);
    assert.equal(serializeMarkdown(pasted.doc), '*italic*');
    assert.equal(prevented, 2);
});

test('cut writes readable plain text plus Markdown and removes the live selection in a transaction', () => {
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        editable: () => true,
        readDOMSelection: () => ({ anchor: 14, head: 8 }),
        dispatch(tr) { this.state = this.state.apply(tr); },
    });
    const flavors = new Map();
    let prevented = false;
    view.onCut({
        clipboardData: { setData: (type, value) => flavors.set(type, value) },
        preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(flavors.get('text/plain'), 'italic');
    assert.equal(flavors.get('text/x-soirvu-markdown'), '*italic*');
    assert.equal(serializeMarkdown(view.state.doc), 'Before  after');
});

test('cut cancels the browser default while composing or read-only', () => {
    for (const [composing, editable] of [[true, true], [false, false]]) {
        let canceled = false;
        EditorView.prototype.onCut.call({ composing, editable: () => editable }, {
            clipboardData: { setData: () => assert.fail('clipboard changed') },
            preventDefault() { canceled = true; },
            stopPropagation() {},
        });
        assert.equal(canceled, true);
    }
});

test('cut cannot fall back to a native DOM mutation when selection mapping fails', () => {
    for (const selection of [null, { anchor: NaN, head: 2 }]) {
        const view = Object.assign(Object.create(EditorView.prototype), {
            editable: () => true,
            readDOMSelection: () => selection,
            dispatch: () => assert.fail('editor mutated'),
        });
        let canceled = false;
        view.onCut({
            clipboardData: { setData: () => assert.fail('clipboard changed') },
            preventDefault() { canceled = true; },
            stopPropagation() {},
        });
        assert.equal(canceled, true);
    }
});

test('pasting a standalone HTTPS URL keeps it plain', () => {
    const url = 'https://example.com/path';
    for (const [source, expected] of [
        ['', url],
        ['```\n\n```', '```\n' + url + '\n```'],
    ]) {
        let state = EditorState.create({ doc: parseMarkdown(source) });
        makePasteHandler()(url, state, (tr) => { state = state.apply(tr); });
        assert.equal(serializeMarkdown(state.doc), expected);
        assert(!state.doc.firstChild.firstChild.marks.some((mark) => mark.type.name === 'link'));
    }
});

test('a plain click on a web link delegates opening and cancels browser navigation', () => {
    const href = 'https://example.com/path';
    const link = { getAttribute: () => href, hasAttribute: () => false };
    const calls = [];
    let prevented = false;
    const view = Object.assign(Object.create(EditorView.prototype), {
        dom: { contains: (node) => node === link },
        handleClickOn: (...args) => calls.push(args),
        readDOMSelection: () => null,
    });
    const event = {
        target: { closest: (selector) => selector === 'a[data-href]' ? link : null },
        metaKey: false,
        ctrlKey: false,
        button: 0,
        detail: 1,
        preventDefault() { prevented = true; },
    };
    view.onClick(event);
    view.onClick({ ...event, detail: 2 });
    view.onClick({ ...event, button: 1 });
    view.readDOMSelection = () => ({ anchor: 1, head: 3 });
    view.onClick(event);
    assert.equal(prevented, true);
    assert.deepEqual(calls, [[href, false]]);
});

test('bare HTTPS URLs stay plain in pasted prose and saved notes', () => {
    const text = 'See https://example.com, then\nhttps://example.org/help.';
    const hrefs = (doc) => {
        const links = [];
        doc.descendants((node) => {
            for (const mark of node.marks) {
                if (mark.type.name === 'link') links.push(mark.attrs.href);
            }
        });
        return links;
    };
    let state = EditorState.create({ doc: parseMarkdown('') });
    makePasteHandler()(text, state, (tr) => { state = state.apply(tr); });
    const expected = [];
    assert.deepEqual(hrefs(state.doc), expected);
    assert.deepEqual(hrefs(parseMarkdown(text)), expected);
    assert.deepEqual(hrefs(parseMarkdown(serializeMarkdown(state.doc))), expected);
    const singleLine = text.replace('\n', ' ');
    assert.equal(serializeMarkdown(parseMarkdown(singleLine)), singleLine);
    assert.deepEqual(hrefs(parseMarkdown('`https://example.com`')), []);
    assert.deepEqual(hrefs(parseMarkdown('![Example](https://example.com)')), []);
});

test('paste keeps inline code literal and links URLs inside headings and table cells', () => {
    const href = 'https://example.com/';
    for (const [markdown, pos, marks] of [
        ['`code`', 3, ['code']],
        ['# Header', 3, ['link']],
        ['| header |\n| --- |\n| cell |', 5, ['link']],
    ]) {
        let state = EditorState.create({ doc: parseMarkdown(markdown) });
        state = state.apply(state.tr().setSelection(new TextSelection(pos)));
        makePasteHandler()(`[label](${href})`, state, (tr) => { state = state.apply(tr); });
        const selected = state.doc.resolve(pos).nodeAfter;
        assert.deepEqual(selected.marks.map((mark) => mark.type.name), marks);
    }
});

test('an angle-bracket URL leaves adjacent HTML as text', () => {
    let state = EditorState.create({ doc: parseMarkdown('') });
    makePasteHandler()('<https://example.com><script>', state, (tr) => { state = state.apply(tr); });
    const paragraph = state.doc.firstChild;
    assert.equal(paragraph.firstChild.marks[0].attrs.href, 'https://example.com');
    assert.equal(paragraph.lastChild.text, '<script>');
    assert.deepEqual(paragraph.lastChild.marks, []);
});

test('typing the closing delimiter renders explicit Markdown links', () => {
    const href = 'https://en.wikipedia.org/wiki/Foo_(bar)';
    for (const source of [`[Article](${href}`, `<${href}`]) {
        const end = source.startsWith('<') ? '>' : ')';
        let state = EditorState.create({ doc: parseMarkdown(source) });
        const pos = source.length + 1;
        state = state.apply(state.tr().setSelection(new TextSelection(pos)));
        const tr = applyInputRules(state, pos, pos, end);
        assert.equal(tr.doc.firstChild.firstChild.marks[0].attrs.href, href);
    }
});

test('typing a link preserves Markdown punctuation inside its URL', () => {
    const href = 'https://example.com/a_b/(part)?q=*_~[]&next=value';
    let state = EditorState.create({ doc: parseMarkdown('') });
    for (const character of `[Article](${href})`) {
        const { from, to } = state.selection;
        let tr = applyInputRules(state, from, to, character);
        if (!tr) {
            tr = state.tr();
            insertTextIn(tr, state, character);
        }
        state = state.apply(tr);
    }
    const expected = parseMarkdown(`[Article](${href})`);
    assert(state.doc.eq(expected));
    assert(state.doc.eq(parseMarkdown(serializeMarkdown(state.doc))));
});

test('URL punctuation survives plain and explicit Markdown round trips', () => {
    const url = 'https://example.com/a_b_c/(part)?q=*_~[]&next=value';
    const plain = parseMarkdown(url + '.');
    assert.equal(parseMarkdown(serializeMarkdown(plain)).textContent, url + '.');
    assert.deepEqual(plain.firstChild.firstChild.marks, []);

    const source = '[Article](https://en.wikipedia.org/wiki/Foo_(bar)).';
    const doc = parseMarkdown(source);
    assert(doc.eq(parseMarkdown(serializeMarkdown(doc))));
    assert.equal(doc.firstChild.lastChild.text, '.');
});

test('mail links activate on click or Enter and note links require a modifier or Enter', () => {
    const note = 'entry:01900000-0000-7000-8000-000000000001';
    let href = 'mailto:a@example.com';
    const link = { getAttribute: () => href };
    const calls = [];
    const view = Object.assign(Object.create(EditorView.prototype), {
        dom: { contains: (node) => node === link },
        readDOMSelection: () => null,
        handleClickOn: (target) => calls.push(target),
    });
    const event = {
        target: { closest: () => link },
        button: 0,
        detail: 1,
        preventDefault() {},
    };
    view.onClick(event);
    view.onKeyDown({ ...event, key: 'Enter' });
    href = note;
    view.onClick(event);
    view.onClick({ ...event, ctrlKey: true });
    view.onKeyDown({ ...event, key: 'Enter' });
    assert.deepEqual(calls, ['mailto:a@example.com', 'mailto:a@example.com', note, note]);
});

test('editor input renders complete link markup delivered in one event', () => {
    const doc = parseMarkdown('');
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc, plugins: [inputRulesPlugin()] }),
        editable: () => true,
        dispatchTransaction(tr) { this.state = this.state.apply(tr); },
    });
    view.onBeforeInput({
        inputType: 'insertText',
        data: '[test](https://example.com)',
        preventDefault() {},
    });
    assert.equal(view.state.doc.textContent, 'test');
    assert.equal(view.state.doc.firstChild.firstChild.marks[0].attrs.href, 'https://example.com');
});

test('Enter renders a literal link already present at the caret', () => {
    const source = '[test](https://example.com)';
    const doc = parseMarkdown('\\' + source);
    let state = EditorState.create({ doc, plugins: [keymapPlugin(doc.type.schema)] });
    state = state.apply(state.tr().setSelection(new TextSelection(source.length + 1)));
    const view = Object.assign(Object.create(EditorView.prototype), {
        state,
        editable: () => true,
        dispatchTransaction(tr) { this.state = this.state.apply(tr); },
    });
    view.onKeyDown({ key: 'Enter', target: {}, preventDefault() {} });
    assert.equal(view.state.doc.firstChild.textContent, 'test');
    assert.equal(view.state.doc.firstChild.firstChild.marks[0].attrs.href, 'https://example.com');
    assert.equal(view.state.doc.childCount, 2);
});

test('typed links keep outer emphasis and Backspace restores the complete literal', () => {
    const literal = '[x](https://example.com)';
    for (const [delimiter, marks] of [
        ['**', ['strong']],
        ['*', ['em']],
        ['***', ['em', 'strong']],
    ]) {
        const doc = parseMarkdown(delimiter + literal.slice(0, -1) + delimiter);
        let state = EditorState.create({ doc, plugins: [inputRulesPlugin()] });
        state = state.apply(state.tr().setSelection(new TextSelection(literal.length)));
        state = state.apply(applyInputRules(state, literal.length, literal.length, ')'));
        assert.deepEqual(state.doc.firstChild.firstChild.marks.map((m) => m.type.name), [...marks, 'link']);
        assert(undoInputRule(state, (tr) => { state = state.apply(tr); }));
        assert.equal(state.doc.textContent, literal);
        assert.equal(state.selection.from, literal.length + 1);
    }
});

test('legacy HTTP and inline attachment links round trip', () => {
    const source = '[x](http://example.com) and [f](attachment:01900000-0000-7000-8000-000000000001)';
    const doc = parseMarkdown(source);
    const links = doc.firstChild.content.content.flatMap((node) => node.marks.map((mark) => mark.attrs.href));
    assert.deepEqual(links, ['http://example.com', 'attachment:01900000-0000-7000-8000-000000000001']);
    assert(doc.eq(parseMarkdown(serializeMarkdown(doc))));
});

test('link input leaves invalid destinations and literal syntax alone', () => {
    for (const source of [
        '\\[x](https://example.com)',
        '![x](https://example.com)',
        '[x](javascript:alert)',
        '[x](data:text/plain,hello)',
        '[x](https://example.com/' + 'a'.repeat(4096) + ')',
    ]) {
        const state = EditorState.create({ doc: parseMarkdown('') });
        assert.equal(applyInputRules(state, 1, 1, source), null);
    }
    const doc = parseMarkdown('[x](https://example.com "' + 'a'.repeat(4097) + '")');
    assert.equal(doc.firstChild.firstChild.marks[0].attrs.title, null);
});

test('Backspace restores the literal link in paragraphs, headings, and table cells', () => {
    const literal = '[x](https://example.com)';
    const partial = literal.slice(0, -1);
    for (const source of [
        'before ' + partial + ' after',
        '# before ' + partial + ' after',
        '| Header |\n| --- |\n| before ' + partial + ' after |',
        '*before* ' + partial + ' after',
        '`before` ' + partial + ' after',
    ]) {
        const doc = parseMarkdown(source);
        let pos;
        doc.descendants((node, start) => {
            const index = node.isText ? node.text.indexOf(partial) : -1;
            if (index >= 0) pos = start + index + partial.length;
        });
        let state = EditorState.create({ doc, plugins: [inputRulesPlugin()] });
        state = state.apply(state.tr().setSelection(new TextSelection(pos)));
        const literalState = state.apply(state.tr().insert(pos, [state.schema.text(')')]));
        state = state.apply(applyInputRules(state, pos, pos, ')'));
        assert(undoInputRule(state, (tr) => { state = state.apply(tr); }));
        assert(state.doc.eq(literalState.doc), source);
        assert.equal(state.selection.from, pos + 1, source);
    }
});

test('rendering a link exposes only its actual destination in the tooltip', (t) => {
    class TestNode {
        constructor(tag) {
            this.tag = tag;
            this.attributes = new Map();
            this.children = [];
            this.dataset = {};
        }
        setAttribute(name, value) { this.attributes.set(name, String(value)); }
        getAttribute(name) { return this.attributes.get(name) ?? null; }
        appendChild(node) {
            node.parent = this;
            this.children.push(node);
        }
        closest(selector) {
            if (selector === 'a[data-href]' && this.tag === 'a' && this.attributes.has('data-href')) return this;
            return this.parent?.closest(selector) ?? null;
        }
    }
    const globals = { document: globalThis.document, Node: globalThis.Node };
    globalThis.Node = TestNode;
    globalThis.document = {
        createElement: (tag) => new TestNode(tag),
        createTextNode: (value) => Object.assign(new TestNode('#text'), { text: value }),
    };
    t.after(() => {
        for (const [name, value] of Object.entries(globals)) {
            if (value === undefined) delete globalThis[name];
            else globalThis[name] = value;
        }
    });

    const href = 'https://actual.example/';
    const oversized = 'https://actual.example/' + 'a'.repeat(4096);
    for (const destination of [href, oversized]) {
        const source = `[label](${destination} "https://different.example/")`;
        const doc = parseMarkdown(source);
        const container = new TestNode('p');
        EditorView.prototype.renderContent(doc.firstChild, container, 1);
        const rendered = container.children[0];
        assert.equal(rendered.tag, destination === href ? 'a' : 'span');
        assert.equal(rendered.attributes.get('title'), destination === href ? href : undefined);
        assert.equal(rendered.attributes.get('data-href'), destination === href ? href : undefined);
        assert.equal(rendered.attributes.has('href'), false);
        assert.equal(rendered.children[0].text, 'label');
        const opened = [];
        const view = Object.assign(Object.create(EditorView.prototype), {
            dom: { contains: (node) => node === rendered },
            readDOMSelection: () => null,
            handleClickOn: (url) => opened.push(url),
        });
        view.onClick({ target: rendered, button: 0, detail: 1, preventDefault() {} });
        assert.deepEqual(opened, destination === href ? [href] : []);
        assert.equal(serializeMarkdown(doc), source);
    }

    const untrusted = `[label](${href}) ![tracking](https://remote.example/pixel.png) <iframe src="https://remote.example/"></iframe> <style>@import "https://remote.example/style.css";</style>`;
    let pasted = EditorState.create({ doc: parseMarkdown('') });
    makePasteHandler()(untrusted, pasted, (tr) => { pasted = pasted.apply(tr); }, true);
    for (const doc of [parseMarkdown(untrusted), pasted.doc]) {
        const container = new TestNode('p');
        EditorView.prototype.renderContent(doc.firstChild, container, 1);
        function assertInert(node) {
            if (node.tag === '#text') {
                assert.equal(typeof node.text, 'string');
                assert.equal(node.attributes.size, 0);
                assert.equal(node.children.length, 0);
                return;
            }
            assert(['p', 'a', 'img', 'span'].includes(node.tag), node.tag);
            for (const name of node.attributes.keys()) {
                assert(['title', 'data-href', 'role', 'tabindex', 'alt', 'data-blocked-image', 'contenteditable'].includes(name), name);
            }
            node.children.forEach(assertInert);
        }
        assertInert(container);
    }
});

test('dragging into or within a link does not open it after the DOM selection collapses', () => {
    const href = 'https://example.com/';
    const link = { getAttribute: () => href };
    const linkTarget = { closest: (selector) => selector === 'a[data-href]' ? link : null };
    const calls = [];
    const view = Object.assign(Object.create(EditorView.prototype), {
        dom: { contains: (node) => node === link },
        readDOMSelection: () => null,
        handleClickOn: (url) => calls.push(url),
    });
    const event = {
        target: linkTarget,
        button: 0,
        detail: 1,
        clientX: 10,
        clientY: 10,
        preventDefault() {},
    };

    view.onMouseDown(event);
    view.trackLinkPress({ ...event, clientX: 30 });
    view.onClick(event);
    view.onMouseDown({ ...event, target: {} });
    view.onClick({ ...event, clientX: 30 });
    assert.deepEqual(calls, []);

    view.onMouseDown(event);
    view.onClick({ ...event, clientX: 11 });
    assert.deepEqual(calls, [href]);
});

function textRange(doc, selector) {
    let found = null;
    doc.descendants((node, pos) => {
        if (!found && node.isText && node.text.includes(selector)) {
            const at = node.text.indexOf(selector);
            found = [pos + at, pos + at + selector.length];
        }
    });
    assert(found, selector);
    return found;
}

test('plain clipboard text preserves indentation, hard breaks, tabs and trailing spaces', () => {
    const doc = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [
            schema.text('    - first'),
            schema.nodes.hard_break.create(),
            schema.text('    - second'),
        ]),
        schema.nodes.paragraph.create(null, [schema.text('\tlead\ttab trail  ')]),
    ]);
    const { plainText, markdown } = serializeClipboardSelection(doc, 0, doc.content.size);
    assert.equal(plainText, '    - first\n    - second\n\n\tlead\ttab trail  ');
    assert.equal(markdown, serializeMarkdown(doc.cut(0, doc.content.size)));
    assert(markdown.includes('&#32;&#32;&#32;&#32;- first\\'));
});

test('plain clipboard text preserves literal entities, backslashes and empty paragraphs', () => {
    const literal = 'literal &#32; and C:\\path\\ and trailing\\';
    const doc = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [schema.text(literal)]),
        schema.nodes.paragraph.create(),
        schema.nodes.paragraph.create(null, [
            schema.text('one'),
            schema.nodes.hard_break.create(),
            schema.nodes.hard_break.create(),
            schema.text('two'),
            schema.nodes.hard_break.create(),
        ]),
    ]);
    const plain = serializePlainSelection(doc, 0, doc.content.size);
    assert.equal(plain, `${literal}\n\n\n\none\n\ntwo\n`);
});

test('plain clipboard text renders structure readably without Markdown delimiters', () => {
    const cases = [
        ['# Title\n\nSome **bold** and *italic* and `code` and [label](https://example.com)', 'Title\n\nSome bold and italic and code and label'],
        ['```js\nconst  a = 1;\n```', 'const  a = 1;'],
        ['- one\n- two\n  - nested\n- three', '- one\n- two\n  - nested\n- three'],
        ['3. three\n4. four', '3. three\n4. four'],
        ['- [ ] todo\n- [x] done', '- [ ] todo\n- [x] done'],
        ['| A | B |\n| --- | --- |\n| 1 | 2 |', 'A\tB\n1\t2'],
        ['---', '---'],
        ['![Alt](attachment:01900000-0000-7000-8000-000000000001)', 'Alt'],
        ['[report.pdf](attachment:01900000-0000-7000-8000-000000000001)', 'report.pdf'],
    ];
    for (const [source, expected] of cases) {
        const doc = parseMarkdown(source);
        assert.equal(serializePlainSelection(doc, 0, doc.content.size), expected, source);
    }
});

test('plain clipboard text respects partial selections and original list numbering', () => {
    const ordered = parseMarkdown('1. one\n2. two\n3. three\n4. four');
    const [threeFrom] = textRange(ordered, 'three');
    const itemStart = threeFrom - 2;
    assert.equal(
        serializePlainSelection(ordered, itemStart, ordered.content.size),
        '3. three\n4. four',
    );

    const tasks = parseMarkdown('- [ ] todo\n- [x] done');
    const [todoFrom, todoTo] = textRange(tasks, 'todo');
    assert.equal(serializePlainSelection(tasks, todoFrom, todoTo), 'todo');

    const code = parseMarkdown('```js\nconst a = 1;\nconst b = 2;\n```');
    const [codeFrom, codeTo] = textRange(code, 'a = 1');
    assert.equal(serializePlainSelection(code, codeFrom, codeTo), 'a = 1');

    const marked = parseMarkdown('hello **bold** world');
    const [markFrom, markTo] = textRange(marked, 'old');
    assert.equal(serializePlainSelection(marked, markFrom, markTo), 'old');
    assert.equal(serializeClipboardSelection(marked, markFrom, markTo).markdown, '**old**');
});

test('a partial item keeps no marker when the other included item renders empty', () => {
    const item = (text) => schema.nodes.list_item.create(
        null,
        [schema.nodes.paragraph.create(null, text ? [schema.text(text)] : [])],
    );
    const doc = schema.nodes.doc.create(null, [
        schema.nodes.ordered_list.create(null, [item('one'), item('')]),
    ]);
    const itemPositions = [];
    doc.descendants((node, pos) => {
        if (node.type.name === 'list_item') itemPositions.push(pos);
    });
    const [from] = textRange(doc, 'ne');
    assert.equal(serializePlainSelection(doc, from, itemPositions[1] + 3), 'ne');
});

test('html serialization drops a leading item touched only at its boundary', () => {
    const ordered = parseMarkdown('1. one\n2. two\n3. three');
    const [, oneTo] = textRange(ordered, 'one');
    const html = serializeHtmlSelection(ordered, oneTo, ordered.content.size);
    assert(html.includes('<ol start="2">'), html);
    assert.equal((html.match(/<li>/g) || []).length, 2);
    assert(!html.includes('<p style="white-space: pre-wrap"></p>'), html);
});

test('a selection ending at the next item boundary adds no empty marker', () => {
    const ordered = parseMarkdown('1. one\n2. two');
    const [oneFrom] = textRange(ordered, 'one');
    const [twoFrom] = textRange(ordered, 'two');
    const from = oneFrom - 2;
    assert.equal(serializePlainSelection(ordered, from, twoFrom), '1. one');
    const html = serializeHtmlSelection(ordered, from, twoFrom);
    assert.equal((html.match(/<li>/g) || []).length, 1);
    assert(!html.includes('two'), html);
});

test('a genuinely selected empty list item keeps its marker', () => {
    const item = (text) => schema.nodes.list_item.create(
        null,
        [schema.nodes.paragraph.create(null, text ? [schema.text(text)] : [])],
    );
    const doc = schema.nodes.doc.create(null, [
        schema.nodes.bullet_list.create(null, [item('one'), item(''), item('three')]),
    ]);
    assert.equal(serializePlainSelection(doc, 0, doc.content.size), '- one\n-\n- three');
    const html = serializeHtmlSelection(doc, 0, doc.content.size);
    assert.equal((html.match(/<li>/g) || []).length, 3);
});

test('paste routing sends plain text to code destinations and Markdown to prose', () => {
    const pasteInto = (source, pos, text, isMarkdown, plainText) => {
        let state = EditorState.create({ doc: parseMarkdown(source) });
        state = state.apply(state.tr().setSelection(new TextSelection(pos)));
        makePasteHandler()(text, state, (tr) => { state = state.apply(tr); }, isMarkdown, plainText);
        return state;
    };
    const prose = pasteInto('', 1, '**bold**', true, 'bold');
    assert.equal(serializeMarkdown(prose.doc), '**bold**');

    const codeBlock = pasteInto('```\ncode\n```', 3, '**x**', true, 'plain **x**');
    assert.equal(codeBlock.doc.textContent, 'coplain **x**de');

    const inlineCode = pasteInto('`code`', 3, '**x**', true, 'plain **x**');
    assert.equal(inlineCode.doc.textContent, 'coplain **x**de');
    assert(inlineCode.doc.firstChild.firstChild.marks.some((mark) => mark.type.name === 'code'));

    const markdownOnly = pasteInto('```\ncode\n```', 1, '**x**', true);
    assert.equal(markdownOnly.doc.textContent, '**x**code');
});

test('cut deletes nothing when a required clipboard write fails', () => {
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        editable: () => true,
        composing: false,
        readDOMSelection: () => ({ anchor: 8, head: 14 }),
        dispatch: () => assert.fail('editor mutated'),
    });
    view.onCut({
        clipboardData: {
            setData(type) {
                if (type === 'text/x-soirvu-markdown') throw new Error('refused');
            },
        },
        preventDefault() {},
        stopPropagation() {},
    });
    assert.equal(serializeMarkdown(view.state.doc), 'Before *italic* after');
});

test('copy dispatches no transaction and changes no document', () => {
    let dispatched = 0;
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        readDOMSelection: () => ({ anchor: 8, head: 14 }),
        dispatch() { dispatched++; },
    });
    view.onCopy({
        clipboardData: { setData() {} },
        preventDefault() {},
    });
    assert.equal(dispatched, 0);
});

test('copySelectionAsMarkdown copies only the selection and preserves it', async (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const copied = [];
    let changes = 0;
    let fail = false;
    const editor = createEditor(dom, {
        markdown: 'Before *italic* after',
        copyText: async (text) => {
            if (fail) throw new Error('refused');
            copied.push(text);
        },
        onChange: () => { changes++; },
    });
    t.after(() => {
        editor.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });

    editor.setTextSelection(8, 8);
    assert.equal(await editor.copySelectionAsMarkdown(), false);
    assert.deepEqual(copied, []);

    editor.setTextSelection(8, 14);
    assert.equal(await editor.copySelectionAsMarkdown(), true);
    assert.deepEqual(copied, ['*italic*']);
    assert.equal(editor.readText(8, 14), 'italic');
    assert.equal(editor.getMarkdown(), 'Before *italic* after');
    assert.equal(changes, 0);

    fail = true;
    assert.equal(await editor.copySelectionAsMarkdown(), false);
    assert.deepEqual(copied, ['*italic*']);
    assert.equal(editor.getMarkdown(), 'Before *italic* after');
    assert.equal(changes, 0);

    assert.equal(editor.exec('copyAsMarkdown'), false);
});

test('html clipboard serialization renders structure and marks semantically', () => {
    const doc = parseMarkdown('# Title\n\nSome **bold** and *italic* and ~~gone~~ and `code` and [label](https://example.com)');
    assert.equal(
        serializeHtmlSelection(doc, 0, doc.content.size),
        '<h1>Title</h1><p style="white-space: pre-wrap">Some <strong>bold</strong> and <em>italic</em> and <del>gone</del> and <code style="white-space: pre-wrap">code</code> and <a href="https://example.com">label</a></p>',
    );

    const lists = parseMarkdown('- one\n- two\n  - nested\n\n3. three\n4. four\n\n- [ ] todo\n- [x] done');
    const listsHtml = serializeHtmlSelection(lists, 0, lists.content.size);
    assert(listsHtml.includes('<ul><li><p'), listsHtml);
    assert(listsHtml.includes('<ol start="3">'), listsHtml);
    assert(listsHtml.includes('☐ '), listsHtml);
    assert(listsHtml.includes('☑ '), listsHtml);

    const table = parseMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |');
    assert.equal(
        serializeHtmlSelection(table, 0, table.content.size),
        '<table><tr><th><p style="white-space: pre-wrap">A</p></th><th><p style="white-space: pre-wrap">B</p></th></tr><tr><td><p style="white-space: pre-wrap">1</p></td><td><p style="white-space: pre-wrap">2</p></td></tr></table>',
    );

    const quote = parseMarkdown('> quoted\n\n---');
    assert.equal(
        serializeHtmlSelection(quote, 0, quote.content.size),
        '<blockquote><p style="white-space: pre-wrap">quoted</p></blockquote><hr>',
    );
});

test('html clipboard serialization escapes text and attributes and applies the link policy', () => {
    const hostile = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [
            schema.text('<script>alert("x")</script> & <b>', [schema.marks.link.create({ href: 'javascript:alert(1)' })]),
        ]),
        schema.nodes.paragraph.create(null, [
            schema.text('quoted', [schema.marks.link.create({ href: 'https://example.com/?a="b"&c=<d>' })]),
        ]),
    ]);
    const html = serializeHtmlSelection(hostile, 0, hostile.content.size);
    assert(html.includes('&lt;script&gt;'), html);
    assert(!html.includes('<script>'), html);
    assert(!html.includes('javascript:'), html);
    assert(html.includes('href="https://example.com/?a=&quot;b&quot;&amp;c=&lt;d&gt;"'), html);

    const entry = parseMarkdown('[label](entry:01900000-0000-7000-8000-000000000001)');
    const entryHtml = serializeHtmlSelection(entry, 0, entry.content.size);
    assert(!entryHtml.includes('<a '), entryHtml);
    assert(!entryHtml.includes('entry:'), entryHtml);
    assert(entryHtml.includes('label'), entryHtml);
});

test('html clipboard serialization escapes code and keeps internal destinations as labels', () => {
    const code = parseMarkdown('```js\n<div>&amp;</div>\n```');
    assert.equal(
        serializeHtmlSelection(code, 0, code.content.size),
        '<pre style="white-space: pre-wrap"><code>&lt;div&gt;&amp;amp;&lt;/div&gt;</code></pre>',
    );

    for (const source of [
        '![Alt](attachment:01900000-0000-7000-8000-000000000001)',
        '[report.pdf](attachment:01900000-0000-7000-8000-000000000001)',
    ]) {
        const doc = parseMarkdown(source);
        const html = serializeHtmlSelection(doc, 0, doc.content.size);
        assert(!html.includes('attachment:'), html);
        assert(!html.includes('<img'), html);
    }
});

test('copy writes html alongside plain text and markdown', () => {
    const flavors = new Map();
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        readDOMSelection: () => ({ anchor: 8, head: 14 }),
    });
    view.onCopy({
        clipboardData: { setData: (type, value) => flavors.set(type, value) },
        preventDefault() {},
    });
    assert.equal(flavors.get('text/plain'), 'italic');
    assert.equal(flavors.get('text/x-soirvu-markdown'), '*italic*');
    assert.equal(flavors.get('text/html'), '<p style="white-space: pre-wrap"><em>italic</em></p>');
});

test('a failed copy still claims the event so the browser cannot export the editor DOM', () => {
    let prevented = 0;
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        readDOMSelection: () => ({ anchor: 8, head: 14 }),
    });
    view.onCopy({
        clipboardData: {
            setData() { throw new Error('refused'); },
        },
        preventDefault() { prevented++; },
    });
    assert.equal(prevented, 1);
});

test('plain text keeps markers and numbering in multi-item selections', () => {
    const ordered = parseMarkdown('1. one\n2. two\n3. three\n4. four');
    const [from] = textRange(ordered, 'wo');
    const [, to] = textRange(ordered, 'th');
    assert.equal(serializePlainSelection(ordered, from, to), '2. wo\n3. th');

    const bullets = parseMarkdown('- one\n- two\n- three');
    const [bulletFrom] = textRange(bullets, 'ne');
    const [, bulletTo] = textRange(bullets, 'th');
    assert.equal(serializePlainSelection(bullets, bulletFrom, bulletTo), '- ne\n- two\n- th');
});

test('html ordered lists number from the first included item', () => {
    const ordered = parseMarkdown('1. one\n2. two\n3. three\n4. four');
    const [threeFrom] = textRange(ordered, 'three');
    const html = serializeHtmlSelection(ordered, threeFrom - 2, ordered.content.size);
    assert(html.includes('<ol start="3">'), html);
    assert(html.includes('<li><p style="white-space: pre-wrap">three</p></li>'), html);
});

test('copySelectionAsMarkdown handles attachment and image node selections', async (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const copied = [];
    const editor = createEditor(dom, {
        markdown: '[report.pdf](attachment:01900000-0000-7000-8000-000000000001)\n\n![Alt](attachment:01900000-0000-7000-8000-000000000001)',
        copyText: async (text) => { copied.push(text); },
    });
    t.after(() => {
        editor.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });

    const attachmentEl = dom.querySelector('div.attachment');
    assert(attachmentEl, 'attachment rendered');
    attachmentEl.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0, cancelable: true }));
    assert.equal(await editor.copySelectionAsMarkdown(), true);

    const imageEl = dom.querySelector('img');
    assert(imageEl, 'image rendered');
    imageEl.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0, cancelable: true }));
    assert.equal(await editor.copySelectionAsMarkdown(), true);

    assert.deepEqual(copied, [
        '[report.pdf](attachment:01900000-0000-7000-8000-000000000001)',
        '![Alt](attachment:01900000-0000-7000-8000-000000000001)',
    ]);
});

test('an html write failure does not block cut', () => {
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        editable: () => true,
        composing: false,
        readDOMSelection: () => ({ anchor: 8, head: 14 }),
        dispatch(tr) { this.state = this.state.apply(tr); },
    });
    view.onCut({
        clipboardData: {
            setData(type) {
                if (type === 'text/html') throw new Error('refused');
            },
        },
        preventDefault() {},
        stopPropagation() {},
    });
    assert.equal(serializeMarkdown(view.state.doc), 'Before  after');
});
