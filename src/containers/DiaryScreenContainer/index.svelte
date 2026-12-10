<script>
    import { untrack } from 'svelte';
    import * as api from '@/api.js';
    import { resolveErrorText } from '@/lib/errors.js';
    import { createNavigator } from '@/lib/navigation.js';
    import { entryLocationScope } from '@/lib/entry-location.js';
    import { clearBacklinkCache } from '@/lib/links.js';
    import EntryList from '@/components/EntryList/index.svelte';
    import WorkspaceLayoutContainer from '@/containers/WorkspaceLayoutContainer/index.svelte';
    import TagsContainer from '@/containers/TagsContainer/index.svelte';
    import FolderTree from '@/components/FolderTree/index.svelte';
    import Calendar from '@/components/Calendar/index.svelte';
    import EntryEditorContainer from '@/containers/EntryEditorContainer/index.svelte';
    import Button from '@/components/Button/index.svelte';
    import SearchContainer from '@/containers/SearchContainer/index.svelte';
    import NoteComponent from '@/components/NoteComponent/index.svelte';
    import { KEYBOARD_SHORTCUT } from '@/constants.js';
    import { DIARY_ERRORS } from './errors.js';
    import { createFolderScope } from './folder-scope.svelte.js';
    import { createSearch } from './search.svelte.js';
    import { createOnThisDay } from './on-this-day.svelte.js';
    import { todayISO } from './today.js';

    let { vault, onLock, onSettings, importTick = 0 } = $props();

    const folderScope = createFolderScope();
    const search = createSearch(folderScope);
    const onThisDay = createOnThisDay();

    let selectedId = $state(null);
    let focusMode = $state(false);

    function toggleFocus() {
        focusMode = !focusMode;
    }

    // Focus view: Cmd/Ctrl+Shift+F while an entry is open
    function handleKeydown(event) {
        if (selectedId === null) return;
        const isFocusShortcut =
            (event.metaKey || event.ctrlKey) &&
            event.shiftKey &&
            event.key.toLowerCase() === KEYBOARD_SHORTCUT.FOCUS_KEY;
        if (!isFocusShortcut || event.repeat) return;
        event.preventDefault();
        toggleFocus();
    }
    let revealedEntry = $state.raw(null);
    let revealVersion = $state(0);
    let folderMutationTick = $state(0);
    let listDate = $state(null);
    // Bumped whenever the list, calendar or "on this day" must re-read.
    let navVersion = $state(0);
    let tagFilter = $state(null);
    let error = $state('');
    let creating = $state(false);

    // Entry history lives in the navigator: pushes, back, forward,
    // reopening and disposal. Snapshots duplicate the visible filter
    // state on purpose, since that is what history restores. The flags
    // mirror the navigator for the template.
    let canGoBack = $state(false);
    let canGoForward = $state(false);
    const nav = createNavigator({
        onChange: () => {
            canGoBack = nav.canGoBack;
            canGoForward = nav.canGoForward;
        },
    });
    let navRestore = $state.raw(null);
    let editorRef = $state.raw(null);
    let mainEl;

    function trackMain(node) {
        mainEl = node;
        return () => { mainEl = null; };
    }

    // A new vault retires everything read for the previous one.
    // The navigator is also cleared on unmount (lock).
    $effect(() => {
        void vault?.id;
        nav.reset();
        revealedEntry = null;
        navRestore = null;
        search.invalidate();
        folderScope.load();
        return clearBacklinkCache;
    });

    $effect(() => {
        void vault?.id;
        void navVersion;
        onThisDay.load();
    });

    // Workspace epoch (see App): bumped by settings after any import or
    // sync that changed entries, folders or tags. Every read model is
    // reloaded here, never by polling. Drafts in the open editor are
    // untouched: only reads refresh, and conflicts surface on the next
    // save. A tick that predates this mount needs no reload.
    let seenImportTick = untrack(() => importTick);
    $effect(() => {
        if (importTick === seenImportTick) return;
        seenImportTick = importTick;
        untrack(() => {
            bumpNavigation();
            folderScope.load();
            search.refresh();
        });
    });

    $effect(() => () => nav.dispose());

    function bumpNavigation() {
        navVersion++;
    }

    function viewSnapshot(entryId, extras) {
        return {
            entryId,
            scope: folderScope.selection,
            scoped: folderScope.searchScoped,
            query: search.query,
            date: listDate,
            sel: null,
            scroll: 0,
            ...extras,
        };
    }

    // What the coordinator restores on back/forward: the visible state
    // plus the editor selection and scroll position.
    function captureSnapshot() {
        return viewSnapshot(selectedId, {
            sel: editorRef?.navCapture?.() ?? null,
            scroll: mainEl?.scrollTop ?? 0,
        });
    }

    // The remounted editor loads async; settle the scroll after it lands.
    function restoreScroll(id, top) {
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                if (selectedId === id && mainEl) mainEl.scrollTop = top;
            }),
        );
    }

    async function selectEntry(id, { push = false, restore = null, context = null, reveal = false } = {}) {
        if (id === selectedId && !restore && !reveal) return true;
        // A select that resolves after a newer select began is obsolete:
        // it records and applies nothing. The open entry settles uploads
        // and flushes first; a failed save stays put with its error showing.
        const token = nav.beginSelect();
        const ok = (await editorRef?.flushForNavigation?.()) ?? true;
        if (!ok || !nav.isLiveSelect(token)) return false;

        let destination = null;
        if (reveal) {
            try {
                destination = await api.entryGet(id);
            } catch (failure) {
                if (!nav.isLiveSelect(token)) return false;
                if (failure !== 'entry_not_found' && failure !== 'invalid_input') {
                    error = resolveErrorText(DIARY_ERRORS, failure).text;
                    return false;
                }
            }
            if (!nav.isLiveSelect(token)) return false;
        }

        // Snapshot the entry left before context and selection move on.
        const left = push && selectedId && id !== selectedId ? captureSnapshot() : null;
        let searching;
        if (destination) {
            folderScope.restore(entryLocationScope(destination, folderScope.folders), false);
            search.clear();
            listDate = null;
            tagFilter = null;
            revealVersion++;
        } else if (context) {
            folderScope.restore(context.scope, context.scoped);
            listDate = context.date;
            searching = search.restore(context.query);
        }
        revealedEntry = destination ? {
            id: destination.id,
            title: destination.title,
            entry_date: destination.entry_date,
            folder_id: destination.folder_id,
        } : null;
        error = '';
        navRestore = restore;
        selectedId = id;
        if (restore && mainEl) restoreScroll(id, restore.scroll ?? 0);
        if (searching) {
            await searching;
            if (!nav.isLiveSelect(token)) return false;
        }
        if (left) {
            // History holds snapshots with the current entry on top:
            // pushing only the entry left made Back disabled after
            // A -> B and skip B after A -> B -> C.
            nav.pushNavigation(left, viewSnapshot(id));
        } else if (push && nav.current()?.entryId !== id) {
            nav.push(viewSnapshot(id));
        }
        return true;
    }

    const open = (id) => selectEntry(id, { push: true });

    async function goHistory(delta) {
        const target = nav.peek(delta);
        if (!target) return;
        const ok = await selectEntry(target.entryId, {
            reveal: true,
            restore: { sel: target.sel, scroll: target.scroll },
            context: { scope: target.scope, scoped: target.scoped, query: target.query, date: target.date },
        });
        if (ok) nav.arriveAt(target);
    }

    async function newEntry() {
        if (creating) return;
        creating = true;
        try {
            // Files into the selected real folder, or the root in the
            // All/Root views; the destination stays put after creation.
            const created = await api.entryCreate(folderScope.folderId, {
                entry_date: todayISO(),
                title: null,
                body_md: '',
                mood: null,
                tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
                tags: [],
            });
            // A new entry belongs to the plain list, not to whatever the
            // user was searching for. Search, date and tag filters clear;
            // the folder context is kept.
            search.clear();
            listDate = null;
            tagFilter = null;
            bumpNavigation();
            error = '';
            await selectEntry(created.id, { push: true });
            // Filing changes direct-entry counts: refresh the navigator.
            await folderScope.load();
        } catch (e) {
            error = resolveErrorText(DIARY_ERRORS, e).text;
        } finally {
            creating = false;
        }
    }

    function selectFolderScope(selection) {
        revealedEntry = null;
        folderScope.select(selection);
        listDate = null;
    }

    async function handleFoldersChanged(change) {
        if (change?.folderDeleted) {
            const id = selectedId;
            if (id) {
                try {
                    await api.entryGet(id);
                } catch (failure) {
                    if (selectedId === id && (failure === 'entry_not_found' || failure === 'invalid_input')) {
                        selectedId = null;
                        focusMode = false;
                        revealedEntry = null;
                    } else {
                        error = resolveErrorText(DIARY_ERRORS, failure).text;
                    }
                }
            }
            folderMutationTick++;
            search.refresh();
        }
        await folderScope.load();
        bumpNavigation();
    }

    async function handleDeleted() {
        selectedId = null;
        focusMode = false;
        bumpNavigation();
        // Deleting changes direct-entry counts too.
        await folderScope.load();
    }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="diary-screen" class:focus={focusMode}>
    <header class="diary-head">
        <span class="vault-label">{vault?.name}</span>
        <div class="diary-menu">
            <SearchContainer
                query={search.query}
                scopeFolderName={folderScope.folderName}
                searchScoped={folderScope.searchScoped}
                onQueryChange={search.setQuery}
                onScopedChange={folderScope.setSearchScoped} />
            <Button label="New entry" kind="texture-button" handler={newEntry} disabled={creating} />
            <Button label="Settings" kind="texture-button" handler={onSettings} />
            <Button label="Lock" kind="texture-button" handler={onLock} />
        </div>
        {#if error}<p class="form-error">{error}</p>{/if}
    </header>
    <WorkspaceLayoutContainer focusMode={focusMode} entryLabel={folderScope.folderName ?? (folderScope.selection.kind === 'root' ? 'ROOT' : 'ROOT · Show All')}>
        {#snippet folders()}
            <TagsContainer
                version={navVersion}
                selected={tagFilter}
                onFilterChange={(name) => {
                    tagFilter = name;
                    revealedEntry = null;
                    search.clear();
                }}
                onChanged={bumpNavigation} />
            <FolderTree
                folders={folderScope.folders}
                selection={folderScope.selection}
                openFolderId={selectedId ? editorRef?.openFolderId() : undefined}
                {revealVersion}
                onSelect={selectFolderScope}
                onBeforeDelete={() => editorRef?.flushForNavigation?.() ?? true}
                onChanged={handleFoldersChanged} />
        {/snippet}
        {#snippet entries()}
            <EntryList
                version={navVersion}
                {selectedId}
                focusedEntry={revealedEntry}
                onSelect={open}
                date={listDate}
                onClearDate={() => (listDate = null)}
                results={search.results}
                searchNote={search.note}
                scope={folderScope.listScope}
                folders={folderScope.folders}
                {tagFilter}
                onShowAllChange={(checked) => selectFolderScope({ kind: checked ? 'all' : 'root' })}
                onToggleDescendants={folderScope.toggleDescendants} />
        {/snippet}
        <main {@attach trackMain}>
            {#if selectedId}
                {#key selectedId}
                    <EntryEditorContainer
                        bind:this={editorRef}
                        entryId={selectedId}
                        focusMode={focusMode}
                        onToggleFocus={toggleFocus}
                        folders={folderScope.folders}
                        {navRestore}
                        {canGoBack}
                        {canGoForward}
                        workspaceTick={importTick + folderMutationTick}
                        onOpenEntry={({ id }) => selectEntry(id, { push: true, reveal: true })}
                        onNavBack={() => goHistory(-1)}
                        onNavForward={() => goHistory(1)}
                        onBack={() => {
                            selectedId = null;
                            focusMode = false;
                        }}
                        onDeleted={handleDeleted}
                        onSaved={bumpNavigation} />
                {/key}
            {:else}
                <div class="calendar-home">
                    <Calendar
                        large
                        selectedDate={listDate}
                        onSelect={(d) => (listDate = d)}
                        version={navVersion}
                        scope={folderScope.listScope} />
                    <NoteComponent
                        variant="info"
                        text="Pick a day to see its entries in the list — or select an entry in the entries pane." />
                    {#if onThisDay.entries.length}
                        <div class="on-this-day">
                            <h3>On this day <span class="vault-wide">· whole vault</span></h3>
                            {#each onThisDay.entries as entry (entry.id)}
                                <button type="button" class="otd-row" onclick={() => open(entry.id)}>
                                    <span class="otd-year">{entry.entry_date.slice(0, 4)}</span>
                                    <span>{entry.title || 'Untitled'}</span>
                                </button>
                            {/each}
                        </div>
                    {/if}
                </div>
            {/if}
        </main>
    </WorkspaceLayoutContainer>
</div>

<style src="./styles.css"></style>
