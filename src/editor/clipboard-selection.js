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

import { serializeMarkdown } from "./markdown.js";
import { classifyHref, isWithinLinkLimit } from "../lib/entry-target.js";

export function serializeClipboardSelection(doc, from, to) {
    const selected = doc.cut(from, to);
    return {
        plainText: serializePlainSelection(doc, from, to),
        markdown: serializeMarkdown(selected),
    };
}

export function serializePlainSelection(doc, from, to) {
    const ctx = { from, to, indent: "" };
    return renderBlock(doc, 0, ctx) || "";
}

function childBlocks(node, contentStart, ctx) {
    const parts = [];
    let pos = contentStart;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const start = pos;
        pos += child.nodeSize;
        if (start >= ctx.to) break;
        if (start + child.nodeSize <= ctx.from) continue;
        const text = renderBlock(child, start, ctx);
        if (text !== null) parts.push(text);
    }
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
        case "blockquote":
            return joinBlocks(childBlocks(node, start + (node.type.name === "doc" ? 0 : 1), ctx), "\n\n");
        case "paragraph":
        case "heading":
            return inlineText(node, start + 1, ctx);
        case "code_block":
        case "raw_block":
            return textSlice(node, start + 1, ctx);
        case "bullet_list":
        case "ordered_list":
            return listText(node, start, ctx);
        case "table":
            return joinBlocks(childBlocks(node, start + 1, ctx), "\n");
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
                : joinBlocks(childBlocks(node, start, ctx), "\n\n");
    }
}

function itemHasSelectedContent(itemStart, itemEnd, ctx) {
    return Math.max(ctx.from, itemStart + 2) < Math.min(ctx.to, itemEnd) ||
        (itemStart >= ctx.from && itemEnd <= ctx.to);
}

function listText(node, start, ctx) {
    const ordered = node.type.name === "ordered_list";
    const order = ordered ? (node.attrs.order ?? 1) : 0;
    const included = [];
    let pos = start + 1;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const item = content.child(i);
        const itemStart = pos;
        pos += item.nodeSize;
        if (itemStart >= ctx.to) break;
        if (itemStart + item.nodeSize <= ctx.from) continue;
        if (!itemHasSelectedContent(itemStart, itemStart + item.nodeSize, ctx)) continue;
        included.push({ item, itemStart, index: i });
    }
    const entries = included
        .map(({ item, itemStart, index }) => ({
            item,
            index,
            partial: itemStart < ctx.from || itemStart + item.nodeSize > ctx.to,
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
    let pos = contentStart;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const start = pos;
        pos += child.nodeSize;
        if (start >= ctx.to) break;
        if (start + child.nodeSize <= ctx.from) continue;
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
    }
    return parts.join("");
}

function textSlice(node, contentStart, ctx) {
    return inlineText(node, contentStart, ctx);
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

export function serializeHtmlSelection(doc, from, to) {
    return renderHtmlBlock(doc, 0, { from, to }) || "";
}

function childBlocksHtml(node, contentStart, ctx) {
    const parts = [];
    let pos = contentStart;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const start = pos;
        pos += child.nodeSize;
        if (start >= ctx.to) break;
        if (start + child.nodeSize <= ctx.from) continue;
        const html = renderHtmlBlock(child, start, ctx);
        if (html !== null) parts.push(html);
    }
    return parts;
}

const PRE_WRAP = ' style="white-space: pre-wrap"';

function renderHtmlBlock(node, start, ctx) {
    switch (node.type.name) {
        case "doc":
            return joinBlocks(childBlocksHtml(node, start, ctx), "");
        case "blockquote": {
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
            return `<pre${PRE_WRAP}><code>${escapeText(textSlice(node, start + 1, ctx))}</code></pre>`;
        case "bullet_list":
        case "ordered_list":
            return listHtml(node, start, ctx);
        case "table": {
            const inner = joinBlocks(childBlocksHtml(node, start + 1, ctx), "");
            return inner === null ? null : `<table>${inner}</table>`;
        }
        case "table_row": {
            const inner = joinBlocks(childBlocksHtml(node, start + 1, ctx), "");
            return inner === null ? null : `<tr>${inner}</tr>`;
        }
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
                : joinBlocks(childBlocksHtml(node, start, ctx), "");
    }
}

function listHtml(node, start, ctx) {
    const ordered = node.type.name === "ordered_list";
    const parts = [];
    let firstIndex = 0;
    let pos = start + 1;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const item = content.child(i);
        const itemStart = pos;
        pos += item.nodeSize;
        if (itemStart >= ctx.to) break;
        if (itemStart + item.nodeSize <= ctx.from) continue;
        if (!itemHasSelectedContent(itemStart, itemStart + item.nodeSize, ctx)) continue;
        // A selection beginning at the previous item's last
        // character still overlaps this item's closing structure
        // without selecting any of its content; the plain text of
        // the overlap says whether anything was actually picked.
        const partial = itemStart < ctx.from || itemStart + item.nodeSize > ctx.to;
        if (partial && !itemContentText(item, itemStart, { ...ctx, indent: "" })) continue;
        if (!parts.length) firstIndex = i;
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
    let pos = contentStart;
    const { content } = node;
    for (let i = 0; i < content.childCount; i++) {
        const child = content.child(i);
        const start = pos;
        pos += child.nodeSize;
        if (start >= ctx.to) break;
        if (start + child.nodeSize <= ctx.from) continue;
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
    }
    return parts.join("");
}

function markedHtml(escaped, marks) {
    let html = escaped;
    if (marks.some((mark) => mark.type.name === "code")) {
        return `<code${PRE_WRAP}>${html}</code>`;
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
