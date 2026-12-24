/**
 * Host-half route tests: drive `apply` against a stub `webServer` and call each
 * route with a fake request, so the HTTP surface is exercised the way the
 * browser half will actually hit it.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  apply,
  clearMessageCache,
  currentRouteToken,
  HTTP_ROUTES,
  ROUTES,
  ROUTE_TOKEN_HEADER,
  setCredentialCipher,
  setStateDir,
} from '../src/index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let sandbox = ''

before(() => {
  const base = process.env.DSH_TEST_TMPDIR ?? tmpdir()
  mkdirSync(base, { recursive: true })
  try {
    sandbox = mkdtempSync(join(base, 'dsh-dswc-routes-'))
  } catch {
    const fallback = join(root, '.test-tmp')
    mkdirSync(fallback, { recursive: true })
    sandbox = mkdtempSync(join(fallback, 'dsh-dswc-routes-'))
  }
  setStateDir(sandbox)
  const prefix = 'test-seal:'
  setCredentialCipher({
    scheme: 'test-in-memory-v1',
    seal: (text) => prefix + Buffer.from(text, 'utf8').toString('base64'),
    open: (data) => Buffer.from(data.slice(prefix.length), 'base64').toString('utf8'),
  })
})

after(() => {
  setCredentialCipher(null)
  rmSync(sandbox, { recursive: true, force: true })
})

/**
 * Build a stub host context and run `apply`, collecting the routes.
 * By default a passing `connection` is provided and `call` sends loopback Host
 * headers plus the per-process token (like the authenticated browser panel).
 * Pass `options.authenticated: false` to test the unauthenticated boundary.
 * @param sessionQuery - optional `sessionQuery` service.
 * @param sessionPersistence - optional `sessionPersistence` service (`stat`).
 * @param sessions - optional `sessions` service (`get`).
 * @param connection - optional `connection` service; pass `null` to omit it.
 * @returns `{ routes, call }`.
 */
function hostWith(sessionQuery, sessionPersistence, sessions, connection = undefined) {
  const routes = new Map()
  const conn = connection === undefined
    ? { admit: () => ({ peer: { id: 'test-owner' } }) }
    : connection
  const ctx = {
    get: (service, strict = true) => {
      if (service === 'sessionQuery') return sessionQuery
      if (service === 'sessionPersistence') return sessionPersistence
      if (service === 'sessions') return sessions
      if (service === 'connection') return conn ?? undefined
      void strict
      return undefined
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route)
        return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
      },
    },
    effect: (fn) => {
      const d = fn()
      return () => d?.()
    },
  }
  apply(ctx)
  return {
    routes,
    /**
     * Invoke one route.
     * @param path - the registered path.
     * @param options - `{ method, body, query, headers, authenticated, token }`.
     * @returns `{ status, body }`.
     */
    async call(path, options = {}) {
      const route = routes.get(path)
      assert.notEqual(route, undefined, `no route registered at ${path}`)
      const query = options.query === undefined ? '' : `?${options.query}`
      const payload = options.body === undefined ? null : JSON.stringify(options.body)
      const req = Readable.from(payload === null ? [] : [Buffer.from(payload)])
      req.method = options.method ?? 'GET'
      req.url = `${path}${query}`
      const authenticated = options.authenticated !== false
      req.headers = {
        'content-type': 'application/json',
        host: '127.0.0.1:3277',
        ...(options.headers ?? {}),
      }
      if (options.token !== null && (req.method !== 'GET' || options.token !== undefined)) {
        req.headers[ROUTE_TOKEN_HEADER] = options.token ?? currentRouteToken()
      }
      // For non-GET with token === null, omit the header intentionally.
      let status = 0
      let text = ''
      const res = {
        writeHead: (code) => {
          status = code
        },
        setHeader: () => {},
        end: (chunk) => {
          text = chunk ?? ''
        },
      }
      await route.handler(req, res)
      return { status, body: text === '' ? null : JSON.parse(text) }
    },
  }
}

/**
 * A `stat` stub whose reported revision the test controls.
 * @param revision - the revision to report; a function is called per stat.
 * @returns the stub service plus the list of ids it was asked about.
 */
function persistenceWith(revision) {
  const asked = []
  return {
    asked,
    service: {
      stat: async (id) => {
        asked.push(id)
        const value = typeof revision === 'function' ? revision(id) : revision
        return value === undefined ? undefined : { revision: value }
      },
    },
  }
}

describe('registered routes', () => {
  it('registers exactly the documented surface', () => {
    const { routes } = hostWith(undefined)
    assert.deepEqual(
      [...routes.keys()].sort(),
      [...HTTP_ROUTES].sort(),
    )
    assert.ok(!routes.has('/api/dsh-context-webchat/session/restore'), 'session/restore must not exist')
    assert.ok(!routes.has('/api/dsh-context-webchat/session/save'), 'session/save must not exist')
  })

  it('registers every route as an exact path on the webServer fallback', () => {
    const { routes } = hostWith(undefined)
    for (const route of routes.values()) assert.equal(route.kind, 'exact')
  })

  it('declares every host route in the browser half too', () => {
    // The halves keep separate copies of the route table, and a missing entry
    // fails silently: the browser half calls `fetch(undefined)`, which rejects
    // into a catch that swallows it, so the feature just never happens. That is
    // exactly how the diagnostics channel shipped dead once.
    const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
    for (const [name, path] of Object.entries(ROUTES)) {
      assert.ok(
        bundle.includes(`'${path}'`),
        `the browser half does not declare the "${name}" route (${path})`,
      )
    }
  })
})

describe('state route', () => {
  it('reports what the panel needs to describe itself', async () => {
    const host = hostWith({ readSession: async () => ({ events: [] }) })
    const { status, body } = await host.call(ROUTES.state)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.sessionQuery, true)
    assert.ok(Array.isArray(body.sessions))
  })

  it('says so when the profile has no sessionQuery', async () => {
    const host = hostWith(undefined)
    const { body } = await host.call(ROUTES.state)
    assert.equal(body.sessionQuery, false)
  })
})

describe('messages route', () => {
  it('reduces a session log to human messages', async () => {
    const host = hostWith({
      readSession: async () => ({
        events: [
          { seq: 1, type: 'user/message', data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'INJECTED' }] } },
          { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'my question' }] } },
          { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'my answer' }] } } },
        ],
      }),
    })
    const { status, body } = await host.call(ROUTES.messages, {
      query: 'sessionId=s1',
    })
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.deepEqual(body.messages, [
      { id: '2:0', seq: 2, turn: 1, role: 'user', kind: 'user', text: 'my question' },
      { id: '3:0', seq: 3, turn: 1, role: 'assistant', kind: 'assistant', text: 'my answer' },
    ])
  })

  it('does not re-read an unchanged session on every open', async () => {
    // readSession decodes and parses the whole log — measured at ~1.2 s of
    // straight-line CPU on a real 10.7 MB / 12 188-event session — and the picker
    // used to do it on every open just to compare the event count, so the
    // expensive half always ran. `sessionPersistence.stat` reads the stored
    // header and size without decoding, and its revision is the freshness token.
    let reads = 0
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    const persistence = persistenceWith('rev-1')
    const host = hostWith({
      readSession: async () => {
        reads += 1
        return { events }
      },
    }, persistence.service)
    const first = await host.call(ROUTES.messages, { query: 'sessionId=cache-1' })
    assert.equal(first.body.cached, false)
    assert.equal(reads, 1)

    const second = await host.call(ROUTES.messages, { query: 'sessionId=cache-1' })
    assert.equal(second.body.cached, true)
    assert.equal(reads, 1, 'an unchanged revision must not call readSession again')
    assert.deepEqual(second.body.messages, first.body.messages)
    // The cheap check is what ran instead.
    assert.ok(persistence.asked.includes('cache-1'))
  })

  it('re-reads once the log revision advances', async () => {
    let revision = 'rev-1'
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    let reads = 0
    const persistence = persistenceWith(() => revision)
    const host = hostWith({
      readSession: async () => {
        reads += 1
        return { events }
      },
    }, persistence.service)
    await host.call(ROUTES.messages, { query: 'sessionId=cache-rev' })
    assert.equal(reads, 1)
    // Same revision: served from cache.
    revision = 'rev-1'
    await host.call(ROUTES.messages, { query: 'sessionId=cache-rev' })
    assert.equal(reads, 1)
    // A new revision means the log grew, so the rows must be rebuilt.
    revision = 'rev-2'
    events.push({ seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }] } })
    const grown = await host.call(ROUTES.messages, { query: 'sessionId=cache-rev' })
    assert.equal(grown.body.cached, false)
    assert.equal(grown.body.messages.length, 2)
    assert.equal(reads, 2)
  })

  it('still reads the log when the profile cannot report a revision', async () => {
    // No sessionPersistence at all: the count check still avoids re-extracting,
    // but the read itself cannot be skipped, and the answer must stay correct.
    let reads = 0
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    const host = hostWith({
      readSession: async () => {
        reads += 1
        return { events }
      },
    })
    const first = await host.call(ROUTES.messages, { query: 'sessionId=cache-nostat' })
    const second = await host.call(ROUTES.messages, { query: 'sessionId=cache-nostat' })
    assert.equal(reads, 2)
    assert.equal(second.body.cached, true)
    assert.deepEqual(second.body.messages, first.body.messages)
  })

  it('follows a live session by its in-memory seq, not by what has been flushed', async () => {
    // `persistence.stat` only reports what reached storage. A live session that
    // took three turns since the last flush has new events `stat` cannot see, so
    // keying freshness on it would serve rows that predate those turns. The live
    // session object's own `seq` is exact, and free to read.
    let reads = 0
    const live = { seq: 10 }
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    const sessions = { get: (id) => (id === 'live-1' ? live : undefined) }
    // A stat whose revision never moves, so only the live seq can drive this.
    const persistence = persistenceWith('stale-revision')
    const host = hostWith({
      readSession: async () => {
        reads += 1
        return { events }
      },
    }, persistence.service, sessions)

    const first = await host.call(ROUTES.messages, { query: 'sessionId=live-1' })
    assert.equal(first.body.cached, false)
    assert.equal(reads, 1)

    // Unchanged live seq: cached.
    const second = await host.call(ROUTES.messages, { query: 'sessionId=live-1' })
    assert.equal(second.body.cached, true)
    assert.equal(reads, 1)

    // A new turn advanced the live seq without any flush: must re-read.
    live.seq = 14
    events.push({ seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }] } })
    const third = await host.call(ROUTES.messages, { query: 'sessionId=live-1' })
    assert.equal(third.body.cached, false)
    assert.equal(reads, 2)
    assert.equal(third.body.messages.length, 2)
  })

  it('finds the live session whichever id form the caller holds', async () => {
    // DSH names the same Session two ways: the bare uuid from its query APIs and
    // `session-<uuid>` from the store. `sessions.get` keys on the stored form, so
    // a lookup with the other spelling must not fall through to a stale `stat`.
    let reads = 0
    const live = { seq: 7 }
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    const sessions = { get: (id) => (id === 'session-same-1' ? live : undefined) }
    const persistence = persistenceWith('stale-revision')
    const host = hostWith({
      readSession: async () => {
        reads += 1
        return { events }
      },
    }, persistence.service, sessions)

    // Asked for by the bare uuid, while the store knows the prefixed form.
    await host.call(ROUTES.messages, { query: 'sessionId=same-1' })
    const second = await host.call(ROUTES.messages, { query: 'sessionId=same-1' })
    assert.equal(second.body.cached, true)
    assert.equal(reads, 1)

    live.seq = 9
    const third = await host.call(ROUTES.messages, { query: 'sessionId=same-1' })
    assert.equal(third.body.cached, false)
    assert.equal(reads, 2)
  })

  it('reads the log whichever id form the caller holds', async () => {
    // The query service resolves sessions by the store's identity, so a caller
    // holding the other spelling used to get `session "…" not found` for a
    // Session that was right there — which is exactly what a sidebar tab sees
    // after DSH changes which form its client hands out. Both spellings are
    // tried, the id as given first.
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    const seen = []
    const host = hostWith({
      readSession: async (id) => {
        seen.push(id)
        if (id !== 'session-read-1') throw new Error(`session "${id}" not found`)
        return { events }
      },
    })

    clearMessageCache()
    const bare = await host.call(ROUTES.messages, { query: 'sessionId=read-1' })
    assert.equal(bare.body.ok, true, bare.body.error)
    assert.equal(bare.body.messages.length, 1)
    assert.deepEqual(seen, ['read-1', 'session-read-1'], 'the bare uuid was not retried as the stored form')

    clearMessageCache()
    seen.length = 0
    const prefixed = await host.call(ROUTES.messages, { query: 'sessionId=session-read-1' })
    assert.equal(prefixed.body.ok, true, prefixed.body.error)
    assert.deepEqual(seen, ['session-read-1'], 'the stored form must be asked for exactly once')
  })

  it('re-reads once the session has grown', async () => {
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] } },
    ]
    const host = hostWith({ readSession: async () => ({ events }) })
    await host.call(ROUTES.messages, { query: 'sessionId=cache-2' })
    events.push({ seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }] } })
    const grown = await host.call(ROUTES.messages, { query: 'sessionId=cache-2' })
    assert.equal(grown.body.cached, false)
    assert.equal(grown.body.messages.length, 2)
  })

  it('lists the machinery only when asked for advanced rows', async () => {
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'ok' },
      ] } } },
      { seq: 3, type: 'tool/call', data: { name: 'bash', callId: 'c', arguments: '{}' } },
    ]
    const host = hostWith({ readSession: async () => ({ events }) })
    const plain = await host.call(ROUTES.messages, { query: 'sessionId=s1' })
    assert.deepEqual(plain.body.messages.map((row) => row.kind), ['user', 'assistant'])
    const rich = await host.call(ROUTES.messages, { query: 'sessionId=s1&advanced=1' })
    assert.deepEqual(rich.body.messages.map((row) => row.kind), ['user', 'assistant', 'reasoning', 'tool-call'])
  })

  it('caps one huge row so the picker never receives the whole blob', async () => {
    // A tool result / reasoning row on a real session reached 49 933 characters,
    // and the advanced set of 8770 such rows serialised to 8.9 MB — most of it
    // concentrated in a handful of outliers. The picker row is one line tall;
    // 4000 characters is already more than anyone reads there.
    const blob = 'x'.repeat(49_933)
    const events = [
      { seq: 1, type: 'tool/result', data: { message: { content: [{ type: 'text', text: blob }] } } },
    ]
    const host = hostWith({ readSession: async () => ({ events }) })
    const { body } = await host.call(ROUTES.messages, { query: 'sessionId=huge&advanced=1' })
    assert.equal(body.messages.length, 1)
    const text = body.messages[0].text
    assert.ok(text.length < 5000, `row text was ${text.length} characters, the cap did not apply`)
    assert.ok(text.endsWith('…'), 'a truncated row must say it was truncated')
  })

  it('drops the oldest rows rather than send an unbounded response', async () => {
    // The list opens on the newest rows, so when a session is over budget the
    // oldest are the ones that can go — and the count has to come back with them
    // so the panel can say so instead of silently disagreeing with 全选.
    const big = 'y'.repeat(4000)
    const events = []
    for (let i = 0; i < 1200; i += 1) {
      events.push({ seq: i + 1, type: 'tool/result', data: { message: { content: [{ type: 'text', text: big }] } } })
    }
    const host = hostWith({ readSession: async () => ({ events }) })
    const { body } = await host.call(ROUTES.messages, { query: 'sessionId=budget&advanced=1' })
    assert.ok(body.messages.length < 1200, 'the whole session was sent')
    assert.ok(body.dropped > 0, 'the dropped count must be reported')
    assert.equal(body.messages.length + body.dropped, 1200)
    // What survived must be the newest rows, in log order.
    assert.equal(body.messages.at(-1).seq, 1200)
    const seqs = body.messages.map((row) => row.seq)
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'surviving rows must stay in log order')
  })

  it('still lists a session whose log has one message event with no id', async () => {
    // A real session grew a single `user/message` whose payload carried no
    // `message.id` — one plugin appended it that way. `sessionQuery.readSession`
    // replays the log through `Session.create`, which validates every message
    // event, so that one event made the *whole* conversation unreadable here:
    // `seed user/message at index 1651 lacks an identified message`. The Session
    // itself was fine (it rendered in the app); only this reader broke. Quoting
    // needs events, not a replayed Session, so the live Session is preferred.
    //
    // The offending row happens to be injected context (`source.kind` of the
    // plugin that wrote it), which the extractor drops anyway — the point is
    // that the human turns around it survive.
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'has an id' }] } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-mini-kit' }, content: [{ type: 'text', text: 'no id here' }] } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'and an answer' }] } } },
    ]
    const unreadable = {
      readSession: async () => {
        throw new Error('seed user/message at index 1 lacks an identified message')
      },
    }
    const live = { snapshotEvents: () => events, seq: 3 }
    const sessions = { get: (id) => (id === 'session-idless-1' ? live : undefined) }
    clearMessageCache()
    const host = hostWith(unreadable, undefined, sessions)
    const { body } = await host.call(ROUTES.messages, { query: 'sessionId=session-idless-1' })
    assert.equal(body.ok, true, body.error)
    assert.deepEqual(body.messages.map((row) => row.text), ['has an id', 'and an answer'],
      'the id-less row must not sink the whole conversation')
  })

  it('falls back to the stored log when the query service cannot replay it', async () => {
    // No live Session (cold), and `readSession` rejects on validation. The
    // persistence handle reads the same log without replaying it.
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'cold and id-less' }] } },
    ]
    const handle = {
      read: async () => ({ eventState: 'shared-frozen', events }),
      close: async () => {},
    }
    const persistence = { open: async () => handle, stat: async () => undefined }
    clearMessageCache()
    const host = hostWith({
      readSession: async () => {
        throw new Error('seed user/message at index 0 lacks an identified message')
      },
    }, persistence)
    const { body } = await host.call(ROUTES.messages, { query: 'sessionId=session-cold-1' })
    assert.equal(body.ok, true, body.error)
    assert.equal(body.messages.length, 1)
    assert.equal(body.messages[0].text, 'cold and id-less')
  })

  it('explains a missing session id rather than throwing', async () => {
    const host = hostWith({ readSession: async () => ({ events: [] }) })
    const { status, body } = await host.call(ROUTES.messages)
    assert.equal(status, 200)
    assert.equal(body.ok, false)
    assert.match(body.error, /session id/)
  })

  it('explains an unreadable session rather than throwing', async () => {
    const host = hostWith({
      readSession: async () => {
        throw new Error('no such session')
      },
    })
    const { status, body } = await host.call(ROUTES.messages, { query: 'sessionId=gone' })
    assert.equal(status, 200)
    assert.equal(body.ok, false)
    assert.equal(body.error, 'no such session')
  })
})

describe('binding route', () => {
  it('writes, reads back, and reverses a binding', async () => {
    const host = hostWith(undefined)
    const written = await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'route-s1', provider: 'glm-cn', conversationId: 'https://chatglm.cn/chat/a/1' },
    })
    assert.equal(written.status, 200)
    assert.equal(written.body.ok, true)
    assert.equal(written.body.changed, true)

    const forward = await host.call(ROUTES.binding, {
      query: 'sessionId=route-s1&provider=glm-cn',
    })
    assert.equal(forward.body.conversationId, 'https://chatglm.cn/chat/a/1')

    const reverse = await host.call(ROUTES.binding, {
      query: 'provider=glm-cn&conversationId=' + encodeURIComponent('https://chatglm.cn/chat/a/1'),
    })
    assert.equal(reverse.body.dshSessionId, 'route-s1')
  })

  it('reports an unknown conversation as unowned', async () => {
    const host = hostWith(undefined)
    const { body } = await host.call(ROUTES.binding, {
      query: 'provider=deepseek&conversationId=nobody',
    })
    assert.equal(body.dshSessionId, null)
  })

  it('forgets one provider without touching the other', async () => {
    const host = hostWith(undefined)
    await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'route-s2', provider: 'deepseek', conversationId: 'ds-route-2' },
    })
    await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'route-s2', provider: 'qwen-intl', conversationId: 'https://chat.qwen.ai/c/2' },
    })
    const forgotten = await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'route-s2', provider: 'deepseek', forget: true },
    })
    assert.equal(forgotten.body.removed, true)
    const forward = await host.call(ROUTES.binding, { query: 'sessionId=route-s2' })
    assert.deepEqual(forward.body.bindings, { 'qwen-intl': 'https://chat.qwen.ai/c/2' })
  })

  it('rejects a body-less write', async () => {
    const host = hostWith(undefined)
    const { status, body } = await host.call(ROUTES.binding, { method: 'POST' })
    assert.equal(status, 400)
    assert.equal(body.ok, false)
  })

  it('only moves a conversation from one Session to another when takeover is explicit', async () => {
    const host = hostWith(undefined)
    const ref = 'https://chatglm.cn/chat/group/shared-1'
    await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'tk-owner-a', provider: 'glm-cn', conversationId: ref },
    })

    // Ordinary binding write (and URL observation) still refuses to steal it.
    const refused = await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'tk-owner-b', provider: 'glm-cn', conversationId: ref },
    })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.ownerSessionId, 'tk-owner-a')
    assert.equal((await host.call(ROUTES.binding, { query: 'sessionId=tk-owner-b&provider=glm-cn' })).body.conversationId, null)

    // Explicit takeover after a real send re-points the conversation to the sender.
    const taken = await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'tk-owner-b', provider: 'glm-cn', conversationId: ref, takeover: true },
    })
    assert.equal(taken.status, 200)
    assert.equal(taken.body.ok, true)
    assert.equal(taken.body.previousOwnerSessionId, 'tk-owner-a')
    assert.equal((await host.call(ROUTES.binding, { query: 'sessionId=tk-owner-b&provider=glm-cn' })).body.conversationId, ref)
    assert.equal((await host.call(ROUTES.binding, { query: 'sessionId=tk-owner-a&provider=glm-cn' })).body.conversationId, null)
    assert.equal((await host.call(ROUTES.binding, { query: 'provider=glm-cn&conversationId=' + encodeURIComponent(ref) })).body.dshSessionId, 'tk-owner-b')

    // Taking over a conversation with no current owner also succeeds.
    const freeRef = 'https://chatglm.cn/chat/group/free-1'
    const free = await host.call(ROUTES.binding, {
      method: 'POST',
      body: { dshSessionId: 'tk-owner-b', provider: 'glm-cn', conversationId: freeRef, takeover: true },
    })
    assert.equal(free.status, 200)
    assert.equal(free.body.previousOwnerSessionId, undefined)
  })
})

describe('diagnostics route', () => {
  it('reports nothing before the browser half has said anything', async () => {
    const host = hostWith(undefined)
    const { status, body } = await host.call(ROUTES.diag)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.diagnostics, null)
    assert.deepEqual(body.recent, [])
  })

  it('stores what the browser half posts, and reads it back', async () => {
    const host = hostWith(undefined)
    await host.call(ROUTES.diag, {
      method: 'POST',
      body: { shown: 3, hidden: 2, mounts: 1, events: [{ t: 100, kind: 'show' }] },
    })
    const { body } = await host.call(ROUTES.diag)
    assert.equal(body.diagnostics.shown, 3)
    assert.equal(body.diagnostics.hidden, 2)
    // The host stamps it, so a stale snapshot is recognisable.
    assert.equal(typeof body.diagnostics.at, 'number')
  })

  it('filters events by ?since so a reproduced flicker reads clean', async () => {
    const host = hostWith(undefined)
    await host.call(ROUTES.diag, {
      method: 'POST',
      body: { events: [{ t: 100, kind: 'old' }, { t: 300, kind: 'new' }] },
    })
    const { body } = await host.call(ROUTES.diag, { query: 'since=200' })
    assert.deepEqual(body.recent, [{ t: 300, kind: 'new' }])
  })

  it('rejects a body-less post', async () => {
    const host = hostWith(undefined)
    const { status } = await host.call(ROUTES.diag, { method: 'POST' })
    assert.equal(status, 400)
  })
})

describe('session snapshot routes', () => {
  it('saves and restores the guest login state per provider', async () => {
    const host = hostWith(undefined)
    const saved = await host.call(ROUTES.sessionSeal, {
      method: 'POST',
      body: { provider: 'glm-cn', storage: [['userToken', 'tok']], cookie: 'sid=1', login: 'account' },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.provider, 'glm-cn')
    assert.equal(saved.body.storage, 1)
    assert.equal(saved.body.cookie, true)
    assert.equal(saved.body.storage, 1, 'session/seal returns counts only, never token strings')
    assert.equal(JSON.stringify(saved.body).includes('tok'), false)

    const restored = await host.call(ROUTES.sessionUnseal, {
      method: 'POST',
      body: { provider: 'glm-cn' },
    })
    assert.deepEqual(restored.body.storage, [['userToken', 'tok']])
    assert.equal(restored.body.cookie, 'sid=1')

    // A different site has its own, empty snapshot.
    const other = await host.call(ROUTES.sessionUnseal, {
      method: 'POST',
      body: { provider: 'deepseek' },
    })
    assert.deepEqual(other.body.storage, [])
    assert.equal(other.body.cookie, '')
  })

  it('rejects a body-less save', async () => {
    const host = hostWith(undefined)
    const { status } = await host.call(ROUTES.sessionSeal, { method: 'POST' })
    assert.equal(status, 400)
  })

  it('rejects a save without a provider', async () => {
    const host = hostWith(undefined)
    const { status, body } = await host.call(ROUTES.sessionSeal, {
      method: 'POST',
      body: { storage: [], cookie: '' },
    })
    assert.equal(status, 400)
    assert.match(String(body.error), /provider/)
  })
})
