import { buildImageTag, parseImageReference } from "@/lib/image-utils"
import { renderCodeBlockHtml } from "@/lib/code-highlighting"
import { parseMarkdownHeadingLine } from "@/lib/heading-utils"
import { renderMarkdownEmphasis, splitMarkdownTableRow } from "@/lib/markdown-inline-utils"

export interface MarkdownRenderChunk {
  key: string
  html: string
  sourceLine: number
}

interface MarkdownBlock {
  type: "paragraph" | "heading1" | "heading2" | "heading3" | "heading4" | "heading5" | "heading6" | "code" | "quote" | "list" | "ordered" | "task" | "hr" | "table" | "mermaid"
  content: string
  sourceLine: number
  checked?: boolean
  language?: string
  order?: number
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

// Placeholder markers for math formulas - these are replaced in main thread
const MATH_INLINE_PLACEHOLDER = (formula: string) => `%%MATH_INLINE:${encodeURIComponent(formula)}%%`
const MATH_BLOCK_PLACEHOLDER = (formula: string) => `<div class="katex-display" data-math-block="${encodeURIComponent(formula)}"></div>`

// Mermaid placeholder - replaced in main thread
const MERMAID_PLACEHOLDER = (id: string, content: string) =>
  `<div class="mermaid-diagram" data-mermaid-id="${id}" data-mermaid-content="${encodeURIComponent(content)}"></div>`

function hashString(value: string) {
  let hash = 2166136261

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24)
  }

  return (hash >>> 0).toString(36)
}

function isTableSeparatorLine(line: string) {
  const trimmed = line.trim()

  if (!trimmed.includes("|")) {
    return false
  }

  const cells = splitMarkdownTableRow(trimmed)

  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
}

function isTableRowLine(line: string) {
  return line.includes("|") && line.trim().length > 0
}

function parseTableMarkdownToHtml(content: string, baseFilePath?: string | null) {
  const lines = content.split("\n").filter((line) => line.trim().length > 0)

  if (lines.length < 2 || !isTableSeparatorLine(lines[1])) {
    return `<div class="rounded-lg border border-border bg-muted/20 p-3 font-mono text-sm whitespace-pre-wrap">${escapeHtml(content)}</div>`
  }

  const headerCells = splitMarkdownTableRow(lines[0])
    .map((cell) => `<th class="border border-border px-3 py-2 text-left font-medium bg-muted">${renderInlineMarkdown(cell.trim(), baseFilePath)}</th>`)
    .join("")

  const bodyRows = lines.slice(2).map((row) => {
    const cells = splitMarkdownTableRow(row)
      .map((cell) => `<td class="border border-border px-3 py-2 align-top">${renderInlineMarkdown(cell.trim(), baseFilePath)}</td>`)
      .join("")

    return `<tr>${cells}</tr>`
  }).join("")

  return `<div class="overflow-x-auto rounded-lg border border-border bg-background"><table class="w-full border-collapse text-sm"><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`
}

function renderPlainText(text: string) {
  return escapeHtml(text.replace(/\r\n?/g, "\n")).replace(/\n/g, "<br>")
}

function parseMarkdownToBlocks(markdown: string): MarkdownBlock[] {
  // Normalize line endings to handle CRLF files
  const normalizedMarkdown = markdown.replace(/\r\n?/g, "\n")
  const lines = normalizedMarkdown.split("\n")
  const blocks: MarkdownBlock[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]

    const trimmedLine = line.trim()

    if (trimmedLine.startsWith("```")) {
      const language = trimmedLine.slice(3).trim()
      const codeLines: string[] = []
      const sourceLine = index
      index += 1

      while (index < lines.length && !lines[index].trim().startsWith("```")) {
        codeLines.push(lines[index])
        index += 1
      }

      // Mermaid diagrams are handled separately with placeholder
      if (language === "mermaid") {
        blocks.push({ type: "mermaid" as const, content: codeLines.join("\n"), sourceLine })
      } else {
        blocks.push({ type: "code", content: codeLines.join("\n"), language, sourceLine })
      }
      index += 1
      continue
    }

    // Block math formula $$ ... $$ (multiline support)
    // Matches $$ at start of line (allowing blank line after), collecting until $$
    const mathStartTrimmed = line.trim()
    if (mathStartTrimmed === "$$") {
      const formulaLines: string[] = []
      let j = index + 1
      while (j < lines.length && lines[j].trim() !== "$$") {
        formulaLines.push(lines[j])
        j++
      }
      // Only treat as math block if we found closing $$
      if (j < lines.length && lines[j].trim() === "$$") {
        blocks.push({ type: "paragraph", content: `$$MATH$$:${formulaLines.join("\n")}`, sourceLine: index })
        index = j + 1
        continue
      }
    }

    if (line.match(/^---+$/)) {
      blocks.push({ type: "hr", content: "", sourceLine: index })
      index += 1
      continue
    }

    const headingMatch = parseMarkdownHeadingLine(line)
    if (headingMatch) {
      blocks.push({ type: `heading${headingMatch.level}` as MarkdownBlock["type"], content: headingMatch.text, sourceLine: index })
      index += 1
      continue
    }

    const taskMatch = line.match(/^-\s+\[([ x])\]\s+(.*)$/)
    if (taskMatch) {
      blocks.push({ type: "task", content: taskMatch[2], checked: taskMatch[1] === "x", sourceLine: index })
      index += 1
      continue
    }

    const listMatch = line.match(/^-\s+(.*)$/)
    if (listMatch) {
      let content = listMatch[1]
      // Collect continuation lines (indented lines that are part of this list item)
      let j = index + 1
      while (j < lines.length) {
        const nextLine = lines[j]
        const nextTrimmed = nextLine.trim()
        // Continuation line: starts with 2+ spaces/tabs
        // But not a code block start/end marker
        if (/^[ \t]{2,}/.test(nextLine) && !nextTrimmed.startsWith("```")) {
          content += "\n" + nextLine.replace(/^[ \t]+/, "")
          j++
        } else {
          break
        }
      }
      blocks.push({ type: "list", content, sourceLine: index })
      index = j
      continue
    }

    const orderedMatch = line.match(/^(\d+)\.\s+(.*)$/)
    if (orderedMatch) {
      let content = orderedMatch[2]
      // Collect continuation lines (indented lines that are part of this list item)
      let j = index + 1
      while (j < lines.length) {
        const nextLine = lines[j]
        const nextTrimmed = nextLine.trim()
        // Continuation line: starts with 2+ spaces/tabs
        // But not a code block start/end marker
        if (/^[ \t]{2,}/.test(nextLine) && !nextTrimmed.startsWith("```")) {
          content += "\n" + nextLine.replace(/^[ \t]+/, "")
          j++
        } else {
          break
        }
      }
      const order = Number(orderedMatch[1])
      blocks.push({ type: "ordered", content, sourceLine: index, order: Number.isSafeInteger(order) && order > 0 ? order : 1 })
      index = j
      continue
    }

    const quoteMatch = line.match(/^>\s*(.*)$/)
    if (quoteMatch) {
      let content = quoteMatch[1]
      let j = index + 1
      // Collect continuation blockquote lines (including empty lines)
      while (j < lines.length) {
        const nextLine = lines[j]
        if (nextLine.trim() === "") {
          // A blank line ends the quote unless another quote line follows.
          if (j + 1 < lines.length && /^>\s*/.test(lines[j + 1])) {
            content += "\n"
            j++
          } else {
            break
          }
        } else {
          const nextQuoteMatch = nextLine.match(/^>\s*(.*)$/)
          if (nextQuoteMatch) {
            content += "\n" + nextQuoteMatch[1]
            j++
          } else {
            break
          }
        }
      }
      blocks.push({ type: "quote", content, sourceLine: index })
      index = j
      continue
    }

    if (index + 1 < lines.length && isTableRowLine(line) && isTableSeparatorLine(lines[index + 1])) {
      const tableLines: string[] = [line, lines[index + 1]]
      index += 2

      while (index < lines.length && isTableRowLine(lines[index])) {
        tableLines.push(lines[index])
        index += 1
      }

      blocks.push({ type: "table", content: tableLines.join("\n"), sourceLine: index - tableLines.length })
      continue
    }

    if (line.trim() === "") {
      index += 1
      continue
    }

    const paragraphLines: string[] = [line]
    index += 1

    while (index < lines.length) {
      const nextLine = lines[index]
      if (nextLine.trim() === "") break
      if (nextLine.startsWith("```")) break
      if (nextLine.match(/^---+$/)) break
      if (parseMarkdownHeadingLine(nextLine)) break
      if (nextLine.match(/^-\s/)) break
      if (nextLine.match(/^\d+\.\s/)) break
      if (nextLine.match(/^>\s/)) break
      if (isTableRowLine(nextLine)) break
      paragraphLines.push(nextLine)
      index += 1
    }

    blocks.push({ type: "paragraph", content: paragraphLines.join("\n"), sourceLine: index - paragraphLines.length })
  }

  if (blocks.length === 0) {
    blocks.push({ type: "paragraph", content: "", sourceLine: 0 })
  }

  return blocks
}

function renderInlineMarkdown(text: string, baseFilePath?: string | null): string {
  let result = text
  const codePlaceholders: string[] = []
  const imagePlaceholders: string[] = []
  const hrefPlaceholders: string[] = []

  const trimmedText = text.trim()
  const parsedImageReference = parseImageReference(trimmedText, true)
  if (parsedImageReference) {
    return buildImageTag(parsedImageReference.src, parsedImageReference.alt, baseFilePath)
  }

  // For URLs with &, we need to escape them as &amp; but not double-escape
  // Strategy: replace & with a temp marker before HTML escaping, restore after
  const AMP_PLACEHOLDER = "\x00AMP\x00"
  result = result.replace(/`([^`]+)`/g, (_match, code) => {
    const key = `\x00CODE:${codePlaceholders.length}\x00`
    codePlaceholders.push(`<code class="bg-muted px-1.5 py-0.5 rounded text-sm font-mono text-primary">${escapeHtml(code)}</code>`)
    return key
  })
  result = result.replace(/&(?!amp;)/g, AMP_PLACEHOLDER)

  // Now HTML escape
  result = result.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

  // Restore & that wasn't part of &amp;
  result = result.replace(new RegExp(AMP_PLACEHOLDER, 'g'), "&amp;")

  // Now process images in the escaped text
  // The captured URL may contain &amp; which we need to decode before passing to buildImageTag
  function decodeUrl(url: string): string {
    return url.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  }

  // Hold the tag until after emphasis. _title_ in a path would otherwise split the <img>.
  result = result.replace(
    /!\[([^\]]*)\]\((&lt;[\s\S]*?&gt;|[^)]+)\)/g,
    (_match, alt, src) => {
      const key = `\x00IMG:${imagePlaceholders.length}\x00`
      imagePlaceholders.push(buildImageTag(decodeUrl(src), alt || "图片", baseFilePath))
      return key
    }
  )

  // Hold the destination until after emphasis. _title_ in a URL would otherwise become italic.
  result = result.replace(/(\[[^\]]+\]\()(&lt;[\s\S]*?&gt;|[^)]+)(\))/g, (_match, open, href, close) => {
    const key = `\x00HREF:${hrefPlaceholders.length}\x00`
    hrefPlaceholders.push(href)
    return `${open}${key}${close}`
  })

  // Process other markdown
  result = renderMarkdownEmphasis(result)
  // Inline math $...$
  result = result.replace(/\$([^$\n]+)\$/g, (_match, formula) => MATH_INLINE_PLACEHOLDER(formula))
  // After emphasis and math, so their newline guards still see a real newline.
  result = result.replace(/\n/g, "<br>")
  result = result.replace(/\x00HREF:(\d+)\x00/g, (_match, index) => hrefPlaceholders[Number(index)] ?? "")
  result = result.replace(/\[([^\]]+)\]\((&lt;[\s\S]*?&gt;|[^)]+)\)/g, (_match, label, href) => {
    const destination = href.startsWith("&lt;") && href.endsWith("&gt;") ? href.slice(4, -4) : href
    const safeDestination = destination.replace(/"/g, "&quot;")
    return `<a href="${safeDestination}" class="text-primary underline underline-offset-2 cursor-pointer">${label}</a>`
  })
  result = result.replace(/\x00IMG:(\d+)\x00/g, (_match, index) => imagePlaceholders[Number(index)] ?? "")
  result = result.replace(/\x00CODE:(\d+)\x00/g, (_match, index) => codePlaceholders[Number(index)] ?? "")

  return result
}

function renderMarkdownBlockToHtml(block: MarkdownBlock, activeFilePath?: string | null) {
  switch (block.type) {
    case "heading1":
      return `<h1 class="text-2xl font-bold mt-8 mb-4 text-foreground">${renderInlineMarkdown(block.content, activeFilePath)}</h1>`
    case "heading2":
      return `<h2 class="text-xl font-semibold mt-8 mb-4 text-foreground border-b border-border pb-2">${renderInlineMarkdown(block.content, activeFilePath)}</h2>`
    case "heading3":
      return `<h3 class="text-lg font-semibold mt-6 mb-3 text-foreground">${renderInlineMarkdown(block.content, activeFilePath)}</h3>`
    case "heading4":
      return `<h4 class="text-base font-semibold mt-6 mb-3 text-foreground">${renderInlineMarkdown(block.content, activeFilePath)}</h4>`
    case "heading5":
      return `<h5 class="text-sm font-semibold mt-6 mb-2 text-foreground">${renderInlineMarkdown(block.content, activeFilePath)}</h5>`
    case "heading6":
      return `<h6 class="text-sm font-semibold mt-6 mb-2 text-foreground">${renderInlineMarkdown(block.content, activeFilePath)}</h6>`
    case "code":
      return renderCodeBlockHtml(block.content, block.language)
    case "mermaid":
      return MERMAID_PLACEHOLDER(`mermaid-${block.sourceLine}`, block.content)
    case "quote":
      return `<blockquote class="border-l-4 border-primary pl-4 py-2 my-4 bg-muted/50 rounded-r-md text-muted-foreground italic">${renderInlineMarkdown(block.content, activeFilePath)}</blockquote>`
    case "list":
      return `<ul class="my-3 pl-6 list-disc"><li class="leading-relaxed">${renderInlineMarkdown(block.content, activeFilePath)}</li></ul>`
    case "ordered":
      return `<ol start="${block.order || 1}" class="my-3 pl-6 list-decimal"><li class="leading-relaxed">${renderInlineMarkdown(block.content, activeFilePath)}</li></ol>`
    case "task":
      return `<ul class="my-3 pl-6 list-disc"><li class="flex items-start gap-2 leading-relaxed"><input type="checkbox" ${block.checked ? "checked" : ""} disabled class="mt-1 rounded border-border" /><span class="${block.checked ? "line-through text-muted-foreground" : ""}">${renderInlineMarkdown(block.content, activeFilePath)}</span></li></ul>`
    case "hr":
      return '<hr class="my-8 border-border" />'
    case "table":
      return parseTableMarkdownToHtml(block.content, activeFilePath)
    case "paragraph": {
      const trimmed = block.content.trim()
      const parsedImageReference = parseImageReference(trimmed, true)

      if (parsedImageReference) {
        return buildImageTag(parsedImageReference.src, parsedImageReference.alt, activeFilePath)
      }

      // Block math formula $$
      if (block.content.startsWith("$$MATH$$:")) {
        const formula = block.content.slice(9)
        return MATH_BLOCK_PLACEHOLDER(formula)
      }

      if (!trimmed) {
        return ""
      }

      if (block.content.startsWith("<")) {
        return block.content
      }

      return `<p class="my-3 leading-relaxed">${renderInlineMarkdown(block.content, activeFilePath)}</p>`
    }
    default:
      return renderPlainText(block.content)
  }
}

export function renderMarkdownToHtmlChunks(
  content: string,
  activeFilePath?: string | null,
  cache: Map<string, string> = new Map(),
) {
  const blocks = parseMarkdownToBlocks(content)
  const signatureCount = new Map<string, number>()

  return blocks
    .map((block) => {
      const signature = hashString([
        block.type,
        block.checked ? "1" : "0",
        String(block.order || ""),
        block.language || "",
        block.content,
        activeFilePath || "",
      ].join("\u0000"))

      const occurrence = signatureCount.get(signature) ?? 0
      signatureCount.set(signature, occurrence + 1)

      // Mermaid IDs must be stable across line shifts and unique for repeated diagrams.
      let html = block.type === "mermaid"
        ? MERMAID_PLACEHOLDER(`mermaid-${signature}-${occurrence}`, block.content)
        : cache.get(signature)
      if (html === undefined) {
        html = renderMarkdownBlockToHtml(block, activeFilePath)
        cache.set(signature, html)
      }

      return {
        key: `${signature}:${occurrence}`,
        html,
        sourceLine: block.sourceLine,
      }
    })
    .filter((chunk) => chunk.html.length > 0)
}

export function renderMarkdownToHtml(content: string, activeFilePath?: string | null) {
  return renderMarkdownToHtmlChunks(content, activeFilePath)
    .map((chunk) => chunk.html)
    .join("")
}
