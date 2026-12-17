import {jest, describe, it, expect, beforeEach, afterEach} from '@jest/globals'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'

// Mock child_process BEFORE auth.ts is imported so spawnSync is intercepted.
const spawnSyncMock = jest.fn()
jest.unstable_mockModule('child_process', () => ({spawnSync: spawnSyncMock}))

// Dynamic imports must come AFTER the mock registration above.
const {getRegistryAuth} = await import('../src/auth.js')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REGISTRY = 'registry.example.com'

type ConfigShape = {
  auths?: Record<string, {username?: string; password?: string; auth?: string}>
  credsStore?: string
  credHelpers?: Record<string, string>
}

let configDir = ''

function mockConfig(cfg: ConfigShape | undefined): void {
  const file = join(configDir, 'config.json')
  if (cfg === undefined) {
    rmSync(file, {force: true})
  } else {
    writeFileSync(file, JSON.stringify(cfg))
  }
}

function spawnOk(username: string, secret: string) {
  return {pid: 1, output: [], stdout: JSON.stringify({Username: username, Secret: secret}), stderr: '', status: 0, signal: null}
}

function spawnFailed() {
  return {pid: 1, output: [], stdout: '', stderr: 'not found', status: 1, signal: null}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('getRegistryAuth', () => {
  let originalDockerConfig: string | undefined

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'docker-image-checker-test-'))
    originalDockerConfig = process.env['DOCKER_CONFIG']
    process.env['DOCKER_CONFIG'] = configDir
    mockConfig(undefined)
    spawnSyncMock.mockReturnValue(spawnFailed())
  })

  afterEach(() => {
    rmSync(configDir, {recursive: true, force: true})
    if (originalDockerConfig === undefined) {
      delete process.env['DOCKER_CONFIG']
    } else {
      process.env['DOCKER_CONFIG'] = originalDockerConfig
    }
  })

  it('should return undefined when no Docker config exists', () => {
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should return username and password directly from auths config', () => {
    mockConfig({auths: {[REGISTRY]: {username: 'user', password: 'pass'}}})
    expect(getRegistryAuth(REGISTRY)).toEqual({username: 'user', password: 'pass'})
  })

  it('should decode base64-encoded auth field and split on the first colon', () => {
    const encoded = Buffer.from('myuser:mypass:extra').toString('base64')
    mockConfig({auths: {[REGISTRY]: {auth: encoded}}})
    expect(getRegistryAuth(REGISTRY)).toEqual({username: 'myuser', password: 'mypass:extra'})
  })

  it('should return empty password when base64 auth has no colon', () => {
    const encoded = Buffer.from('tokenonly').toString('base64')
    mockConfig({auths: {[REGISTRY]: {auth: encoded}}})
    expect(getRegistryAuth(REGISTRY)).toEqual({username: 'tokenonly', password: ''})
  })

  it('should use credHelpers[registry] and return the helper credentials', () => {
    mockConfig({credHelpers: {[REGISTRY]: 'myhelper'}})
    spawnSyncMock.mockReturnValue(spawnOk('helperuser', 'helperpass'))
    expect(getRegistryAuth(REGISTRY)).toEqual({username: 'helperuser', password: 'helperpass'})
  })

  it('should return undefined when the credHelpers helper exits with a non-zero status', () => {
    mockConfig({credHelpers: {[REGISTRY]: 'myhelper'}})
    // spawnSyncMock returns spawnFailed() from beforeEach
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should use credsStore when no per-registry credHelper is configured', () => {
    mockConfig({credsStore: 'osxkeychain'})
    spawnSyncMock.mockReturnValue(spawnOk('storeuser', 'storepass'))
    expect(getRegistryAuth(REGISTRY)).toEqual({username: 'storeuser', password: 'storepass'})
  })

  it('should prefer credential helpers over inline auths entries', () => {
    mockConfig({auths: {[REGISTRY]: {username: 'inlineuser', password: 'oldpass'}}, credHelpers: {[REGISTRY]: 'myhelper'}})
    spawnSyncMock.mockReturnValue(spawnOk('helperuser', 'helperpass'))
    expect(getRegistryAuth(REGISTRY)).toEqual({username: 'helperuser', password: 'helperpass'})
  })

  it('should not fall back to inline auths when a configured helper returns no credentials', () => {
    mockConfig({auths: {[REGISTRY]: {username: 'inlineuser', password: 'oldpass'}}, credHelpers: {[REGISTRY]: 'myhelper'}})
    // spawnSyncMock defaults to a non-zero exit in beforeEach
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should not fall back to inline auths when the configured store binary is missing', () => {
    mockConfig({auths: {[REGISTRY]: {username: 'inlineuser', password: 'oldpass'}}, credsStore: 'badhelper'})
    spawnSyncMock.mockReturnValue({
      pid: 0,
      output: [],
      stdout: '',
      stderr: '',
      status: null,
      signal: null,
      error: Object.assign(new Error('ENOENT: no such file or directory'), {code: 'ENOENT'}),
    })
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should return undefined when the credsStore helper exits with a non-zero status', () => {
    mockConfig({credsStore: 'osxkeychain'})
    // spawnSyncMock returns spawnFailed() from beforeEach
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should return undefined when the helper binary is missing (ENOENT)', () => {
    mockConfig({credsStore: 'badhelper'})
    spawnSyncMock.mockReturnValue({
      pid: 0,
      output: [],
      stdout: '',
      stderr: '',
      status: null,
      signal: null,
      error: Object.assign(new Error('ENOENT: no such file or directory'), {code: 'ENOENT'}),
    })
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should return undefined when the helper binary is not executable (EACCES)', () => {
    mockConfig({credsStore: 'badhelper'})
    spawnSyncMock.mockReturnValue({
      pid: 0,
      output: [],
      stdout: '',
      stderr: '',
      status: null,
      signal: null,
      error: Object.assign(new Error('EACCES: permission denied'), {code: 'EACCES'}),
    })
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should return undefined when the helper times out', () => {
    mockConfig({credsStore: 'badhelper'})
    spawnSyncMock.mockReturnValue({
      pid: 0,
      output: [],
      stdout: '',
      stderr: '',
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync docker-credential-badhelper ETIMEDOUT'), {code: 'ETIMEDOUT'}),
    })
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
    expect(spawnSyncMock).toHaveBeenCalledWith(
      'docker-credential-badhelper',
      ['get'],
      expect.objectContaining({timeout: 10_000, killSignal: 'SIGKILL'}),
    )
  })

  it('should return undefined when credential fields have non-string types', () => {
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({auths: {[REGISTRY]: {auth: 123}}}))
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()

    writeFileSync(join(configDir, 'config.json'), JSON.stringify({credsStore: 42}))
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should return undefined when the Docker config file is malformed', () => {
    writeFileSync(join(configDir, 'config.json'), '{not json')
    expect(getRegistryAuth(REGISTRY)).toBeUndefined()
  })

  it('should throw when the helper returns invalid JSON', () => {
    mockConfig({credsStore: 'badhelper'})
    spawnSyncMock.mockReturnValue({pid: 1, output: [], stdout: 'not-valid-json', stderr: '', status: 0, signal: null})
    expect(() => getRegistryAuth(REGISTRY)).toThrow('Failed to parse credential helper output')
  })

  it('should throw when the helper JSON is missing Username or Secret fields', () => {
    mockConfig({credsStore: 'badhelper'})
    spawnSyncMock.mockReturnValue({
      pid: 1,
      output: [],
      stdout: JSON.stringify({User: 'wrong', Token: 'wrong'}),
      stderr: '',
      status: 0,
      signal: null,
    })
    expect(() => getRegistryAuth(REGISTRY)).toThrow('Failed to parse credential helper output')
  })
})
