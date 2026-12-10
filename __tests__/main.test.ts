import {jest, describe, it, expect, beforeEach, afterEach} from '@jest/globals'
import * as core from '@actions/core'
import {getRegistryInstance, run} from '../src/main.js'
import {GenericRegistry} from '../src/generic-registry.js'
import {mockResponse} from './registry-test-utils.js'

// ---------------------------------------------------------------------------
// Fixtures for run() tests
// ---------------------------------------------------------------------------

const TOKEN_RESPONSE = {token: 'test-token'}

const BASE_MANIFEST_LIST = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
  manifests: [
    {
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      digest: 'sha256:basedigest',
      size: 1000,
      platform: {architecture: 'amd64', os: 'linux'},
    },
  ],
}

const BASE_LAYERS_MANIFEST = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
  layers: [{digest: 'sha256:baselayer1'}, {digest: 'sha256:baselayer2'}],
}

const IMAGE_MANIFEST_LIST = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
  manifests: [
    {
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      digest: 'sha256:imagedigest',
      size: 1000,
      platform: {architecture: 'amd64', os: 'linux'},
    },
  ],
}

// All layers present in base → no update needed
const IMAGE_LAYERS_UP_TO_DATE = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
  layers: [{digest: 'sha256:baselayer1'}, {digest: 'sha256:baselayer2'}],
}

// Has a layer (oldlayer) not present in the current base → needs updating
const IMAGE_LAYERS_OUTDATED = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
  layers: [{digest: 'sha256:baselayer1'}, {digest: 'sha256:oldlayer'}],
}

function mockNotFoundResponse(): Response {
  return {
    ok: false,
    status: 404,
    statusText: 'Not Found',
    headers: {get: () => null, entries: () => [][Symbol.iterator]()},
    json: jest.fn(),
    text: jest.fn(),
  } as unknown as Response
}

function mockStatusResponse(status: number, statusText: string): Response {
  return {
    ok: false,
    status,
    statusText,
    headers: {get: () => null, entries: () => [][Symbol.iterator]()},
    json: jest.fn(),
    text: jest.fn().mockResolvedValue('denied'),
  } as unknown as Response
}

function mockBearerChallenge(realm: string, service: string): Response {
  const wwwAuth = `Bearer realm="${realm}",service="${service}"`
  return {
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    headers: {
      get: (name: string) => (name.toLowerCase() === 'www-authenticate' ? wwwAuth : null),
      entries: () => Object.entries({'www-authenticate': wwwAuth})[Symbol.iterator](),
    },
    json: jest.fn(),
    text: jest.fn(),
  } as unknown as Response
}

function mockServerErrorResponse(): Response {
  return {
    ok: false,
    status: 500,
    statusText: 'Internal Server Error',
    headers: {get: () => null, entries: () => [][Symbol.iterator]()},
    json: jest.fn(),
    text: jest.fn(),
  } as unknown as Response
}

describe('getRegistryInstance', () => {
  const scope = 'repository%3Amyorg%2Fmyrepo%3Apull'
  const cases: {input: string; hostname: string; tokenUrl: string}[] = [
    {
      input: 'docker.io',
      hostname: 'registry-1.docker.io',
      tokenUrl: `https://auth.docker.io/token?service=registry.docker.io&scope=${scope}`,
    },
    {
      input: 'index.docker.io',
      hostname: 'registry-1.docker.io',
      tokenUrl: `https://auth.docker.io/token?service=registry.docker.io&scope=${scope}`,
    },
    {
      input: 'registry-1.docker.io',
      hostname: 'registry-1.docker.io',
      tokenUrl: `https://auth.docker.io/token?service=registry.docker.io&scope=${scope}`,
    },
    {input: 'ghcr.io', hostname: 'ghcr.io', tokenUrl: `https://ghcr.io/token?scope=${scope}`},
    {input: 'GHCR.IO', hostname: 'ghcr.io', tokenUrl: `https://ghcr.io/token?scope=${scope}`},
    {input: 'quay.io', hostname: 'quay.io', tokenUrl: `https://quay.io/v2/auth?service=quay.io&scope=${scope}`},
    {input: 'public.ecr.aws', hostname: 'public.ecr.aws', tokenUrl: `https://public.ecr.aws/token/?service=public.ecr.aws&scope=${scope}`},
    {
      input: 'registry.gitlab.com',
      hostname: 'registry.gitlab.com',
      tokenUrl: `https://gitlab.com/jwt/auth?service=container_registry&scope=${scope}`,
    },
    {
      input: 'registry.digitalocean.com',
      hostname: 'registry.digitalocean.com',
      tokenUrl: `https://api.digitalocean.com/v2/registry/auth?service=registry.digitalocean.com&scope=${scope}`,
    },
    {input: 'gcr.io', hostname: 'gcr.io', tokenUrl: `https://gcr.io/v2/token?service=gcr.io&scope=${scope}`},
    {input: 'us.gcr.io', hostname: 'us.gcr.io', tokenUrl: `https://us.gcr.io/v2/token?service=us.gcr.io&scope=${scope}`},
    {
      input: 'myreg.azurecr.io',
      hostname: 'myreg.azurecr.io',
      tokenUrl: `https://myreg.azurecr.io/oauth2/token?service=myreg.azurecr.io&scope=${scope}`,
    },
    {
      input: 'us-docker.pkg.dev',
      hostname: 'us-docker.pkg.dev',
      tokenUrl: `https://us-docker.pkg.dev/v2/token?service=us-docker.pkg.dev&scope=${scope}`,
    },
    {
      input: '123456789.dkr.ecr.us-east-1.amazonaws.com',
      hostname: '123456789.dkr.ecr.us-east-1.amazonaws.com',
      tokenUrl: `https://123456789.dkr.ecr.us-east-1.amazonaws.com/?service=ecr.amazonaws.com&scope=${scope}`,
    },
    {
      input: 'iad.ocir.io',
      hostname: 'iad.ocir.io',
      tokenUrl: `https://iad.ocir.io/20180419/docker/token?service=iad.ocir.io&scope=${scope}`,
    },
  ]

  for (const c of cases) {
    it(`should route ${c.input} to a client using ${c.tokenUrl} and host ${c.hostname}`, async () => {
      global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>
      const instance = getRegistryInstance(c.input)
      expect(instance).toBeInstanceOf(GenericRegistry)
      jest.spyOn(instance as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)

      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      const token = await (instance as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')
      expect(token).toBe('test-token')
      expect(fetch).toHaveBeenCalledWith(c.tokenUrl, expect.objectContaining({headers: {}}))

      jest
        .mocked(fetch)
        .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
        .mockResolvedValueOnce(
          mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
        )
        .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      await instance.getImageInfo({repository: 'myorg/myrepo', tag: 'latest'})
      const calls = jest.mocked(fetch).mock.calls
      expect(calls[2][0]).toBe(`https://${c.hostname}/v2/myorg/myrepo/manifests/latest`)
    })
  }

  it('should route an unknown hostname to discovery mode', async () => {
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>
    const instance = getRegistryInstance('registry.example.com')
    expect(instance).toBeInstanceOf(GenericRegistry)
    jest.spyOn(instance as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)

    jest.mocked(fetch).mockResolvedValueOnce(mockResponse({}))
    const token = await (instance as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')
    expect(token).toBe('')
    expect(jest.mocked(fetch).mock.calls[0][0]).toBe('https://registry.example.com/v2/')
  })
})

// ---------------------------------------------------------------------------
// run()
// ---------------------------------------------------------------------------

describe('run', () => {
  beforeEach(() => {
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>
    jest.mocked(core.getInput).mockImplementation((name) => {
      if (name === 'base-image') return 'nginx:latest'
      if (name === 'image') return 'user/app:latest'
      if (name === 'platforms') return 'all'
      return ''
    })
    jest.spyOn(GenericRegistry.prototype as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('should set needs-building=true and needs-updating=true when image does not exist', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockNotFoundResponse())

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('needs-building', true)
    expect(core.setOutput).toHaveBeenCalledWith('needs-updating', true)
    expect(core.setOutput).toHaveBeenCalledWith('diff-images', '')
    expect(core.setOutput).toHaveBeenCalledWith('diff-json', '[]')
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should set needs-building=false when image exists and is up to date', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(IMAGE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(
        mockResponse(IMAGE_LAYERS_UP_TO_DATE, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}),
      )

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('needs-building', false)
    expect(core.setOutput).toHaveBeenCalledWith('needs-updating', false)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should set needs-building=false and needs-updating=true when image exists but is outdated', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(IMAGE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(IMAGE_LAYERS_OUTDATED, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('needs-building', false)
    expect(core.setOutput).toHaveBeenCalledWith('needs-updating', true)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should call setFailed when a non-404 error occurs fetching the image', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockServerErrorResponse())

    await run()

    expect(core.setFailed).toHaveBeenCalled()
    expect(core.setOutput).not.toHaveBeenCalledWith('needs-building', expect.anything())
  })

  it('should fail when the image token request is denied anonymously (403: missing or private repo)', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockStatusResponse(403, 'Forbidden'))

    await run()

    expect(core.setFailed).toHaveBeenCalled()
    expect(core.setOutput).not.toHaveBeenCalledWith('needs-building', expect.anything())
  })

  it('should probe an unknown registry only once when base and image share it', async () => {
    jest.mocked(core.getInput).mockImplementation((name) => {
      if (name === 'base-image') return 'registry.example.com/myorg/base:latest'
      if (name === 'image') return 'registry.example.com/myorg/app:latest'
      if (name === 'platforms') return 'all'
      return ''
    })

    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockBearerChallenge('https://auth.example.com/token', 'registry.example.com'))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(IMAGE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(IMAGE_LAYERS_OUTDATED, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))

    await run()

    const probes = jest.mocked(fetch).mock.calls.filter((c) => c[0] === 'https://registry.example.com/v2/')
    expect(probes).toHaveLength(1)
    expect(core.setOutput).toHaveBeenCalledWith('needs-updating', true)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should strip quotes around platform list items', async () => {
    jest.mocked(core.getInput).mockImplementation((name) => {
      if (name === 'base-image') return 'nginx:latest'
      if (name === 'image') return 'user/app:latest'
      if (name === 'platforms') return '"linux/amd64"'
      return ''
    })

    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(BASE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(BASE_LAYERS_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(IMAGE_MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}),
      )
      .mockResolvedValueOnce(mockResponse(IMAGE_LAYERS_OUTDATED, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('needs-updating', true)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should emit windows diffs as os/arch/version/variant regardless of OS casing', async () => {
    jest.mocked(core.getInput).mockImplementation((name) => {
      if (name === 'base-image') return 'winbase:1'
      if (name === 'image') return 'winapp:1'
      if (name === 'platforms') return 'windows/arm64/10.0.20348'
      return ''
    })
    const windowsList = {
      schemaVersion: 2,
      manifests: [{digest: 'sha256:windigest', platform: {architecture: 'arm64', os: 'Windows', 'os.version': '10.0.20348'}}],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(windowsList, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, layers: [{digest: 'sha256:baselayer1'}]}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(windowsList, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, layers: [{digest: 'sha256:oldlayer'}]}))

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('diff-images', 'Windows/arm64/10.0.20348/v8')
    expect(core.setOutput).toHaveBeenCalledWith('needs-updating', true)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should omit the default v8 variant for versionless windows/arm64 diffs', async () => {
    jest.mocked(core.getInput).mockImplementation((name) => {
      if (name === 'base-image') return 'winbase:1'
      if (name === 'image') return 'winapp:1'
      if (name === 'platforms') return 'windows/arm64'
      return ''
    })
    const windowsList = {
      schemaVersion: 2,
      manifests: [{digest: 'sha256:windigest', platform: {architecture: 'arm64', os: 'windows'}}],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(windowsList, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, layers: [{digest: 'sha256:baselayer1'}]}))
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(windowsList, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, layers: [{digest: 'sha256:oldlayer'}]}))

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('diff-images', 'windows/arm64')
    expect(core.setFailed).not.toHaveBeenCalled()
  })
})
