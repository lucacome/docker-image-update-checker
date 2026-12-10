import * as core from '@actions/core'
import {ContainerRegistry, NotFoundError} from './registry.js'
import {GenericRegistry, StaticBearerConfig} from './generic-registry.js'
import {getDiffs, parseImageInput} from './image-utils.js'

/**
 * Returns the appropriate {@link ContainerRegistry} instance for the given registry hostname.
 * Falls back to {@link GenericRegistry} (Bearer auto-discovery) for unknown registries.
 */
function namedRegistryConfig(r: string): {hostname: string; config: StaticBearerConfig} | undefined {
  // Pattern-based checks first so they take priority over the generic fallback.
  // `credentialKey` defaults to the hostname, so it is only set where it differs (Docker Hub).
  if (r.endsWith('.azurecr.io')) {
    return {hostname: r, config: {realm: `https://${r}/oauth2/token`, service: r, name: 'Azure Container Registry'}}
  }
  if (r.endsWith('.pkg.dev')) {
    return {hostname: r, config: {realm: `https://${r}/v2/token`, service: r, name: 'Google Artifact Registry'}}
  }
  if (r === 'gcr.io' || r.endsWith('.gcr.io')) {
    return {hostname: r, config: {realm: `https://${r}/v2/token`, service: r, name: 'Google Container Registry'}}
  }
  if (r.endsWith('.amazonaws.com') && r.includes('.dkr.ecr.')) {
    return {hostname: r, config: {realm: `https://${r}/`, service: 'ecr.amazonaws.com', name: 'Amazon ECR'}}
  }
  if (r.endsWith('.ocir.io')) {
    return {hostname: r, config: {realm: `https://${r}/20180419/docker/token`, service: r, name: 'Oracle Cloud Infrastructure Registry'}}
  }

  switch (r) {
    case 'docker.io':
    case 'index.docker.io':
    case 'registry-1.docker.io':
      return {
        hostname: 'registry-1.docker.io',
        config: {
          realm: 'https://auth.docker.io/token',
          service: 'registry.docker.io',
          credentialKey: 'https://index.docker.io/v1/',
          name: 'Docker Hub',
        },
      }
    case 'ghcr.io':
      return {hostname: r, config: {realm: 'https://ghcr.io/token', name: 'GitHub Container Registry'}}
    case 'quay.io':
      return {hostname: r, config: {realm: 'https://quay.io/v2/auth', service: 'quay.io', name: 'Quay'}}
    case 'public.ecr.aws':
      return {hostname: r, config: {realm: 'https://public.ecr.aws/token/', service: 'public.ecr.aws', name: 'Amazon ECR Public'}}
    case 'registry.gitlab.com':
      return {hostname: r, config: {realm: 'https://gitlab.com/jwt/auth', service: 'container_registry', name: 'GitLab Container Registry'}}
    case 'registry.digitalocean.com':
      return {
        hostname: r,
        config: {
          realm: 'https://api.digitalocean.com/v2/registry/auth',
          service: 'registry.digitalocean.com',
          name: 'DigitalOcean Container Registry',
        },
      }
    default:
      return undefined
  }
}

export function getRegistryInstance(registry: string): ContainerRegistry {
  const r = registry.toLowerCase()
  const named = namedRegistryConfig(r)
  if (named) {
    return new GenericRegistry(named.hostname, named.config)
  }
  return new GenericRegistry(r)
}

/** Reads a comma- or newline-separated action input as a trimmed list. */
function getInputList(name: string): string[] {
  const input = core.getInput(name, {trimWhitespace: true})
  if (!input) {
    return []
  }
  return input
    .split(/[,\n]/)
    .map((item) => item.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

/**
 * Entry point for the GitHub Action. Reads inputs, compares base and target image layers
 * across platforms, and sets the `needs-updating`, `diff-images`, and `diff-json` outputs.
 */
export async function run(): Promise<void> {
  try {
    const baseInput = core.getInput('base-image')
    const imageInput = core.getInput('image')
    const platformsInput = getInputList('platforms')

    core.startGroup('Inputs')
    core.info(`Base image: ${baseInput}`)
    core.info(`Image: ${imageInput}`)
    core.info(`Platforms: ${platformsInput}`)
    core.endGroup()

    const base = parseImageInput(baseInput)
    const image = parseImageInput(imageInput)

    const registryBase = getRegistryInstance(base.registry)
    // Reuse one client (one discovery probe, one credential lookup) when both images share a registry.
    const registryImage = image.registry === base.registry ? registryBase : getRegistryInstance(image.registry)

    const image1 = await registryBase.getImageInfo({
      repository: base.image,
      tag: base.tag,
    })

    let image2: Awaited<ReturnType<typeof registryImage.getImageInfo>>
    try {
      image2 = await registryImage.getImageInfo({
        repository: image.image,
        tag: image.tag,
      })
    } catch (e) {
      if (e instanceof NotFoundError) {
        core.info(`Image ${imageInput} does not exist and needs to be built`)
        core.setOutput('needs-updating', true)
        core.setOutput('needs-building', true)
        core.setOutput('diff-images', '')
        core.setOutput('diff-json', '[]')
        return
      }
      throw e
    }

    const diffs = getDiffs(platformsInput, image1, image2)
    core.startGroup(`Found ${diffs.length} differences`)
    core.debug(`Differences: ${JSON.stringify(diffs, null, 2)}`)

    const diffPlatforms: string[] = []
    diffs.forEach((diff) => {
      // Windows platform strings put the version before the variant (`windows/arm64/10.0.20348/v8`),
      // matching how getDiffs parses them back. A versionless windows/arm64 diff omits the
      // default v8 variant — the parser supplies it back, and emitting it would be read as a version.
      const isWindows = diff.os.toLowerCase() === 'windows'
      const omitDefaultV8 = isWindows && !diff.version && diff.architecture.toLowerCase() === 'arm64' && diff.variant === 'v8'
      const tail = isWindows ? [diff.version, omitDefaultV8 ? undefined : diff.variant] : [diff.variant, diff.version]
      const str = `${diff.os}/${diff.architecture}${tail
        .filter(Boolean)
        .map((part) => `/${part}`)
        .join('')}`
      core.info(`- ${str}`)
      diffPlatforms.push(str)
    })
    core.setOutput('diff-images', diffPlatforms.toString())
    core.endGroup()

    core.setOutput('diff-json', JSON.stringify(diffs))
    core.setOutput('needs-updating', diffs.length > 0)
    core.setOutput('needs-building', false)
  } catch (error) {
    core.setFailed(`Action failed with error: ${error instanceof Error ? error.message || String(error) : String(error)}`)
  }
}
