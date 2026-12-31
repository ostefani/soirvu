// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Olha Stefanishyna

import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { copyText } from '../clipboard.js';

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
