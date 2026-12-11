const MAX_ERROR_BODY_LENGTH = 1000
const MAX_BODY_BYTES = 8 * 1024 * 1024

/**
 * Reads a response body as text, aborting past MAX_BODY_BYTES so one huge
 * response from an untrusted registry cannot exhaust memory. Falls back to
 * `text()` when the body is not a readable stream (e.g. test doubles).
 */
export async function readBodyWithLimit(response: Response): Promise<string> {
  const body = response.body
  if (!body?.getReader) {
    const text = await response.text()
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
      throw new Error(`response body exceeds ${MAX_BODY_BYTES} bytes`)
    }
    return text.replace(/^\uFEFF/, '')
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let done = false
  while (!done) {
    const result = await reader.read()
    done = result.done
    if (!result.done) {
      total += result.value.byteLength
      if (total > MAX_BODY_BYTES) {
        await reader.cancel()
        throw new Error(`response body exceeds ${MAX_BODY_BYTES} bytes`)
      }
      chunks.push(result.value)
    }
  }
  // TextDecoder (unlike Buffer.toString) strips a leading BOM, matching the
  // behaviour of Response.text()/json() that this replaces — JSON.parse would
  // otherwise reject BOM-prefixed bodies.
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/** Truncates a string to MAX_ERROR_BODY_LENGTH characters, appending a marker if truncated. */
function truncateBody(body: string): string {
  if (body.length > MAX_ERROR_BODY_LENGTH) {
    return body.slice(0, MAX_ERROR_BODY_LENGTH) + '... [truncated]'
  }
  return body
}

/** Error thrown when fetching a bearer token fails; carries the HTTP status when there is one. */
export class TokenFetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: {cause?: unknown},
  ) {
    super(message, options)
    this.name = 'TokenFetchError'
  }
}

/** Builds an HTTP Basic Authorization header value from a username and password. */
export function buildBasicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

/**
 * Fetches a bearer token from a registry auth endpoint.
 * Accepts a JSON response containing either a `token` field or an `access_token` field
 * (OAuth2 compatibility alias per the distribution spec). A non-empty `token` value takes
 * precedence; an empty-string `token` is treated as absent and falls back to `access_token`.
 * Optional chaining guards against `JSON.parse` returning `null` or a non-object value.
 * @throws {Error} on network failure, non-2xx status, invalid JSON, or a missing/empty token field
 */
export async function fetchToken(url: string, headers: Record<string, string>, errorPrefix: string): Promise<string> {
  let response: Response
  try {
    response = await fetch(url, {headers, signal: AbortSignal.timeout(30_000)})
  } catch (e) {
    throw new TokenFetchError(`${errorPrefix}: network error - ${e instanceof Error ? e.message : String(e)}`, undefined, {cause: e})
  }
  if (!response.ok) {
    let body = ''
    try {
      body = await readBodyWithLimit(response)
    } catch {
      // ignore body read errors on error responses
    }
    const details = body ? ` - ${truncateBody(body)}` : ''
    throw new TokenFetchError(`${errorPrefix}: ${response.status} ${response.statusText}${details}`, response.status)
  }
  let body: string
  try {
    body = await readBodyWithLimit(response)
  } catch (e) {
    throw new TokenFetchError(
      `${errorPrefix}: failed to read response body (status: ${response.status}): ${e instanceof Error ? e.message : String(e)}`,
      response.status,
      {cause: e},
    )
  }
  let data: {token?: string; access_token?: string}
  try {
    data = JSON.parse(body) as {token?: string; access_token?: string}
  } catch (e) {
    const details = body ? ` - ${truncateBody(body)}` : ''
    throw new TokenFetchError(
      `${errorPrefix}: failed to parse JSON response (status: ${response.status}, content-type: ${response.headers.get('content-type')}${details}): ${e instanceof Error ? e.message : String(e)}`,
      response.status,
      {cause: e},
    )
  }
  // Per the distribution spec, registries may return either `token` or `access_token`
  // (OAuth2 compatibility alias). Prefer `token` only when it is a non-empty string;
  // an empty-string `token` field is treated as absent and falls back to `access_token`.
  // Optional chaining guards against JSON.parse returning null or a non-object value.
  const token = typeof data?.token === 'string' && data.token.length > 0 ? data.token : data?.access_token
  if (!token || typeof token !== 'string' || token.length === 0) {
    throw new TokenFetchError(`${errorPrefix}: response did not contain a valid token`, response.status)
  }
  return token
}
