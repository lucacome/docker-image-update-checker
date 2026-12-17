import {ImageInfo, ImageMap} from './registry.js'
import * as core from '@actions/core'

export type ImageInput = {
  registry: string
  image: string
  tag: string
}

/**
 * Compares two ImageMaps and returns the entries from `set2` where not all layers of the
 * corresponding `set1` entry are present. A non-empty result means the image needs rebuilding.
 */
export function findDiffImages(
  set1: ImageMap,
  set2: ImageMap,
  wantedPlatforms: Array<{os: string; architecture: string; version?: string}> = [],
): ImageInfo[] {
  const diffImages: ImageInfo[] = []

  for (const [key, obj1] of set1) {
    // Exact key first; if that misses, allow a match that differs only by version
    // when either side has no version (registries report os.version inconsistently
    // between single manifests and manifest lists), comparing case-insensitively.
    let matched = set2.get(key)
    if (!matched) {
      // No exact key: try entries differing only by a missing version on either side.
      // Prefer a candidate whose layers cover the base layers — with several
      // candidates (e.g. two Windows versions) taking the first alone would make
      // the answer depend on manifest order, so sort by version then digest
      // first: any selection below is then stable regardless of registry order.
      const candidates = [...set2.values()]
        .filter(
          (entry) =>
            entry.os.toLowerCase() === obj1.os.toLowerCase() &&
            entry.architecture.toLowerCase() === obj1.architecture.toLowerCase() &&
            (entry.variant ?? '').toLowerCase() === (obj1.variant ?? '').toLowerCase() &&
            (!obj1.version || !entry.version),
        )
        .sort((a, b) => {
          const byVersion = (a.version ?? '').localeCompare(b.version ?? '')
          return byVersion !== 0 ? byVersion : a.digest.localeCompare(b.digest)
        })
      // An explicitly requested os.version (e.g. windows/amd64/10.0.20348) picks
      // its candidate first, even if another candidate's layers cover the base —
      // otherwise the later version filter in getDiffs would compare against the
      // wrong entry and the requested platform's diff would vanish.
      const requestedVersions = wantedPlatforms
        .filter(
          (wanted) => wanted.version && wanted.os === obj1.os.toLowerCase() && wanted.architecture === obj1.architecture.toLowerCase(),
        )
        .map((wanted) => wanted.version as string)
      const requestedMatch = candidates.find((entry) => entry.version && requestedVersions.includes(entry.version.toLowerCase()))
      matched =
        requestedMatch ??
        (obj1.layers.length === 0
          ? (candidates.find((entry) => entry.layers.length > 0) ?? candidates[0])
          : (candidates.find((entry) => obj1.layers.every((layer) => entry.layers.includes(layer))) ?? candidates[0]))
    }
    // Keep the base version on the diff entry when the matched target entry has
    // none, so version-specific platform filters still see it.
    const obj2 = matched && !matched.version && obj1.version ? {...matched, version: obj1.version} : matched
    if (!obj2) {
      // The platform exists in the base image but not in the target — that is a diff.
      // Surface the base platform with no digest/layers so callers can report it
      // without pretending the target has the base manifest. The empty digest is
      // the marker getDiffs uses to recognise (and, under `all`, drop) these entries.
      diffImages.push({...obj1, digest: '', layers: []})
      continue
    }
    if (obj1.layers.length === 0) {
      // A base manifest with no layers carries no verifiable content: it only
      // differs when the target actually has layers.
      if (obj2.layers.length > 0) {
        diffImages.push(obj2)
      }
      continue
    }
    const obj1LayersInObj2 = obj1.layers.every((layer) => obj2.layers.includes(layer))
    if (!obj1LayersInObj2) {
      diffImages.push(obj2)
    }
  }

  if (core.isDebug()) {
    core.startGroup('Diff Images')
    core.info(`Diff Images: ${JSON.stringify(diffImages, null, 2)}`)
    core.endGroup()
  }

  return diffImages
}

/** Splits a trimmed reference into its name part and tag/digest reference. */
function splitReferenceAndTag(trimmed: string, original: string): {reference: string; tag: string} {
  const atIndex = trimmed.indexOf('@')
  if (atIndex !== -1) {
    // Digest reference, e.g. `user/app@sha256:abc...` or `nginx:1.0@sha256:abc...`.
    // The digest is used as the manifest reference, exactly like a tag.
    let reference = trimmed.slice(0, atIndex)
    const tag = trimmed.slice(atIndex + 1)
    if (!reference || !tag) {
      throw new Error(`Invalid image reference: ${original}`)
    }
    const lastSlash = reference.lastIndexOf('/')
    const tagColon = reference.indexOf(':', lastSlash + 1)
    if (tagColon !== -1) {
      reference = reference.slice(0, tagColon)
    }
    return {reference, tag}
  }

  // Find the tag colon: the first ':' that appears after the last '/'
  // This correctly handles host:port registries like localhost:5000/repo/image:tag
  const lastSlash = trimmed.lastIndexOf('/')
  const tagColon = trimmed.indexOf(':', lastSlash + 1)
  const reference = tagColon !== -1 ? trimmed.slice(0, tagColon) : trimmed
  const tag = tagColon !== -1 ? trimmed.slice(tagColon + 1) : 'latest'
  if (!reference || !tag) {
    throw new Error(`Invalid image reference: ${original}`)
  }
  return {reference, tag}
}

/** Resolves the registry host and image path from a reference name part. */
function resolveRegistryAndImage(reference: string, original: string): {registry: string; image: string} {
  const parts = reference.split('/')
  // '.'/'..' segments would be normalised away by URL path handling in the fetch
  // URL and escape the /v2/ namespace, so reject them like empty segments.
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`Invalid image reference: ${original}`)
  }
  const firstPart = parts[0] ?? ''
  const isExplicitRegistry = firstPart.includes('.') || firstPart.includes(':') || firstPart === 'localhost'
  const registryRaw = (isExplicitRegistry ? parts.shift() : undefined) ?? 'docker.io'
  const registryLower = registryRaw.toLowerCase()
  // All Docker Hub host aliases mean docker.io (and official images get the library/ prefix).
  const registry = ['docker.io', 'index.docker.io', 'registry-1.docker.io'].includes(registryLower) ? 'docker.io' : registryLower

  const isOfficialImage = registry === 'docker.io' && parts.length === 1
  const image = isOfficialImage ? `library/${parts.join('/')}` : parts.join('/')
  if (!image) {
    throw new Error(`Invalid image reference: ${original}`)
  }
  return {registry, image}
}

/**
 * Parses a Docker image reference string into its registry, image path, and tag components.
 * Official Docker Hub images (e.g. `nginx`) are expanded to `library/nginx`.
 * Defaults to registry `docker.io` and tag `latest` when not specified.
 */
export function parseImageInput(imageString: string): ImageInput {
  const trimmed = imageString.trim()
  if (!trimmed) {
    throw new Error('Image reference must not be empty')
  }

  const {reference, tag} = splitReferenceAndTag(trimmed, imageString)
  if (tag === '.' || tag === '..') {
    throw new Error(`Invalid image reference: ${imageString}`)
  }
  const {registry, image} = resolveRegistryAndImage(reference, imageString)
  return {registry, image, tag}
}

/** Windows build family of an os.version (`10.0.20348.999` → `10.0.20348`): revisions within a family share one. */
function windowsVersionFamily(version: string): string {
  return version.split('.').slice(0, 3).join('.')
}

function parsePlatform(platform: string): {os: string; architecture: string; variant?: string; version?: string} {
  const parts = platform.trim().toLowerCase().split('/').filter(Boolean)
  const os = parts[0] ?? ''
  const architecture = parts[1] ?? ''
  if (os === 'windows') {
    // For Windows the third segment is the OS version (e.g. `windows/amd64/10.0.20348`),
    // unless it is a lone variant like `v8` (`windows/arm64/v8`); arm64 defaults to v8.
    if (parts[2] && !parts[3] && /^v\d+$/.test(parts[2])) {
      return {os, architecture, variant: parts[2]}
    }
    return {os, architecture, variant: parts[3] ?? (architecture === 'arm64' ? 'v8' : undefined), version: parts[2]}
  }
  const variant = parts[2] ?? (architecture === 'arm64' ? 'v8' : undefined)
  return {os, architecture, variant}
}

/**
 * Filters the diff results from {@link findDiffImages} to only the requested platforms.
 * Pass `['all']` to return every differing platform without filtering.
 * `arm64` platforms without an explicit variant are normalised to `arm64/v8`.
 */
export function getDiffs(platforms: string[], image1: ImageMap, image2: ImageMap): ImageInfo[] {
  const wanted = platforms.map((platform) => platform.trim().toLowerCase()).filter(Boolean)
  const all = wanted.length === 0 || wanted.includes('all')
  // Parse wanted platforms up front so findDiffImages can apply an explicitly
  // requested os.version when choosing between fallback candidates.
  const wantedPlatforms = all ? [] : wanted.map(parsePlatform)
  const diffImages = findDiffImages(image1, image2, wantedPlatforms)

  if (all) {
    // Under `all`, base platforms the target never had are not diffs: targets are
    // routinely built for a subset of the base's platforms (single-arch, or
    // amd64+arm64 only), and counting the rest would report needs-updating
    // forever. Missing platforms only count when explicitly requested below.
    // Synthesised entries from findDiffImages carry an empty digest — see there.
    // Exception: when the target has this os/arch/variant at a different version
    // within the same Windows build family (major.minor.build, e.g. 10.0.20348.999
    // vs 10.0.20348), the entry is a real diff, not an absent platform. A target
    // entry from a different family (e.g. 10.0.17763) does not count — that
    // platform is genuinely absent, like an architecture the target never had.
    return diffImages.filter((diff) => {
      if (diff.digest !== '') {
        return true
      }
      return [...image2.values()].some(
        (entry) =>
          entry.os.toLowerCase() === diff.os.toLowerCase() &&
          entry.architecture.toLowerCase() === diff.architecture.toLowerCase() &&
          (entry.variant ?? '').toLowerCase() === (diff.variant ?? '').toLowerCase() &&
          (!diff.version || !entry.version || windowsVersionFamily(entry.version) === windowsVersionFamily(diff.version)),
      )
    })
  }

  return diffImages.filter((diffImage) => {
    const variant = diffImage.variant?.toLowerCase() ?? (diffImage.architecture === 'arm64' ? 'v8' : undefined)
    return wantedPlatforms.some(
      (platform) =>
        platform.os === diffImage.os.toLowerCase() &&
        platform.architecture === diffImage.architecture.toLowerCase() &&
        platform.variant === variant &&
        (platform.version === undefined || platform.version === diffImage.version?.toLowerCase()),
    )
  })
}
