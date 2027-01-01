<script>
    import { onDestroy, onMount, tick } from 'svelte';
    import EditorSurface from './EditorSurface/index.svelte';
    import EntryFooter from './EntryFooter/index.svelte';
    import EntryMeta from './EntryMeta/index.svelte';
    import { isEntryHref } from '@/lib/entry-target.js';
    import EditorToolbar from '@/components/EditorToolbar/index.svelte';
    import Button from '@/components/Button/index.svelte';
    import IconLeft from '@/icons/arrow-left.svelte';
    import Input from '@/components/Input/index.svelte';
    import { ENTRY_EDITOR_TEXT } from './data.js';
    import { LINK_POPOVER_ACTIONS } from './constants.js';
    import { loadProblemText } from './labels.js';
    import { focusPanelPinAnimation } from '@/lib/focus-mode.js';

    let {
        ready,
        loadFailed,
        loadProblem,
        saveConflict,
        frozen,
        status,
        deleteError,
        draft,
        links,
        attachments,
        history,
        navRestore,
        panels,
        picker,
        onBack,
        onBackFromLoadError,
        onEditorReady,
        onField,
        onBodyChange,
        attachFiles,
        deleteEntry,
        focusMode,
        onToggleFocus,
        onClipboardFailure = null,
    } = $props();

    const pickerOpen = $derived(links.linkPicker !== null);

    let fileInput = $state(null);
    let info = $state.raw(null);
    let editor = $state.raw(null);
    let paneEl = $state(null);
    let linkPopoverEl = $state.raw(null);
    let linkPopoverDismissed = $state(true);
    let headerPinned = $state(false);
    let footerPinned = $state(false);
    let headerPreview = $state(false);
    let footerPreview = $state(false);
    const titleField = { name: 'title', placeholder: ENTRY_EDITOR_TEXT.titlePlaceholder };

    // Grace period before a hover preview hides, so the cursor can travel
    // diagonally from the edge arrow into the panel without flicker.
    const PREVIEW_HIDE_DELAY = 150;
    let previewTimers = { header: null, footer: null };

    function cancelPreviewHide(which) {
        if (previewTimers[which] !== null) {
            clearTimeout(previewTimers[which]);
            previewTimers[which] = null;
        }
    }

    function schedulePreviewHide(which) {
        cancelPreviewHide(which);
        previewTimers[which] = setTimeout(() => {
            previewTimers[which] = null;
            if (which === 'header') headerPreview = false;
            else footerPreview = false;
        }, PREVIEW_HIDE_DELAY);
    }

    function showPreview(which) {
        cancelPreviewHide(which);
        if (which === 'header') headerPreview = true;
        else footerPreview = true;
    }

    // A pinned panel ignores hover entirely (bug 3).
    function onEdgeEnter(which) {
        if (which === 'header' ? headerPinned : footerPinned) return;
        showPreview(which);
    }

    function onEdgeLeave(which) {
        // A pinned panel is in-flow; the cursor is inside it, so a
        // pending hide must never fire (bug 5).
        if (which === 'header' ? headerPinned : footerPinned) return;
        schedulePreviewHide(which);
    }

    async function togglePin(which) {
        cancelPreviewHide(which);
        if (which === 'header') headerPreview = false;
        else footerPreview = false;

        const isPinned = which === 'header' ? headerPinned : footerPinned;
        if (isPinned) {
            if (which === 'header') headerPinned = false;
            else footerPinned = false;
            return;
        }

        const selector = which === 'header' ? '.editor-header' : '.editor-footer-slot';
        const panel = paneEl?.querySelector(selector);
        const start = panel?.getBoundingClientRect();
        if (which === 'header') headerPinned = true;
        else footerPinned = true;

        // Let the panel join normal flow, then animate it from the exact
        // hover position to its in-flow position (FLIP). This avoids the
        // old slide-away-then-pop-in effect.
        await tick();
        if (!panel?.isConnected || !start || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const end = panel.getBoundingClientRect();
        const animation = focusPanelPinAnimation(
            start.top,
            end.top,
            window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        );
        if (animation) panel.animate(animation.keyframes, animation.options);
    }

    function clearAllPreviews() {
        cancelPreviewHide('header');
        cancelPreviewHide('footer');
        headerPreview = false;
        footerPreview = false;
    }

    onDestroy(clearAllPreviews);

    // Exiting focus mode must never leave a pinned panel behind.
    $effect(() => {
        if (focusMode) return;
        headerPinned = false;
        footerPinned = false;
        clearAllPreviews();
    });

    function trackLinkPopover(node) {
        linkPopoverEl = node;
        return () => { linkPopoverEl = null; };
    }

    function onTitleInput(e) {
        onField('title', e.currentTarget.value);
    }

    onMount(() => {
        function dismissLinkOnOutsideClick(event) {
            if (linkPopoverEl?.contains(event.target)) return;
            const anchor = event.target.closest('.editor-mount a[data-href]');
            linkPopoverDismissed = !(anchor && paneEl?.contains(anchor));
        }

        document.addEventListener('click', dismissLinkOnOutsideClick, true);
        return () => document.removeEventListener('click', dismissLinkOnOutsideClick, true);
    });

    function registerEditor(instance) {
        editor = instance;
        const detach = onEditorReady(instance);
        return () => {
            detach();
            editor = null;
        };
    }

    function onFilesPicked() {
        if (!fileInput) return;
        attachFiles(Array.from(fileInput.files || []));
        fileInput.value = '';
    }

    function popoverStyle(link) {
        if (!editor || !paneEl) return '';
        try {
            const rect = editor.coordsAtPos(link.from);
            const pane = paneEl.getBoundingClientRect();
            const left = Math.max(8, Math.min(rect.left - pane.left, pane.width - 280));
            const top = rect.bottom - pane.top + 6;
            return `left: ${left}px; top: ${top}px;`;
        } catch {
            return '';
        }
    }

    function keepPopoverFocus(e) {
        // Clicking a popover button must not move the caret: the
        // popover anchors to the selection it would collapse.
        e.preventDefault();
    }

    const linkInfo = $derived(!frozen && !pickerOpen && info?.link ? info.link : null);
    const showPopover = $derived(
        linkInfo !== null && !linkPopoverDismissed && isEntryHref(linkInfo.href),
    );

</script>

<svelte:window onkeydown={(event) => {
    if (event.key === 'Escape') linkPopoverDismissed = true;
}} />

{#if ready}
    <div class="editor-pane" class:focus={focusMode} bind:this={paneEl}>
        {#if focusMode}
            <div
                class="edge-group edge-group-top"
                role="presentation"
                onmouseenter={() => onEdgeEnter('header')}
                onmouseleave={() => onEdgeLeave('header')}>
                <button
                    class="edge-toggle"
                    class:pinned={headerPinned}
                    aria-pressed={headerPinned}
                    aria-label={headerPinned ? ENTRY_EDITOR_TEXT.unpinHeaderLabel : ENTRY_EDITOR_TEXT.pinHeaderLabel}
                    title={headerPinned ? ENTRY_EDITOR_TEXT.unpinHeaderLabel : ENTRY_EDITOR_TEXT.pinHeaderLabel}
                    onclick={() => togglePin('header')}>
                    {headerPinned ? '▾' : '▵'}
                </button>
            </div>
        {/if}
        <EntryMeta
            entryDate={draft.entryDate}
            mood={draft.mood}
            tags={draft.tags}
            {frozen}
            {pickerOpen}
            {paneEl}
            {panels}
            copying={links.copying}
            onCopyNoteLink={links.copyNoteLink}
            {onField} />

        <div
            class="editor-header"
            role="presentation"
            class:pinned={headerPinned}
            class:preview={headerPreview}
            onmouseenter={() => onEdgeEnter('header')}
            onmouseleave={() => onEdgeLeave('header')}>
            <Input field={titleField} class="title-input" value={draft.title} oninput={onTitleInput} disabled={frozen} />
            <EditorToolbar
                selection={info}
                disabled={frozen || pickerOpen}
                onCommand={(name, arg) => editor?.exec(name, arg)}
                onAttach={() => fileInput?.click()}
                onCopyAsMarkdown={() => editor?.copyAsMarkdown()}
                onLinkEntry={links.openLinkPicker} />
        </div>
        <input type="file" multiple hidden bind:this={fileInput} onchange={onFilesPicked} />
        <EditorSurface
            initialMarkdown={draft.body}
            restore={navRestore}
            readonly={frozen}
            inert={pickerOpen}
            {attachments}
            onReady={registerEditor}
            onChange={onBodyChange}
            onSelectionChange={(selection) => (info = selection)}
            onAttachFile={(file) => attachFiles([file])}
            onOpenLink={links.openHref}
            onRequestLinkPicker={links.requestBracketPicker}
            {onClipboardFailure} />
        {#if showPopover}
            <div
                class="link-popover"
                {@attach trackLinkPopover}
                style={popoverStyle(linkInfo)}
                role="dialog"
                aria-label={ENTRY_EDITOR_TEXT.linkActionsLabel}>
                {#each LINK_POPOVER_ACTIONS as action (action.id)}
                    <button
                        class="pop"
                        class:primary={action.primary}
                        onmousedown={keepPopoverFocus}
                        onclick={() => links.linkAction(action.id, linkInfo)}>
                        {action.label}
                    </button>
                {/each}
                {#if links.linkNote}<span class="pop-note">{links.linkNote}</span>{/if}
            </div>
        {/if}
        {@render picker?.()}
        {#if saveConflict}
            <p class="note conflict" role="alert">
                {ENTRY_EDITOR_TEXT.conflictMessage}
            </p>
        {/if}
        {#if links.navError}
            <p class="note nav-error" role="alert">
                {links.navError}
                <button class="mini" onclick={links.retryPendingNav} disabled={links.navigating}>
                    {ENTRY_EDITOR_TEXT.retry}
                </button>
            </p>
        {/if}
        {#if deleteError}
            <p class="note nav-error" role="alert">
                {deleteError}
            </p>
        {/if}
        {#if focusMode}
            <div
                class="edge-group edge-group-bottom"
                role="presentation"
                onmouseenter={() => onEdgeEnter('footer')}
                onmouseleave={() => onEdgeLeave('footer')}>
                <button
                    class="edge-toggle"
                    class:pinned={footerPinned}
                    aria-pressed={footerPinned}
                    aria-label={footerPinned ? ENTRY_EDITOR_TEXT.unpinFooterLabel : ENTRY_EDITOR_TEXT.pinFooterLabel}
                    title={footerPinned ? ENTRY_EDITOR_TEXT.unpinFooterLabel : ENTRY_EDITOR_TEXT.pinFooterLabel}
                    onclick={() => togglePin('footer')}>
                    {footerPinned ? '▵' : '▾'}
                </button>
            </div>
        {/if}
        <div
            class="editor-footer-slot"
            role="presentation"
            class:pinned={footerPinned}
            class:preview={footerPreview}
            onmouseenter={() => onEdgeEnter('footer')}
            onmouseleave={() => onEdgeLeave('footer')}>
            <EntryFooter
                {status}
                {saveConflict}
                {history}
                navigating={links.navigating}
                goBack={onBack}
                remove={deleteEntry}
                focusMode={focusMode}
                onToggleFocus={onToggleFocus} />
        </div>
    </div>
{:else if loadFailed}
    <p class="note" role="status">
        {loadProblemText(loadProblem)}
    </p>
    <Button kind="quiet-button" handler={onBackFromLoadError} aria-label={ENTRY_EDITOR_TEXT.home}
        ><IconLeft />{ENTRY_EDITOR_TEXT.home}</Button>
{:else}
    <p class="note">{ENTRY_EDITOR_TEXT.opening}</p>
{/if}

<style src="./styles.css"></style>
