# AGENTS.md

RadishMD is a Tauri 2 + React 19 Markdown editor. Frontend is `src/`. Rust is only `src-tauri/src/lib.rs`; `main.rs` calls `radishmd_lib::run()`. `docx/` is Chinese notes and can lag the code — trust scripts and source. Commit style is Conventional Commits (`CONTRIBUTING.md`); `npm run release:notes` reads those commits.

## Commands

- `npm run dev` — Vite only, port 1420. No Rust, dialogs, watcher, or `data/` files.
- `npm run tauri dev` — full app. `beforeDevCommand` (`scripts/start-tauri-dev.mjs`) starts Vite on **1421** only if that port is free; if it is taken the script exits 0 and reuses the existing server. `devUrl` is `http://localhost:1421`.
- `npm run dev:tauri` — Vite on 1421 with `strictPort`, without Rust.
- `npm run build` is `tsc && vite build`. No lint or test script. Focused typecheck: `npx tsc --noEmit`. Manual check is `npm run dev` or `npm run tauri dev`. CI (`.github/workflows/ci.yml`) runs `npm install` and `npm run build` on push/PR; its Rust `cargo check` step is commented out.
- Version source of truth is `package.json`. `predev` / `prebuild` / `prepreview` / `pretauri` run `version:sync`, which updates `package-lock.json`, `tauri.conf.json`, and `Cargo.toml`. Do not bump those by hand. `version:sync` does not touch `src-tauri/Cargo.lock`; a release bump must also change the `radishmd` package version there. Release tags are `v*` (`release.yml`).
- Bundle targets live in `tauri.windows.conf.json` (nsis), `tauri.linux.conf.json` (deb/rpm), and `tauri.macos.conf.json` (dmg), not only `tauri.conf.json`.

## Editor state and input performance

- `src/lib/editor-store.ts` is the single global store. **Never call `useEditorStore()` without a selector**; use individual selectors or `useShallow`. Whole-store subscriptions caused every keystroke to re-render the app shell, file tree, status bar, toolbar, outline, and section rail.
- `state.content` is the authoritative active document buffer. `setContent` only updates `content` (and marks `isDirty` on the first edit); it does **not** copy the full document into the file-tree node on every keystroke. `flushActiveContent()` syncs the node's `content`/`editVersion` after a 350ms pause, before saves, on file switches, tab closes, file creation, and explicit opens.
- Any new path that switches the active file, removes a file, or reads `node.content` for the active file must respect that split: flush first or read `state.content` when `state.activeFileId === node.id`; saves/export/AI already do this. Do not reintroduce per-key full-tree cloning (`updateFileContent`) or synchronous `updateCounts`; counts are debounced 300ms.
- Active edit versions live in the module-level `documentEditVersions` map so an in-flight save still detects edits made while writing. Use the existing `getEditVersion` / `setDocumentEditVersion` helpers rather than reading or writing `node.editVersion` directly.
- Content/derived UI should not parse the whole document per keystroke: `useDebouncedDocumentContent()` (`src/hooks/use-debounced-value.ts`) subscribes to content without re-rendering during typing and is used by `Outline` and `SectionRail`. `Outline` must not parse headings while closed. `SectionRail`'s scroller-attach effect must not depend on `content`; it relies on observers plus the debounced recheck for textarea `scrollHeight` changes.
- `SplitEditor` keeps `content` out of the parent component: `SplitTextarea` and `PreviewBody` own the content subscription; the parent selects only layout/mode fields and memoizes `Toolbar`. Keep it that way so typing does not re-render the toolbar or split shell.
- `WysiwygEditor` syncs external content through a store subscription plus `pendingInternalUpdateRef`, not a `content` selector. `blocks/utils.ts` caches per-block Markdown in a `WeakMap`; treat `Block` objects as immutable (spread to update) and copy the cache with `copyBlockMarkdownCache()` when cloning only `sourceLine`. `Block`'s custom `memo` comparator intentionally ignores `sourceLine`; update the comparator if Block ever reads another field.
- Preview output is incremental: the worker keeps `lastActiveFileId`, `lastChunks`, and a bounded render cache, clearing them when the active file id changes. It responds with `type: "patch"` chunks whose `html` is omitted when unchanged; main-thread `markdown-renderer.tsx` keeps a processed-chunk cache keyed by chunk key/base path/source line and requests `forceFull` if a superseded request left its cache behind. Any protocol/key/cache-reset change must keep all HTML on file switch/reset and send `sourceLine` for every chunk.
- Preview post-processing is time-sliced (6ms budget per task), not fixed batches; only changed chunks run KaTeX/image post-processing. Math and Mermaid still run on the main thread (`renderMermaidElement` is lazy via `IntersectionObserver`). `debugEditorLog` logs only in `import.meta.env.DEV`; do not add unconditional `console.log` in input paths.

## Editors

Both modes edit with a native `<textarea>`. `@codemirror/*` is installed and unused. Do not wire CodeMirror back in unless asked.

- `editMode === "split"` and every PDF render `SplitEditor` (`editor-area.tsx`). PDF is an `<embed>`, not `pdf-renderer.tsx` (that file is unused). Scroll sync returns early when `contentType === "pdf"`.
- `index.css` sets `user-select: none` on `*`. Split preview text is selectable only because the scroll container has `data-markdown-preview`, and the exception includes `[data-markdown-preview] *`. A class on the container does not override the universal rule on its children. WYSIWYG rendered blocks stay non-selectable; a click enters the textarea.
- WYSIWYG is `parseMarkdownToBlocks()` → `Block`: view mode is `dangerouslySetInnerHTML`, edit mode is a textarea. No `contentEditable`. `Block` caches its view HTML with `useMemo`; textarea auto-resize runs in `requestAnimationFrame`.
- WYSIWYG content and the render-only preview (`splitViewMode === "render"`) take horizontal padding from `contentMargin` (percent of the pane, default 10, range 0–35). WYSIWYG uses `max(contentMargin%, 0.625rem)` so the block highlight (`-mx-2` plus a 2px ring) cannot open a horizontal scrollbar. Do not put a fixed `max-w-*` or `px-*` back on those two surfaces. Split preview padding stays `p-6`.
- A heading's level is `block.type`; `block.content` is the body without hashes. Edit mode shows `headingMarker()` plus that body in body font, caret after the marker. Store only the body while the line still starts with that marker. Writing the textarea value into `content` doubles the hashes on save. Marker edits stay local until blur: commit with `parseMarkdownToBlocks(textarea.value)` (`replaceBlockSource`), not `blocksToMarkdown` (that puts the old marker back). Wrap and insert must use `headingBodyRange`. If the marker no longer matches, parse the source line instead of `updateBlock`.
- Toolbar buttons `preventDefault` on left `mousedown` so the textarea keeps its selection. WYSIWYG also exposes formatting as `window.__formatShortcut`.
- React StrictMode double-mounts in dev. Listeners, the file watcher, and the markdown worker need cleanup.

## Markdown (keep both parsers in sync)

- Split preview: `src/lib/markdown-render.ts` inside `src/workers/markdown-render-worker.ts`. The worker cannot touch `window`, `convertFileSrc`, KaTeX, or Mermaid.
- WYSIWYG: `src/components/editor/blocks/utils.ts`.
- A single newline inside a block is a hard break (`\n` → `<br>`), not a CommonMark soft break. Convert after emphasis and math: those regexes stop at a real newline (`[^*\n]`, `[^_\n]`, `[^$\n]`). Converting first makes `file_name` / `other_file` italic and sends `<br>` into KaTeX.
- A blank line ends a quote unless the next line is still a quote. Swallowing that separator becomes a trailing `<br>` inside the quote.
- Split returns a paragraph that starts with `<` raw, so those newlines still collapse. WYSIWYG shows them because the render div is `whitespace-pre-wrap`. Do not inject `<br>` inside a tag.
- Main-thread post-process in `markdown-renderer.tsx`: `resolveImagePathsInHtml`, `renderMathInHtml`, and lazy `renderMermaidElement`. `buildImageTag()` does not resolve paths.
- Split escapes HTML before the image/link regexes, so `<dest>` is `&lt;dest&gt;` there. WYSIWYG matches raw `<dest>`. A destination fix must update both files and `parseImageReference()` in `src/lib/image-utils.ts`.
- Local images and PDFs use the asset protocol (`convertFileSrc`). New external assets also need a CSP change in `tauri.conf.json`; production CSP failures are silent.
- Vite ignores `src-tauri/**`, `*.md`, and `*.markdown`, so saving Markdown does not reload the dev server.

## Insert link / image

Shared helpers are `src/lib/markdown-insert.ts`. Both `split-editor.tsx` and `wysiwyg-editor.tsx` must use them.

- Clipboard fill is the setting `pasteClipboardUrlOnLink`, default **false**. It reads `navigator.clipboard.readText()` (current text, first line only — not clipboard history). Empty or failed reads insert `url` and select it. There is no Rust clipboard command.
- Image insert opens the Tauri `open` dialog. Cancel inserts nothing. Outside Tauri, keep the `url` placeholder.
- A saved document gets a relative path; unsaved or cross-drive paths stay absolute. Always forward slashes. Wrap the destination in `<>` when it has spaces, parentheses, or angle brackets.
- Capture textarea value and selection **before** the clipboard or dialog await. The file dialog blurs the WYSIWYG textarea and leaves edit mode. If `activeFileId` changed when the await returns, drop the insert.

## Export

Save As writes a copy. It does not switch the tab or clear dirty. Entry is the title-bar button and `Ctrl+Alt+S`. The `Ctrl+S` handler must ignore Alt, or Save As also saves. `Ctrl+Shift+S` is strikethrough. A new file with no path still binds one through `saveFileAs` on `Ctrl+S`; that path rebinds the tab. Save As does not. Vite-only `npm run dev` cannot open the dialog or write the file.

The dialog is the existing `save()`. The returned path's extension picks the writer. No extension: stop. Filters: `md`/`markdown`, `txt`, `html`, `pdf`. After the dialog returns, read the node again — the object captured before the dialog is stale; for the active file, use the latest `state.content` (and flush it), or a tab that finished loading/changed during the dialog exports stale content. If `fileNeedsDiskLoad`, refuse. Refuse an open-tab target path, and a PDF source.

- `txt` / `md` / `markdown`: raw buffer through `write_file_atomic`. `.txt` keeps Markdown marks.
- `html` / `pdf`: one rendered fragment. Inline a local image by replacing only the matched `<img>` tag. Replacing the path string rewrites body text that mentions the same name.

Render in a second window labeled `export`. `main.tsx` mounts `ExportPage` for that label and must not mount `App` (a second session restore). Add `export` to `capabilities/default.json` `windows`, or the page cannot invoke. Create the window visible so WebView2 loads, then `hide()` on page-load Finished. A window created hidden prints a blank PDF. A window left at a negative position is clamped on screen and covers the editor.

Wait `document.fonts.ready` before signaling ready. Printing earlier drops the embedded Chinese font (`src/assets/fonts/NotoSansSC-Regular.woff2`, simplified subset). Mermaid failures go in `textContent`, not `innerHTML`.

PDF does not use `write_file_atomic`. Windows: `ICoreWebView2_7::PrintToPdf`. macOS: `WKWebView.createPDF`. Linux: a virtual printer that accepts PDF, `output-uri` as `file://` — do not match the localized name "Print to File". The print callback runs on the UI thread; the command waits on another thread. One export at a time.

## Persistence

Canonical files live in the resolver-selected storage directory. At startup, `init_storage_directory` probes `{exe_dir}/data` first and uses it when writable; if the executable directory is read-only (for example a Linux deb installed under `/usr/bin`), it falls back to `{app_data_dir}/data` (on Ubuntu `~/.local/share/radishtools.radishmd.fun/data`). The resolved directory is cached in `STORAGE_DIRECTORY`; every load/save and `chats.db` must use `relative_storage_path` so they never split across locations.

- `<storage_dir>/settings.json` — `version`, `theme`, `tabSize`, `pasteClipboardUrlOnLink`, `contentMargin`
- `<storage_dir>/session.json` — open roots, active path, expanded folders, scroll percents, sidebar/outline, `editMode`, `splitViewMode`, optional `openFilePaths`
- `<storage_dir>/ai.json` — model provider configuration
- `<storage_dir>/chats.db` — saved sidebar conversations

`tauri dev` writes them under `src-tauri/target/debug/data/`. A missing storage-dir file is copied once from legacy locations (`{exe_dir}/data/` and `{app_data_dir}/`). Saves go through `load_*` / `save_*` commands (atomic, queued). Do not write these files from the frontend.

`localStorage` keys `radishmd.theme`, `radishmd.tabSize`, `radishmd.pasteClipboardUrlOnLink`, and `radishmd.contentMargin` are a first-paint cache only. `index.html` reads the theme key before React and still accepts an old Zustand `{state:{theme}}` blob. The settings file wins on hydrate. A missing `pasteClipboardUrlOnLink` means false. A missing `contentMargin` means 10.

`src/components/editor/index.tsx` applies settings before restoring the session, and sets `settingsHydratedRef` first so that hydrate is not saved as a user edit. A new setting must be added to `AppSettings`, serialize/parse, the store, `currentSettings()`, and that subscription. Do not put theme or tab size in the session snapshot — `sessionFieldsChanged` ignores them. Session does not store document text.

Startup restore classifies each `rootPath` with `getPathStatus` / Rust `path_status` (`"dir"` | `"file"` | `"missing"`; only `NotFound` is `"missing"`). Do not use `is_directory` here: a missing path is false, so restore used to open it as a file, toast `打开失败`, and freeze the window. `is_directory`, `path_status`, `read_file_snapshot`, and `read_directory_entries` are sync commands on the Tauri main thread.

- `"dir"`: `openFolderPath` with `activateFirstFile: false` (list only, no body).
- `"file"`: unloaded sidebar node, no body read.
- `"missing"`: skip, no toast.
- CLI and manual opens still read immediately through `openExternalPath`.

Settings UI is `settings-dialog.tsx` (外观 / 编辑 / 关于), not a title-bar popover. Appearance controls stay in `appearance-settings.tsx`.

## Section rail

`section-rail.tsx` is a heading rail, not a document minimap. Do not draw per-line canvas bars.

- Only h1/h2 from `parseMarkdownHeadings`. Shown only when the outline is closed, the file is not a PDF, there are at least two such headings, and the tracked scroller can scroll.
- Clicks call `jumpToHeading` in `outline.tsx`. Do not add a second scroll path. That helper still queries `[contenteditable]` after a rendered jump; nothing sets it.
- Hover is one truncated popover chip beside the tick, not a full-height panel. Moving between ticks moves that chip; leaving fades it out.
- Ticks use a 20px step and are centered in the track when that packing fits. Spread by source-line proportion only when it does not. The rail is `fixed` to the window; tick tops are inset below the title bar and above the status bar.
- Editor-only spies `[data-editor-textarea]` via `measureTextareaLineTop`. Every other markdown view spies `[data-editor-scroll-container]` (WYSIWYG and the split preview both set it). In split mode the rail follows the preview; existing percent sync moves the textarea.

## Editor tabs

Tabs are not the file tree. `openFileIds` is a separate ordered list; `editor-tabs.tsx` renders it in the status-bar center, left-aligned, 5 visible (`VISIBLE_TAB_COUNT`). Paging is local UI state. `Ctrl+←` / `Ctrl+→` move that window by one and must not run while focus is in an input, textarea, or dialog.

Open a tab through `appendOpenFileId` in `setActiveFile`, new-file create, and `openFileFromPath`. Do not only set `activeFileId`. `closeOpenFile` removes the tab and activates the right neighbor, then the left. It must not call `removeNode`. Deleting a tree node also drops its id from `openFileIds`.

A dirty or new tab uses `bg-amber-300/40` (same amber as the file-tree dot). Open and save success is that color clearing when `isDirty` / `isNew` clear. Do not add an `已打开` or `已保存` toast. Keep failure toasts.

On launch, only `activeFilePath` is read. Other `openFilePaths` are tabs only (`resolveSessionFileNode`). No active path means an empty editor — do not activate `openFileIds[0]`. A path not already in the tree is a `tabOnly` placeholder: hidden from the file tree, omitted from session `rootPaths`, still stored in `openFilePaths`. `replaceFolderChildren` adopts a root `tabOnly` node when the same path appears in a directory listing and keeps its id. An explicit `openFileFromPath` of that node clears `tabOnly`.

An unloaded node (`content` undefined, or `""` with `sourceModified == null`, and not dirty/new) calls `getPathStatus` before read. Missing sets `missingTabPrompt`; `missing-tab-dialog.tsx` asks `文档不存在，是否删除标签？`. Yes calls `closeOpenFile`, and `removeNode` only when `tabOnly`. No sets `missingPromptDismissed` and must not ask or stat again this session. Other errors toast and keep the tab. Already-loaded text still refreshes with `read_file_snapshot` on switch and does not use that dialog. An already-loaded PDF returns early — its node `content` is the `convertFileSrc` URL, so do not re-close the sidebar. `checkActiveFileForExternalChanges` skips unloaded and dismissed files. `watch_file_changes` may fail for a missing active path; that error is not fatal.

Persist paths as optional `openFilePaths` on session `version: 1`. A missing field is a legacy session: do not bump the version, and do not wipe tabs before the active file is restored. Files with no `filePath` cannot be cached. The visible-window index is not persisted.

## Backend

New `invoke` names must be registered in `generate_handler!` in `lib.rs`. Plugins: `opener`, `dialog`, `cli`.

Document saves use `write_file_atomic` with `expected_modified`. A mismatch returns `conflict: 文件已在外部修改`. Do not switch saves to `write_file`. PDF paths are rejected for text writes.

Events: `radishmd://file-changed`, `radishmd://file-opened`, `radishmd://close-requested` (close is intercepted until `confirm_close`), `radishmd://update-download-progress`. Update checks target GitHub `Ashisheng2005/RadishMD`.

`isTauriRuntime()` checks `window.__TAURI_INTERNALS__`. Gate file, watcher, session, and settings commands on it. File-tree nodes are deduped by normalized `filePath`; never-saved files are `isNew`, edited files are `isDirty`.
