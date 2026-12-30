// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Olha Stefanishyna
// Our own editor view (substitute for prosemirror-view).
//
// The view renders the document as DOM under one contenteditable
// root and turns browser input back into transactions:
//
// - Rendering is per top-level block. A state change re-renders
//   only the blocks whose nodes actually changed (unchanged
//   subtrees keep their identity through the model), and kept
//   blocks after an edit get their stored positions shifted.
// - Typing arrives through `beforeinput` and is translated into
//   transactions before the browser touches the DOM, so the DOM
//   is always a projection of the state — never the source of it.
// - IME composition is the one exception: while composing, the
//   browser owns the DOM text, and compositionend commits the
//   result back as a text replacement. An `input` safety net
//   resyncs a block whose DOM text ever drifts from the state
//   (dictation, autocorrect, an input type we did not handle).
//
// Positions are tracked on the DOM nodes themselves (`_pos`): a
// text node knows the document position of its first character,
// an element knows the position just before its node.

import { Fragment, Slice } from "prosemirror-model";
import { NodeSelection, TextSelection, selectionNear } from "./state.js";
import { deleteToLineStart, insertTextIn } from "./commands.js";
import { inlineSlice } from "./transform.js";
import { caretScrollDelta } from "./scroll.js";
import { tokenize } from "./highlight.js";
import { serializeMarkdown } from "./markdown.js";
import { completeMarkdownLink, isMacLineDelete } from "./rules.js";
import { classifyHref } from "../lib/entry-target.js";
import { copyText } from "../lib/clipboard.js";

const MARKDOWN_CLIPBOARD_TYPE = "text/x-soirvu-markdown";
const TEXT_WRAPPER_TAGS = new Set(["SPAN", "CODE", "EM", "STRONG", "DEL", "A"]);

// ---------------------------------------------------------------------------
// Rendering

function buildDOM(spec, fillContent) {
    if (typeof spec === "string") {
        const el = document.createElement(spec);
        fillContent(el);
        return el;
    }
    if (spec instanceof Node) return spec;
    const [tag, ...rest] = spec;
    const el = document.createElement(tag);
    for (const part of rest) {
        if (part === 0) {
            fillContent(el);
        } else if (Array.isArray(part)) {
            el.appendChild(buildDOM(part, fillContent));
        } else if (typeof part === "string") {
            el.appendChild(document.createTextNode(part));
        } else if (part && typeof part === "object") {
            for (const [name, value] of Object.entries(part)) {
                if (value == null) continue;
                if (name === "class") el.className = value;
                else if (name === "style") el.style.cssText = value;
                else el.setAttribute(name, value);
            }
        }
    }
    return el;
}

// The positioned atom ancestor of a DOM node, if any. Node views
// (hydrated attachments) contain foreign DOM whose nodes carry
// no _pos of their own; the atom owns their position.
function enclosingAtom(domNode) {
    let n = domNode.nodeType === 1 ? domNode : domNode.parentNode;
    while (n) {
        if (n.dataset && n.dataset.atom && n._pos !== undefined) return n;
        n = n.parentNode;
    }
    return null;
}

function assetUrl(id) {
    // §12: on Windows the scheme is served as an
    // http://<scheme>.localhost origin; everywhere else
    // the scheme form. The protocol handler reads the id
    // from the path either way.
    return navigator.userAgent.includes("Windows")
        ? `http://soirvu-asset.localhost/${id}`
        : `soirvu-asset://localhost/${id}`;
}

function markElement(mark) {
    const spec = mark.type.spec.toDOM(mark, true);
    return buildDOM(spec, () => { });
}

export class EditorView {
    constructor(el, options) {
        this.dom = el;
        this.state = options.state;
        this.dispatchTransaction = options.dispatchTransaction;
        this.editable = options.editable || (() => true);
        this.handleClickOn = options.handleClickOn || null;
        this.onTaskToggle = options.onTaskToggle || null;
        this.onPasteText = options.onPasteText || null;
        this.onAttachFile = options.onAttachFile || null;
        this.copyText = options.copyText || copyText;
        this.composing = false;
        this.compositionBlock = null;
        this.syncingSelection = false;
        this.dragHandle = null;
        this.dragState = null;
        this.copyButton = null;
        this.copyBlock = null;
        this.copyFeedbackTimer = null;
        this.copyRequestId = 0;
        this.copyLiveRegion = null;

        el.classList.add("ProseMirror");
        el.setAttribute("contenteditable", String(this.editable()));
        el.setAttribute("spellcheck", "true");
        el.setAttribute("role", "textbox");

        this.renderAll();
        this.bindEvents();
        this.syncSelection();
    }

    // -- rendering -----------------------------------------------------------

    renderAll() {
        this.dom.textContent = "";
        let pos = 0;
        for (let i = 0; i < this.state.doc.childCount; i++) {
            const child = this.state.doc.child(i);
            this.dom.appendChild(this.renderNode(child, pos));
            pos += child.nodeSize;
        }
    }

    /** A code block's text, split into highlighted spans.
     *  Every text node keeps its exact _pos, so position
     *  mapping and text sync see the same characters as the
     *  plain rendering — only the paint differs. */
    renderCodeText(child, block, parentEl, pos) {
        const spans = tokenize(child.text, block.attrs.params);
        if (!spans) {
            const domNode = document.createTextNode(child.text);
            domNode._pos = pos;
            parentEl.appendChild(domNode);
            return;
        }
        let cursor = 0;
        const emit = (text, offset, cls) => {
            if (!text) return;
            const domNode = document.createTextNode(text);
            domNode._pos = pos + offset;
            if (!cls) {
                parentEl.appendChild(domNode);
                return;
            }
            const span = document.createElement("span");
            span.className = "tok-" + cls;
            span.appendChild(domNode);
            parentEl.appendChild(span);
        };
        for (const span of spans) {
            emit(child.text.slice(cursor, span.start), cursor, null);
            emit(child.text.slice(span.start, span.end), span.start, span.cls);
            cursor = span.end;
        }
        emit(child.text.slice(cursor), cursor, null);
    }

    renderNode(node, pos) {
        const spec = node.type.spec.toDOM(node);
        let contentEl = null;
        const el = buildDOM(spec, (parent) => {
            contentEl = parent;
        });
        if (node.type.name === "image") {
            // Match Rust's canonical lowercase attachment UUID format.
            const attachment = /^attachment:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(node.attrs.src);
            if (attachment) {
                // An image this engine cannot decode (HEIC on
                // WebKitGTK or WebView2, say) fires error: mark
                // it, and the stylesheet shows a labelled
                // placeholder instead of the broken-image glyph.
                // The src stays, so double-click still opens
                // the file in the OS viewer (EntryEditor).
                el.addEventListener("error", () => {
                    el.setAttribute("data-unrenderable", "");
                    el.setAttribute(
                        "title",
                        `${el.getAttribute("alt") || "Image"} — cannot be shown here; double-click to open the file.`,
                    );
                });
                el.setAttribute("src", assetUrl(attachment[1]));
            } else {
                el.setAttribute("data-blocked-image", "");
            }
        }
        el._pos = pos;
        el._node = node;
        if (node.isAtom || node.isLeaf) {
            el.setAttribute("contenteditable", "false");
            el.dataset.atom = "true";
            return el;
        }
        const target = contentEl || el;
        this.renderContent(node, target, pos + 1);
        if (node.isTextblock && node.content.size === 0) {
            const br = document.createElement("br");
            br._pos = pos + 1;
            br._leaf = true;
            target.appendChild(br);
        }
        return el;
    }

    renderContent(node, parentEl, contentPos) {
        let pos = contentPos;
        node.content.forEach((child) => {
            if (child.isText && node.type.name === "code_block") {
                this.renderCodeText(child, node, parentEl, pos);
            } else if (child.isText) {
                let domNode = document.createTextNode(child.text);
                domNode._pos = pos;
                let wrapped = domNode;
                for (let i = child.marks.length - 1; i >= 0; i--) {
                    const wrapper = markElement(child.marks[i]);
                    wrapper.appendChild(wrapped);
                    wrapper._pos = pos;
                    wrapped = wrapper;
                }
                parentEl.appendChild(wrapped);
            } else if (child.isInline) {
                parentEl.appendChild(this.renderNode(child, pos));
            } else {
                parentEl.appendChild(this.renderNode(child, pos));
            }
            pos += child.nodeSize;
        });
    }

    reconcile(oldDoc, newDoc) {
        const oldKids = [];
        oldDoc.content.forEach((n) => oldKids.push(n));
        const newKids = [];
        newDoc.content.forEach((n) => newKids.push(n));
        const composingRoot = this.compositionBlock && this.topBlockOf(this.compositionBlock);
        const composingIndex = composingRoot ? newKids.indexOf(composingRoot._node) : -1;
        if (composingRoot && composingIndex < 0) {
            // A model edit replaced the composing subtree. Its native text
            // can no longer be applied safely to the new document.
            this.composing = false;
            this.compositionBlock = null;
        }
        let prefix = 0;
        while (
            prefix < oldKids.length &&
            prefix < newKids.length &&
            oldKids[prefix] === newKids[prefix]
        ) {
            prefix++;
        }
        let suffix = 0;
        while (
            suffix < oldKids.length - prefix &&
            suffix < newKids.length - prefix &&
            oldKids[oldKids.length - 1 - suffix] === newKids[newKids.length - 1 - suffix]
        ) {
            suffix++;
        }
        const oldMiddle = oldKids.length - prefix - suffix;
        const newMiddle = newKids.length - prefix - suffix;
        let oldMiddleSize = 0;
        for (let i = 0; i < oldMiddle; i++) oldMiddleSize += oldKids[prefix + i].nodeSize;
        let newMiddleSize = 0;
        for (let i = 0; i < newMiddle; i++) newMiddleSize += newKids[prefix + i].nodeSize;
        const delta = newMiddleSize - oldMiddleSize;

        // Keep an unchanged composing subtree attached even when separate
        // edits put it inside the changed middle.
        const keepComposition = composingIndex >= prefix && composingIndex < prefix + newMiddle;
        for (let i = prefix + oldMiddle - 1; i >= prefix; i--) {
            const el = this.dom.childNodes[i];
            if (!keepComposition || el !== composingRoot) el?.remove();
        }
        let pos = 0;
        for (let i = 0; i < prefix; i++) pos += newKids[i].nodeSize;
        let ref = this.dom.childNodes[prefix] || null;
        for (let i = prefix; i < prefix + newMiddle; i++) {
            const child = newKids[i];
            if (keepComposition && i === composingIndex) {
                const shift = pos - composingRoot._pos;
                if (shift) this.shiftPositions(composingRoot, shift);
                ref = composingRoot.nextSibling;
            } else {
                this.dom.insertBefore(this.renderNode(child, pos), ref);
            }
            pos += child.nodeSize;
        }
        // Kept blocks after the edit keep their nodes but move.
        if (delta !== 0) {
            for (let i = prefix + newMiddle; i < newKids.length; i++) {
                const el = this.dom.childNodes[i];
                if (el) this.shiftPositions(el, delta);
            }
        }
    }

    shiftPositions(el, delta) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        if (el._pos !== undefined) el._pos += delta;
        let node;
        while ((node = walker.nextNode())) {
            if (node._pos !== undefined) node._pos += delta;
        }
    }

    updateState(newState) {
        const oldDoc = this.state.doc;
        this.state = newState;
        if (newState.doc !== oldDoc) {
            this.reconcile(oldDoc, newState.doc);
            // Clipboard feedback and button visibility have
            // independent lifecycles: any document change may have
            // altered the very code a pending copy captured, so
            // invalidate the request and clear its label even when
            // the button itself stays targeted below.
            if (this.copyBlock) {
                this.invalidateCopyRequest();
                this.resetCopyButtonFeedback();
            }
            // A document change can also move or replace the block
            // the copy button points at, and its stored position
            // alone no longer identifies that block. Revalidate
            // it: a block still starting at that position stays
            // targeted (no hide/show cycle per keystroke),
            // anything else is dropped and re-acquired by the
            // selection sync below.
            this.revalidateCopyButton();
        }
        this.syncSelection();
        this.syncCopyButtonForSelection();
    }

    setEditable(value) {
        this.dom.setAttribute("contenteditable", String(value));
    }

    focus() {
        this.dom.focus();
        this.syncSelection();
    }

    destroy() {
        this.composing = false;
        this.compositionBlock = null;
        this.unbindEvents();
        this.hideCopyButton();
        clearTimeout(this.copyFeedbackTimer);
        this.copyFeedbackTimer = null;
        if (this.dragHandle) this.dragHandle.remove();
        if (this.dropLine) this.dropLine.remove();
        if (this.copyButton) this.copyButton.remove();
        if (this.copyLiveRegion) this.copyLiveRegion.remove();
    }

    // -- block drag handles (Phase 7, §6.5) --------------------------------
    //
    // One handle element for the whole editor, fixed-positioned
    // in the gutter of the top-level block under the pointer,
    // and a drop line while it is dragged. Both live on
    // document.body, outside the editor tree: the reconciler
    // indexes the editor's children directly, so nothing
    // foreign may sit among them. Pointer events only — the
    // move is a single transaction, a single undo step.
    //
    // The code copy button follows the same rule: one button on
    // document.body, pinned to the top-right corner of the code
    // block under the pointer. It never enters the editor tree,
    // so it cannot be selected, typed into, or copied as content;
    // a click copies the block node's text — the code itself,
    // without the Markdown fences or language a selection copy
    // would serialize.

    ensureDragEls() {
        if (this.dragHandle) return;
        const handle = document.createElement("div");
        handle.className = "block-drag-handle";
        handle.textContent = "\u283f";
        handle.contentEditable = "false";
        handle.style.display = "none";
        handle.addEventListener("mousedown", (e) => this.onDragStart(e));
        handle.addEventListener("mouseleave", () => this.hideDragHandle());
        document.body.appendChild(handle);
        const line = document.createElement("div");
        line.className = "block-drop-line";
        line.style.display = "none";
        document.body.appendChild(line);
        this.dragHandle = handle;
        this.dropLine = line;
    }

    ensureCopyButton() {
        if (this.copyButton) return;
        const live = document.createElement("span");
        live.className = "code-copy-live";
        live.setAttribute("aria-live", "polite");
        document.body.appendChild(live);
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "code-copy-button";
        copy.textContent = "Copy";
        copy.title = "Copy code";
        copy.setAttribute("aria-label", "Copy code");
        copy.style.display = "none";
        copy.addEventListener("mousedown", (e) => this.onCopyButtonMouseDown(e));
        copy.addEventListener("click", (e) => this.onCopyButtonClick(e));
        document.body.appendChild(copy);
        this.copyLiveRegion = live;
        this.copyButton = copy;
    }

    invalidateCopyRequest() {
        this.copyRequestId = (this.copyRequestId ?? 0) + 1;
        return this.copyRequestId;
    }

    copyButtonHasFocus() {
        return Boolean(this.copyButton && document.activeElement === this.copyButton);
    }

    syncCopyButton(blockEl, rect, source = "hover") {
        // A keyboard-focused button keeps the block it was focused
        // for: pointer hover must not silently retarget it (Enter
        // would then copy a block the user never focused on), nor
        // hide it from under the keyboard user.
        if (source === "hover" && this.copyButtonHasFocus()) return;
        if (blockEl._node?.type.name !== "code_block") {
            this.hideCopyButton();
            return;
        }
        this.ensureCopyButton();
        const top = rect.top + 6;
        // The stylesheet anchors the button by its right edge
        // (translateX(-100%)), so the left coordinate is the
        // block's right edge and no layout read is needed; a
        // wider feedback label grows leftwards, not past the edge.
        const left = Math.max(6, rect.right - 6);
        if (this.copyBlock?.pos !== blockEl._pos || this.copyBlock?.source !== source) {
            this.invalidateCopyRequest();
            this.copyBlock = { pos: blockEl._pos, source, el: blockEl, top, left };
            this.resetCopyButtonFeedback();
        } else {
            this.copyBlock.el = blockEl;
            this.copyBlock.top = top;
            this.copyBlock.left = left;
        }
        const button = this.copyButton;
        if (button.style.display !== "block") button.style.display = "block";
        if (button.style.top !== top + "px") button.style.top = top + "px";
        if (button.style.left !== left + "px") button.style.left = left + "px";
    }

    revalidateCopyButton() {
        if (!this.copyBlock) return;
        let node = null;
        let index = -1;
        try {
            node = this.state.doc.nodeAt(this.copyBlock.pos);
            index = this.state.doc.resolve(this.copyBlock.pos).index(0);
        } catch {
            node = null;
        }
        const el = index >= 0 ? this.dom?.childNodes[index] : null;
        if (!node || node.type.name !== "code_block" || !el || el._node !== node) {
            this.hideCopyButton();
            return;
        }
        // The block still starts at the stored position (edits
        // inside it keep its start), so the target survives the
        // edit: refresh the element the reconciler rendered for
        // it instead of hiding and re-showing on every keystroke.
        // The click-time geometry check below remains the backstop
        // for edits that moved a different block into this spot.
        this.copyBlock.el = el;
    }

    syncCopyButtonForSelection() {
        if (!this.dom?.childNodes || !this.state?.selection) return;
        const hideIfSelectionSourced = () => {
            if (this.copyBlock?.source === "selection") this.hideCopyButton();
        };
        if (this.composing || this.state.selection.type !== "text") {
            hideIfSelectionSourced();
            return;
        }
        const $pos = this.state.doc.resolve(this.state.selection.head);
        if ($pos.depth < 1) {
            hideIfSelectionSourced();
            return;
        }
        const index = $pos.index(0);
        const node = this.state.doc.child(index);
        if (node.type.name !== "code_block") {
            hideIfSelectionSourced();
            return;
        }
        const el = this.dom.childNodes[index];
        if (!el || el._node !== node) return;
        this.syncCopyButton(el, el.getBoundingClientRect(), "selection");
    }

    hideCopyButton() {
        this.invalidateCopyRequest();
        if (!this.copyBlock) return;
        this.copyBlock = null;
        this.resetCopyButtonFeedback();
        if (this.copyButton) this.copyButton.style.display = "none";
    }

    resetCopyButtonFeedback() {
        clearTimeout(this.copyFeedbackTimer);
        this.copyFeedbackTimer = null;
        if (!this.copyButton) return;
        if (this.copyButton.textContent !== "Copy") this.copyButton.textContent = "Copy";
        if (this.copyButton.title !== "Copy code") this.copyButton.title = "Copy code";
        if (this.copyButton.getAttribute("aria-label") !== "Copy code") {
            this.copyButton.setAttribute("aria-label", "Copy code");
        }
        if (this.copyLiveRegion?.textContent) this.copyLiveRegion.textContent = "";
    }

    showCopyButtonFeedback(label) {
        if (!this.copyButton) return;
        this.copyButton.textContent = label;
        this.copyButton.title = label;
        this.copyButton.setAttribute("aria-label", label);
        if (this.copyLiveRegion) this.copyLiveRegion.textContent = label;
        clearTimeout(this.copyFeedbackTimer);
        this.copyFeedbackTimer = setTimeout(() => this.resetCopyButtonFeedback(), 1600);
    }

    onCopyButtonMouseDown(e) {
        // Keep the editor's caret and selection where they are:
        // pressing the button must not move focus or collapse
        // the selection it is about to copy from the model.
        e.preventDefault();
    }

    async onCopyButtonClick(e) {
        e.preventDefault();
        e.stopPropagation?.();
        if (this.composing || !this.copyBlock) return false;
        const node = this.state.doc.nodeAt(this.copyBlock.pos);
        if (!node || node.type.name !== "code_block") return false;
        // A document position alone cannot prove the button still
        // sits over that block: layout changes (images loading,
        // sidebars resizing, collapsibles toggling) can move a
        // different block underneath it without any scroll,
        // resize, or edit. One geometry read on this user-initiated
        // click is cheap insurance against copying the wrong code
        // into a terminal; on mismatch, hide and cancel.
        const target = this.copyBlock;
        if (target.el) {
            const rect = target.el.getBoundingClientRect();
            const anchored = target.top !== undefined && target.left !== undefined &&
                Math.abs(rect.top + 6 - target.top) <= 1 &&
                Math.abs(Math.max(6, rect.right - 6) - target.left) <= 1;
            if (!target.el.isConnected || target.el._node !== node || !anchored) {
                this.hideCopyButton();
                return false;
            }
        }
        const text = node.textContent;
        const requestId = this.invalidateCopyRequest();
        try {
            await this.copyText(text);
        } catch {
            if (requestId === this.copyRequestId) this.showCopyButtonFeedback("Copy failed");
            return false;
        }
        if (requestId === this.copyRequestId) this.showCopyButtonFeedback("Copied");
        return true;
    }

    onHoverBlock(e) {
        if (this.dragState) return;
        // In the editor gutter, the pointer targets the editor itself.
        const blockEl = e.target === this.dom
            ? Array.from(this.dom.children).find((el) => {
                const { top, bottom } = el.getBoundingClientRect();
                return e.clientY >= top && e.clientY < bottom;
            })
            : this.topBlockOf(e.target);
        if (!blockEl || blockEl._pos === undefined) {
            this.hideDragHandle();
            if (!this.copyButtonHasFocus()) this.hideCopyButton();
            return;
        }
        const rect = blockEl.getBoundingClientRect();
        if (this.editable()) {
            this.ensureDragEls();
            const editorRect = this.dom.getBoundingClientRect();
            this.dragBlock = { el: blockEl, pos: blockEl._pos, node: blockEl._node };
            this.dragHandle.style.left = Math.max(0, editorRect.left - 22) + "px";
            this.dragHandle.style.display = "block";
            // Keep the grip beside the pointer in tall blocks. From a
            // lower code line, the pointer can cross the gutter directly.
            const height = this.dragHandle.offsetHeight;
            const top = Math.max(rect.top, Math.min(e.clientY - height / 2, rect.bottom - height));
            this.dragHandle.style.top = top + "px";
        } else if (this.dragHandle) {
            this.dragHandle.style.display = "none";
        }
        // Copying code stays available in a read-only entry; only
        // dragging a block needs an editable document.
        this.syncCopyButton(blockEl, rect);
    }

    hideDragHandle() {
        if (this.dragState) return;
        if (this.dragHandle) this.dragHandle.style.display = "none";
    }

    onDragStart(e) {
        if (!this.dragBlock || !this.editable()) return;
        e.preventDefault();
        e.stopPropagation();
        this.hideCopyButton();
        const blocks = [];
        let pos = 0;
        this.state.doc.content.forEach((node, _o, index) => {
            blocks.push({ index, pos, node });
            pos += node.nodeSize;
        });
        const from = blocks.findIndex((b) => b.pos === this.dragBlock.pos);
        if (from < 0) return;
        this.dragState = { blocks, from, target: from };
        this.dragMove = (ev) => this.onDragMove(ev);
        this.dragUp = () => this.onDragEnd();
        window.addEventListener("mousemove", this.dragMove);
        window.addEventListener("mouseup", this.dragUp);
    }

    dragBoundaryY(index) {
        const kids = this.dom.childNodes;
        if (index < kids.length) return kids[index].getBoundingClientRect().top - 2;
        return kids[kids.length - 1].getBoundingClientRect().bottom + 2;
    }

    onDragMove(e) {
        const ds = this.dragState;
        if (!ds) return;
        let target = ds.blocks.length;
        for (let i = 0; i < ds.blocks.length; i++) {
            const el = this.dom.childNodes[i];
            if (!el) continue;
            const rect = el.getBoundingClientRect();
            if (e.clientY < rect.top + rect.height / 2) {
                target = i;
                break;
            }
        }
        ds.target = target;
        const editorRect = this.dom.getBoundingClientRect();
        this.dropLine.style.left = editorRect.left + "px";
        this.dropLine.style.width = editorRect.width + "px";
        this.dropLine.style.top = this.dragBoundaryY(target) + "px";
        this.dropLine.style.display = "block";
    }

    onDragEnd() {
        const ds = this.dragState;
        this.dragState = null;
        window.removeEventListener("mousemove", this.dragMove);
        window.removeEventListener("mouseup", this.dragUp);
        if (this.dropLine) this.dropLine.style.display = "none";
        if (this.dragHandle) this.dragHandle.style.display = "none";
        if (!ds) return;
        const { blocks, from, target } = ds;
        if (target === from || target === from + 1) return;
        const node = blocks[from].node;
        const fromPos = blocks[from].pos;
        let insertAt = target < blocks.length ? blocks[target].pos : this.state.doc.content.size;
        if (insertAt > fromPos) insertAt -= node.nodeSize;
        const tr = this.state.tr();
        tr.delete(fromPos, fromPos + node.nodeSize);
        tr.insert(insertAt, [node]);
        tr.setSelection(selectionNear(tr.doc, insertAt + 1));
        this.dispatchTransaction(tr);
        this.focus();
    }

    // -- position mapping ------------------------------------------------------

    startPosOf(domNode) {
        if (domNode.nodeType === 3) {
            if (domNode._pos !== undefined) return domNode._pos;
            const atom = enclosingAtom(domNode);
            return atom ? atom._pos : undefined;
        }
        if (domNode._leaf) return domNode._pos;
        if (domNode.dataset && domNode.dataset.atom) return domNode._pos;
        if (domNode.firstChild) return this.startPosOf(domNode.firstChild);
        return domNode._pos !== undefined ? domNode._pos + 1 : 0;
    }

    endPosOf(domNode) {
        if (domNode.nodeType === 3) {
            if (domNode._pos !== undefined) return domNode._pos + domNode.textContent.length;
            const atom = enclosingAtom(domNode);
            return atom ? atom._pos + atom._node.nodeSize : undefined;
        }
        if (domNode._leaf) return domNode._pos;
        if (domNode.dataset && domNode.dataset.atom) return domNode._pos + domNode._node.nodeSize;
        if (domNode.lastChild) return this.endPosOf(domNode.lastChild);
        return domNode._pos !== undefined ? domNode._pos + 1 : 0;
    }

    posFromDOM(domNode, offset) {
        if (!this.dom.contains(domNode)) return this.state.selection.from;
        let result;
        if (domNode.nodeType === 3) {
            if (domNode._pos !== undefined) {
                result = domNode._pos + offset;
            } else {
                // Foreign text inside a node view: the atom owns
                // the position.
                const atom = enclosingAtom(domNode);
                result = atom ? atom._pos : this.state.selection.from;
            }
        } else {
            const kids = domNode.childNodes;
            if (kids.length === 0) {
                result = domNode._pos !== undefined ? domNode._pos + 1 : 0;
            } else if (offset >= kids.length) {
                result = this.endPosOf(kids[kids.length - 1]);
            } else {
                result = this.startPosOf(kids[offset]);
            }
        }
        // A position is a finite integer or it is nothing: a NaN
        // here would poison the state selection for every later
        // edit (inserts fail, deletes go nowhere).
        return Number.isFinite(result) ? result : this.state.selection.from;
    }

    candidates() {
        const out = [];
        const walker = document.createTreeWalker(
            this.dom,
            NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
        );
        let node;
        while ((node = walker.nextNode())) {
            if (node.nodeType === 3) {
                if (node._pos === undefined) continue;
                out.push({ node, from: node._pos, to: node._pos + node.textContent.length, leaf: false });
            } else if (node._leaf || (node.dataset && node.dataset.atom)) {
                const size = node._leaf ? 0 : node._node.nodeSize;
                out.push({ node, from: node._pos, to: node._pos + size, leaf: true });
            }
        }
        return out;
    }

    domPointForPos(pos) {
        const cands = this.candidates();
        for (let i = 0; i < cands.length; i++) {
            const c = cands[i];
            if (pos < c.from) {
                return { node: c.node.parentNode, offset: [...c.node.parentNode.childNodes].indexOf(c.node) };
            }
            if (pos <= c.to) {
                if (pos === c.to && i + 1 < cands.length && cands[i + 1].from === pos && !c.leaf) {
                    continue;
                }
                if (c.leaf) {
                    const parent = c.node.parentNode;
                    const idx = [...parent.childNodes].indexOf(c.node);
                    return { node: parent, offset: pos === c.from ? idx : idx + 1 };
                }
                return { node: c.node, offset: pos - c.from };
            }
        }
        const last = cands[cands.length - 1];
        if (last) return { node: last.node, offset: last.leaf ? 0 : last.to - last.from };
        return { node: this.dom, offset: 0 };
    }

    /** The client rect of a document position, so floating UI
     *  (the selection toolbar) can be placed from it (§6.5). A
     *  collapsed range on an empty line measures zero, so fall
     *  back to the containing element's box there. */
    coordsAtPos(pos) {
        const point = this.domPointForPos(pos);
        const range = document.createRange();
        range.setStart(point.node, point.offset);
        range.setEnd(point.node, point.offset);
        let rect = range.getBoundingClientRect();
        if (rect.height === 0 && rect.width === 0) {
            const el = point.node.nodeType === 3 ? point.node.parentNode : point.node;
            if (el && el.getBoundingClientRect) {
                const r = el.getBoundingClientRect();
                rect = { left: r.left, right: r.left, top: r.top, bottom: r.bottom };
            }
        }
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    }

    scrollSelectionIntoView() {
        if (this.composing || this.state.selection.type !== 'text' || !this.dom.contains(document.activeElement)) return;
        const position = this.state.selection.head;
        let container = this.dom;
        while (container && container !== document.documentElement) {
            const style = getComputedStyle(container);
            if (/auto|scroll/.test(style.overflowY) && container.scrollHeight > container.clientHeight) {
                const bounds = container.getBoundingClientRect();
                const top = bounds.top + container.clientTop;
                const viewport = { top, bottom: top + container.clientHeight };
                const delta = caretScrollDelta(this.coordsAtPos(position), viewport);
                if (delta) container.scrollTop += delta;
            }
            container = container.parentElement;
        }
    }

    syncSelection() {
        if (this.composing) return;
        const domSel = document.getSelection();
        if (!domSel) return;
        if (domSel.rangeCount && !this.dom.contains(domSel.anchorNode) && document.activeElement !== this.dom) {
            return;
        }
        const sel = this.state.selection;
        const atom = sel.type === "node"
            ? this.candidates().find((c) => c.leaf && c.from === sel.from && c.node._node)?.node
            : undefined;
        if (this.selectedAtom !== atom) {
            this.selectedAtom?.removeAttribute("data-selected");
            atom?.setAttribute("data-selected", "");
            this.selectedAtom = atom;
        }
        this.syncingSelection = true;
        try {
            if (sel.type === "node") {
                if (atom) {
                    const range = document.createRange();
                    range.selectNode(atom);
                    domSel.removeAllRanges();
                    domSel.addRange(range);
                }
                return;
            }
            const anchor = this.domPointForPos(sel.anchor);
            const head = this.domPointForPos(sel.head);
            const current = domSel.rangeCount
                ? {
                    anchorNode: domSel.anchorNode,
                    anchorOffset: domSel.anchorOffset,
                    focusNode: domSel.focusNode,
                    focusOffset: domSel.focusOffset,
                }
                : null;
            if (
                current &&
                current.anchorNode === anchor.node &&
                current.anchorOffset === anchor.offset &&
                current.focusNode === head.node &&
                current.focusOffset === head.offset
            ) {
                return;
            }
            if (typeof domSel.setBaseAndExtent === "function") {
                domSel.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
            }
        } finally {
            this.syncingSelection = false;
        }
    }

    readDOMSelection() {
        const domSel = document.getSelection();
        if (!domSel || !domSel.rangeCount) return null;
        if (!this.dom.contains(domSel.anchorNode) || !this.dom.contains(domSel.focusNode)) return null;
        return {
            anchor: this.posFromDOM(domSel.anchorNode, domSel.anchorOffset),
            head: this.posFromDOM(domSel.focusNode, domSel.focusOffset),
        };
    }

    // -- events ----------------------------------------------------------------

    bindEvents() {
        this.handlers = {
            beforeinput: (e) => this.onBeforeInput(e),
            keydown: (e) => this.onKeyDown(e),
            input: (e) => this.onNativeInput(e),
            compositionstart: () => this.onCompositionStart(),
            compositionend: () => this.onCompositionEnd(),
            blur: () => this.onCompositionEnd(),
            paste: (e) => this.onPaste(e),
            copy: (e) => this.onCopy(e),
            cut: (e) => this.onCut(e),
            mousedown: (e) => this.onMouseDown(e),
            mousemove: (e) => {
                this.trackLinkPress(e);
                this.onHoverBlock(e);
            },
            dragstart: () => {
                if (this.linkPress) this.linkPress.dragged = true;
            },
            mouseleave: (e) => {
                // Moving onto the handle or the copy button itself
                // is not leaving: both sit outside the editor. A
                // keyboard-focused copy button likewise stays put
                // when the pointer leaves.
                if (e.relatedTarget !== this.dragHandle && e.relatedTarget !== this.copyButton &&
                    !this.copyButtonHasFocus()) {
                    this.hideDragHandle();
                    this.hideCopyButton();
                }
            },
            click: (e) => this.onClick(e),
            auxclick: (e) => {
                if (this.linkAtEvent(e)) e.preventDefault();
            },
            drop: (e) => this.onDrop(e),
            dragover: (e) => e.preventDefault(),
        };
        for (const [name, fn] of Object.entries(this.handlers)) {
            this.dom.addEventListener(name, fn);
        }
        this.selectionHandler = () => this.onSelectionChange();
        document.addEventListener("selectionchange", this.selectionHandler);
        // The copy button is fixed to the block's on-screen corner;
        // scrolling any container (the editor, a code block
        // sideways, an ancestor, or the document) or resizing the
        // viewport moves the block, so the button hides until the
        // next hover or selection instead of copying a stale block.
        this.scrollHandler = () => this.hideCopyButton();
        document.addEventListener("scroll", this.scrollHandler, true);
        this.copyButtonWindow = document.defaultView || null;
        if (this.copyButtonWindow) {
            this.copyButtonWindow.addEventListener("resize", this.scrollHandler);
        }
    }

    unbindEvents() {
        if (!this.handlers) return;
        for (const [name, fn] of Object.entries(this.handlers)) {
            this.dom.removeEventListener(name, fn);
        }
        document.removeEventListener("selectionchange", this.selectionHandler);
        if (this.scrollHandler) document.removeEventListener("scroll", this.scrollHandler, true);
        if (this.copyButtonWindow) {
            this.copyButtonWindow.removeEventListener("resize", this.scrollHandler);
        }
        this.handlers = null;
    }

    dispatch(tr) {
        this.dispatchTransaction(tr);
    }

    pluginProp(propName, ...args) {
        for (const plugin of this.state.plugins) {
            const fn = plugin.props && plugin.props[propName];
            if (fn && fn(this.state, ...args, (tr) => this.dispatch(tr))) return true;
        }
        return false;
    }

    runKey(key, mods = {}) {
        if (key === "Enter" && this.editable()) {
            completeMarkdownLink(this.state, (tr) => this.dispatch(tr));
        }
        const event = {
            key,
            ctrlKey: Boolean(mods.ctrl),
            metaKey: Boolean(mods.meta),
            altKey: Boolean(mods.alt),
            shiftKey: Boolean(mods.shift),
            preventDefault() { },
        };
        // Mod means Cmd on macOS, Ctrl elsewhere; the keymap
        // normalizes both to "Mod".
        const isMac = navigator.platform && navigator.platform.includes("Mac");
        if (mods.mod) {
            if (isMac) event.metaKey = true;
            else event.ctrlKey = true;
        }
        return this.pluginProp("handleKeyDown", event);
    }

    onKeyDown(e) {
        // Older WebKit can end composition before delivering the IME keydown.
        if (this.composing || e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter" && this.activateLink(e, true)) return;
        if (e.key === "Enter" && this.editable()) {
            completeMarkdownLink(this.state, (tr) => this.dispatch(tr));
        }
        const handled = this.pluginProp("handleKeyDown", e) ||
            (isMacLineDelete(e) && this.editable() && this.deleteLineBackward());
        if (handled) {
            e.preventDefault();
        }
    }

    deleteLineBackward() {
        const state = this.state;
        const domSel = document.getSelection();
        let visualStart;
        // Ask the browser where the rendered line starts, including soft wraps.
        if (state.selection.empty && domSel?.isCollapsed && domSel.modify &&
            this.dom.contains(domSel.anchorNode) &&
            this.posFromDOM(domSel.anchorNode, domSel.anchorOffset) === state.selection.from) {
            const { anchorNode, anchorOffset } = domSel;
            domSel.modify("extend", "backward", "lineboundary");
            if (this.dom.contains(domSel.focusNode)) {
                visualStart = this.posFromDOM(domSel.focusNode, domSel.focusOffset);
            }
            if (!domSel.isCollapsed) domSel.collapse(anchorNode, anchorOffset);
        }
        return deleteToLineStart(state, (tr) => this.dispatch(tr), visualStart);
    }

    onBeforeInput(e) {
        if (!this.editable()) {
            e.preventDefault();
            return;
        }
        if (this.composing || e.isComposing) return;
        // Clipboard events own transfer edits. Claim their beforeinput
        // even when this engine omits clipboard data on the event.
        if (e.inputType === "insertFromPaste" || e.inputType === "insertFromPasteAsQuotation" ||
            e.inputType === "insertFromDrop" || e.inputType === "deleteByCut" ||
            e.inputType === "deleteByDrag") {
            e.preventDefault();
            return;
        }
        if (e.cancelable === false) return;
        const state = this.state;
        const sel = state.selection;
        const handled = (fn) => {
            e.preventDefault();
            fn();
        };
        switch (e.inputType) {
            case "insertText": {
                if (e.data == null) return;
                handled(() => {
                    const done = this.pluginProp("handleTextInput", sel.from, sel.to, e.data);
                    if (!done) {
                        const tr = state.tr();
                        insertTextIn(tr, state, e.data);
                        this.dispatch(tr);
                    }
                });
                return;
            }
            case "insertParagraph":
                handled(() => this.runKey("Enter"));
                return;
            case "insertLineBreak":
                handled(() => this.runKey("Enter", { shift: true }));
                return;
            case "deleteContentBackward":
                handled(() => this.runKey("Backspace"));
                return;
            case "deleteContentForward":
                handled(() => this.runKey("Delete"));
                return;
            case "deleteWordBackward":
                handled(() => this.runKey("Backspace", { alt: true }));
                return;
            case "deleteWordForward":
                handled(() => this.runKey("Delete", { alt: true }));
                return;
            case "deleteSoftLineBackward":
                handled(() => this.deleteLineBackward());
                return;
            case "deleteHardLineBackward":
                handled(() => deleteToLineStart(state, (tr) => this.dispatch(tr)));
                return;
            case "historyUndo":
                handled(() => this.runKey("z", { mod: true }));
                return;
            case "historyRedo":
                handled(() => this.runKey("Z", { mod: true, shift: true }));
                return;
            case "insertReplacementText": {
                const range = e.getTargetRanges?.()[0];
                const transfer = e.dataTransfer;
                const text = e.data ?? (
                    transfer?.types.includes("text/plain") ? transfer.getData("text/plain") : null
                );
                if (text == null || !range ||
                    !this.dom.contains(range.startContainer) || !this.dom.contains(range.endContainer)) return;
                const from = this.posFromDOM(range.startContainer, range.startOffset);
                const to = this.posFromDOM(range.endContainer, range.endOffset);
                const $from = state.doc.resolve(from);
                const $to = state.doc.resolve(to);
                if (from >= to || !$from.parent.isTextblock || !$from.sameParent($to)) return;
                handled(() => {
                    const marks = $from.marksAcross($to) || [];
                    const content = text ? Fragment.from(state.schema.text(text, marks)) : Fragment.empty;
                    const tr = state.tr().replaceRange(from, to, inlineSlice(content));
                    tr.setSelection(new TextSelection(from + content.size));
                    this.dispatch(tr);
                });
                return;
            }
            default:
                return;
        }
    }

    onDrop(e) {
        e.preventDefault();
        if (!this.editable()) return;
        const files = e.dataTransfer ? e.dataTransfer.files : null;
        if (files && files.length && this.onAttachFile) {
            for (const file of files) this.onAttachFile(file);
        }
    }

    writeClipboardSelection(e) {
        if (this.composing || !e.clipboardData) return;
        const selection = this.readDOMSelection();
        if (!selection || !Number.isFinite(selection.anchor) || !Number.isFinite(selection.head) ||
            selection.anchor === selection.head) return;
        const from = Math.min(selection.anchor, selection.head);
        const to = Math.max(selection.anchor, selection.head);
        const markdown = serializeMarkdown(this.state.doc.cut(from, to));
        e.clipboardData.setData("text/plain", markdown);
        e.clipboardData.setData(MARKDOWN_CLIPBOARD_TYPE, markdown);
        e.preventDefault();
        return { from, to };
    }

    onCopy(e) {
        this.writeClipboardSelection(e);
    }

    onCut(e) {
        e.preventDefault();
        if (this.composing || !this.editable() || !e.clipboardData) {
            e.stopPropagation();
            return;
        }
        const selection = this.writeClipboardSelection(e);
        if (!selection) {
            e.stopPropagation();
            return;
        }
        const { from, to } = selection;
        const tr = this.state.tr().delete(from, to);
        tr.setSelection(selectionNear(tr.doc, from));
        this.dispatch(tr);
    }

    onPaste(e) {
        e.preventDefault();
        if (this.composing || !this.editable()) return;
        const files = e.clipboardData ? e.clipboardData.files : null;
        if (files && files.length && this.onAttachFile) {
            for (const file of files) this.onAttachFile(file);
            return;
        }
        const markdown = e.clipboardData?.getData(MARKDOWN_CLIPBOARD_TYPE);
        const text = markdown || e.clipboardData?.getData("text/plain");
        if (text != null && this.onPasteText) {
            this.onSelectionChange();
            this.onPasteText(text, this.state, (tr) => this.dispatch(tr), Boolean(markdown));
        }
    }

    selectionTextBlock() {
        let el = document.getSelection()?.anchorNode;
        while (el && el !== this.dom && !el._node?.isTextblock) el = el.parentNode;
        return el && el !== this.dom && this.dom.contains(el) ? el : null;
    }

    onCompositionStart() {
        this.compositionBlock = this.selectionTextBlock();
        this.composing = true;
    }

    onCompositionEnd() {
        if (!this.composing) return;
        const block = this.compositionBlock;
        this.compositionBlock = null;
        this.composing = false;
        this.recoverNativeText(block ?? this.selectionTextBlock());
    }

    topBlockOf(domNode) {
        let node = domNode;
        while (node && node.parentNode !== this.dom) node = node.parentNode;
        return node || null;
    }

    /** Accept a native text change only within a single run between inline nodes. */
    syncBlockText(blockEl) {
        const node = blockEl._node;
        const pos = blockEl._pos;
        if (!node?.isTextblock || this.state.doc.nodeAt(pos) !== node) return false;
        const runs = [{ start: pos + 1, before: "", after: "" }];
        const inlines = [];
        node.forEach((child, offset) => {
            if (child.isText) runs[runs.length - 1].before += child.text;
            else {
                inlines.push({ node: child, pos: pos + 1 + offset });
                runs.push({ start: pos + 1 + offset + child.nodeSize, before: "", after: "" });
            }
        });

        let runIndex = 0;
        let mapped = true;
        function readDOM(parent) {
            for (const child of parent.childNodes) {
                if (child.nodeType === 3) {
                    const run = runs[runIndex];
                    if (child._pos !== run.start + run.after.length) mapped = false;
                    run.after += child.textContent;
                } else if (child._node) {
                    const expected = inlines[runIndex];
                    if (!expected || child._node !== expected.node || child._pos !== expected.pos) return false;
                    runIndex++;
                } else if (child.nodeType === 1) {
                    // An empty block has a position-only <br> placeholder.
                    if (child._leaf && node.content.size === 0) continue;
                    if (!TEXT_WRAPPER_TAGS.has(child.tagName) || !readDOM(child)) return false;
                }
            }
            return true;
        }
        if (!readDOM(blockEl) || runIndex !== inlines.length) return false;
        const changed = runs.filter(({ before, after }) => before !== after);
        if (!changed.length) return mapped;
        if (changed.length !== 1) return false;
        const { start, before: stateText, after: domText } = changed[0];
        let prefix = 0;
        while (prefix < Math.min(domText.length, stateText.length) && domText[prefix] === stateText[prefix]) prefix++;
        let suffix = 0;
        while (
            suffix < Math.min(domText.length - prefix, stateText.length - prefix) &&
            domText[domText.length - 1 - suffix] === stateText[stateText.length - 1 - suffix]
        ) {
            suffix++;
        }
        const from = start + prefix;
        const to = start + stateText.length - suffix;
        const inserted = domText.slice(prefix, domText.length - suffix);
        const state = this.state;
        const $from = state.doc.resolve(from);
        const marks = (from < to ? $from.marksAcross(state.doc.resolve(to)) : $from.marks()) || [];
        const tr = state.tr();
        const slice = inserted
            ? inlineSlice(Fragment.from(state.schema.text(inserted, marks)))
            : inlineSlice(Fragment.empty);
        tr.replaceRange(from, to, slice);
        const caret = from + inserted.length;
        tr.setSelection(new TextSelection(caret));
        this.dispatch(tr);
        if (this.state.selection.head === caret) {
            completeMarkdownLink(this.state, (conversion) => this.dispatch(conversion));
        }
        return true;
    }

    restoreProjection() {
        if (import.meta.env?.DEV) console.debug("Editor restored its DOM after an unsupported native edit.");
        this.renderAll();
        // Run the normal selection and attachment update after replacing DOM.
        this.dispatch(this.state.tr());
    }

    recoverNativeText(block = this.selectionTextBlock()) {
        const roots = this.dom.childNodes;
        const doc = this.state.doc;
        // Positional reconciliation requires the same top-level DOM blocks.
        let aligned = roots.length === doc.childCount;
        doc.forEach((node, _pos, index) => {
            if (roots[index]?._node !== node) aligned = false;
        });
        if (aligned && this.editable() && block && this.dom.contains(block) && this.syncBlockText(block)) return;
        this.restoreProjection();
    }

    onNativeInput(e) {
        if (this.composing || e.isComposing) return;
        switch (e.inputType) {
            case "insertText":
            case "insertReplacementText":
            case "insertCompositionText":
            case "insertFromComposition":
            case "deleteContentBackward":
            case "deleteContentForward":
            case "deleteWordBackward":
            case "deleteWordForward":
                this.recoverNativeText();
                break;
            default:
                // A native structural edit can leave extra DOM children that
                // would shift every index used by the incremental renderer.
                this.restoreProjection();
        }
    }

    onClick(e) {
        this.trackLinkPress(e);
        const dragged = this.linkPress?.dragged;
        this.linkPress = null;
        // A task item's checkbox lives in the gutter left of its
        // text (EntryEditor's CSS draws it there). A click in the
        // gutter toggles the item; a click on the text just edits.
        const item = e.target.closest ? e.target.closest("li[data-checked]") : null;
        if (item && this.dom.contains(item) && item._pos !== undefined && this.onTaskToggle) {
            const text = item.querySelector("p") || item;
            if (e.clientX < text.getBoundingClientRect().left - 2) {
                e.preventDefault();
                this.onTaskToggle(item._pos);
                return;
            }
        }
        if (!dragged) this.activateLink(e);
    }

    trackLinkPress(e) {
        const press = this.linkPress;
        if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 4) {
            press.dragged = true;
        }
    }

    linkAtEvent(e) {
        const link = e.target.closest?.("a[data-href]");
        return link && this.dom.contains(link) ? link : null;
    }

    activateLink(e, keyboard = false) {
        const link = this.linkAtEvent(e);
        if (!link || this.composing) return false;
        e.preventDefault();
        if (!keyboard) {
            const selection = this.readDOMSelection();
            if (e.button !== 0 || e.detail > 1 || (selection && selection.anchor !== selection.head)) return true;
        }
        const href = link.getAttribute("data-href");
        const modified = keyboard || e.metaKey || e.ctrlKey;
        if (classifyHref(href) === "external" || modified) this.handleClickOn?.(href, modified);
        return true;
    }

    // Pressing on an atom selects it in the model, synchronously:
    // mousedown always precedes the selection changes the press
    // causes, so no ordering with selectionchange or click has to
    // be guessed. Separators keep editor focus for keyboard deletion.
    onMouseDown(e) {
        this.linkPress = e.button === 0
            ? { x: e.clientX, y: e.clientY, dragged: false }
            : null;
        const atom = e.target.closest ? e.target.closest("[data-atom]") : null;
        if (!atom || !this.dom.contains(atom) || atom._pos === undefined) return;
        const pos = atom._pos;
        const separator = e.button === 0 && atom._node.type === this.state.schema.nodes.horizontal_rule;
        if (separator && e.shiftKey) return;
        if (separator) e.preventDefault();
        const sel = this.state.selection;
        if (sel.type !== "node" || sel.anchor !== pos) {
            const tr = this.state.tr();
            tr.setSelection(new NodeSelection(pos));
            this.dispatch(tr);
        }
        if (separator) this.focus();
    }

    onSelectionChange() {
        if (this.syncingSelection || this.composing) return;
        if (document.activeElement !== this.dom && !this.dom.contains(document.activeElement)) return;
        const read = this.readDOMSelection();
        if (!read) return;
        if (!Number.isFinite(read.anchor) || !Number.isFinite(read.head)) return;
        const sel = this.state.selection;
        if (sel.type !== "node" && read.anchor === read.head) {
            // A collapsed caret parked inside an atom (its content
            // is not editable text) means the atom is the
            // selection. Derived from the DOM node itself, so it
            // holds whatever order the events arrived in.
            const domSel = document.getSelection();
            const atomEl = domSel ? enclosingAtom(domSel.anchorNode) : null;
            if (atomEl && read.anchor === atomEl._pos) {
                const tr = this.state.tr();
                tr.setSelection(new NodeSelection(atomEl._pos));
                this.dispatch(tr);
                return;
            }
        }
        if (sel.type === "node") {
            // syncSelection writes a node selection into the DOM as
            // a range around the atom, and the browser may also park
            // the caret inside the atom's own DOM. Both are this
            // selection echoing back — replacing it with a text
            // selection here would make the atom undeletable, so
            // recognize the echo at the DOM level and keep it.
            const domSel = document.getSelection();
            const cands = this.candidates();
            const atom = cands.find((c) => c.leaf && c.from === sel.from && c.node._node);
            if (atom && domSel && domSel.rangeCount) {
                const { anchorNode: a, focusNode: f } = domSel;
                if ((a && atom.node.contains(a)) || (f && atom.node.contains(f))) return;
                const parent = atom.node.parentNode;
                if (parent) {
                    const idx = [...parent.childNodes].indexOf(atom.node);
                    const wraps =
                        (a === parent && f === parent &&
                            ((domSel.anchorOffset === idx && domSel.focusOffset === idx + 1) ||
                                (domSel.anchorOffset === idx + 1 && domSel.focusOffset === idx)));
                    if (wraps) return;
                }
            }
        }
        if (sel.type === "text" && sel.anchor === read.anchor && sel.head === read.head) return;
        // posFromDOM only yields text positions or atom boundaries,
        // so the raw positions are always representable.
        const tr = this.state.tr();
        tr.setSelection(new TextSelection(read.anchor, read.head));
        this.dispatch(tr);
    }
}
