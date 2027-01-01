// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Olha Stefanishyna

import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { copyFlavors, copyText } from '../clipboard.js';

function mountClipboard(t, execResult, backward = false) {
    const window = new Window();
    const keys = ['document', 'Node'];
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    for (const key of keys) globalThis[key] = window[key];
    t.after(async () => {
        keys.forEach((key, index) => {
            if (previous[index]) Object.defineProperty(globalThis, key, previous[index]);
            else delete globalThis[key];
        });
        await window.close();
    });
    const button = document.createElement('button');
    const source = document.createElement('div');
    source.textContent = 'italic';
    document.body.append(button, source);
    button.focus();
    const selection = document.getSelection();
    if (backward) {
        selection.setBaseAndExtent(source.firstChild, 5, source.firstChild, 1);
    } else {
        const range = document.createRange();
        range.selectNodeContents(source);
        selection.removeAllRanges();
        selection.addRange(range);
    }
    let command = null;
    Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: (cmd) => { command = cmd; return execResult; },
    });
    return { button, selection, command: () => command };
}

test('copyFlavors writes every flavor through one claimed copy event', async (t) => {
    mountClipboard(t, true);
    const flavors = new Map();
    Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: () => {
            const event = new document.defaultView.Event('copy', { cancelable: true });
            event.clipboardData = { setData: (type, value) => flavors.set(type, value) };
            document.dispatchEvent(event);
            return true;
        },
    });
    copyFlavors({ 'text/plain': 'md', 'text/x-soirvu-markdown': 'md' });
    assert.deepEqual([...flavors.entries()].sort(), [
        ['text/plain', 'md'],
        ['text/x-soirvu-markdown', 'md'],
    ]);
});

test('copyFlavors rethrows a failure raised inside the copy listener', async (t) => {
    mountClipboard(t, true);
    Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: () => {
            const event = new document.defaultView.Event('copy', { cancelable: true });
            event.clipboardData = { setData: () => { throw new Error('refused inside listener'); } };
            document.dispatchEvent(event);
            return true;
        },
    });
    assert.throws(() => copyFlavors({ 'text/plain': 'md' }), /refused inside listener/);
});

test('copyFlavors honours a false execCommand result even when flavors were written', async (t) => {
    mountClipboard(t, true);
    Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: () => {
            const event = new document.defaultView.Event('copy', { cancelable: true });
            event.clipboardData = { setData: () => {} };
            document.dispatchEvent(event);
            return false;
        },
    });
    assert.throws(() => copyFlavors({ 'text/plain': 'md' }), /copy refused/);
});

test('copyFlavors throws when no copy event is written', async (t) => {
    mountClipboard(t, false);
    assert.throws(() => copyFlavors({ 'text/plain': 'md' }), /copy refused/);
});

test('the textarea fallback restores focus and selection after copying', async (t) => {
    const { button, selection, command } = mountClipboard(t, true);
    await copyText('copied');
    assert.equal(command(), 'copy');
    assert.equal(document.activeElement, button);
    assert.equal(selection.rangeCount, 1);
    assert.equal(selection.toString(), 'italic');
    assert.equal(document.querySelector('textarea'), null);
});

test('the textarea fallback restores a backward selection with its direction intact', async (t) => {
    const { button, selection } = mountClipboard(t, true, true);
    assert.equal(selection.anchorOffset, 5);
    assert.equal(selection.focusOffset, 1);
    await copyText('copied');
    assert.equal(document.activeElement, button);
    assert.equal(selection.anchorOffset, 5);
    assert.equal(selection.focusOffset, 1);
    assert.equal(selection.toString(), 'tali');
});

test('the textarea fallback restores focus and selection even when the copy is refused', async (t) => {
    const { button, selection } = mountClipboard(t, false);
    await assert.rejects(copyText('copied'), /copy refused/);
    assert.equal(document.activeElement, button);
    assert.equal(selection.rangeCount, 1);
    assert.equal(selection.toString(), 'italic');
    assert.equal(document.querySelector('textarea'), null);
});
