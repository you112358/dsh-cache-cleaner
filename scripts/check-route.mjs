// Regression guard for the Host HTTP route after DSH 0.4 moved route admission
// out of Connection into WebServer: a route now declares `auth` and its handler
// receives the admitted Peer. Connection.requestRejection no longer exists.
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply, inject, name } from '../lib/index.js'

assert.equal(name, 'dsh-cache-cleaner')
assert.ok(inject.includes('tools'), 'tools must stay injected')
assert.ok(inject.includes('webServer'), 'webServer must stay injected')
assert.ok(!inject.includes('connection'), 'the removed connection.requestRejection API must not be required')

const tools = []
const routes = []
const effects = []
const ctx = {
  effect(factory, label) {
    const dispose = factory()
    assert.equal(typeof dispose, 'function', `effect ${label} must return a disposer`)
    effects.push(dispose)
  },
  tools: {
    register(tool) {
      tools.push(tool)
      return () => {}
    },
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => {}
    },
  },
}
// No `ctx.connection` at all: the route handler must never reach for it.
apply(ctx, {})

assert.deepEqual(tools.map((tool) => tool.name).sort(), ['cache_clean', 'cache_scan'])
assert.equal(routes.length, 1)
const route = routes[0]
assert.equal(route.kind, 'prefix')
assert.equal(route.path, '/dsh-cache-cleaner/api')
assert.equal(route.auth, 'required', 'the settings route must not be anonymously admitted')
assert.equal(typeof route.handler, 'function')

async function invoke({ method = 'POST', path = '/dsh-cache-cleaner/api/scan', body, peer } = {}) {
  const chunks =
    body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = path
  req.headers = { 'content-type': 'application/json' }
  const captured = { headers: {}, status: 0, body: '' }
  const res = {
    statusCode: 200,
    setHeader(key, value) {
      captured.headers[key.toLowerCase()] = value
    },
    end(value) {
      captured.status = this.statusCode
      captured.body = value === undefined ? '' : String(value)
    },
  }
  await route.handler(req, res, peer)
  let json
  try {
    json = JSON.parse(captured.body)
  } catch {
    json = undefined
  }
  return { ...captured, json }
}

const peer = { id: 'settings-page' }

// 1. A dispatch without an admitted Peer is refused and never reaches the cleaner.
{
  const reply = await invoke({ body: { ids: ['no-such-target'] } })
  assert.equal(reply.status, 403)
  assert.equal(reply.json.ok, false)
  assert.equal(reply.json.error.code, 'UNAUTHORIZED')
}

// 2. An admitted request reaches the route table and receives JSON answers.
{
  const reply = await invoke({ peer, path: '/dsh-cache-cleaner/api/unknown', body: {} })
  assert.equal(reply.status, 404)
  assert.equal(reply.json.error.code, 'NOT_FOUND')
  assert.match(reply.headers['content-type'], /application\/json/)
}
{
  const reply = await invoke({ peer, method: 'GET' })
  assert.equal(reply.status, 405)
  assert.equal(reply.headers.allow, 'POST')
}
{
  const reply = await invoke({ peer, body: '{not json' })
  assert.equal(reply.status, 400)
  assert.equal(reply.json.error.code, 'BAD_JSON')
}

// 3. An admitted request runs the shared engine: an unknown target id on the
//    clean endpoint is the engine's own error (400 UNKNOWN_TARGET), not an auth
//    rejection. It is rejected before any directory is touched.
{
  const reply = await invoke({
    peer,
    path: '/dsh-cache-cleaner/api/clean',
    body: { ids: ['no-such-target'], dryRun: true },
  })
  assert.equal(reply.status, 400)
  assert.equal(reply.json.ok, false)
  assert.equal(reply.json.error.code, 'UNKNOWN_TARGET')
}

// 4. Every effect returned a disposer; disposing must not throw.
for (const dispose of effects) dispose()

console.log(
  'OK route admission: WebServer required auth, peer gate, JSON method/body handling, engine reached',
)
