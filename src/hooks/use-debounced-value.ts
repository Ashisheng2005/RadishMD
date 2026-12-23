import { useEffect, useState } from "react"
import { useEditorStore } from "@/lib/editor-store"

export function useDebouncedValue<T>(value: T, delay: number) {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    if (Object.is(value, debounced)) return
    const timer = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timer)
  }, [value, delay, debounced])

  return debounced
}

// Subscribes to document content without re-rendering on every keystroke.
// Derived UI (outline, section rail) updates once typing pauses.
export function useDebouncedDocumentContent(enabled: boolean, delay: number, resetKey?: string | null) {
  const [content, setContent] = useState(() => enabled ? useEditorStore.getState().content : "")

  useEffect(() => {
    if (!enabled) {
      setContent("")
      return
    }

    let timer: number | null = null
    let latest = useEditorStore.getState().content
    setContent(latest)

    const unsubscribe = useEditorStore.subscribe((state) => {
      if (state.content === latest) return
      latest = state.content
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        setContent(latest)
      }, delay)
    })

    return () => {
      if (timer !== null) window.clearTimeout(timer)
      unsubscribe()
    }
  }, [enabled, delay, resetKey])

  return content
}
