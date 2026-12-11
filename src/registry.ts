import * as core from '@actions/core'
import {z} from 'zod'
import {DockerAuth} from './auth.js'
import {readBodyWithLimit} from './token-utils.js'

export interface Image {
  repository: string
  tag: string
}

// ─── OCI / Docker registry response schemas ───────────────────────────────────

// Registry-controlled strings are logged and emitted in the diff-images/diff-json
// outputs, so restrict them to plain token characters (no commas, whitespace,
// newlines, or slashes to corrupt those formats). Array caps bound the per-entry
// fetch loop in imageInfoFromManifestList against hostile or broken responses.
const PlatformFieldSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)
// Optional platform metadata: some registries emit present-but-empty variant/
// os.version, which downstream code already treats as absent (e.g. the arm64
// -> v8 variant fallback), so allow "" here. os.version is implementation-
// defined, so allow any characters except the output delimiters (comma,
// slash, whitespace, control characters).
const OptionalVariantSchema = z.string().regex(/^[A-Za-z0-9._-]{0,64}$/)
const OsVersionSchema = z.string().regex(/^[^\s,/\p{Cc}]{0,64}$/u)
// OCI digest grammar (image-spec descriptor.md): algorithm is `[a-z0-9]+`
// groups joined by [+._-], the encoded part is [a-zA-Z0-9=_-]+ — e.g.
// `sha256+b64u:...==`. Length-capped on the encoded part.
const DigestSchema = z.string().regex(/^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[a-zA-Z0-9=_-]{1,128}$/)

/**
 * A single entry inside a manifest list / OCI image index.
 * `platform` is optional per the OCI image-index spec (nested indexes, referrer manifests, etc.)
 */
const ManifestEntrySchema = z.object({
  digest: DigestSchema,
  platform: z
    .object({
      architecture: PlatformFieldSchema,
      os: PlatformFieldSchema,
      variant: OptionalVariantSchema.optional(),
      'os.version': OsVersionSchema.optional(),
    })
    .optional(),
})

/** Docker manifest list (schema v2) or OCI image index. */
const ManifestListSchema = z.object({
  manifests: z.array(ManifestEntrySchema).max(256),
})

/** Docker v2 / OCI single-platform manifest — only the fields we need. */
const SingleManifestSchema = z.object({
  config: z.object({
    digest: DigestSchema,
  }),
  layers: z
    .array(z.object({digest: DigestSchema}))
    .max(4096)
    .optional(),
})

/** Blob config (image config JSON) — only the fields we need. */
const BlobConfigSchema = z.object({
  architecture: PlatformFieldSchema,
  os: PlatformFieldSchema,
  variant: OptionalVariantSchema.optional(),
  'os.version': OsVersionSchema.optional(),
})

/** Manifest returned by a per-digest fetch — only the layers array. */
const LayersManifestSchema = z.object({
  layers: z
    .array(z.object({digest: DigestSchema}))
    .max(4096)
    .optional(),
})

// ─── Inferred types ────────────────────────────────────────────────────────────

type ManifestList = z.infer<typeof ManifestListSchema>
type SingleManifest = z.infer<typeof SingleManifestSchema>
type BlobConfig = z.infer<typeof BlobConfigSchema>
type LayersManifest = z.infer<typeof LayersManifestSchema>

// ─── Shared helpers ────────────────────────────────────────────────────────────

interface FetchResult {
  headers: Record<string, string>
  data: unknown
}

export interface ImageInfo {
  os: string
  architecture: string
  variant?: string
  /** Windows OS version (`os.version` in the manifest), e.g. `10.0.20348`. */
  version?: string
  digest: string
  layers: string[]
}

export type ImageMap = Map<string, ImageInfo>

/** Generates a stable map key for an {@link ImageInfo} from its os, architecture, variant, and version. */
function generateKey(obj: ImageInfo): string {
  return [obj.os.toLowerCase(), obj.architecture.toLowerCase(), (obj.variant || '').toLowerCase(), obj.version || ''].join('|')
}

/** Encodes one URL path segment; keeps ':' (legal in a segment and required in digests). */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/** Encodes a repository path segment by segment, preserving the '/' separators. */
function encodeRepository(repository: string): string {
  return repository.split('/').map(encodeSegment).join('/')
}

/** A manifest-list entry with a usable platform, before its layers are fetched. */
interface ManifestListEntry {
  digest: string
  architecture: string
  os: string
  variant?: string
  version?: string
}

/** Determines list-vs-single kind from the content-type, falling back to the body shape. */
function manifestKind(contentType: string | undefined, data: unknown): 'list' | 'single' | undefined {
  const ct = contentType?.toLowerCase()
  if (
    ct?.startsWith('application/vnd.docker.distribution.manifest.list.v2+json') ||
    ct?.startsWith('application/vnd.oci.image.index.v1+json')
  ) {
    return 'list'
  }
  if (
    ct?.startsWith('application/vnd.docker.distribution.manifest.v2+json') ||
    ct?.startsWith('application/vnd.oci.image.manifest.v1+json')
  ) {
    return 'single'
  }
  return bodyKind(data)
}

/** Guesses list-vs-single manifest kind from the body shape, for registries with a missing/odd content-type. */
function bodyKind(data: unknown): 'list' | 'single' | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  if ('manifests' in data) return 'list'
  if ('config' in data || 'layers' in data) return 'single'
  return undefined
}

/**
 * Parses `data` with the given Zod schema and rethrows any ZodError as a plain Error
 * that includes the context URL and a human-readable issue summary.
 */
function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown, url: string): T {
  const result = schema.safeParse(data)
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid registry response from ${url}: ${issues}`, {cause: result.error})
  }
  return result.data
}

// ─── Custom errors ─────────────────────────────────────────────────────────────

/** Thrown when a registry responds with HTTP 404 (image or tag not found). */
export class NotFoundError extends Error {
  constructor(url: string, status = 404) {
    super(`Image not found: ${url} (status: ${status})`)
    this.name = 'NotFoundError'
  }
}

// ─── Abstract base class ────────────────────────────────────────────────────────

/** Abstract base class for container registry clients. */
export abstract class ContainerRegistry {
  constructor(protected baseUrl: string) {}

  /** Returns a bearer token scoped to pull access for the given repository. */
  protected abstract getToken(repository: string): Promise<string>

  /** Returns stored Docker credentials for this registry, or undefined for anonymous access. */
  protected abstract getCredentials(): DockerAuth | undefined

  /**
   * Fetches the layer digests for the manifest identified by `digest`.
   */
  protected async getLayers(digest: string, repo: string, token: string): Promise<string[]> {
    const url = `https://${this.baseUrl}${encodeRepository(repo)}/manifests/${encodeSegment(digest)}`
    const headers = {
      Accept: 'application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json',
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
    }

    const fetchResult = await this.fetch(url, headers)
    const parsed: LayersManifest = parseOrThrow(LayersManifestSchema, fetchResult.data, url)
    return (parsed.layers ?? []).map((layer) => layer.digest)
  }

  /**
   * Performs a fetch against the registry API and returns parsed JSON along with response headers.
   * @param throwNotFound When true, an HTTP 404 response throws {@link NotFoundError} instead of a
   *   plain Error. Only the initial tag-manifest fetch should pass `true`; blob and per-digest
   *   fetches should leave this as the default `false` so a 404 there fails the action rather than
   *   being misclassified as "image does not exist".
   * @throws {NotFoundError} on HTTP 404 when `throwNotFound` is true
   * @throws {Error} on network failure, non-2xx status, or unparsable JSON response
   */
  protected async fetch(url: string, headers?: Record<string, string>, throwNotFound = false): Promise<FetchResult> {
    let response: Response
    try {
      response = await globalThis.fetch(url, {headers, signal: AbortSignal.timeout(30_000)})
    } catch (e) {
      throw new Error(`Failed to fetch ${url}: ${e instanceof Error ? e.message : String(e)}`, {cause: e})
    }
    if (response.status === 404 && throwNotFound) {
      throw new NotFoundError(url)
    }
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`)
    }
    let body: string
    try {
      body = await readBodyWithLimit(response)
    } catch (e) {
      throw new Error(
        `Failed to read response body from ${url} (status: ${response.status}): ${e instanceof Error ? e.message : String(e)}`,
        {cause: e},
      )
    }
    let data: unknown
    try {
      data = JSON.parse(body) as unknown
    } catch (e) {
      throw new Error(
        `Failed to parse JSON response from ${url} (status: ${response.status}, content-type: ${response.headers.get('content-type')}): ${e instanceof Error ? e.message : String(e)}`,
        {cause: e},
      )
    }
    const headersObj = Object.fromEntries(response.headers.entries())
    if (core.isDebug()) {
      core.startGroup('Fetch response')
      core.info(`Fetching ${url}`)
      core.info(`Response status: ${response.status}`)
      core.info(`Response headers: ${JSON.stringify(headersObj, null, 2)}`)
      core.info(`Response data: ${JSON.stringify(data, null, 2)}`)
      core.endGroup()
    }
    return {
      headers: headersObj,
      data,
    }
  }

  /**
   * Fetches the manifest for the given image and returns a map of platform key → {@link ImageInfo},
   * including layer digests for each platform. Supports manifest lists, OCI image indexes,
   * and single-platform manifests.
   * @throws {Error} if the content type is unsupported or a required header/field is missing
   */
  async getImageInfo(image: Image): Promise<ImageMap> {
    core.debug(`Fetching token for repository: ${image.repository}`)
    const token = await this.getToken(image.repository)
    const url = `https://${this.baseUrl}${encodeRepository(image.repository)}/manifests/${encodeSegment(image.tag)}`
    const headers = {
      Accept:
        'application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json',
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
    }

    core.debug(`Fetching manifest for image: ${image.repository}:${image.tag}`)
    const fetchResult = await this.fetch(url, headers, true)
    const contentType = fetchResult.headers['content-type']

    core.debug(`Content type: ${contentType}`)
    core.debug(`Docker content digest: ${fetchResult.headers['docker-content-digest']}`)

    const kind = manifestKind(contentType, fetchResult.data)
    if (kind === 'list') {
      return this.imageInfoFromManifestList(fetchResult.data, url, image, token)
    }
    if (kind === 'single') {
      return this.imageInfoFromSingleManifest(fetchResult.data, url, image, token, fetchResult.headers['docker-content-digest'])
    }
    throw new Error(`Unsupported content type: ${contentType}`)
  }

  private async imageInfoFromManifestList(data: unknown, url: string, image: Image, token: string): Promise<ImageMap> {
    core.debug(`Processing manifest list for image: ${image.repository}:${image.tag}`)
    const manifestList: ManifestList = parseOrThrow(ManifestListSchema, data, url)

    // Skip entries with no platform (e.g. nested index entries) or unknown platform (e.g. BuildKit attestations)
    const usable: ManifestListEntry[] = []
    for (const manifest of manifestList.manifests) {
      core.debug(`Processing manifest: ${JSON.stringify(manifest, null, 2)}`)
      const platform = manifest.platform
      if (!platform || platform.architecture === 'unknown') {
        continue
      }
      usable.push({
        digest: manifest.digest,
        architecture: platform.architecture,
        os: platform.os,
        variant: platform.variant,
        version: platform['os.version'],
      })
    }
    if (usable.length === 0) {
      throw new Error(`No usable platforms in manifest list for ${image.repository}:${image.tag} from ${url}`)
    }

    const fetchEntry = async (entry: ManifestListEntry): Promise<ImageInfo> => ({
      architecture: entry.architecture,
      digest: entry.digest,
      os: entry.os,
      variant: entry.variant ? entry.variant : entry.architecture.toLowerCase() === 'arm64' ? 'v8' : undefined,
      version: entry.version,
      layers: await this.getLayers(entry.digest, image.repository, token),
    })
    // Fetch in small parallel batches: faster than sequential, gentler on rate limits.
    const entries: ImageInfo[] = []
    for (let i = 0; i < usable.length; i += 4) {
      entries.push(...(await Promise.all(usable.slice(i, i + 4).map(fetchEntry))))
    }

    const imagesInfo = new Map<string, ImageInfo>()
    for (const imageInfo of entries) {
      core.debug(`Generated imageInfo: ${JSON.stringify(imageInfo, null, 2)}`)
      imagesInfo.set(generateKey(imageInfo), imageInfo)
    }
    core.debug(`Found ${imagesInfo.size} images in manifest list for ${image.repository}:${image.tag}`)
    core.debug(`Images: ${JSON.stringify(Array.from(imagesInfo.values()), null, 2)}`)
    return imagesInfo
  }

  private async imageInfoFromSingleManifest(
    data: unknown,
    url: string,
    image: Image,
    token: string,
    dockerContentDigest: string | undefined,
  ): Promise<ImageMap> {
    core.debug(`Processing single manifest for image: ${image.repository}:${image.tag}`)
    if (!dockerContentDigest) {
      throw new Error(`Missing docker-content-digest header for ${image.repository}:${image.tag}`)
    }
    const singleManifest: SingleManifest = parseOrThrow(SingleManifestSchema, data, url)
    const blobUrl = `https://${this.baseUrl}${encodeRepository(image.repository)}/blobs/${encodeSegment(singleManifest.config.digest)}`
    const blobHeaders = {
      Accept: 'application/vnd.docker.container.image.v1+json,application/vnd.oci.image.config.v1+json',
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
    }
    const blobFetchResult = await this.fetch(blobUrl, blobHeaders)
    const blobConfig: BlobConfig = parseOrThrow(BlobConfigSchema, blobFetchResult.data, blobUrl)

    const {architecture, os, variant} = blobConfig
    const version = blobConfig['os.version']
    core.debug(`Manifest for ${image.repository}:${image.tag}: ${JSON.stringify({architecture, os, variant}, null, 2)}`)

    const imageInfo: ImageInfo = {
      architecture,
      digest: dockerContentDigest,
      os,
      variant: variant ? variant : architecture.toLowerCase() === 'arm64' ? 'v8' : undefined,
      version,
      // Layers are already in the manifest fetched above — no second fetch needed.
      layers: (singleManifest.layers ?? []).map((layer) => layer.digest),
    }
    core.debug(`Found image for ${image.repository}:${image.tag}: ${JSON.stringify(imageInfo)}`)

    return new Map([[generateKey(imageInfo), imageInfo]])
  }
}
