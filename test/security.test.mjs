/**
 * Regression tests for GitHub issue #1:
 *
 *   安全问题：/session/restore 未鉴权返回 DeepSeek 网页登录凭证
 *
 * Covers:
 *   1. `session/restore` and `session/save` are gone from HTTP entirely.
 *   2. Every route rejects requests without a DSH browser session (401/403),
 *      and fails closed when `connection` itself is absent.
 *   3. Cross-site Origin, Sec-Fetch-Site: cross-site, DNS-rebinding Host and
 *      non-loopback peers claiming a loopback Host are refused (403), while
 *      authorities DSH trusts (connection.trustedHosts, e.g. Tailscale Serve)
 *      still reach the routes and stay behind DSH admission + write tokens.
 *   4. Writes require POST plus the per-process random route token.
 *   5. `connection.fetch` is used when available (never shadowing `/api` with
 *      unadmitted `webServer` exact routes), including when `connection`
 *      arrives after plugin load.
 *   6. Snapshots on disk contain ciphertext only, legacy plaintext is migrated
 *      and erased, and real Windows DPAPI (on Windows) round-trips secrets.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { after, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  apply,
  connectionAdmission,
  currentRouteToken,
  HTTP_ROUTES,
  loadGuestSession,
  migratePlaintextSessions,
  ROUTES,
  ROUTE_TOKEN_HEADER,
  saveGuestSession,
  sessionFile,
  setCredentialCipher,
  setStateDir,
} from '../src/index.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

let sandbox = ''
let tmpRoot = ''

function makeSandbox(name) {
  try {
    mkdirSync(tmpRoot, { recursive: true })
    return mkdtempSync(join(tmpRoot, name + '-'))
  } catch {
    mkdirSync(join(root, '.test-tmp'), { recursive: true })
    return mkdtempSync(join(root, '.test-tmp', name + '-'))
  }
}

beforeEach(() => {
  if (tmpRoot === '') {
    try {
      tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-wc-sec-'))
    } catch {
      mkdirSync(join(root, '.test-tmp'), { recursive: true })
      tmpRoot = join(root, '.test-tmp')
    }
  }
  sandbox = makeSandbox('case')
  setStateDir(sandbox)
  // Default every test to the in-memory cipher. Tests that need the real OS
  // credential store opt out explicitly (the Windows DPAPI round-trip below
  // calls setCredentialCipher(null)); everything else must not depend on a
  // keyring being installed on the runner — GitHub's ubuntu-latest has no
  // `secret-tool`, and the route-boundary tests only seed a snapshot to prove
  // no route leaks it.
  testCipher()
})

after(() => {
  setCredentialCipher(null)
  setStateDir(null)
  if (tmpRoot !== '') rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(join(root, '.test-tmp'), { recursive: true, force: true })
})

function testCipher() {
  const prefix = 'mem-cipher:'
  setCredentialCipher({
    scheme: 'test-memory-v1',
    seal: (text) => prefix + Buffer.from(text, 'utf8').toString('base64'),
    open: (data) => {
      if (!data.startsWith(prefix)) throw new Error('not encrypted with this key')
      return Buffer.from(data.slice(prefix.length), 'base64').toString('utf8')
    },
  })
}

/**
 * Build a `connection` double matching DSH 0.2.x/0.3.x (`admit` + `requestRejection`).
 * Only requests carrying `cookie: dsh-auth-...=valid` pass.
 */
function makeConnection(overrides = {}) {
  const fetchRoutes = new Map()
  const connection = {
    trustedHosts: [],
    fetch: {
      register: (route) => {
        if (fetchRoutes.has(route.path)) throw new Error(`duplicate fetch route ${route.path}`)
        fetchRoutes.set(route.path, route)
        return () => fetchRoutes.delete(route.path)
      },
    },
    admit: (req) => {
      const cookie = typeof req.headers?.get === 'function' ? req.headers.get('cookie') : req.headers?.cookie
      if (cookie === 'dsh-auth-127.0.0.1_3277=valid') return { peer: { principal: { kind: 'owner' } } }
      return { rejection: 401 }
    },
    requestRejection: function (req) {
      const admission = this.admit(req)
      return 'rejection' in admission ? admission.rejection : undefined
    },
    ...overrides,
  }
  return { connection, fetchRoutes }
}

/** Stub ctx whose routes are mounted either on `connection.fetch` or on `webServer`. */
function setupHost({ withConnection = true, connectionFetch = true, trustedHosts = [], admit } = {}) {
  const webRoutes = new Map()
  let lateConnectionInject = null
  const { connection, fetchRoutes } = makeConnection({
    ...(connectionFetch ? {} : { fetch: undefined }),
    trustedHosts,
    ...(admit === undefined ? {} : { admit }),
  })

  const ctx = {
    webServer: {
      register: (route) => {
        webRoutes.set(route.path, route)
        return () => webRoutes.delete(route.path)
      },
    },
    get: (name) => {
      if (name === 'connection') return withConnection ? connection : undefined
      if (name === 'sessionQuery') return { readSession: async () => ({ events: [] }) }
      return undefined
    },
    effect: (fn) => {
      fn()
      return () => {}
    },
    inject: (names, fn) => {
      if (names.includes('connection')) lateConnectionInject = fn
    },
  }
  apply(ctx)

  /**
   * Invoke a route on whichever carrier the plugin mounted.
   * @param path - route path.
   * @param options - `{ method, body, query, headers, token }`.
   */
  async function call(path, options = {}) {
    const query = options.query === undefined ? '' : `?${options.query}`
    const fullUrl = `${path}${query}`
    const method = options.method ?? 'GET'
    const headers = {
      host: '127.0.0.1:3277',
      'content-type': 'application/json',
      ...(options.authenticated === false ? {} : { cookie: 'dsh-auth-127.0.0.1_3277=valid' }),
      ...(options.headers ?? {}),
    }
    if (options.token !== undefined) {
      if (options.token !== null) headers[ROUTE_TOKEN_HEADER] = options.token
    } else if (method !== 'GET') {
      headers[ROUTE_TOKEN_HEADER] = currentRouteToken()
    }
    const bodyText = options.body === undefined ? undefined : JSON.stringify(options.body)

    const fetchRoute = fetchRoutes.get(path)
    if (fetchRoute !== undefined) {
      const req = new Request(`http://127.0.0.1:3277${fullUrl}`, {
        method,
        headers,
        ...(bodyText !== undefined && method !== 'GET' ? { body: bodyText } : {}),
      })
      const res = await fetchRoute.fetch(req)
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    const route = webRoutes.get(path)
    assert.notEqual(route, undefined, `no route mounted for ${path}`)
    const req = Readable.from(bodyText === undefined ? [] : [Buffer.from(bodyText)])
    req.method = method
    req.url = fullUrl
    req.headers = headers
    req.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }
    let status = 0
    let text = ''
    const res = {
      writeHead: (code) => { status = code },
      setHeader: () => {},
      end: (chunk) => { text = String(chunk ?? '') },
    }
    await route.handler(req, res)
    return { status, body: text === '' ? null : JSON.parse(text) }
  }

  return {
    ctx,
    connection,
    fetchRoutes,
    webRoutes,
    call,
    arriveConnection: () => lateConnectionInject?.(),
  }
}

describe('issue #1: HTTP credential routes and unauthenticated boundary', () => {
  it('never registers the old session/restore or session/save routes on either carrier', () => {
    const viaWeb = setupHost({ withConnection: true })
    assert.equal(viaWeb.webRoutes.size, 0, 'webServer exact routes must not shadow /api when connection.fetch exists')
    assert.equal(viaWeb.fetchRoutes.has('/api/dsh-context-webchat/session/restore'), false)
    assert.equal(viaWeb.fetchRoutes.has('/api/dsh-context-webchat/session/save'), false)
    assert.deepEqual([...viaWeb.fetchRoutes.keys()].sort(), [...HTTP_ROUTES].sort())

    const legacyWebOnly = setupHost({ withConnection: false })
    assert.equal(legacyWebOnly.webRoutes.has('/api/dsh-context-webchat/session/restore'), false)
    assert.equal(legacyWebOnly.webRoutes.has('/api/dsh-context-webchat/session/save'), false)
    assert.deepEqual([...legacyWebOnly.webRoutes.keys()].sort(), [...HTTP_ROUTES].sort())

    const libText = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
    assert.ok(!libText.includes("path: ROUTES.sessionRestore"), 'lib/ must not register sessionRestore')
    assert.ok(!libText.includes("path: ROUTES.sessionSave"), 'lib/ must not register sessionSave')
  })

  it('rejects every route with 401/403 when the caller has no DSH session cookie', async () => {
    saveGuestSession([['userToken', 'TOP_SECRET_TOKEN']], 'sid=COOKIE_SECRET', 'deepseek', { login: 'account' })
    const host = setupHost({ withConnection: true })
    for (const path of HTTP_ROUTES) {
      const methods = path === ROUTES.sessionSeal || path === ROUTES.sessionUnseal ? ['POST'] : ['GET', 'POST']
      for (const method of methods) {
        const res = await host.call(path, {
          method,
          authenticated: false,
          body: method === 'GET' ? undefined : { provider: 'deepseek', storage: [['userToken', 'attacker']], cookie: 'evil=1' },
        })
        assert.ok(res.status === 401 || res.status === 403, `${method} ${path} returned ${res.status} without auth`)
        const serialized = JSON.stringify(res.body ?? {})
        assert.ok(!serialized.includes('TOP_SECRET_TOKEN'), `${method} ${path} leaked token`)
        assert.ok(!serialized.includes('COOKIE_SECRET'), `${method} ${path} leaked cookie`)
      }
    }
    // Specific reproduction from the issue report:
    const repro = await host.call('/api/dsh-context-webchat/session/restore', { authenticated: false }).catch(() => null)
    assert.ok(repro === null || repro.status === 404, '/session/restore must not be mounted at all')
  })

  it('also rejects via legacy requestRejection() when connection has no admit() (pre-0.2.x hosts)', async () => {
    const captured = new Map()
    const legacyFetch = { register: (r) => { captured.set(r.path, r); return () => captured.delete(r.path) } }
    const conn2 = {
      requestRejection: (req) => {
        const cookie = req.headers?.get?.('cookie') ?? req.headers?.cookie
        return cookie === 'dsh-auth-127.0.0.1_3277=valid' ? undefined : 401
      },
      fetch: legacyFetch,
    }
    const routes = new Map()
    const ctx = {
      get: (n) => (n === 'connection' ? conn2 : undefined),
      effect: (fn) => { fn(); return () => {} },
      inject: () => {},
      webServer: { register: (r) => { routes.set(r.path, r); return () => routes.delete(r.path) } },
    }
    apply(ctx)
    for (const route of captured.values()) {
      const res = await route.fetch(new Request('http://127.0.0.1:3277' + route.path, {
        method: route.methods[0],
        headers: { host: '127.0.0.1:3277' },
      }))
      assert.ok(res.status === 401 || res.status === 403, `${route.path} returned ${res.status}`)
    }
  })

  it('fails closed on every route when the connection service is missing', async () => {
    saveGuestSession([['userToken', 'DO_NOT_LEAK']], 'sid=DO_NOT_LEAK_COOKIE', 'deepseek', { login: 'account' })
    const host = setupHost({ withConnection: false })
    for (const path of HTTP_ROUTES) {
      const allowedMethods = path === ROUTES.sessionSeal || path === ROUTES.sessionUnseal ? ['POST'] : ['GET', 'POST']
      for (const method of allowedMethods) {
        const res = await host.call(path, {
          method,
          body: method === 'GET' ? undefined : { provider: 'deepseek', storage: [['userToken', 'x']], cookie: 'y' },
        })
        assert.ok(res.status === 401 || res.status === 403 || res.status === 503, `${method} ${path} returned ${res.status} with no connection`)
        assert.ok(!JSON.stringify(res.body ?? {}).includes('DO_NOT_LEAK'))
      }
    }
  })

  it('blocks cross-site Origin, cross-site Fetch metadata, evil Host, and non-loopback peers', async () => {
    const host = setupHost({ withConnection: true })
    for (const path of HTTP_ROUTES) {
      const hostile = [
        { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        { origin: 'https://evil.example' },
        { 'sec-fetch-site': 'cross-site' },
        { host: 'evil.example' },
        { host: 'evil.example', origin: 'http://evil.example' },
      ]
      for (const headers of hostile) {
        const method = path === ROUTES.sessionSeal || path === ROUTES.sessionUnseal ? 'POST' : 'GET'
        const res = await host.call(path, {
          method,
          headers,
          body: method === 'POST' ? { provider: 'deepseek' } : undefined,
        })
        assert.equal(res.status, 403, `${path} with ${JSON.stringify(headers)} returned ${res.status}`)
      }
    }
    // Non-loopback socket peer claiming a loopback Host (fallback carrier) is refused too.
    const legacy = setupHost({ withConnection: false })
    const res = await legacy.call(ROUTES.bootstrap, { remoteAddress: '192.168.1.50' })
    assert.ok(res.status === 403 || res.status === 503)
  })

  it('admits a non-loopback authority that DSH trusts, without admitting untrusted hosts', async () => {
    const authority = 'ckarefulon.beardie-tet.ts.net:7259'
    const host = setupHost({
      trustedHosts: [authority],
      admit: (req) => req.headers.get('cookie') === 'dsh-auth-tailnet=valid'
        ? { peer: { principal: { kind: 'owner' } } }
        : { rejection: 401 },
    })
    const remoteHeaders = {
      host: authority,
      origin: `https://${authority}`,
      'sec-fetch-site': 'same-origin',
      cookie: 'dsh-auth-tailnet=valid',
    }

    // Tailscale Serve / another device: Host is the tailnet authority that
    // dsh-tailscale-remote pushed into connection.trustedHosts, not loopback.
    const remote = await host.call(ROUTES.messages, { query: 'sessionId=s1', headers: remoteHeaders })
    assert.equal(remote.status, 200, 'a DSH-trusted remote authority must reach the route')
    assert.equal(remote.body.ok, true)

    // The trusted authority still requires DSH admission and the write token.
    const { cookie: _cookie, ...withoutCookie } = remoteHeaders
    const anonymous = await host.call(ROUTES.messages, {
      query: 'sessionId=s1', authenticated: false, headers: withoutCookie,
    })
    assert.equal(anonymous.status, 401)
    const write = await host.call(ROUTES.binding, {
      method: 'POST', token: null, headers: remoteHeaders,
      body: { dshSessionId: 's1', provider: 'deepseek', conversationId: 'x' },
    })
    assert.equal(write.status, 403)

    // Cross-site Origin / Fetch metadata is refused even on a trusted authority.
    for (const hostile of [
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      const res = await host.call(ROUTES.messages, {
        query: 'sessionId=s1', headers: { ...remoteHeaders, ...hostile },
      })
      assert.equal(res.status, 403, `trusted authority with ${JSON.stringify(hostile)} should be 403`)
    }

    // An authority DSH does not trust is refused even with a valid credential.
    const untrusted = await host.call(ROUTES.messages, {
      query: 'sessionId=s1',
      headers: { ...remoteHeaders, host: 'evil.example', origin: 'http://evil.example' },
    })
    assert.equal(untrusted.status, 403)
  })

  it('requires POST and the per-process route token for writes and session unseal', async () => {
    const host = setupHost({ withConnection: true })
    // GET on unseal never returns stored tokens, even with valid DSH session.
    const getUnseal = await host.call(ROUTES.sessionUnseal, { method: 'GET', query: 'provider=deepseek' })
    assert.equal(getUnseal.status, 405)
    assert.equal(JSON.stringify(getUnseal.body).includes('token'), false)

    saveGuestSession([['userToken', 'SECRET']], 'sid=SECRET', 'deepseek', { login: 'account' })

    // Authenticated DSH session but missing/wrong route token -> 403.
    for (const token of [null, '', 'wrong-token']) {
      const unseal = await host.call(ROUTES.sessionUnseal, {
        method: 'POST', token, body: { provider: 'deepseek' },
      })
      assert.equal(unseal.status, 403, `unseal with token=${token} should be 403`)
      const seal = await host.call(ROUTES.sessionSeal, {
        method: 'POST', token, body: { provider: 'deepseek', storage: [['userToken', 'hijack']], cookie: '' },
      })
      assert.equal(seal.status, 403)
      const bind = await host.call(ROUTES.binding, {
        method: 'POST', token, body: { dshSessionId: 's-evil', provider: 'deepseek', conversationId: 'x' },
      })
      assert.equal(bind.status, 403)
    }

    // PUT / DELETE on binding are refused (405), never treated as writes.
    const putBind = await host.call(ROUTES.binding, { method: 'PUT', body: { dshSessionId: 's1', provider: 'deepseek', conversationId: 'x' } })
    assert.equal(putBind.status, 405)

    // Correct token works.
    const okUnseal = await host.call(ROUTES.sessionUnseal, { method: 'POST', body: { provider: 'deepseek' } })
    assert.equal(okUnseal.status, 200)
    assert.deepEqual(okUnseal.body.storage, [['userToken', 'SECRET']])
  })

  it('moves from webServer fallback onto connection.fetch when connection arrives late', async () => {
    // Start with no connection service: routes mount on webServer fallback (failing closed).
    const { connection, fetchRoutes } = makeConnection()
    const webRoutes = new Map()
    let onInject = null
    const ctx = {
      _conn: undefined,
      webServer: {
        register: (r) => { webRoutes.set(r.path, r); return () => { if (webRoutes.get(r.path) === r) webRoutes.delete(r.path) } },
      },
      get(name) { return name === 'connection' ? this._conn : undefined },
      effect: (fn) => { fn(); return () => {} },
      inject: (names, fn) => { onInject = fn },
    }
    apply(ctx)
    assert.equal(webRoutes.size, HTTP_ROUTES.length)
    assert.equal(fetchRoutes.size, 0)

    // connection appears later.
    ctx._conn = connection
    onInject?.()
    assert.equal(webRoutes.size, 0, 'webServer exact routes must be disposed when connection.fetch mounts')
    assert.equal(fetchRoutes.size, HTTP_ROUTES.length)
  })

  it('unwraps a Cordis traceable connection proxy before calling admit', () => {
    // Real DSH hands ctx.get('connection') back as a traceable proxy bound to
    // the caller's scope. HostConnectionService.admit() reads its own
    // `this.authentication`, which Cordis only exposes to fibers that injected
    // `connection.authentication`; this plugin deliberately does not declare
    // it, so admit() through the bound proxy throws and used to turn every
    // request into a 503 `forbidden`. connectionAdmission must unwrap to the
    // original service so the method runs against the service's own scope.
    const original = Symbol.for('cordis.original')
    const peer = { id: 'owner-peer', principal: { kind: 'owner' }, signal: new AbortController().signal }
    const underlying = {
      admit(request) {
        // The real service reads `this.authentication`; the proxy-bound call
        // would throw here, the unwrapped call must see the registry.
        if (!this.authentication) throw new Error('cannot get property "connection.authentication" without inject')
        return request.headers.get('cookie') === 'valid' ? { peer } : { rejection: 401 }
      },
      authentication: { providers: ['token'] },
    }
    const boundProxy = new Proxy(underlying, {
      get(target, prop, receiver) {
        if (prop === original) return target
        if (prop === 'admit') return function (request) {
          // Simulate the caller-scope shadow: `this.authentication` is not visible here.
          return target.admit.call({ admit: target.admit, authentication: undefined }, request)
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const ctx = { get: (name) => (name === 'connection' ? boundProxy : undefined) }
    const admitted = connectionAdmission(ctx, new Request('http://x.invalid/', { headers: { cookie: 'valid' } }))
    assert.equal(admitted.status, undefined)
    assert.equal(admitted.peer, peer)
    const rejected = connectionAdmission(ctx, new Request('http://x.invalid/', { headers: { cookie: 'bad' } }))
    assert.equal(rejected.status, 401)

    // A throwing admit still fails closed as 503 when there is nothing to unwrap.
    const brokenCtx = { get: (name) => (name === 'connection' ? { admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } } : undefined) }
    assert.equal(connectionAdmission(brokenCtx, new Request('http://x.invalid/', { headers: { cookie: 'valid' } })).status, 503)
  })
})

describe('credential snapshots at rest', () => {
  it('writes only ciphertext to disk and keeps non-auth localStorage out of the snapshot', () => {
    testCipher()
    const file = sessionFile('deepseek')
    saveGuestSession([
      ['userToken', 'DEEPSEEK_TOKEN_PLAIN'],
      ['settingsJwt', 'SETTINGS_JWT_PLAIN'],
      ['selected_model', 'glm-4'],
      ['daily-login-reward-score:123', '42'],
    ], 'session=COOKIE_PLAIN; other=2', 'deepseek', { login: 'unknown' })
    const raw = readFileSync(file, 'utf8')
    assert.ok(!raw.includes('DEEPSEEK_TOKEN_PLAIN'))
    assert.ok(!raw.includes('SETTINGS_JWT_PLAIN'))
    assert.ok(!raw.includes('COOKIE_PLAIN'))
    assert.ok(!raw.includes('selected_model'))
    const json = JSON.parse(raw)
    assert.equal(json.version, 4)
    assert.ok(typeof json.sealed?.data === 'string')
    const loaded = loadGuestSession('deepseek')
    assert.deepEqual(loaded.storage, [
      ['userToken', 'DEEPSEEK_TOKEN_PLAIN'],
      ['settingsJwt', 'SETTINGS_JWT_PLAIN'],
    ])
    assert.equal(loaded.cookie, 'session=COOKIE_PLAIN; other=2')
  })

  it('never falls back to plaintext when the OS credential store is unavailable', () => {
    testCipher()
    saveGuestSession([['userToken', 'ORIGINAL']], 'a=1', 'kimi', { login: 'account' })
    const before = readFileSync(sessionFile('kimi'), 'utf8')
    setCredentialCipher({
      scheme: 'broken',
      seal: () => { throw new Error('keyring locked') },
      open: () => { throw new Error('keyring locked') },
    })
    assert.throws(() => saveGuestSession([['userToken', 'NEW_TOKEN']], 'b=2', 'kimi', { login: 'account' }), /keyring locked/)
    assert.equal(readFileSync(sessionFile('kimi'), 'utf8'), before, 'failed seal must not overwrite or write plaintext')
  })

  it('migrates legacy plaintext snapshots on apply and removes old plaintext content', async () => {
    testCipher()
    const dir = join(sandbox, 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'deepseek.json'), JSON.stringify({
      version: 3,
      provider: 'deepseek',
      login: 'account',
      storage: [['userToken', 'LEGACY_TOKEN'], ['theme', 'dark']],
      cookie: 'ds_cookie=LEGACY_COOKIE',
    }), 'utf8')
    writeFileSync(join(dir, 'glm-cn.json'), JSON.stringify({
      version: 3,
      provider: 'glm-cn',
      storage: [['chatglm_token', 'GLM_TOKEN']],
      cookie: '',
    }), 'utf8')
    // A stray pre-rename file in legacyStateDir is exercised via migratePlaintextSessions.
    const report = migratePlaintextSessions()
    assert.ok(report.migrated.includes('deepseek'))
    assert.ok(report.migrated.includes('glm-cn'))
    for (const id of ['deepseek', 'glm-cn']) {
      const text = readFileSync(sessionFile(id), 'utf8')
      assert.ok(!text.includes('LEGACY_TOKEN'))
      assert.ok(!text.includes('LEGACY_COOKIE'))
      assert.ok(!text.includes('GLM_TOKEN'))
      assert.ok(!text.includes('"storage"'))
      assert.equal(JSON.parse(text).version, 4)
    }
    assert.deepEqual(loadGuestSession('deepseek').storage, [['userToken', 'LEGACY_TOKEN']])
  })

  it('round-trips real OS credential protection (Windows DPAPI on Windows)', async (t) => {
    if (process.platform !== 'win32') {
      t.skip('OS credential check on Windows runs DPAPI; other OSes need a logged-in keyring')
      return
    }
    setCredentialCipher(null)
    saveGuestSession([['userToken', 'DPAPI_SECRET_TOKEN_987654321']], 'ds_session=DPAPI_COOKIE_123456', 'dpapi-test', { login: 'unknown' })
    const raw = readFileSync(sessionFile('dpapi-test'), 'utf8')
    assert.ok(!raw.includes('DPAPI_SECRET_TOKEN_987654321'))
    assert.ok(!raw.includes('DPAPI_COOKIE_123456'))
    assert.equal(JSON.parse(raw).sealed.scheme, 'dpapi-current-user-v1')
    const loaded = loadGuestSession('dpapi-test')
    assert.deepEqual(loaded.storage, [['userToken', 'DPAPI_SECRET_TOKEN_987654321']])
    assert.equal(loaded.cookie, 'ds_session=DPAPI_COOKIE_123456')
  })
})
