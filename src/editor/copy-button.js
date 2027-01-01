// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Olha Stefanishyna
// The code-block copy button: one button for the whole editor,
// pinned to the top-right corner of the targeted code block.
//
// The button lives on document.body, outside the editor tree —
// the view's reconciler indexes the editor's children directly,
// so nothing foreign may sit among them, and a button outside
// the tree can never be selected or copied as page content. A
// click copies the block node's text from the model: the code
// itself, without the Markdown fences or language a selection
// copy would serialize.
//
// Event-driven, with centralized rendering: the view reports
// editor events (hover, selection, document change, mouse
// leave, drag start), handlers update internal state, and
// render() is the only method that writes to the button DOM.
// Visibility is derived from the target; feedback is explicit
// state ("idle" | "copied" | "failed"), never inferred from
// label text. Clipboard-request validity and button visibility
// are independent lifecycles: a document change invalidates a
// pending request even when the target block survives, and a
// layout change is caught by validating the target's geometry
// at click time.

export class CopyButtonController {
    constructor({ root, copyText, getState, isComposing }) {
        this.root = root || null;
        this.document = root?.ownerDocument || null;
        this.window = this.document?.defaultView || null;
        this.copyText = copyText;
        this.getState = getState;
        this.isComposing = isComposing;
        this.button = null;
        this.liveRegion = null;
        this.target = null;
        this.feedback = "idle";
        this.feedbackTimer = null;
        this.requestId = 0;
        this.bound = false;
        this.hideHandler = () => this.hide();
    }

    bind() {
        if (this.bound || !this.document) return;
        // The button is fixed to the block's on-screen corner;
        // scrolling any container (the editor, a code block
        // sideways, an ancestor, or the document) or resizing the
        // viewport moves the block, so the button hides until the
        // next hover or selection instead of copying a stale block.
        this.document.addEventListener("scroll", this.hideHandler, true);
        if (this.window) this.window.addEventListener("resize", this.hideHandler);
        this.bound = true;
    }

    unbind() {
        if (!this.bound) return;
        this.document.removeEventListener("scroll", this.hideHandler, true);
        if (this.window) this.window.removeEventListener("resize", this.hideHandler);
        this.bound = false;
    }

    destroy() {
        this.unbind();
        this.invalidateRequest();
        clearTimeout(this.feedbackTimer);
        this.feedbackTimer = null;
        this.feedback = "idle";
        this.target = null;
        if (this.button) this.button.remove();
        if (this.liveRegion) this.liveRegion.remove();
        this.button = null;
        this.liveRegion = null;
    }

    onHover(blockEl, rect) {
        // A keyboard-focused button keeps the block it was focused
        // for: pointer hover must not silently retarget it (Enter
        // would then copy a block the user never focused on).
        if (this.hasFocus()) return;
        if (!blockEl || blockEl._node?.type.name !== "code_block") {
            this.hide();
            return;
        }
        this.sync(blockEl, rect, "hover");
    }

    onMouseLeave(relatedTarget) {
        if (relatedTarget === this.button || this.hasFocus()) return;
        this.hide();
    }

    onDragStart() {
        this.hide();
    }

    onCompositionChange() {
        this.render();
    }

    onSelectionChange() {
        const state = this.getState();
        if (!this.root?.childNodes || !state?.selection) return;
        const hideIfSelectionSourced = () => {
            if (this.target?.source === "selection") this.hide();
        };
        if (this.isComposing() || state.selection.type !== "text") {
            hideIfSelectionSourced();
            return;
        }
        const $pos = state.doc.resolve(state.selection.head);
        if ($pos.depth < 1) {
            hideIfSelectionSourced();
            return;
        }
        const index = $pos.index(0);
        const node = state.doc.child(index);
        if (node.type.name !== "code_block") {
            hideIfSelectionSourced();
            return;
        }
        const el = this.root.childNodes[index];
        if (!el || el._node !== node) return;
        this.sync(el, el.getBoundingClientRect(), "selection");
    }

    onDocumentChange() {
        // Any document change may have altered the very code a
        // pending copy captured, so invalidate its feedback even
        // when the target block survives revalidation below. A
        // failed revalidation hides (and renders) by itself, so
        // only a surviving target needs the follow-up render.
        if (this.target) {
            this.invalidateRequest();
            this.clearFeedback();
        }
        if (this.revalidate()) this.render();
    }

    onMouseDown(e) {
        // Keep the editor's caret and selection where they are:
        // pressing the button must not move focus or collapse
        // the selection it is about to copy from the model.
        e.preventDefault();
    }

    async onClick(e) {
        e.preventDefault();
        e.stopPropagation?.();
        if (this.isComposing() || !this.target) return false;
        const { doc } = this.getState();
        const node = doc.nodeAt(this.target.pos);
        if (!node || node.type.name !== "code_block") return false;
        // A document position alone cannot prove the button still
        // sits over that block: layout changes (images loading,
        // sidebars resizing, collapsibles toggling) can move a
        // different block underneath it without any scroll,
        // resize, or edit. One geometry read on this user-initiated
        // click is cheap insurance against copying the wrong code
        // into a terminal; on mismatch, hide and cancel.
        const target = this.target;
        if (target.el) {
            const rect = target.el.getBoundingClientRect();
            const anchored = target.top !== undefined && target.left !== undefined &&
                Math.abs(rect.top + 6 - target.top) <= 1 &&
                Math.abs(Math.max(6, rect.right - 6) - target.left) <= 1;
            if (!target.el.isConnected || target.el._node !== node || !anchored) {
                this.hide();
                return false;
            }
        }
        const text = node.textContent;
        const requestId = this.invalidateRequest();
        try {
            await this.copyText(text);
        } catch {
            if (requestId === this.requestId) this.showFeedback("failed");
            return false;
        }
        if (requestId === this.requestId) this.showFeedback("copied");
        return true;
    }

    sync(blockEl, rect, source) {
        this.ensure();
        const top = rect.top + 6;
        // The stylesheet anchors the button by its right edge
        // (translateX(-100%)), so the left coordinate is the
        // block's right edge and no layout read is needed; a
        // wider feedback label grows leftwards, not past the edge.
        const left = Math.max(6, rect.right - 6);
        if (this.target?.pos !== blockEl._pos || this.target?.source !== source) {
            this.invalidateRequest();
            this.target = { pos: blockEl._pos, source, el: blockEl, top, left };
            this.clearFeedback();
        } else {
            this.target.el = blockEl;
            this.target.top = top;
            this.target.left = left;
        }
        this.render();
    }

    revalidate() {
        if (!this.target) return false;
        const { doc } = this.getState();
        let node = null;
        let index = -1;
        try {
            node = doc.nodeAt(this.target.pos);
            index = doc.resolve(this.target.pos).index(0);
        } catch {
            node = null;
        }
        const el = index >= 0 ? this.root?.childNodes[index] : null;
        if (!node || node.type.name !== "code_block" || !el || el._node !== node) {
            this.hide();
            return false;
        }
        // The block still starts at the stored position (edits
        // inside it keep its start), so the target survives the
        // edit: refresh the element the reconciler rendered for
        // it instead of hiding and re-showing on every keystroke.
        // The click-time geometry check in onClick remains the
        // backstop for edits that moved a different block here.
        this.target.el = el;
        return true;
    }

    hide() {
        this.invalidateRequest();
        if (!this.target) return;
        this.target = null;
        this.clearFeedback();
        this.render();
    }

    clearFeedback() {
        this.feedback = "idle";
        clearTimeout(this.feedbackTimer);
        this.feedbackTimer = null;
    }

    showFeedback(feedback) {
        if (!this.button) return;
        this.clearFeedback();
        this.feedback = feedback;
        this.render();
        this.feedbackTimer = setTimeout(() => {
            this.feedback = "idle";
            this.feedbackTimer = null;
            this.render();
        }, 1600);
    }

    render() {
        if (!this.button) return;
        const button = this.button;
        const display = this.target ? "block" : "none";
        if (button.style.display !== display) button.style.display = display;
        if (this.target) {
            const top = this.target.top + "px";
            const left = this.target.left + "px";
            if (button.style.top !== top) button.style.top = top;
            if (button.style.left !== left) button.style.left = left;
        }
        const label = this.feedback === "copied" ? "Copied"
            : this.feedback === "failed" ? "Copy failed" : "Copy";
        const ariaLabel = this.feedback === "idle" ? "Copy code" : label;
        if (button.textContent !== label) button.textContent = label;
        if (button.title !== ariaLabel) button.title = ariaLabel;
        if (button.getAttribute("aria-label") !== ariaLabel) {
            button.setAttribute("aria-label", ariaLabel);
        }
        // Copying stays available in a read-only entry by design;
        // IME composition is the one inert state (onClick guards
        // it too, but a disabled button must not look clickable).
        const composing = typeof this.isComposing === "function" ? this.isComposing() : false;
        if (button.disabled !== composing) button.disabled = composing;
        if (this.liveRegion) {
            const live = this.feedback === "idle" ? "" : label;
            if (this.liveRegion.textContent !== live) this.liveRegion.textContent = live;
        }
    }

    ensure() {
        if (this.button || !this.document) return;
        const live = this.document.createElement("span");
        live.className = "code-copy-live";
        live.setAttribute("aria-live", "polite");
        this.document.body.appendChild(live);
        const button = this.document.createElement("button");
        button.type = "button";
        button.className = "code-copy-button";
        button.addEventListener("mousedown", (e) => this.onMouseDown(e));
        button.addEventListener("click", (e) => this.onClick(e));
        this.document.body.appendChild(button);
        this.liveRegion = live;
        this.button = button;
    }

    hasFocus() {
        return Boolean(this.button && this.document && this.document.activeElement === this.button);
    }

    invalidateRequest() {
        this.requestId = (this.requestId ?? 0) + 1;
        return this.requestId;
    }
}
