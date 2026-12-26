import { lazy, Suspense } from "react"
import { LoaderCircle } from "lucide-react"
import { useShallow } from "zustand/react/shallow"
import { useEditorStore } from "@/lib/editor-store"
import { SplitEditor } from "./split-editor"
import { WysiwygEditor } from "./wysiwyg-editor"

const EpubReader = lazy(() => import("./epub-reader").then((module) => ({ default: module.EpubReader })))

export function EditorArea() {
  const { editMode, contentType } = useEditorStore(useShallow((state) => ({
    editMode: state.editMode,
    contentType: state.contentType,
  })))

  // PDF files always use SplitEditor with render mode
  if (contentType === "pdf") {
    return <SplitEditor />
  }
  if (contentType === "epub") {
    return (
      <Suspense fallback={<div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="h-4 w-4 animate-spin" />正在加载 EPUB 阅读器…</div>}>
        <EpubReader />
      </Suspense>
    )
  }

  return editMode === "split" ? <SplitEditor /> : <WysiwygEditor />
}
