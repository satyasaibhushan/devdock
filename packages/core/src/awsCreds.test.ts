import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AwsCreds, ssoSessionExpiry } from './awsCreds.js'
import type { RunResult } from './exec.js'
import { TokenEndpointError, tokenGrant } from './oidc.js'
import { Supervisor } from './supervisor.js'

// The shape `aws-cli-oidc setup` writes. Port 0 → the callback server picks an
// ephemeral port, so interactive-flow tests never collide with a real 8010.
const OIDC_CONFIG = `cognito-dev:
  aws_federation_role_session_name: aws-cli-oidc-session
  aws_federation_type: oidc
  client_id: client-123
  client_listen_host: localhost
  client_listen_port: "0"
  default_iam_role_arn: arn:aws:iam::1:role/dev-role
  max_session_duration_seconds: "3600"
  oidc_provider_metadata_url: https://idp.example/.well-known/openid-configuration
`

const METADATA_URL = 'https://idp.example/.well-known/openid-configuration'
const AUTHORIZE_URL = 'https://idp.example/oauth2/authorize'
const TOKEN_URL = 'https://idp.example/oauth2/token'
const STS_URL = 'https://sts.test/'

const stsXml = (expiresInMs: number): string => `<AssumeRoleWithWebIdentityResponse>
  <AccessKeyId>AKIA</AccessKeyId>
  <SecretAccessKey>secret</SecretAccessKey>
  <SessionToken>token</SessionToken>
  <Expiration>${new Date(Date.now() + expiresInMs).toISOString()}</Expiration>
</AssumeRoleWithWebIdentityResponse>`

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status })
const metadata = (): Response =>
  json({ authorization_endpoint: AUTHORIZE_URL, token_endpoint: TOKEN_URL })

const ok = (): RunResult => ({ code: 0, stdout: '', stderr: '' })

/** A fetch stub that dispatches on URL and records token-endpoint grants. */
function fakeFetch(handlers: {
  token?: (form: URLSearchParams) => Response
  sts?: (form: URLSearchParams) => Response
}) {
  const grants: URLSearchParams[] = []
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === METADATA_URL) return metadata()
    if (url === TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body))
      grants.push(form)
      return handlers.token?.(form) ?? json({}, 400)
    }
    if (url === STS_URL) {
      const form = new URLSearchParams(String(init?.body))
      return handlers.sts?.(form) ?? new Response(stsXml(3600_000), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  return { fetchFn: fetchFn as unknown as typeof fetch, grants }
}

/** The user watching the UI: records every sign-in URL the manager surfaces
 *  and, when `complete`, follows it — hits its redirect_uri back with a code,
 *  like the real browser redirect would. */
function watchSignIn(creds: AwsCreds, complete = true) {
  const urls: string[] = []
  const timer = setInterval(() => {
    const surfaced = creds.loginUrl()
    if (!surfaced || urls.includes(surfaced)) return
    urls.push(surfaced)
    if (!complete) return
    const url = new URL(surfaced)
    const redirect = url.searchParams.get('redirect_uri') as string
    const state = url.searchParams.get('state') as string
    void fetch(`${redirect}/?code=auth-code&state=${encodeURIComponent(state)}`)
  }, 1)
  return { urls, stop: () => clearInterval(timer) }
}

let dir: string
let configPath: string
let tokenFile: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'devdock-awscreds-'))
  configPath = join(dir, 'config.yaml')
  tokenFile = join(dir, 'aws-oidc.json')
  writeFileSync(configPath, OIDC_CONFIG)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const make = (fetchFn: typeof fetch, extra: Record<string, unknown> = {}) =>
  new AwsCreds({
    oidcConfigPath: configPath,
    tokenFile,
    fetchFn,
    stsUrl: STS_URL,
    ...extra,
  })

describe('AwsCreds', () => {
  it('requires sign-in without a usable saved token, without making network calls', () => {
    const { fetchFn } = fakeFetch({})
    const creds = make(fetchFn)
    const required = { state: 'required', message: 'no AWS sign-in saved' }
    expect(creds.status()).toMatchObject(required)
    for (const contents of ['not json', '{}', '{"refreshToken":""}', '{"refreshToken":" "}']) {
      writeFileSync(tokenFile, contents)
      expect(creds.status()).toMatchObject(required)
    }
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    expect(creds.status().state).toBe('ok')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('reports pending sign-in with its URL, then ok after the callback', async () => {
    const { fetchFn } = fakeFetch({
      token: () => json({ id_token: 'id-1', refresh_token: 'rt-new' }),
    })
    const creds = make(fetchFn, { loginTimeoutMs: 2000 })
    const onPending = vi.fn()
    const warming = creds.warm(onPending)
    await vi.waitFor(() => expect(creds.status().state).toBe('pending'))
    expect(onPending).toHaveBeenCalledOnce()
    const alreadyPending = vi.fn()
    const joining = creds.warm(alreadyPending)
    expect(alreadyPending).toHaveBeenCalledOnce()
    expect(creds.status().loginUrl).toBe(creds.loginUrl())
    expect(creds.status().loginUrl).toMatch(/^https:\/\/idp\.example\/oauth2\/authorize\?/)
    const browser = watchSignIn(creds)
    try {
      expect(await joining).toEqual({ ok: true })
      expect(await warming).toEqual({ ok: true })
      expect(creds.status().state).toBe('ok')
      expect(creds.status()).toMatchObject({
        expiresAt: expect.any(String),
        remainingMinutes: expect.any(Number),
      })
      rmSync(tokenFile)
      expect(creds.status().state).toBe('ok') // the credential is still fresh
    } finally {
      browser.stop()
    }
  })

  it('keeps and logs the rejection reason until a successful mint', async () => {
    writeFileSync(
      tokenFile,
      JSON.stringify({ refreshToken: 'rt-dead', savedAt: Date.now() - 3 * 3600_000 }),
    )
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    let denyRole = true
    const { fetchFn } = fakeFetch({
      token: (form) =>
        form.get('refresh_token') === 'rt-dead'
          ? json({ error: 'invalid_grant', error_description: 'Refresh Token has expired' }, 400)
          : json({ id_token: 'id-1', refresh_token: 'rt-live' }),
      sts: () =>
        denyRole
          ? new Response('<Error><Message>role denied</Message></Error>', { status: 403 })
          : new Response(stsXml(3600_000)),
    })
    const creds = make(fetchFn, { loginTimeoutMs: 150 })
    expect((await creds.warm()).ok).toBe(false)
    expect(() => readFileSync(tokenFile)).toThrow()
    const required = {
      state: 'required',
      message:
        'AWS refresh token rejected after 3h: OIDC token grant failed: HTTP 400 invalid_grant: Refresh Token has expired',
    }
    expect(creds.status()).toMatchObject(required)
    expect(creds.status()).toMatchObject(required)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(required.message)
    const browser = watchSignIn(creds)
    try {
      expect(await creds.login()).toEqual({ ok: false, message: 'role denied' })
      expect(creds.status()).toMatchObject(required)
      expect(JSON.parse(readFileSync(tokenFile, 'utf8')).refreshToken).toBe('rt-live')
      denyRole = false
      expect(await creds.login()).toEqual({ ok: true })
      expect(creds.status().state).toBe('ok')
      expect(log).toHaveBeenCalledTimes(1)
    } finally {
      browser.stop()
    }
  })

  it('keeps sign-in required after timeout and lets login bypass the cooldown', async () => {
    const { fetchFn, grants } = fakeFetch({
      token: () => json({ id_token: 'id-1', refresh_token: 'rt-new' }),
    })
    const creds = make(fetchFn, { loginTimeoutMs: 150, failCooldownMs: 60_000 })
    const failed = await creds.warm()
    expect(failed.ok).toBe(false)
    expect(creds.status()).toMatchObject({ state: 'required', message: failed.message })
    expect(failed.message).toContain('AWS sign-in did not complete in time')
    expect(creds.loginUrl()).toBeUndefined()
    expect(await creds.warm()).toEqual(failed)
    expect(grants).toHaveLength(0)
    const browser = watchSignIn(creds)
    try {
      const login = creds.login()
      expect(creds.login()).toBe(login)
      expect(creds.warm()).toBe(login)
      expect(await login).toEqual({ ok: true })
      expect(creds.status().state).toBe('ok')
      expect(grants).toHaveLength(1)
    } finally {
      browser.stop()
    }
  })

  it('suppresses credential-invoking print calls and retains the one URL after timeout', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'expired' }))
    const { fetchFn } = fakeFetch({ token: () => json({ error: 'invalid_grant' }, 400) })
    const creds = make(fetchFn, { loginTimeoutMs: 250 })
    let finish: (result: RunResult) => void = () => {}
    const runner = vi.fn(
      () =>
        new Promise<RunResult>((resolve) => {
          finish = resolve
        }),
    )
    const supervisor = new Supervisor(runner, undefined, creds)
    const repo = {
      id: 'app',
      name: 'app',
      path: dir,
      configPath: join(dir, 'devspace.yaml'),
      session: 'devdock-app',
      ports: [],
    }
    const print = supervisor.print(repo)
    const concurrentPrint = supervisor.print(repo)
    const queued = supervisor.print({ ...repo, name: 'other' })
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1))

    const warming = creds.warm()
    await vi.waitFor(() => expect(creds.status().state).toBe('pending'))
    const url = creds.status().loginUrl
    expect(url).toBeTruthy()
    for (let n = 0; n < 3; n++) {
      expect((await supervisor.print(repo)).stderr).toContain(url)
      expect((await supervisor.sandbox(repo, 'print')).stderr).toContain(url)
      expect(creds.status().loginUrl).toBe(url)
    }
    finish({ code: -1, stdout: '', stderr: '', timedOut: true })
    expect((await print).stderr).toContain(url)
    expect(await concurrentPrint).toEqual(await print)
    expect((await queued).stderr).toContain(url)
    expect((await warming).ok).toBe(false)
    expect(creds.status()).toMatchObject({
      state: 'required',
      loginUrl: url,
      loginExpiresAt: expect.any(String),
    })
    expect((await supervisor.print(repo)).stderr).toContain(url)
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('reads expiry from the selected SSO session cache only', () => {
    const key = createHash('sha1').update('dev').digest('hex')
    const expiresAt = '2027-02-03T04:05:06Z'
    writeFileSync(
      configPath,
      '[profile devspace]\nsso_session = dev\n[profile other]\nsso_session = other\n',
    )
    writeFileSync(join(dir, `${key}.json`), JSON.stringify({ expiresAt }))
    expect(ssoSessionExpiry(configPath, dir, 'devspace')).toBe(Date.parse(expiresAt))
    expect(ssoSessionExpiry(configPath, dir, 'other')).toBeUndefined()
  })

  it('mints silently via the refresh token grant — no browser', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    const { fetchFn, grants } = fakeFetch({
      token: () => json({ id_token: 'id-1' }),
    })
    const creds = make(fetchFn)
    const browser = watchSignIn(creds, false)
    expect(creds.configured()).toBe(true)

    expect(await creds.warm()).toEqual({ ok: true })
    browser.stop()
    expect(browser.urls).toEqual([]) // the whole point
    expect(grants[0]?.get('grant_type')).toBe('refresh_token')
    expect(grants[0]?.get('refresh_token')).toBe('rt-1')
    expect(grants[0]?.get('client_id')).toBe('client-123')
    expect(creds.fresh()).toBe(true)

    // known-fresh → no second mint
    await creds.warm()
    expect(grants).toHaveLength(1)
  })

  it('passes the id_token and role config to STS and caches by Expiration', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    let stsForm: URLSearchParams | undefined
    const { fetchFn } = fakeFetch({
      token: () => json({ id_token: 'id-1' }),
      sts: (form) => {
        stsForm = form
        return new Response(stsXml(5 * 60_000), { status: 200 }) // < 10 min margin
      },
    })
    const creds = make(fetchFn)
    const r = await creds.credential()
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.cred.AccessKeyId).toBe('AKIA')
      expect(r.cred.Version).toBe(1)
    }
    expect(stsForm?.get('Action')).toBe('AssumeRoleWithWebIdentity')
    expect(stsForm?.get('RoleArn')).toBe('arn:aws:iam::1:role/dev-role')
    expect(stsForm?.get('RoleSessionName')).toBe('aws-cli-oidc-session')
    expect(stsForm?.get('WebIdentityToken')).toBe('id-1')
    expect(stsForm?.get('DurationSeconds')).toBe('3600')
    expect(creds.fresh()).toBe(false) // near expiry → next warm re-mints
  })

  it('falls back to ONE interactive PKCE login when there is no refresh token', async () => {
    const { fetchFn, grants } = fakeFetch({
      token: (form) =>
        form.get('grant_type') === 'authorization_code'
          ? json({ id_token: 'id-2', refresh_token: 'rt-new' })
          : json({ error: 'invalid_grant' }, 400),
    })
    const creds = make(fetchFn)
    const browser = watchSignIn(creds)

    expect(await creds.warm()).toEqual({ ok: true })
    browser.stop()
    // surfaced for the user to open (nothing is launched on the host), then cleared
    expect(browser.urls).toHaveLength(1)
    expect(browser.urls[0]).toMatch(/^https:\/\/idp\.example\/oauth2\/authorize\?/)
    expect(creds.loginUrl()).toBeUndefined()
    const grant = grants.find((g) => g.get('grant_type') === 'authorization_code')
    expect(grant?.get('code')).toBe('auth-code')
    expect(grant?.get('code_verifier')).toBeTruthy()
    // the refresh token is persisted — the next expiry refreshes silently
    expect(JSON.parse(readFileSync(tokenFile, 'utf8')).refreshToken).toBe('rt-new')
  })

  it('burns a dead refresh token (invalid_grant) and goes interactive', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-dead' }))
    const { fetchFn, grants } = fakeFetch({
      token: (form) =>
        form.get('grant_type') === 'refresh_token'
          ? json({ error: 'invalid_grant' }, 400)
          : json({ id_token: 'id-3', refresh_token: 'rt-live' }),
    })
    const creds = make(fetchFn)
    const browser = watchSignIn(creds)

    expect(await creds.warm()).toEqual({ ok: true })
    browser.stop()
    expect(grants.map((g) => g.get('grant_type'))).toEqual(['refresh_token', 'authorization_code'])
    expect(JSON.parse(readFileSync(tokenFile, 'utf8')).refreshToken).toBe('rt-live')
  })

  it('keeps the refresh token on transport failure — no browser fallback', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === METADATA_URL) return metadata()
      throw new Error('network is down')
    }) as unknown as typeof fetch
    const creds = make(fetchFn, { failCooldownMs: 0 })
    const browser = watchSignIn(creds, false)

    const r = await creds.warm()
    browser.stop()
    expect(r.ok).toBe(false)
    expect(r.message).toContain('network is down')
    expect(browser.urls).toEqual([])
    expect(JSON.parse(readFileSync(tokenFile, 'utf8')).refreshToken).toBe('rt-1')
  })

  it.each([401, 403, 429, 500, 502, 503])(
    'preserves refresh tokens after HTTP %i and recovers silently',
    async (status) => {
      writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
      let failing = true
      const { fetchFn } = fakeFetch({
        token: () =>
          failing ? json({ error: 'temporarily_unavailable' }, status) : json({ id_token: 'id-1' }),
      })
      const creds = make(fetchFn, { failCooldownMs: 0, loginTimeoutMs: 20 })
      const browser = watchSignIn(creds, false)
      expect((await creds.warm()).ok).toBe(false)
      expect(JSON.parse(readFileSync(tokenFile, 'utf8')).refreshToken).toBe('rt-1')
      failing = false
      expect(await creds.warm()).toEqual({ ok: true })
      browser.stop()
      expect(browser.urls).toEqual([])
    },
  )

  it('preserves a rotated refresh token when the response is missing an ID token', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    const { fetchFn } = fakeFetch({ token: () => json({ refresh_token: 'rt-2' }) })
    const creds = make(fetchFn, { loginTimeoutMs: 20 })
    const browser = watchSignIn(creds, false)
    expect((await creds.warm()).ok).toBe(false)
    browser.stop()
    expect(browser.urls).toEqual([])
    expect(JSON.parse(readFileSync(tokenFile, 'utf8')).refreshToken).toBe('rt-2')
  })

  it('single-flights concurrent warms', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    let release: (r: Response) => void = () => {}
    const gate = new Promise<Response>((res) => {
      release = res
    })
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === METADATA_URL) return metadata()
      if (url === TOKEN_URL) return gate
      return new Response(stsXml(3600_000), { status: 200 })
    }) as unknown as typeof fetch
    const creds = make(fetchFn)

    const [a, b] = [creds.warm(), creds.warm()]
    release(json({ id_token: 'id-1' }))
    expect(await a).toEqual({ ok: true })
    expect(await b).toEqual({ ok: true })
    // one metadata + one token grant + one STS call — not two of each
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(3)
  })

  it('reports failure and holds a cooldown before retrying', async () => {
    const { fetchFn } = fakeFetch({
      sts: () => new Response('<Error><Message>role denied</Message></Error>', { status: 403 }),
      token: () => json({ id_token: 'id-1' }),
    })
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    const creds = make(fetchFn, { failCooldownMs: 60_000 })

    const r = await creds.warm()
    expect(r.ok).toBe(false)
    expect(r.message).toContain('role denied')
    // within cooldown: same answer, no re-mint (no surprise browser tabs)
    expect((await creds.warm()).ok).toBe(false)
    const tokenCalls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => String(c[0]) === STS_URL,
    )
    expect(tokenCalls).toHaveLength(1)
  })

  it('recovers after a cooldown expires', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    let stsCalls = 0
    const { fetchFn } = fakeFetch({
      token: () => json({ id_token: 'id-1' }),
      sts: () =>
        ++stsCalls === 1
          ? new Response('<Error><Message>nope</Message></Error>', { status: 403 })
          : new Response(stsXml(3600_000), { status: 200 }),
    })
    const creds = make(fetchFn, { failCooldownMs: 0 })
    expect((await creds.warm()).ok).toBe(false)
    expect((await creds.warm()).ok).toBe(true)
  })

  it('is a no-op without an aws-cli-oidc config', async () => {
    for (const path of [null, join(dir, 'nope.yaml')]) {
      const fetchFn = vi.fn() as unknown as typeof fetch
      const creds = new AwsCreds({ oidcConfigPath: path, tokenFile, fetchFn })
      expect(creds.configured()).toBe(false)
      expect(creds.status().state).toBe('ok')
      expect(await creds.warm()).toEqual({ ok: true })
      expect((await creds.credential()).ok).toBe(false)
      expect(fetchFn).not.toHaveBeenCalled()
    }
  })

  it('ignores non-oidc provider entries', async () => {
    writeFileSync(
      configPath,
      'saml-prov:\n  aws_federation_type: saml2\n  client_id: x\n  oidc_provider_metadata_url: y\n  default_iam_role_arn: z\n',
    )
    const creds = make(vi.fn() as unknown as typeof fetch)
    expect(creds.configured()).toBe(false)
  })

  it('clearTokens forgets the refresh token and the minted credential', async () => {
    writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt-1' }))
    const { fetchFn } = fakeFetch({ token: () => json({ id_token: 'id-1' }) })
    const creds = make(fetchFn)
    await creds.warm()
    expect(creds.fresh()).toBe(true)
    creds.clearTokens()
    expect(creds.fresh()).toBe(false)
    expect(() => readFileSync(tokenFile, 'utf8')).toThrow()
  })
})

describe('tokenGrant', () => {
  it.each([
    [
      { error: 'invalid_grant', error_description: 'Refresh Token has expired' },
      ' invalid_grant: Refresh Token has expired',
      true,
    ],
    [{ error: 'invalid_grant' }, ' invalid_grant', true],
    [{ error_description: 'Try again' }, ' Try again', false],
    [{ error: 12, error_description: {} }, '', false],
  ])(
    'reports provider error fields without response tokens: %j',
    async (body, detail, invalidGrant) => {
      const { fetchFn } = fakeFetch({
        token: () => json({ ...body, id_token: 'secret-id', refresh_token: 'secret-refresh' }, 400),
      })
      await expect(
        tokenGrant(fetchFn, TOKEN_URL, { refresh_token: 'secret-request' }),
      ).rejects.toMatchObject({
        message: `OIDC token grant failed: HTTP 400${detail}`,
        invalidGrant,
      })
    },
  )
})
