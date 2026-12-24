export interface PreviewNavigation {
  scrollToSourceLine: (lineIndex: number) => boolean
  sourceLineAtScrollTop: (scrollTop: number) => number | null
}

let currentNavigation: PreviewNavigation | null = null

export function registerPreviewNavigation(navigation: PreviewNavigation) {
  currentNavigation = navigation
  return () => {
    if (currentNavigation === navigation) currentNavigation = null
  }
}

export function scrollPreviewToSourceLine(lineIndex: number) {
  return currentNavigation?.scrollToSourceLine(lineIndex) ?? false
}

export function previewSourceLineAtScrollTop(scrollTop: number) {
  return currentNavigation?.sourceLineAtScrollTop(scrollTop) ?? null
}
