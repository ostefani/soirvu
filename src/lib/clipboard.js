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
            if (active && typeof active.focus === 'function') active.focus();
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
