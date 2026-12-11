import {describe, it, expect} from '@jest/globals'
import {findDiffImages, parseImageInput, ImageInput, getDiffs} from '../src/image-utils.js'
import {ImageInfo, ImageMap} from '../src/registry.js'

describe('findDiffImages', () => {
  it('should return diff images when layers do not match', () => {
    const set1: ImageMap = new Map<string, ImageInfo>([
      [
        'linux/amd64',
        {
          os: 'linux',
          architecture: 'amd64',
          digest: 'digest1',
          layers: ['layer1', 'layer10', 'layer20', 'layer30'],
        },
      ],
      [
        'linux/arm64/v8',
        {
          os: 'linux',
          architecture: 'arm64',
          digest: 'digest2',
          layers: ['layer1', 'layer2', 'layer3', 'layer4'],
          variant: 'v8',
        },
      ],
    ])

    const set2: ImageMap = new Map<string, ImageInfo>([
      [
        'linux/amd64',
        {
          os: 'linux',
          architecture: 'amd64',
          digest: 'digest2',
          layers: ['layer1', 'layer2', 'layer3', 'layer4'],
        },
      ],
    ])

    const result = findDiffImages(set1, set2)
    expect(result).toEqual([
      {
        os: 'linux',
        architecture: 'amd64',
        digest: 'digest2',
        layers: ['layer1', 'layer2', 'layer3', 'layer4'],
      },
      // linux/arm64/v8 exists in the base but not in the target — also a diff,
      // reported with no digest (the target has no such manifest)
      {
        os: 'linux',
        architecture: 'arm64',
        variant: 'v8',
        digest: '',
        layers: [],
      },
    ])
  })

  it('should return a diff entry when the target is missing a platform entirely', () => {
    const set1: ImageMap = new Map([['linux/arm64/v8', {os: 'linux', architecture: 'arm64', variant: 'v8', digest: 'd1', layers: ['l1']}]])
    expect(findDiffImages(set1, new Map())).toEqual([{os: 'linux', architecture: 'arm64', variant: 'v8', digest: '', layers: []}])
  })

  it('should match platforms differing only by a missing version', () => {
    const set1: ImageMap = new Map([
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd1', layers: ['l1', 'l2']}],
    ])
    const sameLayers: ImageMap = new Map([
      ['windows|amd64||', {os: 'windows', architecture: 'amd64', digest: 'd2', layers: ['l1', 'l2', 'l3']}],
    ])
    expect(findDiffImages(set1, sameLayers)).toEqual([])

    const diffLayers: ImageMap = new Map([['windows|amd64||', {os: 'windows', architecture: 'amd64', digest: 'd2', layers: ['old']}]])
    // The diff entry keeps the base version so version-specific filters can see it.
    expect(findDiffImages(set1, diffLayers)).toEqual([
      {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd2', layers: ['old']},
    ])
  })

  it('should not depend on candidate order when several versioned entries could match a versionless base', () => {
    const base: ImageMap = new Map([['windows|amd64||', {os: 'windows', architecture: 'amd64', digest: 'd1', layers: ['l1']}]])
    const covering: ImageInfo = {os: 'windows', architecture: 'amd64', version: '10.0.17763', digest: 'd2', layers: ['l1', 'l2']}
    const outdated: ImageInfo = {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd3', layers: ['old']}
    const coveringFirst: ImageMap = new Map([
      ['windows|amd64||10.0.17763', covering],
      ['windows|amd64||10.0.20348', outdated],
    ])
    const outdatedFirst: ImageMap = new Map([
      ['windows|amd64||10.0.20348', outdated],
      ['windows|amd64||10.0.17763', covering],
    ])
    expect(findDiffImages(base, coveringFirst)).toEqual([])
    expect(findDiffImages(base, outdatedFirst)).toEqual([])
  })

  it('should select the same fallback candidate regardless of entry order', () => {
    const base: ImageMap = new Map([['windows|amd64||', {os: 'windows', architecture: 'amd64', digest: 'd1', layers: ['l1']}]])
    const older: ImageInfo = {os: 'windows', architecture: 'amd64', version: '10.0.17763', digest: 'd-older', layers: ['old-a']}
    const newer: ImageInfo = {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd-newer', layers: ['old-b']}
    const olderFirst: ImageMap = new Map([
      ['windows|amd64||10.0.17763', older],
      ['windows|amd64||10.0.20348', newer],
    ])
    const newerFirst: ImageMap = new Map([
      ['windows|amd64||10.0.20348', newer],
      ['windows|amd64||10.0.17763', older],
    ])
    expect(findDiffImages(base, olderFirst)).toEqual(findDiffImages(base, newerFirst))
    expect(findDiffImages(base, newerFirst)[0]?.digest).toBe('d-older')
  })

  it('should not match platforms with different versions on both sides', () => {
    const set1: ImageMap = new Map([
      ['windows|amd64||10.0.17763', {os: 'windows', architecture: 'amd64', version: '10.0.17763', digest: 'd1', layers: ['l1']}],
    ])
    const set2: ImageMap = new Map([
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd2', layers: ['l1']}],
    ])
    expect(findDiffImages(set1, set2)).toEqual([{os: 'windows', architecture: 'amd64', version: '10.0.17763', digest: '', layers: []}])
  })

  it('should match platforms case-insensitively', () => {
    const set1: ImageMap = new Map([['Linux|AMD64||', {os: 'Linux', architecture: 'AMD64', digest: 'd1', layers: ['l1', 'l2']}]])
    const set2: ImageMap = new Map([['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['l1', 'l2']}]])
    expect(findDiffImages(set1, set2)).toEqual([])
  })

  it('should treat empty base layers as a diff only when the target has layers', () => {
    const empty: ImageMap = new Map([['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd1', layers: []}]])
    const alsoEmpty: ImageMap = new Map([['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: []}]])
    const withLayers: ImageMap = new Map([['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['l1']}]])
    expect(findDiffImages(empty, alsoEmpty)).toEqual([])
    expect(findDiffImages(empty, withLayers)).toEqual([{os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['l1']}])
  })

  it('should not return diff images when all layers from obj1 are in obj2', () => {
    const set1: ImageMap = new Map<string, ImageInfo>([
      [
        'linux/arm64/v8',
        {
          os: 'linux',
          architecture: 'arm64',
          digest: 'digest1',
          layers: ['layer1', 'layer2', 'layer3'],
          variant: 'v8',
        },
      ],
    ])

    const set2: ImageMap = new Map<string, ImageInfo>([
      [
        'linux/arm64/v8',
        {
          os: 'linux',
          architecture: 'arm64',
          digest: 'digest2',
          layers: ['layer1', 'layer2', 'layer3', 'layer4'],
          variant: 'v8',
        },
      ],
    ])

    const result = findDiffImages(set1, set2)
    expect(result).toEqual([])
  })
})

describe('parseImageInput', () => {
  it('should parse image string with default registry and tag', () => {
    const imageString = 'nginx'
    const expectedResult: ImageInput = {
      registry: 'docker.io',
      image: 'library/nginx',
      tag: 'latest',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with custom registry and default tag', () => {
    const imageString = 'myregistry.example.com/nginx'
    const expectedResult: ImageInput = {
      registry: 'myregistry.example.com',
      image: 'nginx',
      tag: 'latest',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with custom registry, organization and default tag', () => {
    const imageString = 'myregistry.example.com/myorg/nginx'
    const expectedResult: ImageInput = {
      registry: 'myregistry.example.com',
      image: 'myorg/nginx',
      tag: 'latest',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with custom registry, organization, and tag', () => {
    const imageString = 'myregistry.example.com/myorg/nginx:1.0.0'
    const expectedResult: ImageInput = {
      registry: 'myregistry.example.com',
      image: 'myorg/nginx',
      tag: '1.0.0',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with default registry, organization, and custom tag', () => {
    const imageString = 'myorg/nginx:1.0.0'
    const expectedResult: ImageInput = {
      registry: 'docker.io',
      image: 'myorg/nginx',
      tag: '1.0.0',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with default registry and custom tag', () => {
    const imageString = 'nginx:1.0.0'
    const expectedResult: ImageInput = {
      registry: 'docker.io',
      image: 'library/nginx',
      tag: '1.0.0',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with host:port registry and no tag', () => {
    const imageString = 'localhost:5000/myorg/myimage'
    const expectedResult: ImageInput = {
      registry: 'localhost:5000',
      image: 'myorg/myimage',
      tag: 'latest',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with host:port registry and tag', () => {
    const imageString = 'localhost:5000/myorg/myimage:1.2.3'
    const expectedResult: ImageInput = {
      registry: 'localhost:5000',
      image: 'myorg/myimage',
      tag: '1.2.3',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse image string with host:port registry, single-component image, and tag', () => {
    const imageString = 'registry.example.com:5000/myimage:latest'
    const expectedResult: ImageInput = {
      registry: 'registry.example.com:5000',
      image: 'myimage',
      tag: 'latest',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })

  it('should parse a digest reference', () => {
    expect(parseImageInput('user/app@sha256:abc123')).toEqual({registry: 'docker.io', image: 'user/app', tag: 'sha256:abc123'})
  })

  it('should parse a tag plus digest reference', () => {
    expect(parseImageInput('myreg.example.com/myorg/app:1.0@sha256:abc123')).toEqual({
      registry: 'myreg.example.com',
      image: 'myorg/app',
      tag: 'sha256:abc123',
    })
  })

  it('should expand official images for index.docker.io and registry-1.docker.io', () => {
    expect(parseImageInput('index.docker.io/nginx:latest')).toEqual({registry: 'docker.io', image: 'library/nginx', tag: 'latest'})
    expect(parseImageInput('registry-1.docker.io/nginx')).toEqual({registry: 'docker.io', image: 'library/nginx', tag: 'latest'})
  })

  it('should normalise registry case', () => {
    expect(parseImageInput('Docker.IO/nginx:1.0')).toEqual({registry: 'docker.io', image: 'library/nginx', tag: '1.0'})
  })

  it('should throw on empty or malformed references', () => {
    expect(() => parseImageInput('')).toThrow('must not be empty')
    expect(() => parseImageInput('   ')).toThrow('must not be empty')
    expect(() => parseImageInput('nginx:')).toThrow('Invalid image reference')
    expect(() => parseImageInput('@sha256:abc')).toThrow('Invalid image reference')
    expect(() => parseImageInput('user/app@')).toThrow('Invalid image reference')
  })

  it('should throw on dot-segment references and tags', () => {
    expect(() => parseImageInput('user/../app')).toThrow('Invalid image reference')
    expect(() => parseImageInput('user/./app')).toThrow('Invalid image reference')
    expect(() => parseImageInput('reg.example.com/../../admin')).toThrow('Invalid image reference')
    expect(() => parseImageInput('user/app:..')).toThrow('Invalid image reference')
    expect(() => parseImageInput('user/app@..')).toThrow('Invalid image reference')
  })

  it('should parse three-component Docker Hub image as org/repo/subimage on docker.io', () => {
    const imageString = 'myorg/myrepo/subimage:tag'
    const expectedResult: ImageInput = {
      registry: 'docker.io',
      image: 'myorg/myrepo/subimage',
      tag: 'tag',
    }

    const result = parseImageInput(imageString)
    expect(result).toEqual(expectedResult)
  })
})

const image1: ImageMap = new Map([
  [
    'linux/amd64',
    {
      os: 'linux',
      architecture: 'amd64',
      digest: '123',
      layers: ['layer1', 'layer20', 'layer30'],
    },
  ],
  [
    'linux/arm64/v8',
    {
      os: 'linux',
      architecture: 'arm64',
      variant: 'v8',
      digest: '456',
      layers: ['layer1', 'layer20', 'layer30'],
    },
  ],
])

const image2: ImageMap = new Map([
  [
    'linux/amd64',
    {
      os: 'linux',
      architecture: 'amd64',
      digest: '789',
      layers: ['layer1', 'layer2', 'layer3', 'layer4'],
    },
  ],
  [
    'linux/arm64/v8',
    {
      os: 'linux',
      architecture: 'arm64',
      variant: 'v8',
      digest: '101112',
      layers: ['layer1', 'layer2', 'layer3', 'layer4'],
    },
  ],
])

describe('getDiffs', () => {
  it('should return all diff images when platforms is "all"', () => {
    const expectedResult: ImageInfo[] = [
      {
        os: 'linux',
        architecture: 'amd64',
        digest: '789',
        layers: ['layer1', 'layer2', 'layer3', 'layer4'],
      },
      {
        os: 'linux',
        architecture: 'arm64',
        variant: 'v8',
        digest: '101112',
        layers: ['layer1', 'layer2', 'layer3', 'layer4'],
      },
    ]

    const result = getDiffs(['all'], image1, image2)
    expect(result).toEqual(expectedResult)
  })

  it('should return diff images for specified platform', () => {
    const expectedResult: ImageInfo[] = [
      {
        os: 'linux',
        architecture: 'amd64',
        digest: '789',
        layers: ['layer1', 'layer2', 'layer3', 'layer4'],
      },
    ]

    const result = getDiffs(['linux/amd64'], image1, image2)
    expect(result).toEqual(expectedResult)
  })

  it('should return diff images for multiple specified platforms', () => {
    const expectedResult: ImageInfo[] = [
      {
        os: 'linux',
        architecture: 'amd64',
        digest: '789',
        layers: ['layer1', 'layer2', 'layer3', 'layer4'],
      },
      {
        os: 'linux',
        architecture: 'arm64',
        variant: 'v8',
        digest: '101112',
        layers: ['layer1', 'layer2', 'layer3', 'layer4'],
      },
    ]

    const result = getDiffs(['linux/amd64', 'linux/arm64'], image1, image2)
    expect(result).toEqual(expectedResult)
  })

  it('should return empty array when there are no diff images for specified platform', () => {
    const expectedResult: ImageInfo[] = []

    const result = getDiffs(['windows/amd64'], image1, image2)
    expect(result).toEqual(expectedResult)
  })

  it('should match platforms case-insensitively', () => {
    expect(getDiffs(['LINUX/AMD64'], image1, image2)).toHaveLength(1)
    expect(getDiffs(['Linux/Arm64/V8'], image1, image2)).toHaveLength(1)
  })

  it('should return all diffs for an empty platform list', () => {
    expect(getDiffs([], image1, image2)).toHaveLength(2)
  })

  it('should ignore base platforms a single-platform target never had under "all"', () => {
    const single: ImageMap = new Map([
      ['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['layer1', 'layer20', 'layer30', 'extra']}],
    ])
    expect(getDiffs(['all'], image1, single)).toEqual([])

    const outdated: ImageMap = new Map([['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['old']}]])
    const diffs = getDiffs(['all'], image1, outdated)
    expect(diffs).toHaveLength(1)
    expect(diffs[0]?.architecture).toBe('amd64')
  })

  it('should report a missing platform when it is explicitly requested', () => {
    const single: ImageMap = new Map([
      ['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['layer1', 'layer20', 'layer30']}],
    ])
    const diffs = getDiffs(['linux/arm64'], image1, single)
    expect(diffs).toHaveLength(1)
    expect(diffs[0]?.architecture).toBe('arm64')
  })

  it('should ignore missing platforms under "all" for a partial multi-platform target', () => {
    const multi: ImageMap = new Map([
      ['linux|amd64||', {os: 'linux', architecture: 'amd64', digest: 'd2', layers: ['layer1', 'layer20', 'layer30']}],
      ['linux|386||', {os: 'linux', architecture: '386', digest: 'd3', layers: ['layer1']}],
    ])
    // arm64 is missing from the target, but under "all" partial builds are by design.
    expect(getDiffs(['all'], image1, multi)).toEqual([])
    // Explicitly requesting it still reports the missing platform.
    expect(getDiffs(['linux/arm64'], image1, multi)).toHaveLength(1)
  })

  it('should keep a windows version mismatch as a diff under "all"', () => {
    const base: ImageMap = new Map([
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'b1', layers: ['l1']}],
    ])
    const img: ImageMap = new Map([
      ['windows|amd64||10.0.20348.999', {os: 'windows', architecture: 'amd64', version: '10.0.20348.999', digest: 't1', layers: ['old']}],
    ])
    const diffs = getDiffs(['all'], base, img)
    expect(diffs).toHaveLength(1)
    expect(diffs[0]?.version).toBe('10.0.20348')
  })

  it('should exclude absent windows families under "all" while keeping revision updates', () => {
    const base: ImageMap = new Map([
      ['windows|amd64||10.0.17763', {os: 'windows', architecture: 'amd64', version: '10.0.17763', digest: 'b1', layers: ['l1']}],
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'b2', layers: ['l1']}],
    ])
    const img: ImageMap = new Map([
      ['windows|amd64||10.0.20348.999', {os: 'windows', architecture: 'amd64', version: '10.0.20348.999', digest: 't1', layers: ['old']}],
    ])
    const diffs = getDiffs(['all'], base, img)
    expect(diffs).toHaveLength(1)
    expect(diffs[0]?.version).toBe('10.0.20348')
  })

  it('should not match linux/arm against a linux/arm/v7 diff', () => {
    const base: ImageMap = new Map([['linux|arm|v7|', {os: 'linux', architecture: 'arm', variant: 'v7', digest: 'd1', layers: ['l1']}]])
    const img: ImageMap = new Map([['linux|arm|v7|', {os: 'linux', architecture: 'arm', variant: 'v7', digest: 'd2', layers: ['old']}]])
    expect(getDiffs(['linux/arm'], base, img)).toEqual([])
    expect(getDiffs(['linux/arm/v7'], base, img)).toHaveLength(1)
  })

  it('should not match linux/arm/v7 against a diff with no variant', () => {
    const base: ImageMap = new Map([['linux|arm||', {os: 'linux', architecture: 'arm', digest: 'd1', layers: ['l1']}]])
    const img: ImageMap = new Map([['linux|arm||', {os: 'linux', architecture: 'arm', digest: 'd2', layers: ['old']}]])
    expect(getDiffs(['linux/arm/v7'], base, img)).toEqual([])
  })

  it('should prefer the requested windows version over a covering candidate', () => {
    const base: ImageMap = new Map([['windows|amd64||', {os: 'windows', architecture: 'amd64', digest: 'd1', layers: ['l1']}]])
    const covering: ImageInfo = {os: 'windows', architecture: 'amd64', version: '10.0.17763', digest: 'd-cover', layers: ['l1', 'l2']}
    const outdated: ImageInfo = {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd-outdated', layers: ['old']}
    const target: ImageMap = new Map([
      ['windows|amd64||10.0.20348', outdated],
      ['windows|amd64||10.0.17763', covering],
    ])
    // Explicit version: the requested (outdated) candidate wins over the covering one.
    expect(getDiffs(['windows/amd64/10.0.20348'], base, target)).toEqual([
      expect.objectContaining({digest: 'd-outdated', version: '10.0.20348'}),
    ])
    // Requesting the covering version itself: no diff.
    expect(getDiffs(['windows/amd64/10.0.17763'], base, target)).toEqual([])
    // No version requested: unrestricted coverage preference still applies.
    expect(getDiffs(['windows/amd64'], base, target)).toEqual([])
    expect(getDiffs(['all'], base, target)).toEqual([])
  })

  it('should match a windows version segment against the diff version', () => {
    const base: ImageMap = new Map([
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd1', layers: ['l1']}],
    ])
    const img: ImageMap = new Map([
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd2', layers: ['old']}],
    ])
    expect(getDiffs(['windows/amd64/10.0.20348'], base, img)).toHaveLength(1)
    expect(getDiffs(['windows/amd64/10.0.17763'], base, img)).toEqual([])
    expect(getDiffs(['windows/amd64'], base, img)).toHaveLength(1)
  })

  it('should keep the base version on a fallback-matched diff', () => {
    const base: ImageMap = new Map([
      ['windows|amd64||10.0.20348', {os: 'windows', architecture: 'amd64', version: '10.0.20348', digest: 'd1', layers: ['l1']}],
    ])
    const img: ImageMap = new Map([['windows|amd64||', {os: 'windows', architecture: 'amd64', digest: 'd2', layers: ['old']}]])
    const diffs = getDiffs(['windows/amd64/10.0.20348'], base, img)
    expect(diffs).toHaveLength(1)
    expect(diffs[0]?.version).toBe('10.0.20348')
  })

  it('should match windows/arm64 platforms', () => {
    const base: ImageMap = new Map([
      [
        'windows|arm64|v8|10.0.20348',
        {os: 'windows', architecture: 'arm64', variant: 'v8', version: '10.0.20348', digest: 'd1', layers: ['l1']},
      ],
    ])
    const img: ImageMap = new Map([
      [
        'windows|arm64|v8|10.0.20348',
        {os: 'windows', architecture: 'arm64', variant: 'v8', version: '10.0.20348', digest: 'd2', layers: ['old']},
      ],
    ])
    expect(getDiffs(['windows/arm64'], base, img)).toHaveLength(1)
    expect(getDiffs(['windows/arm64/10.0.20348'], base, img)).toHaveLength(1)
    expect(getDiffs(['windows/arm64/10.0.20348/v8'], base, img)).toHaveLength(1)
    // A lone v8 segment is a variant, not a version, so it still matches.
    expect(getDiffs(['windows/arm64/v8'], base, img)).toHaveLength(1)
  })

  it('should match explicit arm64 variants exactly', () => {
    const base: ImageMap = new Map([['linux|arm64|v9|', {os: 'linux', architecture: 'arm64', variant: 'v9', digest: 'd1', layers: ['l1']}]])
    const img: ImageMap = new Map([['linux|arm64|v9|', {os: 'linux', architecture: 'arm64', variant: 'v9', digest: 'd2', layers: ['old']}]])
    expect(getDiffs(['linux/arm64/v9'], base, img)).toHaveLength(1)
    expect(getDiffs(['linux/arm64'], base, img)).toEqual([])
  })
})
