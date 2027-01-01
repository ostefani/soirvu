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
import { MARKDOWN_CLIPBOARD_TYPE, selectionMarkdown, serializeClipboardSelection, serializeHtmlSelection, serializePlainSelection } from '../clipboard-selection.js';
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

test('copyAsMarkdown copies the selection, or the whole document when empty', async (t) => {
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
        copyFlavors: (flavors) => {
            if (fail) throw new Error('refused');
            copied.push(flavors);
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
    assert.equal(await editor.copyAsMarkdown(), 'document');
    assert.deepEqual(copied, [{
        'text/plain': 'Before *italic* after',
        [MARKDOWN_CLIPBOARD_TYPE]: 'Before *italic* after',
    }]);

    editor.setTextSelection(8, 14);
    assert.equal(await editor.copyAsMarkdown(), 'selection');
    assert.deepEqual(copied, [
        {
            'text/plain': 'Before *italic* after',
            [MARKDOWN_CLIPBOARD_TYPE]: 'Before *italic* after',
        },
        { 'text/plain': '*italic*', [MARKDOWN_CLIPBOARD_TYPE]: '*italic*' },
    ]);
    assert.equal(editor.readText(8, 14), 'italic');
    assert.equal(editor.getMarkdown(), 'Before *italic* after');
    assert.equal(changes, 0);

    fail = true;
    assert.equal(await editor.copyAsMarkdown(), false);
    assert.equal(copied.length, 2);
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
    assert.equal(flavors.get('text/html'), '<span style="white-space: pre-wrap"><em>italic</em></span>');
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

test('copyAsMarkdown handles attachment and image node selections', async (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const copied = [];
    const editor = createEditor(dom, {
        markdown: '[report.pdf](attachment:01900000-0000-7000-8000-000000000001)\n\n![Alt](attachment:01900000-0000-7000-8000-000000000001)',
        copyFlavors: (flavors) => { copied.push(flavors['text/plain']); },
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
    assert.equal(await editor.copyAsMarkdown(), 'selection');

    const imageEl = dom.querySelector('img');
    assert(imageEl, 'image rendered');
    imageEl.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0, cancelable: true }));
    assert.equal(await editor.copyAsMarkdown(), 'selection');

    assert.deepEqual(copied, [
        '[report.pdf](attachment:01900000-0000-7000-8000-000000000001)',
        '![Alt](attachment:01900000-0000-7000-8000-000000000001)',
    ]);
});

test('html fragments inside one textblock carry no block wrapper', () => {
    const list = parseMarkdown('- one\n- two');
    const [listFrom, listTo] = textRange(list, 'wo');
    assert.equal(serializeHtmlSelection(list, listFrom, listTo), '<span style="white-space: pre-wrap">wo</span>');

    const heading = parseMarkdown('# Title words');
    const [headFrom, headTo] = textRange(heading, 'Title');
    assert.equal(serializeHtmlSelection(heading, headFrom, headTo), '<span style="white-space: pre-wrap">Title</span>');

    const code = parseMarkdown('```js\nconst a = 1;\nconst b = 2;\n```');
    const [codeFrom, codeTo] = textRange(code, 'a = 1');
    assert.equal(serializeHtmlSelection(code, codeFrom, codeTo), '<code style="white-space: pre-wrap">a = 1</code>');

    const para = parseMarkdown('Before *italic* after');
    assert.equal(
        serializeHtmlSelection(para, 1, para.content.size - 1),
        '<p style="white-space: pre-wrap">Before <em>italic</em> after</p>',
    );
    assert.equal(
        serializeHtmlSelection(code, 0, code.content.size),
        '<pre style="white-space: pre-wrap"><code>const a = 1;\nconst b = 2;</code></pre>',
    );
});

test('html inline code keeps its link and other marks', () => {
    const linked = parseMarkdown('[`code`](https://example.com)');
    assert.equal(
        serializeHtmlSelection(linked, 0, linked.content.size),
        '<p style="white-space: pre-wrap"><a href="https://example.com"><code style="white-space: pre-wrap">code</code></a></p>',
    );
    const marked = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [
            schema.text('x', [schema.marks.code.create(), schema.marks.em.create(), schema.marks.strong.create()]),
        ]),
    ]);
    assert.equal(
        serializeHtmlSelection(marked, 0, marked.content.size),
        '<p style="white-space: pre-wrap"><strong><em><code style="white-space: pre-wrap">x</code></em></strong></p>',
    );
});

test('clipboard markdown keeps the source list numbering like plain text', () => {
    const ordered = parseMarkdown('1. one\n2. two\n3. three\n4. four');
    const [threeFrom] = textRange(ordered, 'three');
    const clipboard = serializeClipboardSelection(ordered, threeFrom - 2, ordered.content.size);
    assert.equal(clipboard.plainText, '3. three\n4. four');
    assert.equal(clipboard.markdown, '3. three\n4. four');

    const quote = parseMarkdown('> 1. one\n> 2. two\n> 3. three\n> 4. four');
    const [quoteFrom] = textRange(quote, 'three');
    assert.equal(
        serializeClipboardSelection(quote, quoteFrom - 2, quote.content.size).markdown,
        '> 3. three\n> 4. four',
    );
});

test('Copy as Markdown keeps source numbering and returns false instead of rejecting', async (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const copied = [];
    const editor = createEditor(dom, {
        markdown: '1. one\n2. two\n3. three\n4. four',
        copyFlavors: (flavors) => { copied.push(flavors); },
    });
    t.after(() => {
        editor.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });
    const doc = parseMarkdown('1. one\n2. two\n3. three\n4. four');
    const [threeFrom] = textRange(doc, 'three');
    editor.setTextSelection(threeFrom - 2, doc.content.size);
    assert.equal(await editor.copyAsMarkdown(), 'selection');
    assert.deepEqual(copied, [{
        'text/plain': '3. three\n4. four',
        [MARKDOWN_CLIPBOARD_TYPE]: '3. three\n4. four',
    }]);
});

test('markdown drops list items touched only at a selection boundary', () => {
    const doc = parseMarkdown('1. one\n2. two\n3. three');
    const [, oneTo] = textRange(doc, 'one');
    const [twoFrom, twoTo] = textRange(doc, 'two');
    const [threeFrom] = textRange(doc, 'three');
    assert.equal(selectionMarkdown(doc, oneTo, twoTo), '2. two');
    assert.equal(selectionMarkdown(doc, twoFrom - 2, threeFrom), '2. two');

    const bullets = parseMarkdown('- one\n- two\n- three');
    const [, bulletOneTo] = textRange(bullets, 'one');
    const [, bulletTwoTo] = textRange(bullets, 'two');
    assert.equal(selectionMarkdown(bullets, bulletOneTo, bulletTwoTo), '* two');
});

test('markdown drops a list the selection only reaches at its boundary', () => {
    const into = parseMarkdown('Before\n\n1. one\n2. two');
    const [oneFrom] = textRange(into, 'one');
    assert.equal(selectionMarkdown(into, 1, oneFrom), 'Before');
    assert.equal(selectionMarkdown(into, 1, oneFrom - 2), 'Before');

    const outOf = parseMarkdown('1. one\n2. two\n\nAfter');
    const [, twoTo] = textRange(outOf, 'two');
    const [, afterTo] = textRange(outOf, 'After');
    assert.equal(selectionMarkdown(outOf, twoTo, afterTo), 'After');

    const nested = parseMarkdown('Before\n\n- outer\n  1. one\n  2. two');
    const [nestedOneFrom] = textRange(nested, 'one');
    assert.equal(selectionMarkdown(nested, 1, nestedOneFrom), 'Before\n\n* outer');

    const nestedOut = parseMarkdown('- outer\n  1. one\n  2. two\n\nAfter');
    const [, outerTo] = textRange(nestedOut, 'outer');
    const [, nestedAfterTo] = textRange(nestedOut, 'After');
    const nestedOutMarkdown = selectionMarkdown(nestedOut, outerTo, nestedAfterTo);
    assert(nestedOutMarkdown.includes('1. one'), nestedOutMarkdown);
    assert(nestedOutMarkdown.includes('2. two'), nestedOutMarkdown);
    assert(nestedOutMarkdown.endsWith('After'), nestedOutMarkdown);
});

test('blockquote and table boundaries contribute nothing in any format', () => {
    const quote = parseMarkdown('Before\n\n> quoted\n\nAfter');
    const [quotedFrom, quotedTo] = textRange(quote, 'quoted');
    const [, afterTo] = textRange(quote, 'After');
    for (const [from, to, expected] of [
        [1, quotedFrom, 'Before'],
        [quotedTo, afterTo, 'After'],
    ]) {
        assert.equal(selectionMarkdown(quote, from, to), expected);
        assert.equal(serializePlainSelection(quote, from, to), expected);
        assert.equal(serializeHtmlSelection(quote, from, to), `<p style="white-space: pre-wrap">${expected}</p>`);
    }

    const table = parseMarkdown('Before\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter');
    const [aFrom] = textRange(table, 'A');
    const [, twoTo] = textRange(table, '2');
    const [, tableAfterTo] = textRange(table, 'After');
    for (const [from, to, expected] of [
        [1, aFrom, 'Before'],
        [twoTo, tableAfterTo, 'After'],
    ]) {
        assert.equal(selectionMarkdown(table, from, to), expected);
        assert.equal(serializePlainSelection(table, from, to), expected);
        assert.equal(serializeHtmlSelection(table, from, to), `<p style="white-space: pre-wrap">${expected}</p>`);
    }
});

test('empty first and last table cells touched at their caret contribute nothing', () => {
    const emptyCellCaret = (doc, cellIndex) => {
        let seen = -1;
        let caret = null;
        doc.descendants((node, pos) => {
            if (node.type.name === 'table_cell') {
                seen++;
                if (seen === cellIndex) caret = pos + 2;
            }
        });
        return caret;
    };

    const first = parseMarkdown('Before\n\n|  | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter');
    const firstCaret = emptyCellCaret(first, 0);
    assert.equal(selectionMarkdown(first, 1, firstCaret), 'Before');
    assert.equal(serializePlainSelection(first, 1, firstCaret), 'Before');
    assert.equal(serializeHtmlSelection(first, 1, firstCaret), '<p style="white-space: pre-wrap">Before</p>');

    const last = parseMarkdown('Before\n\n| A | B |\n| --- | --- |\n| 1 |  |\n\nAfter');
    const lastCaret = emptyCellCaret(last, 3);
    const [, afterTo] = textRange(last, 'After');
    assert.equal(selectionMarkdown(last, lastCaret, afterTo), 'After');
    assert.equal(serializePlainSelection(last, lastCaret, afterTo), 'After');
    assert.equal(serializeHtmlSelection(last, lastCaret, afterTo), '<p style="white-space: pre-wrap">After</p>');
});

test('html table rendering pads uneven rows instead of throwing', () => {
    const cell = (text, header = false) => schema.nodes.table_cell.create(
        { header },
        [schema.nodes.paragraph.create(null, text ? [schema.text(text)] : [])],
    );
    const row = (cells) => schema.nodes.table_row.create(null, cells);
    const doc = schema.nodes.doc.create(null, [
        schema.nodes.table.create(null, [
            row([cell('A', true), cell('B', true), cell('C', true)]),
            row([cell('1'), cell('2')]),
        ]),
    ]);
    const html = serializeHtmlSelection(doc, 0, doc.content.size);
    assert(html.endsWith('<td></td></tr></table>'), html);
});

test('a table row touched only at its boundary adds no empty row', () => {
    const doc = parseMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |');
    const [oneFrom] = textRange(doc, '1');
    const [threeFrom] = textRange(doc, '3');
    assert.equal(serializePlainSelection(doc, oneFrom, threeFrom), '1\t2');
    assert.equal(selectionMarkdown(doc, oneFrom, threeFrom), '| 1 | 2 |\n| --- | --- |\n');
    assert.equal(
        serializeHtmlSelection(doc, oneFrom, threeFrom),
        '<table><tr><td><p style="white-space: pre-wrap">1</p></td><td><p style="white-space: pre-wrap">2</p></td></tr></table>',
    );

    const [, twoTo] = textRange(doc, '2');
    const [, fourTo] = textRange(doc, '4');
    assert.equal(serializePlainSelection(doc, twoTo, fourTo), '3\t4');
    assert.equal(selectionMarkdown(doc, twoTo, fourTo), '| 3 | 4 |\n| --- | --- |\n');
});

test('copyAsMarkdown on an empty entry copies nothing', async (t) => {
    const window = new Window();
    const keys = ['document', 'Node', 'NodeFilter'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    const dom = document.createElement('div');
    document.body.append(dom);
    const copied = [];
    const editor = createEditor(dom, {
        markdown: '',
        copyFlavors: (flavors) => { copied.push(flavors); },
    });
    t.after(() => {
        editor.destroy();
        window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    });
    assert.equal(await editor.copyAsMarkdown(), 'empty');
    assert.deepEqual(copied, []);
});

test('markdown of text inside one list item or cell carries no wrapper', () => {
    const list = parseMarkdown('- one\n- two');
    assert.equal(selectionMarkdown(list, ...textRange(list, 'wo')), 'wo');
    assert.equal(selectionMarkdown(list, ...textRange(list, 'two')), 'two');

    const table = parseMarkdown('| A | B |\n| --- | --- |\n| one | 2 |');
    assert.equal(selectionMarkdown(table, ...textRange(table, 'one')), 'one');
    assert.equal(selectionMarkdown(table, ...textRange(table, 'ne')), 'ne');

    const quote = parseMarkdown('> quoted text');
    assert.equal(selectionMarkdown(quote, ...textRange(quote, 'qu')), 'qu');

    const heading = parseMarkdown('# Title words');
    assert.equal(selectionMarkdown(heading, ...textRange(heading, 'Ti')), 'Ti');
    assert.equal(selectionMarkdown(heading, 1, heading.content.size - 1), '# Title words');

    const code = parseMarkdown('```js\nconst a = 1;\n```');
    assert.equal(selectionMarkdown(code, ...textRange(code, 'a = 1')), '```js\na = 1\n```');
});

test('copyAsMarkdown copies a structured entry with no text', async (t) => {
    for (const markdown of ['#', '```\n```']) {
        const window = new Window();
        const keys = ['document', 'Node', 'NodeFilter'];
        const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
        for (const key of keys) globalThis[key] = window[key];
        const dom = document.createElement('div');
        document.body.append(dom);
        const copied = [];
        const editor = createEditor(dom, {
            markdown,
            copyFlavors: (flavors) => { copied.push(flavors); },
        });
        assert.equal(await editor.copyAsMarkdown(), 'document', markdown);
        assert.equal(copied.length, 1, markdown);
        assert.equal(copied[0]['text/plain'], serializeMarkdown(parseMarkdown(markdown)));
        editor.destroy();
        await window.close();
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
    }
});

test('a header row touched only at its boundary is not retained', () => {
    const doc = parseMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |');
    const [, bTo] = textRange(doc, 'B');
    const [, twoTo] = textRange(doc, '2');
    assert.equal(selectionMarkdown(doc, bTo, twoTo), '| 1 | 2 |\n| --- | --- |\n');
    assert.equal(serializePlainSelection(doc, bTo, twoTo), '1\t2');
});

test('multi-row table selections keep column alignment in every format', () => {
    const doc = parseMarkdown('| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |');
    const [bFrom] = textRange(doc, 'B');
    const [, fiveTo] = textRange(doc, '5');
    assert.equal(selectionMarkdown(doc, bFrom, fiveTo), '|  | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 |  |\n');
    assert.equal(serializePlainSelection(doc, bFrom, fiveTo), '\tB\tC\n1\t2\t3\n4\t5\t');
    assert.equal(
        serializeHtmlSelection(doc, bFrom, fiveTo),
        '<table><tr><th></th><th><p style="white-space: pre-wrap">B</p></th><th><p style="white-space: pre-wrap">C</p></th></tr><tr><td><p style="white-space: pre-wrap">1</p></td><td><p style="white-space: pre-wrap">2</p></td><td><p style="white-space: pre-wrap">3</p></td></tr><tr><td><p style="white-space: pre-wrap">4</p></td><td><p style="white-space: pre-wrap">5</p></td><td></td></tr></table>',
    );

    const [aFrom] = textRange(doc, 'A');
    const [, twoTo] = textRange(doc, '2');
    assert.equal(selectionMarkdown(doc, aFrom, twoTo), '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |  |\n');
    assert.equal(serializePlainSelection(doc, aFrom, twoTo), 'A\tB\tC\n1\t2\t');
    assert(serializeHtmlSelection(doc, aFrom, twoTo).endsWith('<td></td></tr></table>'));
});

test('intentionally selected empty table cells and rows stay intact', () => {
    const doc = parseMarkdown('Before\n\n| A | B |\n| --- | --- |\n|  |  |\n| 1 | 2 |\n\nAfter');
    const [, afterTo] = textRange(doc, 'After');
    assert.equal(
        selectionMarkdown(doc, 1, afterTo),
        'Before\n\n| A | B |\n| --- | --- |\n|  |  |\n| 1 | 2 |\n\nAfter',
    );
    assert.equal(serializePlainSelection(doc, 1, afterTo), 'Before\n\nA\tB\n\t\n1\t2\n\nAfter');
    assert(serializeHtmlSelection(doc, 1, afterTo).includes('<td><p style="white-space: pre-wrap"></p></td>'));
});

test('markdown keeps empty table cells in partially selected rows', () => {
    const doc = parseMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |');
    const [bFrom] = textRange(doc, 'B');
    const markdown = selectionMarkdown(doc, bFrom - 1, doc.content.size);
    assert.equal(markdown, '|  | B |\n| --- | --- |\n| 1 | 2 |\n');
    const cells = [];
    parseMarkdown(markdown).descendants((node) => {
        if (node.type.name === 'table_cell') cells.push(node.textContent);
    });
    assert.deepEqual(cells, ['', 'B', '1', '2']);
});

test('markdown restores the leading paragraph of an item cut inside its nested list', () => {
    const doc = parseMarkdown('- outer\n  1. one\n  2. two');
    const [oneFrom] = textRange(doc, 'one');
    assert.equal(
        selectionMarkdown(doc, oneFrom, doc.content.size),
        '* &#0008203;\n  1. one\n  2. two',
    );
});

test('a nested ordered list starting above 1 survives a markdown round trip', () => {
    const doc = parseMarkdown('- outer\n  1. one\n  2. two\n  3. three');
    const [twoFrom] = textRange(doc, 'two');
    const markdown = selectionMarkdown(doc, twoFrom, doc.content.size);
    assert.equal(markdown, '* &#0008203;\n\n  2. two\n  3. three');
    const reparsed = parseMarkdown(markdown);
    const lists = [];
    reparsed.descendants((node) => {
        if (node.type.name === 'ordered_list') lists.push(node);
    });
    assert.equal(lists.length, 1);
    assert.equal(lists[0].attrs.order, 2);
    assert.deepEqual(
        lists[0].content.content.map((item) => item.textContent),
        ['two', 'three'],
    );
    assert.equal(serializeMarkdown(reparsed), markdown);
});

test('full selection keeps nested list numbering', () => {
    const doc = parseMarkdown('5. a\n   1. b\n6. c');
    assert.equal(selectionMarkdown(doc, 0, doc.content.size), serializeMarkdown(doc));
});

test('a multi-line code fragment keeps its line breaks in html', () => {
    const code = parseMarkdown('```js\nconst a = 1;\nconst b = 2;\n```');
    const [from] = textRange(code, 'const a');
    const [, to] = textRange(code, 'b = 2');
    assert.equal(
        serializeHtmlSelection(code, from, to),
        '<pre style="white-space: pre-wrap"><code>const a = 1;\nconst b = 2</code></pre>',
    );
});

test('a required clipboard write failure calls the failure notice without logging content', () => {
    let failures = 0;
    const view = Object.assign(Object.create(EditorView.prototype), {
        state: EditorState.create({ doc: parseMarkdown('Before *italic* after') }),
        readDOMSelection: () => ({ anchor: 8, head: 14 }),
        onClipboardFailure: () => { failures++; },
    });
    view.onCopy({
        clipboardData: { setData() { throw new Error('refused'); } },
        preventDefault() {},
    });
    assert.equal(failures, 1);

    view.onCopy({
        clipboardData: {
            setData(type) {
                if (type === 'text/html') throw new Error('refused');
            },
        },
        preventDefault() {},
    });
    assert.equal(failures, 1, 'optional html failure stays silent');
});

test('the code copy button is disabled while composing and re-enabled on compositionend', async (t) => {
    const copied = [];
    const { view, dom } = mountCopyView(t, '```\ncode\n```', copied);
    const controller = view.copyButtonController;
    view.onHoverBlock({ target: dom.childNodes[0].firstChild, clientY: 10 });
    assert.equal(controller.button.disabled, false);
    view.onCompositionStart();
    assert.equal(controller.button.disabled, true);
    assert.equal(await controller.onClick({ preventDefault() {} }), false);
    assert.deepEqual(copied, []);
    view.onCompositionEnd();
    assert.equal(controller.button.disabled, false);
});

test('Copy as Markdown output pastes back through its clipboard type, not text guessing', () => {
    const source = schema.nodes.doc.create(null, [
        schema.nodes.paragraph.create(null, [
            schema.text('    - first'),
            schema.nodes.hard_break.create(),
            schema.text('    - second'),
        ]),
    ]);
    const markdown = serializeClipboardSelection(source, 0, source.content.size).markdown;
    let state = EditorState.create({ doc: parseMarkdown('') });
    makePasteHandler()(markdown, state, (tr) => { state = state.apply(tr); }, true, markdown);
    assert.equal(serializeMarkdown(state.doc), markdown);
});

test('ordinary text with line-ending backslashes pastes literally', () => {
    const textsOf = (doc) => {
        const texts = [];
        doc.descendants((node) => { if (node.isText) texts.push(node.text); });
        return texts;
    };
    for (const [literal, texts] of [
        ['docker run \\\n  nginx', ['docker run \\', '  nginx']],
        ['literal &#32; and C:\\path\\', ['literal &#32; and C:\\path\\']],
        ['    - first\\\n    - second', ['    - first\\', '    - second']],
    ]) {
        let pasted = EditorState.create({ doc: parseMarkdown('') });
        makePasteHandler()(literal, pasted, (tr) => { pasted = pasted.apply(tr); });
        assert.deepEqual(textsOf(pasted.doc), texts, literal);
    }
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
