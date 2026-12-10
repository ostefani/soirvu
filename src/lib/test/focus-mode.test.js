import assert from 'node:assert/strict';
import test from 'node:test';
import { focusPanelPinAnimation, matchesFocusShortcut } from '../focus-mode.js';

test('focus shortcut requires an open entry, Cmd/Ctrl+Shift+F, and a fresh key press', () => {
    const shortcut = { key: 'F', metaKey: true, ctrlKey: false, shiftKey: true, repeat: false };
    assert.equal(matchesFocusShortcut(shortcut, true), true);
    assert.equal(matchesFocusShortcut({ ...shortcut, metaKey: false, ctrlKey: true }, true), true);
    assert.equal(matchesFocusShortcut(shortcut, false), false);
    assert.equal(matchesFocusShortcut({ ...shortcut, shiftKey: false }, true), false);
    assert.equal(matchesFocusShortcut({ ...shortcut, repeat: true }, true), false);
});

test('pin animation moves from the preview position into normal flow', () => {
    const animation = focusPanelPinAnimation(24, 280);
    assert.deepEqual(animation.keyframes, [
        { transform: 'translateY(-256px)' },
        { transform: 'translateY(0)' },
    ]);
    assert.equal(animation.options.duration, 220);
});

test('pin animation is skipped for reduced motion or unchanged position', () => {
    assert.equal(focusPanelPinAnimation(24, 280, true), null);
    assert.equal(focusPanelPinAnimation(24, 24.5), null);
});
