"use client"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { escapeHtml, headingMarker, parseTableMarkdownToHtml, renderInlineMarkdown, storedHeadingContent } from "./utils"
import { renderCodeBlockInnerHtml } from "@/lib/code-highlighting"
import type { Block as BlockType } from "./types"
import { loadMermaid } from "@/lib/mermaid-loader"

// Module-level mermaid initialization flag (prevent re-init on every render)
let mermaidWysiwygInitialized = false
function ensureMermaidWysiwygInitialized(mermaid: Awaited<ReturnType<typeof loadMermaid>>) {
  if (mermaidWysiwygInitialized) return
  const isDark = document.documentElement.classList.contains("dark")
  mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? "dark" : "base",
  })
  mermaidWysiwygInitialized = true
}

interface BlockProps {
  block: BlockType
  isActive: boolean
  onUpdate: (blockId: string, content: string) => void
  onCommit?: (blockId: string) => void
  onToggleTask?: (blockId: string) => void
  onFocus?: (blockId: string) => void
  onClick?: (blockId: string) => void
  baseFilePath?: string | null
}

export const Block = memo(function Block({
  block,
  isActive,
  onUpdate,
  onCommit,
  onToggleTask,
  onFocus,
  onClick,
  baseFilePath,
}: BlockProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mermaidRef = useRef<HTMLDivElement>(null)
  const [isEditing, setIsEditing] = useState(false)
  const [editSource, setEditSource] = useState<string | null>(null)
  // Local content state for immediate UI response
  const [localContent, setLocalContent] = useState(block.content)
  const contentRef = useRef(block.content)
  // Mermaid rendering state
  const [mermaidSvg, setMermaidSvg] = useState<string>("")
  const [mermaidMinHeight, setMermaidMinHeight] = useState(0)
  const mermaidHtml = useMemo(() => ({
    __html: mermaidSvg || `<pre class="text-muted-foreground whitespace-pre-wrap">${escapeHtml(block.content)}</pre>`,
  }), [mermaidSvg, block.content])
  const renderedView = useMemo(() => {
    if (isEditing || block.type === "hr" || block.type === "mermaid") return null
    const normalizedContent = localContent.replace(/\r\n?/g, "\n")
    if (block.type === "table") {
      return {
        kind: "table" as const,
        html: parseTableMarkdownToHtml(normalizedContent, baseFilePath),
      }
    }
    const htmlContent = block.type === "code"
      ? renderCodeBlockInnerHtml(block.content, block.language)
      : renderInlineMarkdown(normalizedContent, baseFilePath) || "&nbsp;"
    return { kind: "html" as const, html: htmlContent }
  }, [isEditing, block.type, block.content, block.language, localContent, baseFilePath])

  useEffect(() => {
    if (!isActive) {
      setIsEditing(false)
      setEditSource(null)
    }
  }, [isActive])

  // Sync local content when block content changes externally.
  // Keep a heading source line in sync only while its marker is unchanged, so toolbar edits show up and blur does not drop them.
  useEffect(() => {
    setLocalContent(block.content)
    contentRef.current = block.content
    const marker = headingMarker(block.type)
    if (!isEditing || !marker) return
    setEditSource((current) => {
      if (current !== null && !current.startsWith(marker)) return current
      const next = marker + block.content
      return current === next ? current : next
    })
  }, [block.content, block.type, isEditing])

  // Auto-resize textarea after paint so measuring does not block the input event.
  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return

    const frame = requestAnimationFrame(() => {
      textarea.style.height = "auto"
      textarea.style.height = `${textarea.scrollHeight}px`
    })
    return () => cancelAnimationFrame(frame)
  }, [localContent, isEditing, editSource])

  // Auto-focus when entering edit mode. Land after the heading marker so the first key does not change the level.
  useEffect(() => {
    if (!isEditing || !textareaRef.current) return
    const textarea = textareaRef.current
    const marker = headingMarker(block.type)
    const place = () => {
      textarea.focus()
      if (!marker) return
      const pos = Math.min(marker.length, textarea.value.length)
      textarea.setSelectionRange(pos, pos)
    }
    place()
    const frame = requestAnimationFrame(place)
    return () => cancelAnimationFrame(frame)
  }, [isEditing, block.type])

  // Render mermaid diagrams near the viewport and release SVG once they leave it.
  useEffect(() => {
    if (block.type !== "mermaid") return

    if (isEditing) {
      setMermaidSvg("")
      setMermaidMinHeight(0)
      return
    }

    // Empty content check
    if (!block.content.trim()) {
      setMermaidSvg(`<p class="text-muted-foreground text-sm italic">（空流程图）</p>`)
      return
    }

    let nearViewport = false
    let cancelled = false
    let renderStarted = false

    const renderDiagram = async () => {
      if (cancelled || renderStarted || !nearViewport) return
      renderStarted = true
      const chartId = `mermaid-wysiwyg-${crypto.randomUUID()}`
      setMermaidSvg(`<p class="text-muted-foreground text-sm">正在渲染流程图...</p>`)

      try {
        const mermaid = await loadMermaid()
        if (cancelled || !nearViewport) return
        ensureMermaidWysiwygInitialized(mermaid)
        const result = await mermaid.render(chartId, block.content)
        if (cancelled || !nearViewport) return
        setMermaidMinHeight(0)
        setMermaidSvg(result.svg)
      } catch (err) {
        if (cancelled || !nearViewport) return
        console.error("[RadishMD] mermaid render error:", err)
        setMermaidMinHeight(0)
        const errorMsg = err instanceof Error ? err.message : String(err)
        setMermaidSvg(`<div class="mermaid-error p-4 rounded-lg border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/20 my-2">
  <p class="text-sm font-medium text-red-600 dark:text-red-400 mb-1">⚠️ 流程图渲染失败</p>
  <p class="text-xs text-red-500/80 mb-2 font-mono">${escapeHtml(errorMsg)}</p>
  <pre class="text-xs text-red-500 whitespace-pre-wrap border-t border-red-200 dark:border-red-800 pt-2 mt-1">${escapeHtml(block.content)}</pre>
</div>`)
      } finally {
        renderStarted = false
      }
    }

    const element = mermaidRef.current
    if (!element) return

    if (typeof IntersectionObserver === "undefined") {
      nearViewport = true
      void renderDiagram()
      return () => { cancelled = true }
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        nearViewport = entry.isIntersecting
        if (nearViewport) {
          void renderDiagram()
        } else {
          const height = element.getBoundingClientRect().height
          if (height > 0) setMermaidMinHeight(height)
          setMermaidSvg("")
        }
      },
      {
        root: element.closest("[data-editor-scroll-container]"),
        rootMargin: "600px 0px",
      },
    )
    observer.observe(element)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [block.type, block.id, block.content, isEditing])

  const handleFocus = useCallback(() => {
    setIsEditing(true)
    onFocus?.(block.id)
  }, [block.id, onFocus])

  const handleBlur = useCallback(() => {
    setIsEditing(false)
    if (contentRef.current !== block.content) {
      onUpdate(block.id, contentRef.current)
    }
    onCommit?.(block.id)
  }, [block.id, block.content, onUpdate, onCommit])

  const handleClick = useCallback(() => {
    if (!isEditing) {
      const marker = headingMarker(block.type)
      if (marker) setEditSource(marker + contentRef.current)
      setIsEditing(true)
    }
    onClick?.(block.id)
  }, [block.id, block.type, isEditing, onClick])

  const publishHeadingSource = useCallback((source: string) => {
    setEditSource(source)
    const stored = storedHeadingContent(block.type, source)
    // shortcut: marker edits stay local until blur, save still writes the previous heading
    if (stored === null) return
    setLocalContent(stored)
    contentRef.current = stored
    onUpdate(block.id, stored)
  }, [block.type, onUpdate])

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = e.target.value
      if (headingMarker(block.type)) {
        publishHeadingSource(newValue)
        return
      }
      setLocalContent(newValue)
      contentRef.current = newValue

      // Keep the document buffer authoritative so an immediate save cannot
      // observe a pending block-local debounce.
      onUpdate(block.id, newValue)
    },
    [block.id, block.type, onUpdate, publishHeadingSource]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Escape") {
        e.preventDefault()
        if (contentRef.current !== block.content) {
          onUpdate(block.id, contentRef.current)
        }
        textareaRef.current?.blur()
        return
      }

      if (e.key === "Tab") {
        e.preventDefault()
        const textarea = e.currentTarget
        const start = textarea.selectionStart
        const end = textarea.selectionEnd
        const value = textarea.value

        const newValue = value.substring(0, start) + "  " + value.substring(end)
        if (headingMarker(block.type)) {
          publishHeadingSource(newValue)
        } else {
          setLocalContent(newValue)
          contentRef.current = newValue
          onUpdate(block.id, newValue)
        }

        requestAnimationFrame(() => {
          textarea.selectionStart = textarea.selectionEnd = start + 2
        })
        return
      }
    },
    [block.id, block.type, block.content, onUpdate, publishHeadingSource]
  )

  // Render content based on block type
  const renderContent = () => {
    if (block.type === "hr") {
      return <hr className="border-border" />
    }

    if (isEditing) {
      return (
        <textarea
          ref={textareaRef}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          onFocus={handleFocus}
          className={cn(
            "w-full bg-transparent outline-none resize-none min-h-[1.5em]",
            (block.type === "code" || block.type === "mermaid") && "font-mono text-sm",
            headingMarker(block.type) && "text-base font-normal",
            "placeholder:text-muted-foreground"
          )}
          style={{ minHeight: "1.5em" }}
          placeholder="输入内容..."
          value={headingMarker(block.type) ? (editSource ?? headingMarker(block.type) + localContent) : localContent}
        />
      )
    }

    // Mermaid diagram render mode
    if (block.type === "mermaid") {
      return (
        <div
          ref={mermaidRef}
          className="mermaid-diagram flex justify-center p-4"
          style={{ minHeight: mermaidMinHeight || undefined }}
          dangerouslySetInnerHTML={mermaidHtml}
        />
      )
    }

    if (!renderedView) return null

    // Special handling for table blocks
    if (renderedView.kind === "table") {
      return (
        <div dangerouslySetInnerHTML={{ __html: renderedView.html }} />
      )
    }

    return (
      <div
        dangerouslySetInnerHTML={{ __html: renderedView.html }}
        className={cn(
          "whitespace-pre-wrap break-words",
          block.type === "code" && "font-mono text-sm bg-muted p-4 rounded-lg overflow-x-auto",
          block.type === "heading1" && "text-3xl font-bold",
          block.type === "heading2" && "text-2xl font-semibold",
          block.type === "heading3" && "text-xl font-semibold",
          block.type === "heading4" && "text-lg font-semibold",
          block.type === "heading5" && "text-base font-semibold",
          block.type === "heading6" && "text-sm font-semibold",
          block.type === "quote" && "italic",
          block.type === "paragraph" && "text-base leading-relaxed",
          block.type === "list" && "text-base leading-relaxed",
          block.type === "ordered" && "text-base leading-relaxed list-decimal",
          block.type === "task" && "text-base leading-relaxed",
          !localContent && "text-muted-foreground"
        )}
      />
    )
  }

  // Get container classes
  const getContainerClass = () => {
    const base = "py-0.5 px-2 -mx-2 rounded transition-colors cursor-text"

    if (block.type === "hr") {
      return "py-4 cursor-pointer"
    }

    if (isActive) {
      return cn(base, "bg-accent/10 ring-2 ring-primary/30")
    }

    return cn(base, "hover:bg-accent/5")
  }

  const getWrapperClass = () => {
    if (block.type === "quote") {
      return "border-l-4 border-primary pl-4 py-1 bg-muted/30 rounded-r"
    }
    return ""
  }

  if (block.type === "hr") {
    return (
      <div
        className={cn(getContainerClass(), isActive && "bg-accent/10 rounded")}
        onClick={handleClick}
      >
        <hr className="border-border" />
      </div>
    )
  }

  if (block.type === "task") {
    return (
      <div
        className={cn("flex items-start gap-3 py-1 group", getContainerClass())}
        onClick={handleClick}
      >
        <button
          type="button"
          className={cn(
            "mt-1.5 w-4 h-4 rounded border-2 flex items-center justify-center transition-colors shrink-0",
            block.checked
              ? "bg-primary border-primary text-primary-foreground"
              : "border-muted-foreground/50 hover:border-primary"
          )}
          onClick={(e) => {
            e.stopPropagation()
            onToggleTask?.(block.id)
          }}
        >
          {block.checked && (
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
            </svg>
          )}
        </button>
        <div className={cn("flex-1", getWrapperClass(), block.checked && "line-through text-muted-foreground")}>
          {renderContent()}
        </div>
      </div>
    )
  }

  if (block.type === "list") {
    return (
      <div
        className={cn("flex items-start gap-3 py-0.5", getContainerClass())}
        onClick={handleClick}
      >
        <span className="mt-2 w-1.5 h-1.5 rounded-full bg-foreground/70 shrink-0" />
        <div className={cn("flex-1", getWrapperClass())}>
          {renderContent()}
        </div>
      </div>
    )
  }

  if (block.type === "ordered") {
    return (
      <div
        className={cn("flex items-start gap-3 py-0.5", getContainerClass())}
        onClick={handleClick}
      >
        <span className="mt-2 w-1.5 h-1.5 rounded-full bg-foreground/70 shrink-0" />
        <div className={cn("flex-1", getWrapperClass())}>
          {renderContent()}
        </div>
      </div>
    )
  }

  if (block.type === "quote") {
    return (
      <div
        className={cn(
          "border-l-4 border-primary pl-4 pr-4 py-2 my-4 bg-muted/30 rounded-r-md",
          isActive && "ring-2 ring-primary/30",
          !isActive && "hover:bg-accent/5"
        )}
        onClick={handleClick}
      >
        {renderContent()}
      </div>
    )
  }

  return (
    <div
      className={cn(getContainerClass(), getWrapperClass())}
      onClick={handleClick}
    >
      {renderContent()}
    </div>
  )
}, (previous, next) => {
  const prevBlock = previous.block
  const nextBlock = next.block
  return previous.isActive === next.isActive &&
    previous.onUpdate === next.onUpdate &&
    previous.onCommit === next.onCommit &&
    previous.onToggleTask === next.onToggleTask &&
    previous.onFocus === next.onFocus &&
    previous.onClick === next.onClick &&
    previous.baseFilePath === next.baseFilePath &&
    prevBlock.id === nextBlock.id &&
    prevBlock.type === nextBlock.type &&
    prevBlock.content === nextBlock.content &&
    prevBlock.language === nextBlock.language &&
    prevBlock.checked === nextBlock.checked
})
