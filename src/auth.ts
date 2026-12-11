import * as core from '@actions/core'
import {existsSync, readFileSync} from 'fs'
import {spawnSync} from 'child_process'
import {homedir} from 'os'
import {join} from 'path'

export interface DockerAuth {
  username: string
  password: string
}

/**
 * Runs a Docker credential helper binary and returns the parsed credentials,
 * or undefined if the helper reports no credentials for the registry.
 * Throws on execution failure or unparsable output.
 */
function runCredentialHelper(helperName: string, registry: string): DockerAuth | undefined {
  const binary = `docker-credential-${helperName}`
  core.debug(`Trying credential helper "${binary}" for ${registry}`)
  // killSignal SIGKILL: the default SIGTERM can be ignored by a hung helper,
  // which would leave spawnSync blocked past the timeout.
  const child = spawnSync(binary, ['get'], {input: `${registry}\n`, encoding: 'utf-8', timeout: 10_000, killSignal: 'SIGKILL'})

  if (child.error) {
    const code = (child.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ETIMEDOUT' || code === 'EACCES') {
      // Helper not installed, not executable, or hung: fall back to anonymous/other methods instead of failing.
      core.warning(
        `Credential helper "${binary}" ${code === 'ENOENT' ? 'not found' : code === 'ETIMEDOUT' ? 'timed out' : 'not executable'} — ignoring it`,
      )
      return undefined
    }
    throw new Error(`Credential helper ${binary} failed to execute: ${child.error.message}`)
  }

  if (!child.stdout || child.status !== 0) {
    return undefined
  }

  try {
    const parsed: unknown = JSON.parse(child.stdout)
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error(`expected object, got ${typeof parsed}`)
    }
    const raw = parsed as Record<string, unknown>
    const username = raw['Username']
    const password = raw['Secret']
    if (typeof username !== 'string' || typeof password !== 'string') {
      throw new Error(`missing or non-string Username/Secret fields`)
    }
    core.debug(`Using credentials for ${registry} from credential helper "${binary}"`)
    return {username, password}
  } catch (e) {
    throw new Error(`Failed to parse credential helper output: ${e instanceof Error ? e.message : String(e)}`, {cause: e})
  }
}

interface DockerConfig {
  auths?: Record<string, {username?: string; password?: string; auth?: string}>
  credsStore?: string
  credHelpers?: Record<string, string>
}

/** Reads the Docker config file (`$DOCKER_CONFIG/config.json`, else `~/.docker/config.json`). */
function readDockerConfig(): DockerConfig | undefined {
  const dir = process.env['DOCKER_CONFIG'] || join(homedir(), '.docker')
  const file = join(dir, 'config.json')
  if (!existsSync(file)) {
    return undefined
  }
  return JSON.parse(readFileSync(file, {encoding: 'utf-8'})) as DockerConfig
}

/**
 * Resolves credentials from a single `auths[registry]` entry: direct
 * username/password fields, then the base64-encoded `auth` field.
 * Field types are checked because the config is only cast, not schema-validated —
 * malformed values (e.g. a numeric `auth`) fall through instead of throwing.
 */
function authFromConfigEntry(
  registryAuth: {username?: string; password?: string; auth?: string} | undefined,
  registry: string,
): DockerAuth | undefined {
  const username = typeof registryAuth?.username === 'string' ? registryAuth.username : undefined
  const password = typeof registryAuth?.password === 'string' ? registryAuth.password : undefined
  if (username && password) {
    core.debug(`Using username/password credentials for ${registry}`)
    return {username, password}
  }

  if (typeof registryAuth?.auth === 'string' && registryAuth.auth) {
    core.debug(`No username/password fields for ${registry} — falling back to base64-encoded auth field`)
    const decoded = Buffer.from(registryAuth.auth, 'base64').toString('utf8')
    const colonIdx = decoded.indexOf(':')
    const user = colonIdx !== -1 ? decoded.slice(0, colonIdx) : decoded
    const pass = colonIdx !== -1 ? decoded.slice(colonIdx + 1) : ''
    core.debug(`Using base64-encoded auth field credentials for ${registry}`)
    return {username: user, password: pass}
  }

  return undefined
}

/** Resolves credentials via the per-registry helper, then the global credential store. */
function authFromHelpers(config: DockerConfig | undefined, registry: string): DockerAuth | undefined {
  // Per-registry credential helper (e.g. set by `gcloud auth configure-docker`)
  const credHelper = config?.credHelpers?.[registry]
  if (typeof credHelper === 'string' && credHelper) {
    const result = runCredentialHelper(credHelper, registry)
    if (result) return result
  }

  // Global credential store (e.g. osxkeychain, secretservice, pass)
  if (typeof config?.credsStore === 'string' && config.credsStore) {
    const result = runCredentialHelper(config.credsStore, registry)
    if (result) return result
  }

  return undefined
}

/**
 * Resolves Docker credentials for the given registry from the local Docker config file.
 *
 * Resolution order (credential helpers first, matching Docker: when a helper is
 * configured for a registry, inline `auths` entries for it are ignored):
 *   1. Per-registry credential helper from `credHelpers[registry]`
 *   2. Global credential store from `credsStore`
 *   3. Direct `username` + `password` fields in `auths[registry]`
 *   4. Base64-encoded `auth` field in `auths[registry]`
 *
 * Returns undefined if no credentials are found by any method.
 */
export function getRegistryAuth(registry: string): DockerAuth | undefined {
  let config: DockerConfig | undefined
  try {
    config = readDockerConfig()
  } catch (e) {
    // A malformed config file must not fail anonymous pulls.
    core.warning(`Failed to read Docker config: ${e instanceof Error ? e.message : String(e)} — falling back to anonymous`)
    return undefined
  }
  if (!config) {
    core.warning('No Docker config found')
  }

  const helperAuth = authFromHelpers(config, registry)
  if (helperAuth) {
    return helperAuth
  }

  // Docker ignores inline `auths` when a helper/store is configured for the
  // registry, even if the helper yields no credentials — falling back would
  // send stale inline credentials the operator has superseded.
  const credHelper = config?.credHelpers?.[registry]
  const helperConfigured =
    (typeof credHelper === 'string' && credHelper !== '') || (typeof config?.credsStore === 'string' && config.credsStore !== '')
  if (helperConfigured) {
    return undefined
  }

  const registryAuth = config?.auths?.[registry]
  const entryAuth = authFromConfigEntry(registryAuth, registry)
  if (entryAuth) {
    return entryAuth
  }
  if (!registryAuth) {
    core.debug(`No auth entry found for ${registry} in Docker config`)
  }

  core.debug(`No credentials resolved for ${registry} — tried all available methods`)
  return undefined
}
