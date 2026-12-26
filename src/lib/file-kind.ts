export type FileKind = "markdown" | "text" | "pdf" | "epub" | "other"

export function getFileKind(filePath?: string): FileKind {
  const extension = filePath?.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() ?? ""
  if (extension === "pdf") return "pdf"
  if (extension === "epub") return "epub"
  if (extension === "md" || extension === "markdown") return "markdown"
  if (["txt", "text", "json", "jsonc", "yaml", "yml", "toml", "csv", "log", "xml", "ini", "env"].includes(extension)) {
    return "text"
  }
  return "other"
}
