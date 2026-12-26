import JSZip from "jszip/dist/jszip.js"

export const MAX_EPUB_ENTRIES = 5000
export const MAX_EPUB_UNCOMPRESSED_BYTES = 512 * 1024 * 1024

interface EpubLimits {
  maxEntries?: number
  maxUncompressedBytes?: number
}

export async function validateEpubArchive(data: ArrayBuffer, limits: EpubLimits = {}) {
  const maxEntries = limits.maxEntries ?? MAX_EPUB_ENTRIES
  const maxBytes = limits.maxUncompressedBytes ?? MAX_EPUB_UNCOMPRESSED_BYTES
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(data)
  } catch {
    throw new Error("文件不是有效的 EPUB 压缩包，可能已损坏。")
  }

  const entries = Object.values(zip.files)
  if (entries.length > maxEntries) {
    throw new Error(`EPUB 内文件数量超过 ${maxEntries} 个上限`)
  }

  let totalBytes = 0
  for (const entry of entries) {
    if (entry.dir) continue
    // JSZip retains the central-directory size here; loadAsync does not inflate entries.
    const size = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data?.uncompressedSize
    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
      totalBytes += size
    }
    if (totalBytes > maxBytes) {
      throw new Error(`EPUB 解压后内容超过 ${Math.ceil(maxBytes / 1024 / 1024)} MB 上限`)
    }
  }
}
