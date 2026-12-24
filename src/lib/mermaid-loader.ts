type Mermaid = (typeof import("mermaid"))["default"]

let mermaidPromise: Promise<Mermaid> | null = null

export function loadMermaid(): Promise<Mermaid> {
  mermaidPromise ??= import("mermaid").then((module) => module.default)
  return mermaidPromise
}
