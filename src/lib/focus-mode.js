import { KEYBOARD_SHORTCUT } from '../constants.js';

export function matchesFocusShortcut(event, hasOpenEntry) {
    return Boolean(
        hasOpenEntry &&
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === KEYBOARD_SHORTCUT.FOCUS_KEY &&
        !event.repeat,
    );
}

export function focusPanelPinAnimation(startTop, endTop, reduceMotion = false) {
    const deltaY = startTop - endTop;
    if (reduceMotion || Math.abs(deltaY) < 1) return null;
    return {
        keyframes: [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
        options: { duration: 220, easing: 'ease-in-out' },
    };
}
