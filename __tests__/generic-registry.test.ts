import {jest, describe, it, expect, beforeEach} from '@jest/globals'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {GenericRegistry} from '../src/generic-registry.js'
import {getRegistryInstance} from '../src/main.js'
import {mockResponse} from './registry-test-utils.js'

const TOKEN_RESPONSE = {token: 'generic-token'}

const MANIFEST_LIST = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
  manifests: [
    {
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      digest: 'sha256:amd64digest',
      size: 1000,
      platform: {architecture: 'amd64', os: 'linux'},
    },
  ],
}

const AMD64_LAYERS_MANIFEST = {
  schemaVersion: 2,
  layers: [{digest: 'sha256:amd64layer1'}],
}

const HOSTNAME = 'registry.example.com'

/** Returns a mock 401 response with a Bearer WWW-Authenticate header. */
function mockBearerChallenge(realm: string, service?: string): Response {
  const wwwAuth = service ? `Bearer realm="${realm}",service="${service}"` : `Bearer realm="${realm}"`
  return {
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    headers: {
      get: (name: string) => (name.toLowerCase() === 'www-authenticate' ? wwwAuth : null),
      entries: () => Object.entries({'www-authenticate': wwwAuth})[Symbol.iterator](),
    },
    json: jest.fn() as jest.MockedFunction<() => Promise<unknown>>,
    text: jest.fn() as jest.MockedFunction<() => Promise<string>>,
  } as unknown as Response
}

/** Returns a mock 200 response with no auth challenge (fully open registry). */
function mockOpenRegistry(): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: {
      get: () => null,
      entries: () => [][Symbol.iterator](),
    },
    json: jest.fn() as jest.MockedFunction<() => Promise<unknown>>,
    text: jest.fn() as jest.MockedFunction<() => Promise<string>>,
  } as unknown as Response
}

describe('GenericRegistry — static config mode', () => {
  const REALM = 'https://auth.example.com/token'
  const SERVICE = 'registry.example.com'
  let registry: GenericRegistry

  beforeEach(() => {
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>
    registry = new GenericRegistry(HOSTNAME, {realm: REALM, service: SERVICE})
    jest.spyOn(registry as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
  })

  describe('getToken', () => {
    it('should fetch token directly without probing /v2/', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('generic-token')
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith(
        `${REALM}?service=${SERVICE}&scope=repository%3Amyorg%2Fmyrepo%3Apull`,
        expect.objectContaining({headers: {}, signal: expect.any(AbortSignal)}),
      )
    })

    it('should keep the token error on anonymous 403 (ambiguous: missing or private repo)', async () => {
      jest.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        headers: {get: () => null, entries: () => [][Symbol.iterator]()},
        json: jest.fn(),
        text: jest.fn().mockResolvedValue('denied'),
      } as unknown as Response)

      await expect((registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')).rejects.toMatchObject({
        name: 'TokenFetchError',
        status: 403,
      })
    })

    it('should keep the token error on anonymous 401 (not a missing repo)', async () => {
      jest.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: {get: () => null, entries: () => [][Symbol.iterator]()},
        json: jest.fn(),
        text: jest.fn().mockResolvedValue('denied'),
      } as unknown as Response)

      await expect((registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')).rejects.toMatchObject({
        name: 'TokenFetchError',
        status: 401,
      })
    })

    it('should keep the token error when credentials were supplied and denied', async () => {
      jest
        .spyOn(registry as unknown as {getCredentials: () => unknown}, 'getCredentials')
        .mockReturnValue({username: 'user', password: 'pass'})
      jest.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        headers: {get: () => null, entries: () => [][Symbol.iterator]()},
        json: jest.fn(),
        text: jest.fn().mockResolvedValue('denied'),
      } as unknown as Response)

      await expect((registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')).rejects.toMatchObject({
        name: 'TokenFetchError',
        status: 403,
      })
    })

    it('should look up Docker Hub credentials under the URL credential key and memoize them', () => {
      const dir = mkdtempSync(join(tmpdir(), 'docker-image-checker-test-'))
      const originalDockerConfig = process.env['DOCKER_CONFIG']
      process.env['DOCKER_CONFIG'] = dir
      try {
        const file = join(dir, 'config.json')
        writeFileSync(file, JSON.stringify({auths: {'https://index.docker.io/v1/': {username: 'u', password: 'p'}}}))
        const instance = getRegistryInstance('docker.io') as unknown as {
          getCredentials: () => {username: string; password: string} | undefined
        }
        expect(instance.getCredentials()).toEqual({username: 'u', password: 'p'})

        // Second lookup is memoized — config changes after first use are ignored.
        writeFileSync(file, JSON.stringify({auths: {}}))
        expect(instance.getCredentials()).toEqual({username: 'u', password: 'p'})
      } finally {
        rmSync(dir, {recursive: true, force: true})
        if (originalDockerConfig === undefined) {
          delete process.env['DOCKER_CONFIG']
        } else {
          process.env['DOCKER_CONFIG'] = originalDockerConfig
        }
      }
    })

    it('should use credentialKey override when looking up credentials', async () => {
      const customCredentialKey = 'custom-cred-key'
      const staticRegistry = new GenericRegistry(HOSTNAME, {realm: REALM, credentialKey: customCredentialKey})
      const spy = jest.spyOn(staticRegistry as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))

      await (staticRegistry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(spy).toHaveBeenCalled()
    })
  })

  describe('getImageInfo', () => {
    it('should use the hostname as base URL when fetching manifests', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(mockResponse(MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(AMD64_LAYERS_MANIFEST))

      await registry.getImageInfo({repository: 'myorg/myrepo', tag: 'latest'})

      const calls = jest.mocked(fetch).mock.calls
      expect(calls[1][0]).toBe(`https://${HOSTNAME}/v2/myorg/myrepo/manifests/latest`)
    })
  })
})

describe('GenericRegistry — discovery mode', () => {
  let registry: GenericRegistry

  beforeEach(() => {
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>
    registry = new GenericRegistry(HOSTNAME)
    jest.spyOn(registry as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
  })

  describe('getToken — Bearer challenge discovered', () => {
    it('should probe /v2/ and fetch a token using the discovered realm and service', async () => {
      // Call 1: discovery probe → 401 with Bearer challenge
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.example.com/token', HOSTNAME))
      // Call 2: token fetch
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('generic-token')
      const calls = jest.mocked(fetch).mock.calls
      expect(calls[0][0]).toBe(`https://${HOSTNAME}/v2/`)
      expect(calls[1][0]).toBe(`https://auth.example.com/token?service=${HOSTNAME}&scope=repository%3Amyorg%2Fmyrepo%3Apull`)
    })

    it('should omit the service param when the challenge has no service', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.example.com/token'))
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))

      await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      const calls = jest.mocked(fetch).mock.calls
      expect(calls[1][0]).toBe('https://auth.example.com/token?scope=repository%3Amyorg%2Fmyrepo%3Apull')
    })

    it('should include Basic auth header when credentials are present', async () => {
      jest
        .spyOn(registry as unknown as {getCredentials: () => unknown}, 'getCredentials')
        .mockReturnValue({username: 'user', password: 'pass'})
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.example.com/token', HOSTNAME))
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))

      await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(fetch).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        expect.objectContaining({headers: expect.objectContaining({Authorization: expect.stringMatching(/^Basic /)})}),
      )
    })

    it('should only probe /v2/ once even when getToken is called multiple times', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.example.com/token', HOSTNAME))
      jest.mocked(fetch).mockResolvedValue(mockResponse(TOKEN_RESPONSE))

      const getToken = (r: string) => (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken(r)
      await Promise.all([getToken('org/repo'), getToken('org/repo')])

      const probeCalls = jest.mocked(fetch).mock.calls.filter((c) => c[0] === `https://${HOSTNAME}/v2/`)
      expect(probeCalls).toHaveLength(1)
    })
  })

  describe('getToken — no Bearer challenge', () => {
    it('should refuse a non-HTTPS Bearer realm and return empty string', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('http://auth.example.com/token', HOSTNAME))

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('should refuse a Bearer realm on an unrelated domain and return empty string', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.attacker.net/token', HOSTNAME))

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('should distinguish registrable domains under co.uk and require exact IP matches', async () => {
      const getTokenOn = async (hostname: string): Promise<string> => {
        const local = new GenericRegistry(hostname)
        jest.spyOn(local as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
        return (local as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')
      }

      // Unrelated host under the same public suffix must not match.
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.attacker.co.uk/token', 'registry.example.co.uk'))
      await expect(getTokenOn('registry.example.co.uk')).resolves.toBe('')

      // Sibling host on the same registrable domain still works.
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(mockBearerChallenge('https://auth.example.co.uk/token', 'registry.example.co.uk'))
        .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      await expect(getTokenOn('registry.example.co.uk')).resolves.toBe('generic-token')

      // A different IP literal must not match.
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://127.0.0.2/token', '127.0.0.1'))
      await expect(getTokenOn('127.0.0.1')).resolves.toBe('')
    })

    it('should refuse a realm on a different org.uk domain', async () => {
      const local = new GenericRegistry('registry.example.org.uk')
      jest.spyOn(local as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.attacker.org.uk/token', 'registry.example.org.uk'))

      const token = await (local as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('should return empty string when the registry is fully open (200 response)', async () => {
      jest.mocked(fetch).mockResolvedValueOnce(mockOpenRegistry())

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('should return empty string when discovery probe fails with a network error', async () => {
      jest.mocked(fetch).mockRejectedValueOnce(new Error('Network error'))

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
    })

    it('should return empty string when 401 has no WWW-Authenticate header', async () => {
      const noHeaderResponse = {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: {
          get: () => null,
          entries: () => [][Symbol.iterator](),
        },
        json: jest.fn() as jest.MockedFunction<() => Promise<unknown>>,
        text: jest.fn() as jest.MockedFunction<() => Promise<string>>,
      } as unknown as Response
      jest.mocked(fetch).mockResolvedValueOnce(noHeaderResponse)

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
    })

    it('should parse unquoted token-style WWW-Authenticate params', async () => {
      const wwwAuth = `Bearer realm=https://auth.example.com/token,service=${HOSTNAME}`
      const unquotedChallenge = {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: {
          get: (name: string) => (name.toLowerCase() === 'www-authenticate' ? wwwAuth : null),
          entries: () => Object.entries({'www-authenticate': wwwAuth})[Symbol.iterator](),
        },
        json: jest.fn() as jest.MockedFunction<() => Promise<unknown>>,
        text: jest.fn() as jest.MockedFunction<() => Promise<string>>,
      } as unknown as Response
      jest.mocked(fetch).mockResolvedValueOnce(unquotedChallenge)
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('generic-token')
      const calls = jest.mocked(fetch).mock.calls
      expect(calls[1][0]).toBe(`https://auth.example.com/token?service=${HOSTNAME}&scope=repository%3Amyorg%2Fmyrepo%3Apull`)
    })

    it('should return empty string when WWW-Authenticate is Basic (not Bearer)', async () => {
      const basicResponse = {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: {
          get: (name: string) => (name.toLowerCase() === 'www-authenticate' ? 'Basic realm="Registry"' : null),
          entries: () => Object.entries({'www-authenticate': 'Basic realm="Registry"'})[Symbol.iterator](),
        },
        json: jest.fn() as jest.MockedFunction<() => Promise<unknown>>,
        text: jest.fn() as jest.MockedFunction<() => Promise<string>>,
      } as unknown as Response
      jest.mocked(fetch).mockResolvedValueOnce(basicResponse)

      const token = await (registry as unknown as {getToken: (r: string) => Promise<string>}).getToken('myorg/myrepo')

      expect(token).toBe('')
    })
  })

  describe('getImageInfo', () => {
    it('should use the hostname as base URL when fetching manifests', async () => {
      // discovery probe → Bearer challenge
      jest.mocked(fetch).mockResolvedValueOnce(mockBearerChallenge('https://auth.example.com/token', HOSTNAME))
      // token fetch
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      // manifest list
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(mockResponse(MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      // layers
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(AMD64_LAYERS_MANIFEST))

      await registry.getImageInfo({repository: 'myorg/myrepo', tag: 'latest'})

      const calls = jest.mocked(fetch).mock.calls
      // The manifest fetch is the third call (index 2)
      expect(calls[2][0]).toBe(`https://${HOSTNAME}/v2/myorg/myrepo/manifests/latest`)
    })

    it('should omit Authorization header on manifest and layer fetches when token is empty (open registry)', async () => {
      // discovery probe → open registry (no Bearer challenge)
      jest.mocked(fetch).mockResolvedValueOnce(mockOpenRegistry())
      // manifest list fetch (no token → no Authorization header)
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(mockResponse(MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      // layers fetch
      jest.mocked(fetch).mockResolvedValueOnce(mockResponse(AMD64_LAYERS_MANIFEST))

      await registry.getImageInfo({repository: 'myorg/myrepo', tag: 'latest'})

      const calls = jest.mocked(fetch).mock.calls
      // call index 1 is the manifest fetch; its headers must NOT contain Authorization
      const manifestHeaders = calls[1][1]?.headers as Record<string, string> | undefined
      expect(manifestHeaders).not.toHaveProperty('Authorization')
      // call index 2 is the layers fetch; same expectation
      const layersHeaders = calls[2][1]?.headers as Record<string, string> | undefined
      expect(layersHeaders).not.toHaveProperty('Authorization')
    })
  })
})

describe('GenericRegistry — getImageInfo flows', () => {
  const MULTI_LIST = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
    manifests: [
      {
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        digest: 'sha256:amd64digest',
        size: 1000,
        platform: {architecture: 'amd64', os: 'linux'},
      },
      {
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        digest: 'sha256:arm64digest',
        size: 1000,
        platform: {architecture: 'arm64', os: 'linux'},
      },
      {
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        digest: 'sha256:unknowndigest',
        size: 100,
        platform: {architecture: 'unknown', os: 'unknown'},
      },
    ],
  }
  const AMD64_LAYERS = {schemaVersion: 2, layers: [{digest: 'sha256:amd64layer1'}, {digest: 'sha256:amd64layer2'}]}
  const ARM64_LAYERS = {schemaVersion: 2, layers: [{digest: 'sha256:arm64layer1'}]}
  const SINGLE_MANIFEST = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: {mediaType: 'application/vnd.docker.container.image.v1+json', size: 100, digest: 'sha256:singleconfig'},
    layers: [{digest: 'sha256:singlelayer1'}, {digest: 'sha256:singlelayer2'}],
  }
  const SINGLE_BLOB_CONFIG = {architecture: 'amd64', os: 'linux'}

  let registry: GenericRegistry

  beforeEach(() => {
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>
    registry = new GenericRegistry(HOSTNAME, {realm: 'https://auth.example.com/token', service: HOSTNAME})
    jest.spyOn(registry as unknown as {getCredentials: () => undefined}, 'getCredentials').mockReturnValue(undefined)
  })

  it('should return ImageMap from a manifest list, skipping unknown platform and defaulting arm64 variant to v8', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(MULTI_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse(AMD64_LAYERS))
      .mockResolvedValueOnce(mockResponse(ARM64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'library/nginx', tag: 'latest'})

    expect(imageMap.size).toBe(2)
    expect(imageMap.get('linux|amd64||')?.layers).toEqual(['sha256:amd64layer1', 'sha256:amd64layer2'])
    expect(imageMap.get('linux|arm64|v8|')?.variant).toBe('v8')
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('should return ImageMap from a single manifest without refetching it for layers', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(SINGLE_MANIFEST, {
          'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
          'docker-content-digest': 'sha256:overalldigest',
        }),
      )
      .mockResolvedValueOnce(mockResponse(SINGLE_BLOB_CONFIG))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})

    expect(imageMap.size).toBe(1)
    expect(imageMap.get('linux|amd64||')?.digest).toBe('sha256:overalldigest')
    expect(imageMap.get('linux|amd64||')?.layers).toEqual(['sha256:singlelayer1', 'sha256:singlelayer2'])
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('should throw with the actual content type when it is not recognised', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse({}, {'content-type': 'application/json'}))

    await expect(registry.getImageInfo({repository: 'library/nginx', tag: 'latest'})).rejects.toThrow(
      'Unsupported content type: application/json',
    )
  })

  it('should accept a content type with parameters such as charset', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(
          {schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: MULTI_LIST.manifests.slice(0, 1)},
          {'content-type': 'application/vnd.oci.image.index.v1+json; charset=utf-8'},
        ),
      )
      .mockResolvedValueOnce(mockResponse(AMD64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'library/nginx', tag: 'latest'})
    expect(imageMap.size).toBe(1)
  })

  it('should throw when docker-content-digest header is absent on a single manifest', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(SINGLE_MANIFEST, {'content-type': 'application/vnd.docker.distribution.manifest.v2+json'}))

    await expect(registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})).rejects.toThrow(
      'Missing docker-content-digest header for myorg/myimage:1.0.0',
    )
  })

  it('should throw when blob config is missing required architecture or os fields', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(SINGLE_MANIFEST, {
          'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
          'docker-content-digest': 'sha256:overalldigest',
        }),
      )
      .mockResolvedValueOnce(mockResponse({architecture: 'amd64'}))

    await expect(registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})).rejects.toThrow(
      `Invalid registry response from https://${HOSTNAME}/v2/myorg/myimage/blobs/sha256:singleconfig`,
    )
  })

  it('should return empty layers when a platform manifest has no layers field', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(MANIFEST_LIST, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, mediaType: 'application/vnd.docker.distribution.manifest.v2+json'}))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myrepo', tag: 'latest'})
    expect(imageMap.get('linux|amd64||')?.layers).toEqual([])
  })

  it('should return empty layers when a single manifest has no layers field', async () => {
    const noLayers = {
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      config: {mediaType: 'application/vnd.docker.container.image.v1+json', size: 100, digest: 'sha256:singleconfig'},
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(noLayers, {
          'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
          'docker-content-digest': 'sha256:overalldigest',
        }),
      )
      .mockResolvedValueOnce(mockResponse(SINGLE_BLOB_CONFIG))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})
    expect(imageMap.get('linux|amd64||')?.layers).toEqual([])
  })

  it('should skip manifest entries with no platform field', async () => {
    const list = {
      schemaVersion: 2,
      manifests: [{digest: 'sha256:amd64digest', platform: {architecture: 'amd64', os: 'linux'}}, {digest: 'sha256:noPlatformDigest'}],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse(AMD64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'library/nginx', tag: 'latest'})
    expect(imageMap.size).toBe(1)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('should throw when a manifest body exceeds the size limit', async () => {
    const hugeResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {get: () => null, entries: () => [][Symbol.iterator]()},
      json: jest.fn(),
      text: jest.fn().mockResolvedValue(' '.repeat(8 * 1024 * 1024 + 1)),
    } as unknown as Response
    jest.mocked(fetch).mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE)).mockResolvedValueOnce(hugeResponse)

    await expect(registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})).rejects.toThrow('Failed to read response body')
  })

  it('should throw when a manifest list has more entries than the cap allows', async () => {
    const manyManifests = {
      schemaVersion: 2,
      manifests: Array.from({length: 257}, (_, i) => ({digest: `sha256:d${i}`, platform: {architecture: 'amd64', os: 'linux'}})),
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(manyManifests, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))

    await expect(registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})).rejects.toThrow('Invalid registry response')
  })

  it('should throw when platform fields contain characters outside the allowed set', async () => {
    const list = {
      schemaVersion: 2,
      manifests: [{digest: 'sha256:amd64digest', platform: {architecture: 'amd64', os: 'lin,ux'}}],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))

    await expect(registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})).rejects.toThrow('Invalid registry response')
  })

  it('should accept OCI digests with + algorithm separators and = padding', async () => {
    const digest = 'sha256+b64u:LCa0a2j_xo_5m0U8HTBBNBNCLXBkg7-g-YpeiGJm564=='
    const list = {schemaVersion: 2, manifests: [{digest, platform: {architecture: 'amd64', os: 'linux'}}]}
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse(AMD64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})
    expect(imageMap.get('linux|amd64||')?.digest).toBe(digest)
  })

  it('should parse a BOM-prefixed manifest response', async () => {
    const bomBody = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(MANIFEST_LIST))])
    const bomResponse = new Response(bomBody, {headers: {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}})
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(bomResponse)
      .mockResolvedValueOnce(mockResponse(AMD64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myrepo', tag: 'latest'})
    expect(imageMap.size).toBe(1)
  })

  it('should accept empty optional variant and os.version in a manifest list and apply the arm64 fallback', async () => {
    const list = {
      schemaVersion: 2,
      manifests: [{digest: 'sha256:arm64digest', platform: {architecture: 'arm64', os: 'linux', variant: '', 'os.version': ''}}],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse(ARM64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})
    expect(imageMap.get('linux|arm64|v8|')?.variant).toBe('v8')
  })

  it('should accept empty optional variant and os.version in a blob config', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(
        mockResponse(SINGLE_MANIFEST, {
          'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
          'docker-content-digest': 'sha256:overalldigest',
        }),
      )
      .mockResolvedValueOnce(mockResponse({architecture: 'arm64', os: 'linux', variant: '', 'os.version': ''}))

    const imageMap = await registry.getImageInfo({repository: 'myorg/myimage', tag: '1.0.0'})
    expect(imageMap.get('linux|arm64|v8|')?.variant).toBe('v8')
  })

  it('should throw when a manifest list has no usable platforms', async () => {
    const list = {schemaVersion: 2, manifests: [{digest: 'sha256:nestedindex'}]}
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))

    await expect(registry.getImageInfo({repository: 'library/nginx', tag: 'latest'})).rejects.toThrow('No usable platforms')
  })

  it('should keep windows entries with different os.version as separate platforms', async () => {
    const list = {
      schemaVersion: 2,
      manifests: [
        {digest: 'sha256:win2019', platform: {architecture: 'amd64', os: 'windows', 'os.version': '10.0.17763'}},
        {digest: 'sha256:win2022', platform: {architecture: 'amd64', os: 'windows', 'os.version': '10.0.20348'}},
      ],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, layers: [{digest: 'sha256:winlayer1'}]}))
      .mockResolvedValueOnce(mockResponse({schemaVersion: 2, layers: [{digest: 'sha256:winlayer2'}]}))

    const imageMap = await registry.getImageInfo({repository: 'myorg/winimage', tag: 'latest'})

    expect(imageMap.size).toBe(2)
    expect(imageMap.get('windows|amd64||10.0.17763')?.digest).toBe('sha256:win2019')
    expect(imageMap.get('windows|amd64||10.0.20348')?.digest).toBe('sha256:win2022')
  })

  it('should normalise platform casing in map keys and the arm64 default variant', async () => {
    const list = {
      schemaVersion: 2,
      manifests: [{digest: 'sha256:arm64digest', platform: {architecture: 'ARM64', os: 'Linux'}}],
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(mockResponse(TOKEN_RESPONSE))
      .mockResolvedValueOnce(mockResponse(list, {'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json'}))
      .mockResolvedValueOnce(mockResponse(ARM64_LAYERS))

    const imageMap = await registry.getImageInfo({repository: 'library/nginx', tag: 'latest'})
    expect(imageMap.has('linux|arm64|v8|')).toBe(true)
    expect(imageMap.get('linux|arm64|v8|')?.variant).toBe('v8')
  })
})
