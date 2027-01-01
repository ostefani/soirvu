// Writes several clipboard flavors in one synchronous copy
// event, so destinations that cannot read the async Clipboard
// API still receive every representation (text/plain plus the
// editor's Markdown type). Call synchronously from the user
// gesture. The capture listener claims the event before any
// editor handler sees it. Listener failures are recorded and
// rethrown here: an exception inside a copy listener does not
// propagate through execCommand in every engine.
export function copyFlavors(flavors, doc = document) {
    let written = false;
    let failure = null;
    const onCopy = (event) => {
        try {
            event.preventDefault();
            event.stopImmediatePropagation();
            for (const [type, value] of Object.entries(flavors)) {
                event.clipboardData.setData(type, value);
            }
            written = true;
        } catch (error) {
            failure = error;
        }
    };
    doc.addEventListener('copy', onCopy, true);
    let result;
    try {
        result = doc.execCommand('copy');
    } finally {
        doc.removeEventListener('copy', onCopy, true);
    }
    if (failure) throw failure;
    if (!written || result === false) throw new Error('copy refused');
}

export async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return;
    } catch {
        const selection = document.getSelection();
        const ranges = [];
        if (selection) {
            for (let i = 0; i < selection.rangeCount; i++) {
                ranges.push(selection.getRangeAt(i).cloneRange());
            }
        }
        const single = selection && selection.rangeCount === 1 ? {
            anchorNode: selection.anchorNode,
            anchorOffset: selection.anchorOffset,
            focusNode: selection.focusNode,
            focusOffset: selection.focusOffset,
        } : null;
        const active = document.activeElement;
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        try {
            if (!document.execCommand('copy')) throw new Error('copy refused');
        } finally {
            area.remove();
            if (active && typeof active.focus === 'function') active.focus({ preventScroll: true });
            if (selection && single && typeof selection.setBaseAndExtent === 'function') {
                try {
                    selection.setBaseAndExtent(
                        single.anchorNode,
                        single.anchorOffset,
                        single.focusNode,
                        single.focusOffset,
                    );
                } catch {
                    selection.removeAllRanges();
                    for (const range of ranges) selection.addRange(range);
                }
            } else if (selection && ranges.length) {
                selection.removeAllRanges();
                for (const range of ranges) selection.addRange(range);
            }
        }
    }
}
