"use client"

import { memo, useCallback, useEffect, useRef, useState } from "react"
import { useShallow } from "zustand/react/shallow"
import { useEditorStore } from "@/lib/editor-store"
import { openExternalTarget } from "@/lib/runtime"
import { ImageLightbox } from "./image-lightbox"
import { Toolbar, type FormatType } from "./toolbar"
import { Block } from "./blocks"
import {
  parseMarkdownToBlocks,
  blocksToMarkdown,
  blockMarkdownLineCount,
  copyBlockMarkdownCache,
  headingBodyRange,
  headingMarker,
} from "./blocks/utils"
import type { Block as BlockType } from "./blocks/types"
import {
  applyTextInsertion,
  buildImageMarkdown,
  buildLinkMarkdown,
  pickImageFile,
  readClipboardText,
  toDocumentImagePath,
  type MarkdownInsertion,
} from "@/lib/markdown-insert"

const MemoizedToolbar = memo(Toolbar)

function updateSourceLines(blocks: BlockType[]) {
  let sourceLine = 0
  return blocks.map((block) => {
    const advance = blockMarkdownLineCount(block) + (block.type === "quote" ? 0 : 1)
    if (block.sourceLine === sourceLine) {
      sourceLine += advance
      return block
    }
    const updated = { ...block, sourceLine }
    copyBlockMarkdownCache(block, updated)
    sourceLine += advance
    return updated
  })
}

export function WysiwygEditor() {
  const { setContent, editMode, activeFileId, contentMargin } = useEditorStore(useShallow((state) => ({
    setContent: state.setContent,
    editMode: state.editMode,
    activeFileId: state.activeFileId,
    contentMargin: state.contentMargin,
  })))
  const initialContentRef = useRef(useEditorStore.getState().content)
  const [blocks, setBlocks] = useState<BlockType[]>(() => parseMarkdownToBlocks(initialContentRef.current))
  const [activeBlockId, setActiveBlockIdState] = useState<string | null>(null)
  const activeBlockIdRef = useRef<string | null>(null)
  const setActiveBlockId = useCallback((id: string | null) => {
    activeBlockIdRef.current = id
    setActiveBlockIdState(id)
  }, [])
  const [previewImage, setPreviewImage] = useState<{ src: string; alt?: string } | null>(null)
  const blocksRef = useRef(blocks)
  const blocksFileIdRef = useRef(activeFileId)
  const pendingInternalUpdateRef = useRef<{ content: string; fileId: string | null } | null>(null)
  const activeFilePath = useEditorStore((state) => {
    if (!state.activeFileId) return null
    return state.findNodeById(state.activeFileId)?.filePath ?? null
  })
  const editorRef = useRef<HTMLDivElement>(null)

  // Sync blocks when content changes externally, without subscribing this
  // component to every content update triggered by its own edits.
  useEffect(() => {
    let lastContent = initialContentRef.current
    let lastFileId = blocksFileIdRef.current

    const syncFromStore = () => {
      const state = useEditorStore.getState()
      if (state.content === lastContent && state.activeFileId === lastFileId) return
      lastContent = state.content
      lastFileId = state.activeFileId
      const pending = pendingInternalUpdateRef.current
      pendingInternalUpdateRef.current = null
      if (pending?.fileId === state.activeFileId && pending.content === state.content) return
      const nextBlocks = parseMarkdownToBlocks(state.content)
      blocksRef.current = nextBlocks
      blocksFileIdRef.current = state.activeFileId
      setBlocks(nextBlocks)
      setActiveBlockId(null)
    }

    const unsubscribe = useEditorStore.subscribe(syncFromStore)
    return unsubscribe
  }, [setActiveBlockId])

  // Publish from the input event so an immediate save sees the latest buffer.
  const commitBlocks = useCallback((nextBlocks: BlockType[], requiresReparse = false) => {
    const fileId = blocksFileIdRef.current
    if (useEditorStore.getState().activeFileId !== fileId) return
    const nextContent = blocksToMarkdown(nextBlocks)
    const updatedBlocks = updateSourceLines(nextBlocks)
    const previousByLine = requiresReparse
      ? new Map(updatedBlocks.map((block) => [block.sourceLine, block]))
      : null
    const displayBlocks = requiresReparse ? parseMarkdownToBlocks(nextContent).map((block) => {
      const previous = previousByLine?.get(block.sourceLine)
      if (previous && previous.type === block.type && previous.content === block.content &&
        previous.language === block.language && previous.checked === block.checked) return previous
      return { ...block, id: `block-${crypto.randomUUID()}` }
    }) : updatedBlocks
    blocksRef.current = displayBlocks
    setBlocks(displayBlocks)
    if (requiresReparse) setActiveBlockId(null)
    if (nextContent !== useEditorStore.getState().content) {
      pendingInternalUpdateRef.current = { content: nextContent, fileId }
      setContent(nextContent)
    }
  }, [setContent, setActiveBlockId])

  const updateBlock = useCallback((blockId: string, newContent: string) => {
    const previous = blocksRef.current
    const block = previous.find((b) => b.id === blockId)
    if (!block || block.content === newContent) return
    commitBlocks(previous.map((b) => (b.id === blockId ? { ...b, content: newContent } : b)))
  }, [commitBlocks])

  const toggleTask = useCallback((blockId: string) => {
    commitBlocks(
      blocksRef.current.map((b) =>
        b.id === blockId && b.type === "task" ? { ...b, checked: !b.checked } : b
      )
    )
  }, [commitBlocks])

  const replaceBlockSource = useCallback((blockId: string, source: string) => {
    const block = blocksRef.current.find((item) => item.id === blockId)
    if (!block) return
    const parsed = parseMarkdownToBlocks(source)
    if (parsed.length === 1 && parsed[0].type === block.type && parsed[0].content === block.content &&
      parsed[0].language === block.language && parsed[0].checked === block.checked) return
    const next = blocksRef.current.slice()
    const idx = next.findIndex((item) => item.id === blockId)
    if (idx === -1) return
    next.splice(idx, 1, ...parsed.map((item, index) => ({
      ...item,
      id: index === 0 ? block.id : `block-${crypto.randomUUID()}`,
    })))
    commitBlocks(next, true)
  }, [commitBlocks])

  // Normalize structure on blur/Escape, never while the user is typing.
  const commitBlockStructure = useCallback((blockId: string) => {
    const block = blocksRef.current.find((b) => b.id === blockId)
    if (!block) return
    const textarea = editorRef.current?.querySelector(
      `[data-block-id="${blockId}"] textarea`,
    ) as HTMLTextAreaElement | null
    // Heading edit buffer is the source line. Serializing the stored block would put the old marker back.
    if (block.type.startsWith("heading") && textarea) {
      replaceBlockSource(blockId, textarea.value)
      return
    }
    const parsed = parseMarkdownToBlocks(blocksToMarkdown([block]))
    if (parsed.length !== 1 || parsed[0].type !== block.type || parsed[0].content !== block.content ||
      parsed[0].language !== block.language || parsed[0].checked !== block.checked) {
      commitBlocks(blocksRef.current, true)
    }
  }, [commitBlocks, replaceBlockSource])

  const activateBlock = useCallback((blockId: string) => {
    const previousId = activeBlockIdRef.current
    if (previousId && previousId !== blockId) commitBlockStructure(previousId)
    if (blocksRef.current.some((block) => block.id === blockId)) setActiveBlockId(blockId)
  }, [commitBlockStructure, setActiveBlockId])

  // Wrap selection with formatting markers
  const wrapSelection = useCallback(
    (before: string, after: string) => {
      if (!activeBlockId) return

      const textarea = editorRef.current?.querySelector(
        `[data-block-id="${activeBlockId}"] textarea`
      ) as HTMLTextAreaElement | null

      if (!textarea) return

      const start = textarea.selectionStart
      const end = textarea.selectionEnd
      const fullText = textarea.value
      const block = blocksRef.current.find((item) => item.id === activeBlockId)
      const body = block ? headingBodyRange(block.type, fullText, start, end) : null
      const text = body ? body.value : fullText
      const selStart = body ? body.start : start
      const selEnd = body ? body.end : end
      const selectedText = text.slice(selStart, selEnd)

      let newContent: string
      let newCursorPos: number | null = null

      if (selectedText) {
        newContent = text.slice(0, selStart) + before + selectedText + after + text.slice(selEnd)
        newCursorPos = selStart + before.length + selectedText.length + after.length
      } else {
        newContent = text.slice(0, selStart) + before + after + text.slice(selStart)
        newCursorPos = selStart + before.length
      }

      if (block && headingMarker(block.type) && !body) {
        replaceBlockSource(activeBlockId, newContent)
        return
      }
      updateBlock(activeBlockId, newContent)

      requestAnimationFrame(() => {
        textarea.focus()
        if (newCursorPos !== null) {
          const offset = body ? body.marker.length : 0
          textarea.selectionStart = textarea.selectionEnd = newCursorPos + offset
        }
      })
    },
    [activeBlockId, replaceBlockSource, updateBlock]
  )

  // Toggle line prefix (for lists, quotes, headings)
  const formatLine = useCallback(
    (prefix: string, pattern: RegExp) => {
      if (!activeBlockId) return

      const textarea = editorRef.current?.querySelector(
        `[data-block-id="${activeBlockId}"] textarea`
      ) as HTMLTextAreaElement | null

      if (!textarea) return

      const fullText = textarea.value
      const cursorPos = textarea.selectionStart

      // Find line boundaries
      const lineStart = fullText.lastIndexOf("\n", cursorPos - 1) + 1
      const lineEnd = fullText.indexOf("\n", cursorPos)
      const actualLineEnd = lineEnd === -1 ? fullText.length : lineEnd

      const line = fullText.slice(lineStart, actualLineEnd)
      const block = blocksRef.current.find((b) => b.id === activeBlockId)
      if (!block) return
      const existingPrefix = blocksToMarkdown([{ ...block, content: "" }]).split("\n")[0]

      let newLine: string

      if (pattern.test(line) || (lineStart === 0 && existingPrefix === prefix)) {
        // Remove prefix
        newLine = line.replace(pattern, "")
      } else {
        // Add prefix - first remove any existing prefixes
        const cleanLine = line
          .replace(/^#{1,6}\s/, "")
          .replace(/^-\s/, "")
          .replace(/^\d+\.\s/, "")
          .replace(/^>\s/, "")
        newLine = prefix + cleanLine
      }

      const newContent = fullText.slice(0, lineStart) + newLine + fullText.slice(actualLineEnd)

      // Parse the formatted source without reapplying the previous block prefix.
      const nextBlocks = [...blocksRef.current]
      const idx = nextBlocks.findIndex((b) => b.id === activeBlockId)
      nextBlocks.splice(idx, 1, ...parseMarkdownToBlocks(newContent).map((block) => ({
        ...block,
        id: `block-${crypto.randomUUID()}`,
      })))
      commitBlocks(nextBlocks, true)
    },
    [activeBlockId, commitBlocks]
  )

  const captureActiveSelection = useCallback(() => {
    const blockId = activeBlockIdRef.current
    if (!blockId) return null

    const textarea = editorRef.current?.querySelector(
      `[data-block-id="${blockId}"] textarea`,
    ) as HTMLTextAreaElement | null
    if (!textarea) return null

    return {
      blockId,
      value: textarea.value,
      start: textarea.selectionStart,
      end: textarea.selectionEnd,
    }
  }, [])

  const insertCapturedMarkdown = useCallback((
    captured: { blockId: string; value: string; start: number; end: number },
    insertion: MarkdownInsertion,
  ) => {
    const currentBlocks = blocksRef.current
    const match = currentBlocks.find((block) => block.id === captured.blockId)
      ?? currentBlocks.find((block) => block.content === captured.value || headingMarker(block.type) + block.content === captured.value)
    if (!match) return

    const body = headingBodyRange(match.type, captured.value, captured.start, captured.end)
    if (headingMarker(match.type) && !body) {
      const applied = applyTextInsertion(captured.value, captured.start, captured.end, insertion)
      replaceBlockSource(match.id, applied.value)
      return
    }
    const applied = applyTextInsertion(
      body ? body.value : captured.value,
      body ? body.start : captured.start,
      body ? body.end : captured.end,
      insertion,
    )
    updateBlock(match.id, applied.value)
    requestAnimationFrame(() => {
      const textarea = editorRef.current?.querySelector(
        `[data-block-id="${match.id}"] textarea`,
      ) as HTMLTextAreaElement | null
      textarea?.focus()
      const offset = body ? body.marker.length : 0
      textarea?.setSelectionRange(applied.selectionStart + offset, applied.selectionEnd + offset)
    })
  }, [replaceBlockSource, updateBlock])

  const insertLink = useCallback(() => {
    const captured = captureActiveSelection()
    if (!captured) return

    const fileId = useEditorStore.getState().activeFileId
    void (async () => {
      const href = useEditorStore.getState().pasteClipboardUrlOnLink
        ? await readClipboardText()
        : null
      if (useEditorStore.getState().activeFileId !== fileId) return
      insertCapturedMarkdown(captured, buildLinkMarkdown(captured.value.slice(captured.start, captured.end), href))
    })()
  }, [captureActiveSelection, insertCapturedMarkdown])

  const insertImage = useCallback(() => {
    const captured = captureActiveSelection()
    const state = useEditorStore.getState()
    const fileId = state.activeFileId
    const documentPath = fileId ? state.findNodeById(fileId)?.filePath ?? null : null

    void (async () => {
      const picked = await pickImageFile()
      if (useEditorStore.getState().activeFileId !== fileId) return
      if (picked.status === "cancelled") return

      const source = picked.status === "selected" ? toDocumentImagePath(picked.path, documentPath) : null
      if (captured) {
        insertCapturedMarkdown(
          captured,
          buildImageMarkdown(captured.value.slice(captured.start, captured.end), source),
        )
        return
      }

      if (!source) return

      const markdown = buildImageMarkdown("", source).text
      const blocks = blocksRef.current
      const index = blocks.findIndex((block) => block.id === activeBlockIdRef.current)
      const nextBlocks = [...blocks]
      nextBlocks.splice(index >= 0 ? index + 1 : nextBlocks.length, 0, {
        id: `block-${crypto.randomUUID()}`,
        sourceLine: index >= 0 ? index + 1 : nextBlocks.length,
        type: "paragraph",
        content: markdown,
      })
      commitBlocks(nextBlocks, true)
    })()
  }, [captureActiveSelection, commitBlocks, insertCapturedMarkdown])

  // Handle format shortcuts from toolbar
  const handleFormatShortcut = useCallback(
    (formatType: FormatType) => {
      if (formatType === "link") {
        insertLink()
        return
      }
      if (formatType === "image") {
        insertImage()
        return
      }

      switch (formatType) {
        case "bold":
          wrapSelection("**", "**")
          break
        case "italic":
          wrapSelection("*", "*")
          break
        case "strikethrough":
          wrapSelection("~~", "~~")
          break
        case "code":
          wrapSelection("`", "`")
          break
        case "list":
          formatLine("- ", /^-\s/)
          break
        case "ordered":
          formatLine("1. ", /^\d+\.\s/)
          break
        case "quote":
          formatLine("> ", /^>\s/)
          break
        case "heading1":
          formatLine("# ", /^#\s/)
          break
        case "heading2":
          formatLine("## ", /^##\s/)
          break
        case "heading3":
          formatLine("### ", /^###\s/)
          break
        case "heading4":
          formatLine("#### ", /^####\s/)
          break
        case "heading5":
          formatLine("##### ", /^#####\s/)
          break
        case "heading6":
          formatLine("###### ", /^######\s/)
          break
        case "hr":
          // Insert HR block
          {
            const prev = blocksRef.current
            const idx = prev.findIndex((b) => b.id === activeBlockId)
            if (idx === -1) return
            const newBlocks = [...prev]
            newBlocks.splice(idx + 1, 0, {
              id: `block-${crypto.randomUUID()}`,
              sourceLine: prev[idx].sourceLine + 1,
              type: "hr",
              content: "",
            })
            commitBlocks(newBlocks, true)
          }
          break
        case "tasklist":
          formatLine("- [ ] ", /^-\s\[\s\]\s/)
          break
        case "table":
          // Insert table block
          const tableContent = `| Header 1 | Header 2 |\n|----------|----------|\n| Cell 1   | Cell 2   |`
          {
            const prev = blocksRef.current
            const idx = prev.findIndex((b) => b.id === activeBlockId)
            if (idx === -1) return
            const newBlocks = [...prev]
            newBlocks.splice(idx + 1, 0, {
              id: `block-${crypto.randomUUID()}`,
              sourceLine: prev[idx].sourceLine + 1,
              type: "table",
              content: tableContent,
            })
            commitBlocks(newBlocks, true)
          }
          break
      }
    },
    [activeBlockId, wrapSelection, formatLine, commitBlocks, insertLink, insertImage]
  )

  // Expose format handler for toolbar
  useEffect(() => {
    if (editMode === "wysiwyg") {
      (window as unknown as { __formatShortcut: typeof handleFormatShortcut }).__formatShortcut = handleFormatShortcut
    }
  }, [editMode, handleFormatShortcut])

  // Global keyboard event handler for toolbar shortcuts
  useEffect(() => {
    if (editMode !== "wysiwyg") return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return

      const key = e.key.toLowerCase()
      const shift = e.shiftKey

      if (!shift) {
        switch (key) {
          case "b":
            e.preventDefault()
            handleFormatShortcut("bold")
            return
          case "i":
            e.preventDefault()
            handleFormatShortcut("italic")
            return
          case "k":
            e.preventDefault()
            handleFormatShortcut("link")
            return
          case "1":
            e.preventDefault()
            handleFormatShortcut("heading1")
            return
          case "2":
            e.preventDefault()
            handleFormatShortcut("heading2")
            return
          case "3":
            e.preventDefault()
            handleFormatShortcut("heading3")
            return
          case "4":
            e.preventDefault()
            handleFormatShortcut("heading4")
            return
          case "5":
            e.preventDefault()
            handleFormatShortcut("heading5")
            return
          case "6":
            e.preventDefault()
            handleFormatShortcut("heading6")
            return
        }
      }

      if (shift && e.ctrlKey) {
        switch (key) {
          case "s":
            e.preventDefault()
            handleFormatShortcut("strikethrough")
            return
          case "`":
            e.preventDefault()
            handleFormatShortcut("code")
            return
          case "i":
            e.preventDefault()
            handleFormatShortcut("image")
            return
          case "8":
            e.preventDefault()
            handleFormatShortcut("list")
            return
          case "7":
            e.preventDefault()
            handleFormatShortcut("ordered")
            return
          case "q":
            e.preventDefault()
            handleFormatShortcut("quote")
            return
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [editMode, handleFormatShortcut])

  const handleRenderedContentClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      const target = event.target as HTMLElement | null
      if (!target) return

      // Handle image click
      const img = target.closest("img[src]") as HTMLImageElement | null
      if (img) {
        const src = img.getAttribute("src")
        if (!src) return

        event.preventDefault()

        if (event.ctrlKey || event.metaKey) {
          openExternalTarget(src)
          return
        }

        setPreviewImage({
          src,
          alt: img.getAttribute("alt") || undefined,
        })
        return
      }

      // Handle link click
      const link = target.closest("a[href]") as HTMLAnchorElement | null
      if (link) {
        const href = link.getAttribute("href")
        if (!href) return

        event.preventDefault()

        if (event.ctrlKey || event.metaKey) {
          openExternalTarget(href)
        }
      }
    },
    []
  )

  // Focus active block's textarea when activeBlockId changes
  useEffect(() => {
    if (!activeBlockId) return

    requestAnimationFrame(() => {
      const el = editorRef.current?.querySelector(`[data-block-id="${activeBlockId}"]`)
      if (el) {
        const textarea = el.querySelector("textarea") as HTMLTextAreaElement | null
        if (textarea) {
          textarea.focus()
          const marker = headingMarker(el.getAttribute("data-block-type") ?? "")
          if (marker) {
            const pos = Math.min(marker.length, textarea.value.length)
            textarea.setSelectionRange(pos, pos)
          }
        }
      }
    })
  }, [activeBlockId])

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <MemoizedToolbar onFormat={handleFormatShortcut} />
      <div
        ref={editorRef}
        className="flex-1 overflow-y-auto"
        data-editor-scroll-container
        onMouseDownCapture={(event) => {
          const targetBlock = (event.target as HTMLElement).closest("[data-block-id]")
          // Commit structure from the click handler, after its target is known.
          if (event.button === 0 && activeBlockId && targetBlock &&
            targetBlock.getAttribute("data-block-id") !== activeBlockId) event.preventDefault()
        }}
        onClickCapture={handleRenderedContentClick}
      >
        {/* shortcut: inset never goes under 0.625rem, drop the floor if block highlight stops using -mx-2 */}
        <div key={activeFileId} className="w-full py-12 space-y-2" style={{ paddingInline: `max(${contentMargin}%, 0.625rem)` }}>
          {blocks.map((block) => (
            <div
              key={block.id}
              data-block-id={block.id}
              data-block-type={block.type}
              data-source-line={block.sourceLine}
              style={{ contentVisibility: "auto" }}
            >
              <Block
                block={block}
                isActive={activeBlockId === block.id}
                onUpdate={updateBlock}
                onCommit={commitBlockStructure}
                onToggleTask={block.type === "task" ? toggleTask : undefined}
                onFocus={activateBlock}
                onClick={activateBlock}
                baseFilePath={activeFilePath}
              />
            </div>
          ))}
        </div>
      </div>
      {previewImage && (
        <ImageLightbox
          open={Boolean(previewImage)}
          onOpenChange={(open) => {
            if (!open) {
              setPreviewImage(null)
            }
          }}
          src={previewImage.src}
          alt={previewImage.alt}
        />
      )}
    </div>
  )
}
