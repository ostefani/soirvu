// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Olha Stefanishyna
// Clipboard serialization for a selected model range: readable
// plain text for external applications, plus the existing
// Markdown serialization for paste back into the editor.
//
// Plain text is built directly from the model over the original
// document range — never by decoding Markdown and never from
// the rendered DOM. The stored-Markdown encodings (&#32;,
// backslash hard breaks, empty-paragraph markers) exist to
// protect round-tripping through parseMarkdown and must not
// leak into ordinary copies, while literal user characters that
// merely look like encodings pass through untouched. Walking
// the original range (rather than the cut slice) preserves
// exact boundaries: ordered-list numbering and task state come
// from the source document, and a partial selection inside an
// item or paragraph contributes only its selected characters.

import { Fragment } from "prosemirror-model";
import { serializeMarkdown } from "./markdown.js";
import { classifyHref, isWithinLinkLimit } from "../lib/entry-target.js";

export const MARKDOWN_CLIPBOARD_TYPE = "text/x-soirvu-markdown";

export function serializeClipboardSelection(doc, from, to) {
    return {
        plainText: serializePlainSelection(doc, from, to),
        markdown: selectionMarkdown(doc, from, to),
    };
}

// Markdown for a model range, with ordered-list numbering kept
// from the source document. Both Copy paths (clipboard write
// and Copy as Markdown) go through here so the formats never
// disagree on numbering.
export function selectionMarkdown(doc, from, to) {
    if (from >= to) return "";
    // Text inside a single paragraph — a list item's, a cell's,
    // a quote's — is bare text, not that block restructured
    // around the fragment; a partial heading likewise. A fully
    // selected heading and code blocks keep their form below.
    const block = enclosingTextblock(doc, 0, from, to);
    const type = block?.node.type.name;
    if (type === "paragraph"
        || (type === "heading" && (from > block.start || to < block.end))) {
        const content = block.node.content.cut(from - block.start, to - block.start);
        const paragraph = doc.type.schema.nodes.paragraph.create(null, content);
        return serializeMarkdown(doc.type.create(null, paragraph));
    }
    const result = cutNumbered(doc, from, to, selectionHasContent(doc, from, to));
    return result ? serializeMarkdown(result) : "";
}

// Whether the range covers any text character or leaf node.
// Ranges covering only structural tokens (the gap between two
// blocks or items) report false, and the cut keeps its
// boundary-touching nodes instead of dropping them.
function selectionHasContent(doc, from, to) {
    let found = false;
    doc.nodesBetween(from, to, (node, pos) => {
        if (found) return false;
        if (node.isText) {
            found = Math.min(pos + node.nodeSize, to) > Math.max(pos, from);
        } else if (node.isLeaf) {
            found = pos < to && pos + node.nodeSize > from;
        }
        return !found;
    });
    return found;
}

// Like doc.cut, but a list that loses leading items keeps its
// numbering: doc.cut keeps the list's original start attribute
// and simply drops the leading items, which would renumber the
// survivors from that start. Adjusting during the cut keeps
// every list — nested ones included — at its source numbers.
// Items the selection only touches at a boundary (its structure
// overlapping the range, its text outside it) are dropped, like
// the plain-text and HTML serializers drop them. When the
// selection has content elsewhere (dropEmpty), a list the range
// only touches at a boundary contributes nothing and is dropped
// by its parent instead of leaving an empty marker. Pruning is
// confined to lists and containers emptied by a dropped list:
// textblocks and table cells are never dropped, so a partially
// selected table keeps every cell and its column alignment.
function cutNumbered(node, from, to, dropEmpty) {
    if (from <= 0 && to >= node.content.size) return node;
    if (node.type.name === "table_row") {
        // A partially selected row keeps every cell: unselected
        // cells become empty instead of vanishing, so the row
        // keeps the table's column count and alignment.
        const cells = [];
        let offset = 0;
        node.content.forEach((cell) => {
            const overlaps = offset < to && offset + cell.nodeSize > from;
            if (overlaps) {
                cells.push(cutNumbered(cell, Math.max(0, from - offset - 1),
                    Math.min(cell.content.size, to - offset - 1), dropEmpty));
            } else {
                const para = cell.content.firstChild;
                cells.push(para?.type.name === "paragraph"
                    ? cell.copy(Fragment.fromArray([para.copy(Fragment.empty)]))
                    : cell.copy(Fragment.empty));
            }
            offset += cell.nodeSize;
        });
        return node.copy(Fragment.fromArray(cells));
    }
    if (dropEmpty && (node.type.name === "blockquote" || node.type.name === "table")
        && !subtreeHasContent(node, from, to)) {
        return null;
    }
    const ctx = { from, to, indent: "" };
    let kept = [];
    forEachInRange(node, 0, ctx, (child, offset, index) => {
        kept.push({ child, offset, index });
    });
    if (dropEmpty && node.type.name === "table") {
        kept = kept.filter(({ child, offset }) =>
            subtreeHasContent(child, from - offset - 1, to - offset - 1));
    }
    const isList = node.type.name === "bullet_list" || node.type.name === "ordered_list";
    if (isList) {
        const picked = kept.filter(({ child, offset }) =>
            (offset >= from && offset + child.nodeSize <= to) ||
            itemContentText(child, offset, ctx));
        if (picked.length) kept = picked;
        else if (dropEmpty) return null;
    }
    const results = kept.map(({ child, offset }) => child.isText
        ? child.cut(Math.max(0, from - offset), Math.min(child.nodeSize, to - offset))
        : cutNumbered(child, Math.max(0, from - offset - 1),
            Math.min(child.content.size, to - offset - 1), dropEmpty));
    const present = results.filter((result) => result !== null);
    if (dropEmpty && kept.length && !present.length
        && !node.isTextblock
        && !["table", "table_row", "table_cell"].includes(node.type.name)) {
        return null;
    }
    if (node.type.name === "list_item" && present.length
        && present[0].type.name !== "paragraph") {
        // The selection started after the item's paragraph, in a
        // nested block: restore the original leading paragraph
        // (empty) ahead of it, as the item structure requires.
        const para = node.content.firstChild;
        if (para?.type.name === "paragraph") {
            present.unshift(para.copy(Fragment.empty));
        }
    }
    const content = Fragment.fromArray(present);
    const skipped = kept[0]?.index ?? 0;
    if (node.type.name === "ordered_list" && skipped > 0) {
        const order = (node.attrs.order ?? 1) + skipped;
        return node.type.create({ ...node.attrs, order }, content, node.marks);
    }
    return node.copy(content);
}

export function serializePlainSelection(doc, from, to) {
    const ctx = { from, to, indent: "" };
    return renderBlock(doc, 0, ctx) || "";
}

// Visits the children of `node` that overlap [ctx.from, ctx.to],
// each with the document position just before it.
function forEachInRange(node, contentStart, ctx, visit) {
    let pos = contentStart;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const start = pos;
        pos += child.nodeSize;
        if (start >= ctx.to) break;
        if (pos <= ctx.from) continue;
        visit(child, start, i);
    }
}

// Whether [from, to] (relative to node's content) covers any
// text character, leaf node, or whole textblock inside node.
// A container the range only touches at a boundary — reaching
// its first character, say — reports false. Shared boundary
// rule for blockquotes and tables in every serializer.
function subtreeHasContent(node, from, to) {
    let pos = 0;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const start = pos;
        pos += child.nodeSize;
        if (start >= to) break;
        if (pos <= from) continue;
        if (child.isText || child.isLeaf) return true;
        if (child.isTextblock && from <= start + 1 && to >= start + child.nodeSize - 1) {
            // An empty textblock's content is one caret
            // position: touching it is not selecting it. The
            // range must extend strictly past the caret on
            // both sides for the empty block to count.
            if (child.content.size > 0 || (from < start + 1 && to > start + 1)) return true;
        }
        if (subtreeHasContent(child, Math.max(0, from - start - 1),
            Math.min(child.content.size, to - start - 1))) return true;
    }
    return false;
}

// Rows of a table overlapping the selection, with their
// overlapping cells. Rows touching the range without covering
// any cell are excluded. Shared by the plain and HTML table
// renderers so their column handling cannot diverge.
function selectedTableRows(node, start, ctx) {
    const rows = [];
    forEachInRange(node, start + 1, ctx, (row, rowStart, index) => {
        if (!subtreeHasContent(row, ctx.from - rowStart - 1, ctx.to - rowStart - 1)) return;
        const cells = [];
        forEachInRange(row, rowStart + 1, ctx, (cell, cellStart, cellIndex) => {
            cells.push({ cell, cellStart, index: cellIndex });
        });
        if (cells.length) rows.push({ row, rowStart, index, cells });
    });
    return rows;
}

// Column count to pad multi-row selections to: the widest
// selected row. A selection spanning several rows always
// covers the full width somewhere, so padding to the widest
// row preserves every column position.
function tableWidth(rows) {
    return rows.reduce((max, { row }) => Math.max(max, row.childCount), 0);
}

function childBlocks(node, contentStart, ctx) {
    const parts = [];
    forEachInRange(node, contentStart, ctx, (child, start) => {
        const text = renderBlock(child, start, ctx);
        if (text !== null) parts.push(text);
    });
    return parts;
}

function joinBlocks(parts, separator) {
    return parts.length ? parts.join(separator) : null;
}

function indentLines(text, prefix) {
    return text.split("\n").map((line) => (line ? prefix + line : line)).join("\n");
}

function renderBlock(node, start, ctx) {
    switch (node.type.name) {
        case "doc":
            return joinBlocks(childBlocks(node, start, ctx), "\n\n");
        case "blockquote":
            if (!subtreeHasContent(node, ctx.from - start - 1, ctx.to - start - 1)) return null;
            return joinBlocks(childBlocks(node, start + 1, ctx), "\n\n");
        case "paragraph":
        case "heading":
            return inlineText(node, start + 1, ctx);
        case "code_block":
        case "raw_block":
            return inlineText(node, start + 1, ctx);
        case "bullet_list":
        case "ordered_list":
            return listText(node, start, ctx);
        case "table":
            return tableText(node, start, ctx);
        case "table_row":
            return joinBlocks(childBlocks(node, start + 1, ctx), "\t");
        case "table_cell":
            return childBlocks(node, start + 1, ctx).join("\n");
        case "horizontal_rule":
            return "---";
        case "attachment":
            return node.attrs.name || "attachment";
        case "image":
            return node.attrs.alt || "image";
        default:
            return node.isTextblock
                ? inlineText(node, start + 1, ctx)
                : joinBlocks(childBlocks(node, start + 1, ctx), "\n\n");
    }
}

function tableText(node, start, ctx) {
    if (!subtreeHasContent(node, ctx.from - start - 1, ctx.to - start - 1)) return null;
    const rows = selectedTableRows(node, start, ctx);
    if (!rows.length) return null;
    const width = rows.length > 1 ? tableWidth(rows) : 0;
    const lines = rows.map(({ row, rowStart, cells }) => {
        if (!width) return renderBlock(row, rowStart, ctx);
        const byIndex = new Map(cells.map((entry) => [entry.index, entry]));
        const fields = [];
        for (let i = 0; i < width; i++) {
            const hit = byIndex.get(i);
            fields.push(hit ? renderBlock(hit.cell, hit.cellStart, ctx) ?? "" : "");
        }
        return fields.join("\t");
    });
    return joinBlocks(lines, "\n");
}

function itemHasSelectedContent(itemStart, itemEnd, ctx) {
    return Math.max(ctx.from, itemStart + 2) < Math.min(ctx.to, itemEnd) ||
        (itemStart >= ctx.from && itemEnd <= ctx.to);
}

// The items of a list overlapping the selection, with their
// positions and whether the selection covers only part of the
// item. Shared by the plain-text and HTML list renderers.
function selectedItems(node, start, ctx) {
    const items = [];
    let pos = start + 1;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const item = content.child(i);
        const itemStart = pos;
        pos += item.nodeSize;
        if (itemStart >= ctx.to) break;
        if (itemStart + item.nodeSize <= ctx.from) continue;
        if (!itemHasSelectedContent(itemStart, itemStart + item.nodeSize, ctx)) continue;
        items.push({
            item,
            itemStart,
            index: i,
            partial: itemStart < ctx.from || itemStart + item.nodeSize > ctx.to,
        });
    }
    return items;
}

function listText(node, start, ctx) {
    const ordered = node.type.name === "ordered_list";
    const order = ordered ? (node.attrs.order ?? 1) : 0;
    const entries = selectedItems(node, start, ctx)
        .map(({ item, itemStart, index, partial }) => ({
            item,
            index,
            partial,
            body: itemContentText(item, itemStart, ctx),
        }))
        .filter((entry) => entry.body !== null && !(entry.body === "" && entry.partial));
    const parts = entries.map((entry) => formatListItem(entry.item, entry.body, entry.partial, {
        ...ctx,
        ordered,
        number: order + entry.index,
        multiItem: entries.length > 1,
    }));
    return joinBlocks(parts, "\n");
}

function itemContentText(item, start, ctx) {
    const pieces = [];
    let pos = start + 1;
    const { content } = item;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const childStart = pos;
        pos += child.nodeSize;
        if (childStart >= ctx.to) break;
        if (childStart + child.nodeSize <= ctx.from) continue;
        const isList = child.type.name === "bullet_list" || child.type.name === "ordered_list";
        const text = renderBlock(
            child,
            childStart,
            isList ? { ...ctx, indent: ctx.indent + "  " } : ctx,
        );
        if (text === null) continue;
        pieces.push(pieces.length && !isList ? indentLines(text, ctx.indent + "  ") : text);
    }
    return pieces.length ? pieces.join("\n") : null;
}

function formatListItem(item, body, partial, ctx) {
    // A substring of one item carries no marker; in a multi-item
    // selection the first and last items keep theirs (with the
    // original numbering) so the fragment stays readable.
    if (partial && !ctx.multiItem) return body;
    const marker = ctx.ordered ? `${ctx.number}.` : "-";
    const task = item.attrs.checked == null ? "" : item.attrs.checked ? " [x]" : " [ ]";
    const newline = body.indexOf("\n");
    const head = newline < 0 ? body : body.slice(0, newline);
    const rest = newline < 0 ? "" : body.slice(newline);
    return `${ctx.indent}${marker}${task}${head ? ` ${head}` : ""}${rest}`;
}

function inlineText(node, contentStart, ctx) {
    const parts = [];
    forEachInRange(node, contentStart, ctx, (child, start) => {
        if (child.isText) {
            const from = Math.max(start, ctx.from) - start;
            const to = Math.min(start + child.nodeSize, ctx.to) - start;
            parts.push(child.text.slice(from, to));
        } else if (child.type.name === "hard_break") {
            parts.push("\n");
        } else if (child.type.name === "image") {
            parts.push(child.attrs.alt || "image");
        } else if (child.content) {
            parts.push(inlineText(child, start + 1, ctx));
        }
    });
    return parts.join("");
}

// HTML export for rich-text destinations. Built from the model
// over the original range, like the plain serializer: never the
// rendered DOM (no highlight spans, controls, hydrated viewers
// or asset URLs), every text and attribute value escaped, and
// links exported only under the existing external-link policy —
// entry, attachment and unapproved destinations degrade to
// their visible labels. HTML stays optional: callers isolate
// its failures from the required clipboard formats.

function escapeText(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value) {
    return escapeText(value).replace(/"/g, "&quot;");
}

const PRE_WRAP = ' style="white-space: pre-wrap"';

// The textblock whose content contains [from, to], or null when
// the range spans blocks (or sits between them).
function enclosingTextblock(node, contentStart, from, to) {
    let pos = contentStart;
    for (let i = 0; i < node.content.childCount; i++) {
        const child = node.content.child(i);
        const start = pos + 1;
        const end = pos + child.nodeSize - 1;
        pos += child.nodeSize;
        // Children come in document order: once the scan passes
        // the position the selection starts at, no later sibling
        // can contain it, so stop instead of scanning the rest.
        if (from < start) return null;
        if (to > end) continue;
        return child.isTextblock
            ? { node: child, start, end }
            : enclosingTextblock(child, start, from, to);
    }
    return null;
}

// A fragment inside one textblock carries no block wrapper:
// a word from a list item must not paste as a list, a heading
// fragment not as a heading. Whole-block selections keep their
// wrapper, so structure survives when the user picked blocks.
export function serializeHtmlSelection(doc, from, to) {
    const ctx = { from, to };
    const block = enclosingTextblock(doc, 0, from, to);
    if (block && (from > block.start || to < block.end)) {
        const tag = block.node.type.name === "code_block" || block.node.type.name === "raw_block" ? "code" : "span";
        const html = inlineHtml(block.node, block.start, ctx);
        // An inline code element can lose its line breaks in apps
        // that ignore pre-wrap; a multi-line fragment gets the
        // block form instead.
        if (tag === "code" && html.includes("\n")) {
            return `<pre${PRE_WRAP}><code>${html}</code></pre>`;
        }
        return `<${tag}${PRE_WRAP}>${html}</${tag}>`;
    }
    return renderHtmlBlock(doc, 0, ctx) || "";
}

function childBlocksHtml(node, contentStart, ctx) {
    const parts = [];
    forEachInRange(node, contentStart, ctx, (child, start) => {
        const html = renderHtmlBlock(child, start, ctx);
        if (html !== null) parts.push(html);
    });
    return parts;
}

function renderHtmlBlock(node, start, ctx) {
    switch (node.type.name) {
        case "doc":
            return joinBlocks(childBlocksHtml(node, start, ctx), "");
        case "blockquote": {
            if (!subtreeHasContent(node, ctx.from - start - 1, ctx.to - start - 1)) return null;
            const inner = joinBlocks(childBlocksHtml(node, start + 1, ctx), "");
            return inner === null ? null : `<blockquote>${inner}</blockquote>`;
        }
        case "paragraph":
            return `<p${PRE_WRAP}>${inlineHtml(node, start + 1, ctx)}</p>`;
        case "heading": {
            const level = Math.min(6, Math.max(1, node.attrs.level || 1));
            return `<h${level}>${inlineHtml(node, start + 1, ctx)}</h${level}>`;
        }
        case "code_block":
        case "raw_block":
            return `<pre${PRE_WRAP}><code>${escapeText(inlineText(node, start + 1, ctx))}</code></pre>`;
        case "bullet_list":
        case "ordered_list":
            return listHtml(node, start, ctx);
        case "table":
            return tableHtml(node, start, ctx);
        case "table_cell": {
            const tag = node.attrs.header ? "th" : "td";
            return `<${tag}>${childBlocksHtml(node, start + 1, ctx).join("")}</${tag}>`;
        }
        case "horizontal_rule":
            return "<hr>";
        case "attachment":
            return `<p${PRE_WRAP}>${escapeText(node.attrs.name || "attachment")}</p>`;
        case "image":
            return escapeText(node.attrs.alt || "image");
        default:
            return node.isTextblock
                ? `<p${PRE_WRAP}>${inlineHtml(node, start + 1, ctx)}</p>`
                : joinBlocks(childBlocksHtml(node, start + 1, ctx), "");
    }
}

function tableHtml(node, start, ctx) {
    if (!subtreeHasContent(node, ctx.from - start - 1, ctx.to - start - 1)) return null;
    const rows = selectedTableRows(node, start, ctx);
    if (!rows.length) return null;
    const width = rows.length > 1 ? tableWidth(rows) : 0;
    const parts = [];
    for (const { row, rowStart, cells } of rows) {
        if (!width) {
            const inner = joinBlocks(childBlocksHtml(row, rowStart + 1, ctx), "");
            if (inner !== null) parts.push(`<tr>${inner}</tr>`);
            continue;
        }
        const byIndex = new Map(cells.map((entry) => [entry.index, entry]));
        let inner = "";
        for (let i = 0; i < width; i++) {
            const hit = byIndex.get(i);
            if (hit) {
                inner += renderHtmlBlock(hit.cell, hit.cellStart, ctx) ?? "";
            } else {
                const tag = row.maybeChild(i)?.attrs.header ? "th" : "td";
                inner += `<${tag}></${tag}>`;
            }
        }
        parts.push(`<tr>${inner}</tr>`);
    }
    return parts.length ? `<table>${parts.join("")}</table>` : null;
}

function listHtml(node, start, ctx) {
    const ordered = node.type.name === "ordered_list";
    const parts = [];
    let firstIndex = 0;
    for (const { item, itemStart, index, partial } of selectedItems(node, start, ctx)) {
        // A selection beginning at the previous item's last
        // character still overlaps this item's closing structure
        // without selecting any of its content; the plain text of
        // the overlap says whether anything was actually picked.
        if (partial && !itemContentText(item, itemStart, { ...ctx, indent: "" })) continue;
        if (!parts.length) firstIndex = index;
        const task = item.attrs.checked == null ? "" : item.attrs.checked ? "☑ " : "☐ ";
        const inner = childBlocksHtml(item, itemStart + 1, ctx).join("");
        parts.push(`<li>${task}${inner}</li>`);
    }
    if (!parts.length) return null;
    if (!ordered) return `<ul>${parts.join("")}</ul>`;
    const order = Number.isInteger(node.attrs.order) ? node.attrs.order : 1;
    const startValue = order + firstIndex;
    const startAttr = startValue !== 1 ? ` start="${startValue}"` : "";
    return `<ol${startAttr}>${parts.join("")}</ol>`;
}

function inlineHtml(node, contentStart, ctx) {
    const parts = [];
    forEachInRange(node, contentStart, ctx, (child, start) => {
        if (child.isText) {
            const from = Math.max(start, ctx.from) - start;
            const to = Math.min(start + child.nodeSize, ctx.to) - start;
            parts.push(markedHtml(escapeText(child.text.slice(from, to)), child.marks));
        } else if (child.type.name === "hard_break") {
            parts.push("<br>");
        } else if (child.type.name === "image") {
            parts.push(escapeText(child.attrs.alt || "image"));
        } else if (child.content) {
            parts.push(inlineHtml(child, start + 1, ctx));
        }
    });
    return parts.join("");
}

function markedHtml(escaped, marks) {
    let html = escaped;
    if (marks.some((mark) => mark.type.name === "code")) {
        html = `<code${PRE_WRAP}>${html}</code>`;
    }
    if (marks.some((mark) => mark.type.name === "em")) html = `<em>${html}</em>`;
    if (marks.some((mark) => mark.type.name === "strong")) html = `<strong>${html}</strong>`;
    if (marks.some((mark) => mark.type.name === "strike")) html = `<del>${html}</del>`;
    const link = marks.find((mark) => mark.type.name === "link");
    if (link) {
        const href = link.attrs.href;
        if (classifyHref(href) === "external" && isWithinLinkLimit(href)) {
            html = `<a href="${escapeAttr(href)}">${html}</a>`;
        }
    }
    return html;
}
