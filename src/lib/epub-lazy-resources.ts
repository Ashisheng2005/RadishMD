import type { Book } from "epubjs"

interface ManifestResource {
  href: string
  type: string
}

interface ResourcesApi {
  assets: ManifestResource[]
  settings: { resolver: (href: string) => string }
  relativeTo: (absolute: string) => string[]
}

interface ArchiveApi {
  getBlob: (url: string) => Promise<Blob | undefined>
  getText: (url: string) => Promise<string | undefined>
}

interface ResourceGeneration {
  cache: Map<string, Promise<string | null>>
  ownedUrls: Set<string>
}

function isRemoteUrl(url: string) {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)
}

/**
 * epub.js normally converts every manifest asset into a Blob URL before the
 * first page. Keep the archive compressed and materialize only the resources
 * referenced by the active section (including its stylesheets).
 */
export class EpubLazyResources {
  private readonly resources: ResourcesApi
  private readonly archive: ArchiveApi
  private readonly generations = new Map<number, ResourceGeneration>()

  constructor(resources: Book["resources"], archive: Book["archive"]) {
    this.resources = resources as unknown as ResourcesApi
    this.archive = archive as unknown as ArchiveApi
  }

  async materialize(sectionIndex: number, sectionUrl: string, content: string) {
    const generation = this.generation(sectionIndex)
    const relativeUrls = this.resources.relativeTo(sectionUrl)
    const referenced = relativeUrls
      .map((relative, index) => ({ relative, index }))
      .filter((item) => Boolean(item.relative) && content.includes(item.relative))
    const urls = await Promise.all(referenced.map((item) => (
      this.ensureResource(item.index, generation, new Set())
    )))

    let output = content
    referenced.forEach((item, position) => {
      const url = urls[position]
      if (url) output = output.split(item.relative).join(url)
    })
    return output
  }

  /** Release resources that belong to sections other than the displayed one. */
  retain(sectionIndex: number) {
    for (const [index, generation] of this.generations) {
      if (index === sectionIndex) continue
      this.disposeGeneration(generation)
      this.generations.delete(index)
    }
  }

  dispose() {
    for (const generation of this.generations.values()) {
      this.disposeGeneration(generation)
    }
    this.generations.clear()
  }

  private generation(sectionIndex: number) {
    let generation = this.generations.get(sectionIndex)
    if (!generation) {
      generation = { cache: new Map(), ownedUrls: new Set() }
      this.generations.set(sectionIndex, generation)
    }
    return generation
  }

  private disposeGeneration(generation: ResourceGeneration) {
    for (const url of generation.ownedUrls) URL.revokeObjectURL(url)
    generation.ownedUrls.clear()
    generation.cache.clear()
  }

  private ensureResource(index: number, generation: ResourceGeneration, stack: Set<string>) {
    const asset = this.resources.assets[index]
    if (!asset) return Promise.resolve(null)
    const absolute = this.resources.settings.resolver(asset.href)
    if (isRemoteUrl(absolute) || stack.has(absolute)) return Promise.resolve(null)
    const cached = generation.cache.get(absolute)
    if (cached) return cached

    const nextStack = new Set(stack).add(absolute)
    const pending = asset.type === "text/css"
      ? this.createStylesheet(absolute, generation, nextStack)
      : this.createAssetUrl(absolute, generation)
    generation.cache.set(absolute, pending)
    return pending
  }

  private async createAssetUrl(absolute: string, generation: ResourceGeneration) {
    try {
      const blob = await this.archive.getBlob(absolute)
      if (!blob) return null
      const url = URL.createObjectURL(blob)
      generation.ownedUrls.add(url)
      return url
    } catch (error) {
      console.warn("[RadishMD][epub] resource load failed", absolute, error)
      return null
    }
  }

  private async createStylesheet(absolute: string, generation: ResourceGeneration, stack: Set<string>) {
    try {
      const css = await this.archive.getText(absolute)
      if (!css) return null
      const relativeUrls = this.resources.relativeTo(absolute)
      const referenced = relativeUrls
        .map((relative, index) => ({ relative, index }))
        .filter((item) => Boolean(item.relative) && css.includes(item.relative))
      const urls = await Promise.all(referenced.map((item) => (
        this.ensureResource(item.index, generation, stack)
      )))
      let output = css
      referenced.forEach((item, position) => {
        const url = urls[position]
        if (url) output = output.split(item.relative).join(url)
      })
      const url = URL.createObjectURL(new Blob([output], { type: "text/css" }))
      generation.ownedUrls.add(url)
      return url
    } catch (error) {
      console.warn("[RadishMD][epub] stylesheet load failed", absolute, error)
      return null
    }
  }
}
