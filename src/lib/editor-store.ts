import { create } from "zustand"
import { invoke, convertFileSrc } from "@tauri-apps/api/core"
import { save } from "@tauri-apps/plugin-dialog"
import { toast } from "sonner"
import { normalizeContentMargin, readSettingsCache, type AppTabSize, type AppTheme } from "./app-settings"
import { invalidateDirectoryCache } from "./directory-cache"
import { getFileKind, type FileKind } from "./file-kind"

export interface FileNode {
  id: string
  name: string
  type: "file" | "folder"
  children?: FileNode[]
  content?: string
  isExpanded?: boolean
  isLoaded?: boolean
  isLoading?: boolean
  filePath?: string
  sourceModified?: number | null
  isDirty?: boolean
  hasExternalChanges?: boolean
  isNew?: boolean
  kind?: FileKind
  canEdit?: boolean
  canSaveText?: boolean
  editVersion?: number
  savedVersion?: number
  tabOnly?: boolean
  missingPromptDismissed?: boolean
}

export type EditorContentType = "markdown" | "pdf" | "epub"

interface FileSnapshot {
  content: string
  modified: number | null
}

const initialSettings = readSettingsCache()

export function normalizeFilePath(filePath: string) {
  const trimmedPath = filePath.trim()

  if (!trimmedPath || !trimmedPath.startsWith("file://")) {
    return trimmedPath
  }

  try {
    const parsedUrl = new URL(trimmedPath)
    const decodedPath = decodeURIComponent(parsedUrl.pathname)

    if (parsedUrl.host && parsedUrl.host !== "localhost") {
      return `//${parsedUrl.host}${decodedPath}`
    }

    if (/^\/[A-Za-z]:\//.test(decodedPath)) {
      return decodedPath.slice(1)
    }

    return decodedPath
  } catch {
    return trimmedPath
  }
}

interface EditorState {
  files: FileNode[]
  activeFileId: string | null
  openFileIds: string[]
  content: string
  isSidebarOpen: boolean
  isOutlineOpen: boolean
  isSearchOpen: boolean
  theme: AppTheme
  editMode: "split" | "wysiwyg"
  splitViewMode: "split" | "editor" | "render"
  contentType: EditorContentType
  tabSize: AppTabSize
  pasteClipboardUrlOnLink: boolean
  contentMargin: number
  wordCount: number
  charCount: number
  creatingType: "file" | "folder" | null
  creatingParentId: string | null
  renamingNodeId: string | null
  shouldResetScroll: boolean
  setShouldResetScroll: (value: boolean) => void
  fileScrollPositions: Record<string, { editor: number; preview: number }>
  epubLocations: Record<string, string>
  saveScrollPosition: (fileId: string, editorScroll: number, previewScroll: number) => void
  saveEpubLocation: (fileId: string, location: string) => void
  getScrollPosition: (fileId: string) => { editor: number; preview: number } | null
  setActiveFile: (id: string) => Promise<void>
  setOpenFileIds: (ids: string[]) => void
  closeOpenFile: (id: string) => void
  missingTabPrompt: { id: string; name: string } | null
  confirmDeleteMissingTab: () => void
  dismissMissingTabPrompt: () => void
  setContent: (content: string) => void
  flushActiveContent: () => void
  setContentType: (type: EditorContentType) => void
  openSearch: () => void
  closeSearch: () => void
  toggleSearch: () => void
  toggleSidebar: () => void
  toggleOutline: () => void
  toggleTheme: () => void
  setTheme: (theme: AppTheme) => void
  toggleEditMode: () => void
  setEditMode: (mode: "split" | "wysiwyg") => void
  setSplitViewMode: (mode: "split" | "editor" | "render") => void
  cycleTabSize: () => void
  setTabSize: (tabSize: AppTabSize) => void
  setPasteClipboardUrlOnLink: (enabled: boolean) => void
  setContentMargin: (margin: number) => void
  toggleFolder: (id: string) => void
  updateCounts: (content: string) => void
  addFiles: (files: FileNode[]) => void
  addTreeNodes: (newNodes: FileNode[]) => void
  findNodeById: (id: string) => FileNode | null
  findNodeByPath: (filePath: string) => FileNode | null
  findFolderByPath: (folderPath: string) => FileNode | null
  setFolderLoading: (id: string, isLoading: boolean) => void
  setFolderExpanded: (id: string, expanded: boolean) => void
  replaceFolderChildren: (id: string, children: FileNode[]) => void
  activateFileById: (id: string) => void
  saveFileById: (id: string, forceOverwrite?: boolean) => Promise<boolean>
  reloadFileFromDiskById: (id: string) => Promise<void>
  checkActiveFileForExternalChanges: () => Promise<void>
  updateFileContent: (
    id: string,
    content: string,
    sourceModified?: number | null,
    isDirty?: boolean,
  ) => void
  startCreating: (type: "file" | "folder", parentId?: string | null) => void
  confirmCreate: (name: string) => Promise<void>
  cancelCreate: () => void
  startRenaming: (id: string) => void
  confirmRename: (id: string, newName: string) => Promise<void>
  cancelRename: () => void
  deleteNode: (id: string, force?: boolean) => Promise<boolean>
  removeNode: (id: string, force?: boolean) => boolean
  moveNode: (nodeId: string, targetFolderId: string) => Promise<void>
  saveFile: () => Promise<boolean>
  saveFileAs: () => Promise<boolean>
  openFileFromPath: (filePath: string, options?: { activate?: boolean }) => Promise<void>
  hasUnsavedChanges: () => boolean
  getUnsavedFiles: () => FileNode[]
  getUnsavedFilesUnderNode: (id: string) => FileNode[]
}

const initialFiles: FileNode[] = []

const saveQueues = new Map<string, Promise<void>>()

function enqueueDocumentSave(id: string, operation: () => Promise<void>) {
  const previous = saveQueues.get(id) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(operation)
  saveQueues.set(id, next)
  const cleanup = () => {
    if (saveQueues.get(id) === next) {
      saveQueues.delete(id)
    }
  }
  void next.then(cleanup, cleanup)
  return next
}
export function filePathIdentity(filePath?: string) {
  if (!filePath) return ""
  const raw = normalizeFilePath(filePath).replace(/\\/g, "/")
  if (!raw) return ""
  const isUnc = raw.startsWith("//")
  const isRoot = raw === "/" || /^[A-Za-z]:\/$/.test(raw)
  const normalized = isRoot ? raw : raw.replace(/\/{2,}/g, "/").replace(/\/$/, "")
  // Windows paths are case-insensitive; preserve case on other platforms.
  return (/^[A-Za-z]:\//.test(normalized) || isUnc)
    ? normalized.toLowerCase()
    : normalized
}

function getNodeKind(node: FileNode) {
  return node.kind ?? getFileKind(node.filePath)
}

function canSaveText(node: FileNode) {
  const kind = getNodeKind(node)
  return node.type === "file" && node.canSaveText !== false && kind !== "pdf" && kind !== "epub"
}

// Active edits keep their version outside the file tree so typing does not clone
// the tree on every keystroke. The node is synced on pause, save, or file switch.
const documentEditVersions = new Map<string, number>()

function getDocumentEditVersion(id: string, node?: FileNode | null) {
  const tracked = documentEditVersions.get(id)
  if (tracked !== undefined) return tracked
  return node ? (node.editVersion ?? 0) : 0
}

function setDocumentEditVersion(id: string, version: number) {
  documentEditVersions.set(id, version)
  return version
}

function getEditVersion(node: FileNode) {
  return getDocumentEditVersion(node.id, node)
}

function validateNodeName(name: string) {
  const trimmed = name.trim()
  if (!trimmed || trimmed === "." || trimmed === "..") {
    return "名称不能为空"
  }
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(trimmed) || /[ .]$/.test(trimmed)) {
    return "名称包含非法字符或以空格、句点结尾"
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(trimmed)) {
    return "名称不能使用 Windows 保留名称"
  }
  return null
}

function joinPath(parentPath: string, name: string) {
  return `${parentPath.replace(/[\\/]$/, "")}/${name}`
}

function appendOpenFileId(openFileIds: string[], id: string) {
  return openFileIds.includes(id) ? openFileIds : [...openFileIds, id]
}

function nextOpenFileId(openFileIds: string[], removedIds: Set<string>, activeFileId: string | null) {
  if (!activeFileId || !removedIds.has(activeFileId)) {
    return null
  }

  const index = openFileIds.indexOf(activeFileId)
  const right = openFileIds.slice(Math.max(index, 0) + 1).find((id) => !removedIds.has(id))
  if (right) {
    return right
  }

  return [...openFileIds.slice(0, Math.max(index, 0))].reverse().find((id) => !removedIds.has(id)) ?? null
}

function collectFiles(node: FileNode, result: FileNode[] = []) {
  if (node.type === "file") {
    result.push(node)
    return result
  }

  for (const child of node.children ?? []) {
    collectFiles(child, result)
  }

  return result
}

function hasUnsavedDescendant(node: FileNode): boolean {
  return node.type === "file"
    ? Boolean(node.isDirty || node.isNew)
    : Boolean(node.children?.some(hasUnsavedDescendant))
}

function debugEditorLog(label: string, details?: Record<string, unknown>) {
  if (!import.meta.env.DEV) {
    return
  }

  if (details) {
    console.log(`[RadishMD][store] ${label}`, details)
    return
  }

  console.log(`[RadishMD][store] ${label}`)
}

let lastExternalChangeWarningKey: string | null = null
const externalChangeSuppressionByPath = new Map<string, number>()
const EXTERNAL_CHANGE_SUPPRESSION_WINDOW_MS = 1500

function suppressExternalChangeChecks(filePath: string) {
  externalChangeSuppressionByPath.set(
    normalizeFilePath(filePath),
    Date.now() + EXTERNAL_CHANGE_SUPPRESSION_WINDOW_MS,
  )
}

function isExternalChangeSuppressed(filePath: string) {
  const normalizedFilePath = normalizeFilePath(filePath)
  const suppressedUntil = externalChangeSuppressionByPath.get(normalizedFilePath)

  if (!suppressedUntil) {
    return false
  }

  if (suppressedUntil < Date.now()) {
    externalChangeSuppressionByPath.delete(normalizedFilePath)
    return false
  }

  return true
}

function warnExternalChangeOnce(file: FileNode, modified: number | null) {
  const warningKey = `${file.id}:${modified ?? "unknown"}`

  if (lastExternalChangeWarningKey === warningKey) {
    return
  }

  lastExternalChangeWarningKey = warningKey
  toast.warning(`文件已在外部修改: ${file.name}`, {
    style: { backgroundColor: "#f59e0b", color: "#111827" },
  })
}

function summarizeFiles(files: FileNode[]) {
  return files.map((file) => ({
    id: file.id,
    name: file.name,
    type: file.type,
    filePath: file.filePath,
    isDirty: file.isDirty ?? false,
    hasExternalChanges: file.hasExternalChanges ?? false,
    children: file.children?.length ?? 0,
  }))
}

export async function readFileSnapshot(filePath: string): Promise<FileSnapshot> {
  const snapshot = await invoke<FileSnapshot>("read_file_snapshot", { path: normalizeFilePath(filePath) })
  return snapshot
}

export type PathStatus = "dir" | "file" | "missing"

export async function getPathStatus(filePath: string): Promise<PathStatus> {
  return invoke<PathStatus>("path_status", { path: normalizeFilePath(filePath) })
}

export function fileNeedsDiskLoad(file: FileNode) {
  return !file.isDirty && !file.isNew && (
    file.content === undefined ||
    (file.content === "" && file.sourceModified == null)
  )
}

function isMissingPathError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /os error 2\b|os error 3\b|not found|no such file|找不到/i.test(message)
}

function adoptTabOnlyRoots(files: FileNode[], incoming: FileNode[]) {
  const tabOnlyByPath = new Map<string, FileNode>()
  for (const node of files) {
    if (node.type === "file" && node.tabOnly && node.filePath) {
      tabOnlyByPath.set(filePathIdentity(node.filePath), node)
    }
  }
  if (tabOnlyByPath.size === 0) {
    return { files, children: incoming }
  }

  const adoptedIds = new Set<string>()
  const children = incoming.map((child) => {
    if (child.type !== "file" || !child.filePath) {
      return child
    }
    const existing = tabOnlyByPath.get(filePathIdentity(child.filePath))
    if (!existing) {
      return child
    }
    adoptedIds.add(existing.id)
    const keepLoadedContent = Boolean(existing.content)
    return {
      ...child,
      id: existing.id,
      content: keepLoadedContent ? existing.content : child.content,
      sourceModified: keepLoadedContent ? existing.sourceModified : child.sourceModified,
      isDirty: existing.isDirty,
      hasExternalChanges: existing.hasExternalChanges,
      isNew: existing.isNew,
      kind: existing.kind ?? child.kind,
      canEdit: existing.canEdit ?? child.canEdit,
      canSaveText: existing.canSaveText ?? child.canSaveText,
      editVersion: existing.editVersion ?? child.editVersion,
      savedVersion: existing.savedVersion ?? child.savedVersion,
    }
  })

  if (adoptedIds.size === 0) {
    return { files, children: incoming }
  }

  return {
    files: files.filter((node) => !adoptedIds.has(node.id)),
    children,
  }
}

function updateFileInNodes(
  nodes: FileNode[],
  id: string,
  updater: (node: FileNode) => FileNode,
): FileNode[] {
  return nodes.map((node) => {
    if (node.id === id) {
      return updater(node)
    }

    if (node.children) {
      return { ...node, children: updateFileInNodes(node.children, id, updater) }
    }

    return node
  })
}

function mergeTreeNodes(existing: FileNode[], incoming: FileNode[]): FileNode[] {
  const result: FileNode[] = [...existing]

  for (const incomingNode of incoming) {
    if (incomingNode.type === "folder") {
      const existingFolder = findFolderByPath(result, incomingNode.filePath)
      if (existingFolder) {
        existingFolder.children = mergeTreeNodes(
          existingFolder.children || [],
          incomingNode.children || [],
        )
        existingFolder.isExpanded = true
      } else {
        result.push(incomingNode)
      }
    } else {
      if (!findFileByPath(result, incomingNode.filePath)) {
        result.push(incomingNode)
      }
    }
  }

  return result
}

function findFolderByPath(nodes: FileNode[], filePath?: string): FileNode | null {
  if (!filePath) return null
  const identity = filePathIdentity(filePath)
  for (const node of nodes) {
    if (node.type === "folder" && filePathIdentity(node.filePath) === identity) return node
    if (node.children) {
      const found = findFolderByPath(node.children, filePath)
      if (found) return found
    }
  }
  return null
}

function findFileByPath(nodes: FileNode[], filePath?: string): FileNode | null {
  if (!filePath) return null
  const identity = filePathIdentity(filePath)
  for (const node of nodes) {
    if (node.type === "file" && filePathIdentity(node.filePath) === identity) return node
    if (node.children) {
      const found = findFileByPath(node.children, filePath)
      if (found) return found
    }
  }
  return null
}

function mergeRefreshedChildren(existing: FileNode[] = [], incoming: FileNode[]): FileNode[] {
  const existingByPath = new Map<string, FileNode>()
  const preservedUnsaved: FileNode[] = []

  for (const node of existing) {
    if (node.filePath) {
      existingByPath.set(filePathIdentity(node.filePath), node)
    }
  }

  const merged = incoming.map((incomingNode) => {
    const existingNode = incomingNode.filePath ? existingByPath.get(filePathIdentity(incomingNode.filePath)) : null

    if (!existingNode) {
      return incomingNode
    }

    if (incomingNode.type === "folder" && existingNode.type === "folder") {
      return {
        ...incomingNode,
        id: existingNode.id,
        children: existingNode.children ?? incomingNode.children,
        isExpanded: existingNode.isExpanded ?? incomingNode.isExpanded,
        isLoaded: existingNode.isLoaded ?? incomingNode.isLoaded,
        isLoading: false,
      }
    }

    if (incomingNode.type === "file" && existingNode.type === "file") {
      const shouldPreserveLoadedContent =
        existingNode.isDirty ||
        existingNode.isNew ||
        (existingNode.content !== undefined && existingNode.sourceModified != null)

      return {
        ...incomingNode,
        id: existingNode.id,
        content: shouldPreserveLoadedContent ? existingNode.content : incomingNode.content,
        sourceModified: shouldPreserveLoadedContent ? existingNode.sourceModified : incomingNode.sourceModified,
        isDirty: existingNode.isDirty ?? incomingNode.isDirty,
        hasExternalChanges: existingNode.hasExternalChanges ?? incomingNode.hasExternalChanges,
        isNew: existingNode.isNew ?? incomingNode.isNew,
        kind: existingNode.kind ?? incomingNode.kind,
        canEdit: existingNode.canEdit ?? incomingNode.canEdit,
        canSaveText: existingNode.canSaveText ?? incomingNode.canSaveText,
        editVersion: existingNode.editVersion ?? incomingNode.editVersion,
        savedVersion: existingNode.savedVersion ?? incomingNode.savedVersion,
      }
    }

    return incomingNode
  })

  const incomingPaths = new Set(incoming.map((node) => filePathIdentity(node.filePath)).filter(Boolean))
  for (const node of existing) {
    if (node.filePath && !incomingPaths.has(filePathIdentity(node.filePath)) && hasUnsavedDescendant(node)) {
      preservedUnsaved.push(node)
    }
  }

  return [...merged, ...preservedUnsaved]
}

export const useEditorStore = create<EditorState>((set, get) => {
  let countsTimer: ReturnType<typeof setTimeout> | null = null
  let contentFlushTimer: ReturnType<typeof setTimeout> | null = null

  const scheduleCountsUpdate = () => {
    if (countsTimer !== null) {
      clearTimeout(countsTimer)
    }
    countsTimer = setTimeout(() => {
      countsTimer = null
      get().updateCounts(get().content)
    }, 300)
  }

  const flushActiveContent = () => {
    if (contentFlushTimer !== null) {
      clearTimeout(contentFlushTimer)
      contentFlushTimer = null
    }
    const state = get()
    const id = state.activeFileId
    if (!id) return
    const file = state.findNodeById(id)
    if (!file || file.type !== "file") return
    const version = getDocumentEditVersion(id, file)
    if (file.content === state.content && (file.editVersion ?? 0) === version) return
    set((current) => ({
      files: updateFileInNodes(current.files, id, (node) => ({
        ...node,
        content: current.content,
        editVersion: version,
      })),
    }))
  }

  const scheduleContentFlush = () => {
    if (contentFlushTimer !== null) {
      clearTimeout(contentFlushTimer)
    }
    contentFlushTimer = setTimeout(() => {
      contentFlushTimer = null
      flushActiveContent()
    }, 350)
  }

  const currentDocumentContent = (node: FileNode) => {
    const state = get()
    return state.activeFileId === node.id ? state.content : (node.content ?? "")
  }

  return {
  files: initialFiles,
  activeFileId: null,
  openFileIds: [],
  missingTabPrompt: null,
  content: "",
  isSidebarOpen: true,
  isOutlineOpen: true,
  isSearchOpen: false,
  theme: initialSettings.theme,
  editMode: "split",
  splitViewMode: "split",
  contentType: "markdown",
  tabSize: initialSettings.tabSize,
  pasteClipboardUrlOnLink: initialSettings.pasteClipboardUrlOnLink,
  contentMargin: initialSettings.contentMargin,
  wordCount: 0,
  charCount: 0,
  creatingType: null,
  creatingParentId: null,
  renamingNodeId: null,
  shouldResetScroll: false,
  fileScrollPositions: {},
  epubLocations: {},

  setShouldResetScroll: (value: boolean) => {
    set({ shouldResetScroll: value })
  },

  saveScrollPosition: (fileId: string, editorScroll: number, previewScroll: number) => {
    set((state) => ({
      fileScrollPositions: {
        ...state.fileScrollPositions,
        [fileId]: { editor: editorScroll, preview: previewScroll },
      },
    }))
  },

  saveEpubLocation: (fileId: string, location: string) => {
    if (get().epubLocations[fileId] === location) {
      return
    }
    set((state) => ({
      epubLocations: {
        ...state.epubLocations,
        [fileId]: location,
      },
    }))
  },

  getScrollPosition: (fileId: string) => {
    return get().fileScrollPositions[fileId] ?? null
  },

  setActiveFile: async (id: string) => {
    flushActiveContent()
    const file = get().findNodeById(id)
    if (file) {
      debugEditorLog("setActiveFile:start", {
        id,
        fileName: file.name,
        filePath: file.filePath,
        files: summarizeFiles(get().files),
      })
      const fileKind = getNodeKind(file)
      const readerType: "pdf" | "epub" | null = fileKind === "pdf" ? "pdf" : fileKind === "epub" ? "epub" : null
      const isReader = readerType !== null
      const needsDiskLoad = fileNeedsDiskLoad(file)
      const showLoadedReader = isReader && !needsDiskLoad && Boolean(file.content)
      // Switch identity and buffer together; disk I/O must not expose the old
      // document as an editable buffer belonging to the newly selected file.
      const initialContent = file.content || ""
      set({
        activeFileId: id,
        openFileIds: appendOpenFileId(get().openFileIds, id),
        content: initialContent,
        contentType: showLoadedReader && readerType ? readerType : "markdown",
        splitViewMode: showLoadedReader && readerType === "pdf" ? "render" : get().splitViewMode,
      })
      get().updateCounts(isReader ? "" : initialContent)

      if (file.filePath && needsDiskLoad) {
        if (file.missingPromptDismissed) {
          return
        }

        try {
          const status = await getPathStatus(file.filePath)
          if (get().activeFileId !== id) {
            return
          }
          if (status === "missing") {
            set({
              missingTabPrompt: { id, name: file.name },
              content: "",
              contentType: "markdown",
            })
            get().updateCounts("")
            return
          }
        } catch (error) {
          if (get().activeFileId !== id) {
            return
          }
          debugEditorLog("setActiveFile:status-error", {
            id,
            filePath: file.filePath,
            error: error instanceof Error ? error.message : String(error),
          })
          toast.error(`打开失败: ${file.name}`, {
            style: { backgroundColor: "#ef4444", color: "#fff" },
          })
          return
        }
      }

      if (file.filePath) {
        try {
          if (readerType) {
            if (!needsDiskLoad && file.content) {
              return
            }
            const url = convertFileSrc(file.filePath)
            set((state) => ({
              files: updateFileInNodes(state.files, id, (node) => ({
                ...node,
                content: url,
              })),
              content: url,
              contentType: readerType,
              splitViewMode: readerType === "pdf" ? "render" : state.splitViewMode,
              isSidebarOpen: false,
              isOutlineOpen: false,
            }))
            get().updateCounts("")
            return
          }

          const snapshot = await readFileSnapshot(file.filePath)
          if (get().activeFileId !== id) {
            return
          }
          const currentFile = get().findNodeById(id)
          if (!currentFile) return
          // Saving/reloading/renaming while this read is pending makes its
          // snapshot stale, even when the latest buffer is no longer dirty.
          if (currentFile.filePath !== file.filePath || currentFile.sourceModified !== file.sourceModified ||
            (!currentFile.isDirty && getEditVersion(currentFile) !== getEditVersion(file))) return

          const shouldLoadContent =
            currentFile.content === undefined ||
            (currentFile.content === "" && currentFile.sourceModified == null && !currentFile.isDirty && !currentFile.isNew)
          const modifiedChanged = shouldLoadContent || snapshot.modified !== currentFile.sourceModified

          if (modifiedChanged) {
            if (currentFile.isDirty) {
              debugEditorLog("setActiveFile:external-change-kept-local", {
                id,
                filePath: file.filePath,
                sourceModified: file.sourceModified,
                snapshotModified: snapshot.modified,
              })

              warnExternalChangeOnce(currentFile, snapshot.modified)

              set((state) => ({
                files: updateFileInNodes(state.files, id, (node) => ({
                  ...node,
                  hasExternalChanges: true,
                })),
              }))

              const currentContent = currentDocumentContent(currentFile)
              set({ content: currentContent, contentType: "markdown" })
              get().updateCounts(currentContent)
              return
            }

            debugEditorLog("setActiveFile:content-refreshed-from-disk", {
              id,
              filePath: file.filePath,
              sourceModified: file.sourceModified,
              snapshotModified: snapshot.modified,
            })
            get().updateFileContent(id, snapshot.content, snapshot.modified, false)
            set((state) => ({
              files: updateFileInNodes(state.files, id, (node) => ({
                ...node,
                hasExternalChanges: false,
              })),
            }))
            set({ content: snapshot.content, contentType: "markdown" })
            get().updateCounts(snapshot.content)
            return
          }

          set((state) => ({
            files: updateFileInNodes(state.files, id, (node) => ({
              ...node,
              hasExternalChanges: false,
            })),
          }))
        } catch (error) {
          if (get().activeFileId !== id) {
            return
          }
          if (needsDiskLoad && isMissingPathError(error)) {
            set({
              missingTabPrompt: { id, name: file.name },
              content: "",
              contentType: "markdown",
            })
            get().updateCounts("")
            return
          }
          if (needsDiskLoad) {
            toast.error(`打开失败: ${file.name}`, {
              style: { backgroundColor: "#ef4444", color: "#fff" },
            })
            return
          }
          // Fall back to the in-memory version if a refresh cannot be read.
        }
      }

      // A rejected read or an unchanged disk snapshot may still race with edits
      // or another file switch. Use the latest buffer only for this active file.
      if (get().activeFileId !== id) return
      const currentFile = get().findNodeById(id)
      if (!currentFile) return
      const currentContent = currentDocumentContent(currentFile)
      debugEditorLog("setActiveFile:use-in-memory-content", {
        id,
        fileName: file.name,
        contentLength: currentContent.length,
      })
      const loadedPdf = readerType === "pdf" && currentContent.length > 0
      const loadedEpub = readerType === "epub" && currentContent.length > 0
      set({
        content: currentContent,
        contentType: loadedPdf ? "pdf" : loadedEpub ? "epub" : "markdown",
        splitViewMode: loadedPdf ? "render" : get().splitViewMode,
      })
      get().updateCounts(isReader ? "" : currentContent)
    }
  },

  setOpenFileIds: (ids: string[]) => {
    set({ openFileIds: ids })
  },

  closeOpenFile: (id: string) => {
    const { openFileIds, activeFileId } = get()
    if (!openFileIds.includes(id)) {
      return
    }
    if (activeFileId === id) {
      flushActiveContent()
    }

    const removedIds = new Set([id])
    const nextOpenFileIds = openFileIds.filter((openId) => openId !== id)
    if (activeFileId !== id) {
      set({ openFileIds: nextOpenFileIds })
      return
    }

    const neighborId = nextOpenFileId(openFileIds, removedIds, activeFileId)
    if (!neighborId) {
      set({ openFileIds: nextOpenFileIds, activeFileId: null, content: "" })
      get().updateCounts("")
      return
    }

    set({ openFileIds: nextOpenFileIds })
    void get().setActiveFile(neighborId)
  },

  confirmDeleteMissingTab: () => {
    const prompt = get().missingTabPrompt
    if (!prompt) {
      return
    }

    const node = get().findNodeById(prompt.id)
    set({ missingTabPrompt: null })
    if (node?.tabOnly) {
      get().removeNode(prompt.id, true)
      return
    }
    get().closeOpenFile(prompt.id)
  },

  dismissMissingTabPrompt: () => {
    const prompt = get().missingTabPrompt
    if (!prompt) {
      return
    }

    set({ missingTabPrompt: null })
    set((state) => ({
      files: updateFileInNodes(state.files, prompt.id, (node) => ({
        ...node,
        missingPromptDismissed: true,
      })),
      content: state.activeFileId === prompt.id ? "" : state.content,
      contentType: state.activeFileId === prompt.id ? "markdown" : state.contentType,
    }))
    if (get().activeFileId === prompt.id) {
      get().updateCounts("")
    }
  },

  setContent: (content: string) => {
    const state = get()
    const { activeFileId } = state
    if (!activeFileId) {
      set({ content })
      scheduleCountsUpdate()
      return
    }

    const file = state.findNodeById(activeFileId)
    if (!file || file.type !== "file") {
      set({ content })
      scheduleCountsUpdate()
      return
    }

    const nextVersion = setDocumentEditVersion(
      activeFileId,
      getDocumentEditVersion(activeFileId, file) + 1,
    )

    if (!file.isDirty) {
      set((current) => ({
        content,
        files: updateFileInNodes(current.files, activeFileId, (node) => ({
          ...node,
          isDirty: true,
          editVersion: nextVersion,
        })),
      }))
    } else {
      set({ content })
    }

    scheduleCountsUpdate()
    scheduleContentFlush()
  },

  flushActiveContent: () => {
    flushActiveContent()
  },

  setContentType: (type: EditorContentType) => set({ contentType: type }),

  openSearch: () => set({ isSearchOpen: true }),
  closeSearch: () => set({ isSearchOpen: false }),
  toggleSearch: () => set((state) => ({ isSearchOpen: !state.isSearchOpen })),

  toggleSidebar: () => set((state) => ({ isSidebarOpen: !state.isSidebarOpen })),
  toggleOutline: () => set((state) => ({ isOutlineOpen: !state.isOutlineOpen })),
  toggleTheme: () =>
    set((state) => ({
      theme:
        state.theme === "system"
          ? "light"
          : state.theme === "light"
            ? "dark"
            : "system",
    })),
  setTheme: (theme: AppTheme) => set({ theme }),
  toggleEditMode: () =>
    set((state) => ({ editMode: state.editMode === "split" ? "wysiwyg" : "split" })),

  setEditMode: (mode: "split" | "wysiwyg") => set({ editMode: mode }),

  setSplitViewMode: (mode: "split" | "editor" | "render") => set({ splitViewMode: mode }),

  cycleTabSize: () =>
    set((state) => ({
      tabSize: state.tabSize === 4 ? 6 : state.tabSize === 6 ? 8 : 4,
    })),
  setTabSize: (tabSize: AppTabSize) => set({ tabSize }),
  setPasteClipboardUrlOnLink: (enabled: boolean) => set({ pasteClipboardUrlOnLink: enabled }),
  setContentMargin: (margin: number) => set({ contentMargin: normalizeContentMargin(margin) }),

  toggleFolder: (id: string) => {
    const toggleInNodes = (nodes: FileNode[]): FileNode[] => {
      return nodes.map((node) => {
        if (node.id === id && node.type === "folder") {
          return { ...node, isExpanded: !node.isExpanded }
        }

        if (node.children) {
          return { ...node, children: toggleInNodes(node.children) }
        }

        return node
      })
    }

    set((state) => ({ files: toggleInNodes(state.files) }))
  },

  setFolderExpanded: (id: string, expanded: boolean) => {
    const updateExpanded = (nodes: FileNode[]): FileNode[] => nodes.map((node) => {
      if (node.id === id && node.type === "folder") {
        return { ...node, isExpanded: expanded }
      }
      return node.children ? { ...node, children: updateExpanded(node.children) } : node
    })

    set((state) => ({ files: updateExpanded(state.files) }))
  },

  updateCounts: (content: string) => {
    const charCount = content.length
    const trimmed = content.trim()
    const wordCount = trimmed
      ? trimmed.split(/\s+/).filter((w) => w.length > 0).length
      : 0
    const current = get()
    if (current.charCount === charCount && current.wordCount === wordCount) return
    set({ wordCount, charCount })
  },

  addFiles: (files: FileNode[]) => {
    const addFilesToRoot = (nodes: FileNode[], newFiles: FileNode[]): FileNode[] => {
      return [...nodes, ...newFiles]
    }
    set((state) => ({ files: addFilesToRoot(state.files, files) }))
  },

  addTreeNodes: (newNodes: FileNode[]) => {
    set((state) => ({
      files: mergeTreeNodes(state.files, newNodes),
    }))
  },

  findNodeById: (id: string) => {
    const findInNodes = (nodes: FileNode[]): FileNode | null => {
      for (const node of nodes) {
        if (node.id === id) return node
        if (node.children) {
          const found = findInNodes(node.children)
          if (found) return found
        }
      }
      return null
    }
    return findInNodes(get().files)
  },

  findNodeByPath: (filePath: string) => {
    if (!normalizeFilePath(filePath)) return null
    const normalizedFilePath = filePathIdentity(filePath)

    const findInNodes = (nodes: FileNode[]): FileNode | null => {
      for (const node of nodes) {
        if (node.type === "file" && filePathIdentity(node.filePath) === normalizedFilePath) return node
        if (node.children) {
          const found = findInNodes(node.children)
          if (found) return found
        }
      }
      return null
    }
    return findInNodes(get().files)
  },

  findFolderByPath: (folderPath: string) => {
    return findFolderByPath(get().files, folderPath)
  },

  setFolderLoading: (id: string, isLoading: boolean) => {
    set((state) => ({
      files: updateFileInNodes(state.files, id, (node) => {
        if (node.type !== "folder") {
          return node
        }

        return { ...node, isLoading }
      }),
    }))
  },

  replaceFolderChildren: (id: string, children: FileNode[]) => {
    const adopted = adoptTabOnlyRoots(get().files, children)
    set({
      files: updateFileInNodes(adopted.files, id, (node) => {
        if (node.type !== "folder") {
          return node
        }

        return {
          ...node,
          children: mergeRefreshedChildren(node.children, adopted.children),
          isLoaded: true,
          isLoading: false,
        }
      }),
    })
  },

  activateFileById: (id: string) => {
    void get().setActiveFile(id)
  },

  reloadFileFromDiskById: async (id: string) => {
    const file = get().findNodeById(id)
    if (!file || file.type !== "file" || !file.filePath) {
      return
    }
    if (getNodeKind(file) === "epub") {
      return
    }

    try {
      debugEditorLog("reloadFileFromDiskById:start", {
        id,
        filePath: file.filePath,
        fileName: file.name,
      })

      const snapshot = await readFileSnapshot(file.filePath)
      set((state) => ({
        files: updateFileInNodes(state.files, id, (node) => {
          const currentVersion = getDocumentEditVersion(id, node)
          const nextVersion = snapshot.content === node.content ? currentVersion : currentVersion + 1
          setDocumentEditVersion(id, nextVersion)
          return {
            ...node,
            content: snapshot.content,
            sourceModified: snapshot.modified,
            isDirty: false,
            hasExternalChanges: false,
            editVersion: nextVersion,
          }
        }),
      }))

      if (get().activeFileId === id) {
        set({ content: snapshot.content })
        get().updateCounts(snapshot.content)
      }

      lastExternalChangeWarningKey = null

      toast.success(`已重新载入: ${file.name}`, {
        style: { backgroundColor: "#22c55e", color: "#fff" },
      })
    } catch (error) {
      debugEditorLog("reloadFileFromDiskById:error", {
        id,
        filePath: file.filePath,
        error: error instanceof Error ? error.message : String(error),
      })
      toast.error(`重新载入失败: ${file.name}`, {
        style: { backgroundColor: "#ef4444", color: "#fff" },
      })
    }
  },

  checkActiveFileForExternalChanges: async () => {
    const { activeFileId } = get()
    if (!activeFileId) return

    const file = get().findNodeById(activeFileId)
    if (!file || file.type !== "file" || !file.filePath) return
    if (getNodeKind(file) === "epub") return
    if (file.missingPromptDismissed || fileNeedsDiskLoad(file)) return

    if (isExternalChangeSuppressed(file.filePath)) {
      debugEditorLog("checkActiveFileForExternalChanges:suppressed", {
        id: activeFileId,
        filePath: file.filePath,
      })
      return
    }

    try {
      const snapshot = await readFileSnapshot(file.filePath)
      if (get().activeFileId !== activeFileId) {
        return
      }

      const modifiedChanged = snapshot.modified !== file.sourceModified
      if (!modifiedChanged) {
        if (file.hasExternalChanges) {
          set((state) => ({
            files: updateFileInNodes(state.files, activeFileId, (node) => ({
              ...node,
              hasExternalChanges: false,
            })),
          }))
        }
        return
      }

      if (file.isDirty) {
        warnExternalChangeOnce(file, snapshot.modified)

        set((state) => ({
          files: updateFileInNodes(state.files, activeFileId, (node) => ({
            ...node,
            hasExternalChanges: true,
          })),
        }))
        return
      }

      debugEditorLog("checkActiveFileForExternalChanges:auto-refresh", {
        id: activeFileId,
        filePath: file.filePath,
        sourceModified: file.sourceModified,
        snapshotModified: snapshot.modified,
      })

      get().updateFileContent(activeFileId, snapshot.content, snapshot.modified, false)
      set((state) => ({
        files: updateFileInNodes(state.files, activeFileId, (node) => ({
          ...node,
          hasExternalChanges: false,
        })),
      }))
      set({ content: snapshot.content })
      get().updateCounts(snapshot.content)
    } catch (error) {
      debugEditorLog("checkActiveFileForExternalChanges:error", {
        id: activeFileId,
        filePath: file.filePath,
        error: error instanceof Error ? error.message : String(error),
      })
      set((state) => ({
        files: updateFileInNodes(state.files, activeFileId, (node) => ({
          ...node,
          hasExternalChanges: true,
        })),
      }))
      toast.warning(`文件无法读取，已保留本地内容: ${file.name}`)
    }
  },

  updateFileContent: (id: string, content: string, sourceModified?: number | null, isDirty?: boolean) => {
    debugEditorLog("updateFileContent", {
      id,
      contentLength: content.length,
      sourceModified,
      isDirty,
    })
    set((state) => ({
      files: updateFileInNodes(state.files, id, (node) => {
        const currentVersion = getDocumentEditVersion(id, node)
        const nextVersion = content === node.content ? currentVersion : currentVersion + 1
        setDocumentEditVersion(id, nextVersion)
        return {
          ...node,
          content,
          ...(sourceModified !== undefined ? { sourceModified } : {}),
          ...(isDirty !== undefined ? { isDirty } : {}),
          editVersion: nextVersion,
        }
      }),
    }))
  },

  startCreating: (type: "file" | "folder", parentId?: string | null) => {
    // Auto-expand the parent folder if it's collapsed
    if (parentId) {
      const parent = get().findNodeById(parentId)
      if (parent && parent.type === "folder" && !parent.isExpanded) {
        const expandNode = (nodes: FileNode[]): FileNode[] => {
          return nodes.map((node) => {
            if (node.id === parentId) {
              return { ...node, isExpanded: true }
            }
            if (node.children) {
              return { ...node, children: expandNode(node.children) }
            }
            return node
          })
        }
        set((state) => ({ files: expandNode(state.files) }))
      }
    }
    set({ creatingType: type, creatingParentId: parentId ?? null })
  },

  confirmCreate: async (name: string) => {
    const { creatingType, creatingParentId } = get()
    if (!creatingType || !name.trim()) {
      set({ creatingType: null, creatingParentId: null })
      return
    }

    const parentNode = creatingParentId ? get().findNodeById(creatingParentId) : null
    const parentPath = parentNode?.filePath || null
    const trimmedName = name.trim()
    const validationError = validateNodeName(trimmedName)

    if (validationError) {
      toast.error(`创建失败: ${validationError}`)
      return
    }

    const newPath = parentPath ? joinPath(parentPath, trimmedName) : undefined
    if (newPath && get().findNodeByPath(newPath)) {
      toast.error(`创建失败: 已存在同名文件: ${trimmedName}`)
      return
    }

    if (newPath && parentNode?.type === "folder") {
      try {
        if (creatingType === "folder") {
          await invoke("create_directory", { path: newPath })
        } else {
          await invoke("create_file", { path: newPath, content: "" })
        }
      } catch (error) {
        toast.error(`创建失败: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      invalidateDirectoryCache(parentPath ?? newPath)
    }

    const newNode: FileNode = {
      id: `${creatingType}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      name: trimmedName,
      type: creatingType,
      ...(creatingType === "folder"
        ? {
            isExpanded: false,
            children: [],
            filePath: newPath,
          }
        : {
            content: "",
            hasExternalChanges: false,
            isNew: !newPath,
            filePath: newPath,
            kind: getFileKind(newPath),
            canEdit: true,
            canSaveText: true,
            editVersion: 0,
            savedVersion: newPath ? 0 : -1,
          }),
    }

    if (creatingType === "file") {
      flushActiveContent()
    }

    if (creatingParentId) {
      // Insert into the target folder
      const insertIntoFolder = (nodes: FileNode[]): FileNode[] => {
        return nodes.map((node) => {
          if (node.id === creatingParentId && node.type === "folder") {
            return {
              ...node,
              children: [...(node.children || []), newNode],
              isExpanded: true,
            }
          }
          if (node.children) {
            return { ...node, children: insertIntoFolder(node.children) }
          }
          return node
        })
      }
      set((state) => ({
        files: insertIntoFolder(state.files),
        creatingType: null,
        creatingParentId: null,
        ...(creatingType === "file" && {
          activeFileId: newNode.id,
          content: "",
          openFileIds: appendOpenFileId(state.openFileIds, newNode.id),
        }),
      }))
    } else {
      // Insert at root
      set((state) => ({
        files: [...state.files, newNode],
        creatingType: null,
        creatingParentId: null,
        ...(creatingType === "file" && {
          activeFileId: newNode.id,
          content: "",
          openFileIds: appendOpenFileId(state.openFileIds, newNode.id),
        }),
      }))
    }

    // Update word/char counts for new file
    if (creatingType === "file") {
      get().updateCounts("")
    }
  },

  cancelCreate: () => {
    set({ creatingType: null, creatingParentId: null })
  },

  startRenaming: (id: string) => {
    set({ renamingNodeId: id })
  },

  confirmRename: async (id: string, newName: string) => {
    const node = get().findNodeById(id)
    if (!node || !newName.trim()) {
      set({ renamingNodeId: null })
      return
    }

    const trimmedName = newName.trim()
    const validationError = validateNodeName(trimmedName)
    if (validationError) {
      toast.error(`重命名失败: ${validationError}`)
      return
    }
    if (trimmedName === node.name) {
      set({ renamingNodeId: null })
      return
    }

    // If node has a real file path, rename on disk
    if (node.filePath) {
      const segments = node.filePath.split(/[\\/]/)
      segments[segments.length - 1] = trimmedName
      const newPath = segments.join("/")
      const existingTarget = get().findNodeByPath(newPath)
      if (existingTarget && existingTarget.id !== id) {
        toast.error(`重命名失败: 已存在同名文件: ${trimmedName}`)
        set({ renamingNodeId: null })
        return
      }

      try {
        await invoke("rename_file", { oldPath: node.filePath, newPath })
        invalidateDirectoryCache(node.filePath)
        invalidateDirectoryCache(newPath)

        // Update this node and all children paths recursively
        const updatePaths = (n: FileNode, oldBase: string, newBase: string): FileNode => {
          const updated = { ...n }
          if (updated.filePath) {
            const normalizedOld = normalizeFilePath(oldBase).replace(/\\/g, "/").replace(/\/$/, "")
            const normalizedNew = normalizeFilePath(newBase).replace(/\\/g, "/").replace(/\/$/, "")
            const currentPath = normalizeFilePath(updated.filePath).replace(/\\/g, "/")
            updated.filePath = filePathIdentity(updated.filePath) === filePathIdentity(oldBase)
              ? normalizedNew
              : currentPath.startsWith(`${normalizedOld}/`)
                ? `${normalizedNew}${updated.filePath.slice(normalizedOld.length)}`
                : updated.filePath
          }
          if (updated.children) {
            updated.children = updated.children.map((child) =>
              updatePaths(child, oldBase, newBase),
            )
          }
          return updated
        }

        set((state) => ({
          files: updateFileInNodes(state.files, id, (n) =>
            updatePaths({ ...n, name: trimmedName }, node.filePath!, newPath),
          ),
          renamingNodeId: null,
        }))

        toast.success(`已重命名: ${trimmedName}`, {
          style: { backgroundColor: "#22c55e", color: "#fff" },
        })
      } catch (e) {
        toast.error(`重命名失败: ${e instanceof Error ? e.message : String(e)}`, {
          style: { backgroundColor: "#ef4444", color: "#fff" },
        })
        set({ renamingNodeId: null })
      }
    } else {
      // In-memory only node, just update name
      set((state) => ({
        files: updateFileInNodes(state.files, id, (n) => ({ ...n, name: trimmedName })),
        renamingNodeId: null,
      }))
    }
  },

  cancelRename: () => {
    set({ renamingNodeId: null })
  },

  deleteNode: async (id: string, force = false) => {
    const node = get().findNodeById(id)
    if (!node) return false

    const unsavedFiles = collectFiles(node).filter((file) => file.isNew || file.isDirty)
    if (unsavedFiles.length > 0 && !force) {
      toast.error(`删除前请先处理 ${unsavedFiles.length} 个未保存文件`)
      return false
    }

    // Delete from disk if it has a real path
    if (node.filePath) {
      try {
        if (node.type === "folder") {
          await invoke("delete_directory", { path: node.filePath })
        } else {
          await invoke("delete_file", { path: node.filePath })
        }
      } catch (e) {
        toast.error(`删除失败: ${e instanceof Error ? e.message : String(e)}`, {
          style: { backgroundColor: "#ef4444", color: "#fff" },
        })
        return false
      }
      invalidateDirectoryCache(node.filePath)
    }

    // Remove from tree
    get().removeNode(id, true)
    toast.success(`已删除: ${node.name}`, {
      style: { backgroundColor: "#22c55e", color: "#fff" },
    })
    return true
  },

  removeNode: (id: string, force = false) => {
    const { activeFileId } = get()
    const node = get().findNodeById(id)
    if (!node) return false

    const unsavedFiles = collectFiles(node).filter((file) => file.isNew || file.isDirty)
    if (unsavedFiles.length > 0 && !force) {
      toast.error(`移除前请先处理 ${unsavedFiles.length} 个未保存文件`)
      return false
    }

    const removedIds = new Set(collectFiles(node).map((file) => file.id))
    if (node.type === "file") removedIds.add(node.id)
    removedIds.forEach((removedId) => documentEditVersions.delete(removedId))
    if (activeFileId && removedIds.has(activeFileId)) {
      documentEditVersions.delete(activeFileId)
    }

    const removeFromNodes = (nodes: FileNode[]): FileNode[] => {
      return nodes
        .filter((node) => node.id !== id)
        .map((node) => {
          if (node.children) {
            return { ...node, children: removeFromNodes(node.children) }
          }
          return node
        })
    }

    const newFiles = removeFromNodes(get().files)
    const nextOpenFileIds = get().openFileIds.filter((openId) => !removedIds.has(openId))
    const activeRemoved = Boolean(activeFileId && removedIds.has(activeFileId))
    const neighborId = nextOpenFileId(get().openFileIds, removedIds, activeFileId)

    if (activeRemoved) {
      set({ files: newFiles, openFileIds: nextOpenFileIds })
      if (neighborId) {
        void get().setActiveFile(neighborId)
      } else {
        set({ activeFileId: null, content: "" })
        get().updateCounts("")
      }
    } else {
      set({ files: newFiles, openFileIds: nextOpenFileIds })
    }
    return true
  },

  moveNode: async (nodeId: string, targetFolderId: string) => {
    const state = get()
    const nodeToMove = state.findNodeById(nodeId)
    const targetFolder = state.findNodeById(targetFolderId)
    if (!nodeToMove || !targetFolder || targetFolder.type !== "folder" || nodeToMove.id === targetFolder.id) return

    const containsId = (node: FileNode, id: string): boolean =>
      node.id === id || Boolean(node.children?.some((child) => containsId(child, id)))
    if (containsId(nodeToMove, targetFolderId)) {
      toast.error("不能将文件夹移动到自身或其子目录")
      return
    }

    const oldPath = nodeToMove.filePath
    const targetPath = targetFolder.filePath
    const newPath = oldPath && targetPath ? joinPath(targetPath, nodeToMove.name) : undefined
    if (newPath && filePathIdentity(newPath) === filePathIdentity(oldPath)) return

    if (newPath && oldPath) {
      try {
        await invoke("move_path", { oldPath, newPath })
      } catch (error) {
        toast.error(`移动失败: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      invalidateDirectoryCache(oldPath)
      invalidateDirectoryCache(newPath)
    }

    const updatePaths = (node: FileNode): FileNode => {
      const updated = { ...node }
      if (oldPath && newPath && updated.filePath) {
        const normalizedOld = normalizeFilePath(oldPath).replace(/\\/g, "/").replace(/\/$/, "")
        const normalizedNew = normalizeFilePath(newPath).replace(/\\/g, "/").replace(/\/$/, "")
        const currentPath = normalizeFilePath(updated.filePath).replace(/\\/g, "/")
        updated.filePath = filePathIdentity(updated.filePath) === filePathIdentity(oldPath)
          ? normalizedNew
          : currentPath.startsWith(`${normalizedOld}/`)
            ? `${normalizedNew}${updated.filePath.slice(normalizedOld.length)}`
            : updated.filePath
      }
      if (updated.children) updated.children = updated.children.map(updatePaths)
      return updated
    }

    const removeFromNodes = (nodes: FileNode[]): { nodes: FileNode[]; removed: FileNode | null } => {
      let removed: FileNode | null = null
      const next: FileNode[] = []
      for (const node of nodes) {
        if (node.id === nodeId) {
          removed = node
          continue
        }
        if (node.children) {
          const result = removeFromNodes(node.children)
          if (result.removed) removed = result.removed
          next.push({ ...node, children: result.nodes })
        } else {
          next.push(node)
        }
      }
      return { nodes: next, removed }
    }

    const removedResult = removeFromNodes(state.files)
    if (!removedResult.removed) return
    const moved = updatePaths(removedResult.removed)
    const addToTarget = (nodes: FileNode[]): FileNode[] => nodes.map((node) => {
      if (node.id === targetFolderId) {
        return { ...node, children: [...(node.children ?? []), moved], isExpanded: true, isLoaded: true }
      }
      return node.children ? { ...node, children: addToTarget(node.children) } : node
    })
    set({ files: addToTarget(removedResult.nodes) })
  },

  saveFile: async () => {
    const { activeFileId } = get()
    if (!activeFileId) return false

    const file = get().findNodeById(activeFileId)
    if (!file || file.type !== "file") return false
    if (!canSaveText(file)) {
      toast.info(`文件不可作为文本保存: ${file.name}`)
      return false
    }
    if (!file.filePath) {
      return get().saveFileAs()
    }

    const id = activeFileId
    flushActiveContent()
    try {
      await enqueueDocumentSave(id, async () => {
        const current = get().findNodeById(id)
        if (!current || current.type !== "file" || !current.filePath || !canSaveText(current)) {
          throw new Error("文件已不可保存")
        }

        const path = current.filePath
        const capturedVersion = getEditVersion(current)
        const capturedContent = currentDocumentContent(current)
        suppressExternalChangeChecks(path)
        debugEditorLog("saveFile:start", {
          id,
          filePath: path,
          fileName: current.name,
          contentLength: capturedContent.length,
          capturedVersion,
        })

        const snapshot = await invoke<FileSnapshot>("write_file_atomic", {
          path,
          content: capturedContent,
          expectedModified: current.sourceModified,
        })

        set((state) => ({
          files: updateFileInNodes(state.files, id, (node) => {
            const currentVersion = getEditVersion(node)
            return {
              ...node,
              sourceModified: snapshot.modified,
              savedVersion: capturedVersion,
              isDirty: currentVersion !== capturedVersion,
              isNew: false,
              hasExternalChanges: false,
            }
          }),
        }))
        lastExternalChangeWarningKey = null
      })
      return true
    } catch (error) {
      if (String(error).includes("conflict")) {
        set((state) => ({
          files: updateFileInNodes(state.files, id, (node) => ({ ...node, hasExternalChanges: true })),
        }))
      }
      toast.error(`保存失败: ${file.name}: ${error instanceof Error ? error.message : String(error)}`, {
        style: { backgroundColor: "#ef4444", color: "#fff" },
      })
      return false
    }
  },

  saveFileAs: async () => {
    const { activeFileId } = get()
    if (!activeFileId) return false

    const file = get().findNodeById(activeFileId)
    if (!file || file.type !== "file") return false
    if (!canSaveText(file)) {
      toast.info(`文件不可作为文本另存: ${file.name}`)
      return false
    }

    const selected = await save({
      filters: [{ name: "Text and Markdown", extensions: ["md", "markdown", "txt", "json", "yaml", "yml", "toml", "csv", "log", "xml", "ini", "env"] }],
      defaultPath: file.name,
    })
    if (!selected) return false

    const id = activeFileId
    const normalizedSelected = normalizeFilePath(selected)
    const existingTarget = get().findNodeByPath(normalizedSelected)
    if (existingTarget && existingTarget.id !== id) {
      toast.error(`另存失败: 文件已在编辑器中打开: ${existingTarget.name}`)
      return false
    }
    flushActiveContent()
    try {
      await enqueueDocumentSave(id, async () => {
        const current = get().findNodeById(id)
        if (!current || current.type !== "file" || !canSaveText(current)) {
          throw new Error("文件已不可保存")
        }

        const capturedVersion = getEditVersion(current)
        const capturedContent = currentDocumentContent(current)
        suppressExternalChangeChecks(normalizedSelected)
        const snapshot = await invoke<FileSnapshot>("write_file_atomic", {
          path: normalizedSelected,
          content: capturedContent,
          expectedModified: null,
        })
        const newName = normalizedSelected.split(/[\\/]/).pop() || current.name

        set((state) => ({
          files: updateFileInNodes(state.files, id, (node) => ({
            ...node,
            filePath: normalizedSelected,
            name: newName,
            kind: getFileKind(normalizedSelected),
            canEdit: true,
            canSaveText: true,
            sourceModified: snapshot.modified,
            savedVersion: capturedVersion,
            isDirty: getEditVersion(node) !== capturedVersion,
            isNew: false,
            hasExternalChanges: false,
          })),
        }))
        lastExternalChangeWarningKey = null
      })
      return true
    } catch (error) {
      toast.error(`保存失败: ${normalizedSelected}: ${error instanceof Error ? error.message : String(error)}`, {
        style: { backgroundColor: "#ef4444", color: "#fff" },
      })
      return false
    }
  },

  saveFileById: async (id: string, forceOverwrite = false) => {
    const file = get().findNodeById(id)
    if (!file || file.type !== "file") return false
    if (!canSaveText(file)) {
      toast.info(`文件不可作为文本保存: ${file.name}`)
      return false
    }

    if (!file.filePath) {
      const selected = await save({
        filters: [{ name: "Text and Markdown", extensions: ["md", "markdown", "txt", "json", "yaml", "yml", "toml", "csv", "log", "xml", "ini", "env"] }],
        defaultPath: file.name,
      })
      if (!selected) return false

      const normalizedSelected = normalizeFilePath(selected)
      const existingTarget = get().findNodeByPath(normalizedSelected)
      if (existingTarget && existingTarget.id !== id) {
        toast.error(`保存失败: 文件已在编辑器中打开: ${existingTarget.name}`)
        return false
      }
      if (get().activeFileId === id) flushActiveContent()
      try {
        await enqueueDocumentSave(id, async () => {
          const current = get().findNodeById(id)
          if (!current || current.type !== "file" || !canSaveText(current)) {
            throw new Error("文件已不可保存")
          }

          const capturedVersion = getEditVersion(current)
          const capturedContent = currentDocumentContent(current)
          suppressExternalChangeChecks(normalizedSelected)
          const snapshot = await invoke<FileSnapshot>("write_file_atomic", {
            path: normalizedSelected,
            content: capturedContent,
            expectedModified: null,
          })
          const newName = normalizedSelected.split(/[\\/]/).pop() || current.name

          set((state) => ({
            files: updateFileInNodes(state.files, id, (node) => ({
              ...node,
              filePath: normalizedSelected,
              name: newName,
              kind: getFileKind(normalizedSelected),
              canEdit: true,
              canSaveText: true,
              sourceModified: snapshot.modified,
              savedVersion: capturedVersion,
              isDirty: getEditVersion(node) !== capturedVersion,
              isNew: false,
              hasExternalChanges: false,
            })),
          }))
          lastExternalChangeWarningKey = null
        })
        return true
      } catch (error) {
        if (String(error).includes("conflict")) {
          set((state) => ({
            files: updateFileInNodes(state.files, id, (node) => ({ ...node, hasExternalChanges: true })),
          }))
        }
        toast.error(`保存失败: ${normalizedSelected}: ${error instanceof Error ? error.message : String(error)}`, {
          style: { backgroundColor: "#ef4444", color: "#fff" },
        })
        return false
      }
    }

    if (get().activeFileId === id) flushActiveContent()
    try {
      await enqueueDocumentSave(id, async () => {
        const current = get().findNodeById(id)
        if (!current || current.type !== "file" || !current.filePath || !canSaveText(current)) {
          throw new Error("文件已不可保存")
        }

        const currentPath = current.filePath
        const capturedVersion = getEditVersion(current)
        const capturedContent = currentDocumentContent(current)
        suppressExternalChangeChecks(currentPath)
        const snapshot = await invoke<FileSnapshot>("write_file_atomic", {
          path: currentPath,
          content: capturedContent,
          expectedModified: forceOverwrite ? null : current.sourceModified,
        })

        set((state) => ({
          files: updateFileInNodes(state.files, id, (node) => {
            const currentVersion = getEditVersion(node)
            return {
              ...node,
              sourceModified: snapshot.modified,
              savedVersion: capturedVersion,
              isDirty: currentVersion !== capturedVersion,
              isNew: false,
              hasExternalChanges: false,
            }
          }),
        }))
        lastExternalChangeWarningKey = null
      })
      return true
    } catch (error) {
      if (String(error).includes("conflict")) {
        set((state) => ({
          files: updateFileInNodes(state.files, id, (node) => ({ ...node, hasExternalChanges: true })),
        }))
      }
      toast.error(`保存失败: ${file.name}: ${error instanceof Error ? error.message : String(error)}`, {
        style: { backgroundColor: "#ef4444", color: "#fff" },
      })
      return false
    }
  },
  openFileFromPath: async (filePath: string, options: { activate?: boolean } = {}) => {
    try {
      flushActiveContent()
      const normalizedFilePath = normalizeFilePath(filePath)
      debugEditorLog("openFileFromPath:start", { filePath: normalizedFilePath, files: summarizeFiles(get().files) })

      const fileKind = getFileKind(normalizedFilePath)
      const readerType: "pdf" | "epub" | null = fileKind === "pdf" ? "pdf" : fileKind === "epub" ? "epub" : null
      const fileName = await invoke<string>("get_file_name", { filePath: normalizedFilePath })
      const existingFile = get().findNodeByPath(normalizedFilePath)

      if (existingFile) {
        debugEditorLog("openFileFromPath:existing-file", {
          filePath: normalizedFilePath,
          fileName,
          existingFileId: existingFile.id,
        })
        if (existingFile.tabOnly) {
          set((state) => ({
            files: updateFileInNodes(state.files, existingFile.id, (node) => ({
              ...node,
              tabOnly: undefined,
            })),
          }))
        }
        if (options.activate !== false) {
          await get().setActiveFile(existingFile.id)
        }
        return
      }

      let content: string
      let sourceModified: number | null = null

      if (readerType) {
        content = convertFileSrc(normalizedFilePath)
      } else {
        const snapshot = await readFileSnapshot(normalizedFilePath)
        content = snapshot.content
        sourceModified = snapshot.modified
      }

      const newFile: FileNode = {
        id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        name: fileName,
        type: "file",
        content,
        filePath: normalizedFilePath,
        sourceModified,
        isDirty: false,
        hasExternalChanges: false,
        kind: fileKind,
        canEdit: !readerType,
        canSaveText: !readerType,
        editVersion: 0,
        savedVersion: 0,
      }

      set((state) => ({ files: [...state.files, newFile] }))
      if (options.activate !== false) {
        // The active file may have been edited while get_file_name/readFileSnapshot
        // were awaiting; write that buffer to its node before switching away.
        flushActiveContent()
        set({
          activeFileId: newFile.id,
          openFileIds: appendOpenFileId(get().openFileIds, newFile.id),
          content,
          contentType: readerType ?? "markdown",
          ...(readerType
            ? {
              splitViewMode: readerType === "pdf" ? "render" : get().splitViewMode,
              isSidebarOpen: false,
              isOutlineOpen: false,
            }
            : {}),
        })
        get().updateCounts(readerType ? "" : content)
      }

      debugEditorLog("openFileFromPath:new-file", {
        filePath: normalizedFilePath,
        fileName,
        newFileId: newFile.id,
        readerType,
        files: summarizeFiles(get().files),
      })
    } catch (e) {
      debugEditorLog("openFileFromPath:error", {
        filePath,
        error: e instanceof Error ? e.message : String(e),
      })
      toast.error(`打开失败: ${filePath}`, {
        style: { backgroundColor: "#ef4444", color: "#fff" },
      })
    }
  },

  hasUnsavedChanges: () => {
    const { files } = get()

    const checkFiles = (nodes: FileNode[]): boolean => {
      for (const node of nodes) {
        if (node.type === "file") {
          if (node.isNew || node.isDirty) {
            return true
          }
        }
        if (node.children && checkFiles(node.children)) {
          return true
        }
      }
      return false
    }

    return checkFiles(files)
  },

  getUnsavedFiles: () => {
    const { files } = get()
    const unsaved: FileNode[] = []

    const collectFiles = (nodes: FileNode[]) => {
      for (const node of nodes) {
        if (node.type === "file") {
          if (node.isNew || node.isDirty) {
            unsaved.push(node)
          }
        }
        if (node.children) {
          collectFiles(node.children)
        }
      }
    }

    collectFiles(files)
    return unsaved
  },

  getUnsavedFilesUnderNode: (id: string) => {
    const node = get().findNodeById(id)
    if (!node) return []
    return collectFiles(node).filter((file) => file.isNew || file.isDirty)
  },
  }
})
