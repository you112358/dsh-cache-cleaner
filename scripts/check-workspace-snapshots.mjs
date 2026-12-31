/*
 * Regression for DSH's session-scoped dsh-workspace-changes-* scratch trees.
 * An old outer directory can still be used by a live session, even if every
 * file is stale. No age mode or explicitly configured target may delete it.
 * All real deletion below is confined to an isolated child-process fixture.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

if (process.argv[2] !== '--fixture') {
  for (const mode of ['default', 'week', 'all']) {
    const base = await mkdtemp(path.join(os.tmpdir(), 'dcc-snapshots-'))
    const home = path.join(base, 'home')
    try {
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture', mode], {
        env: {
          ...process.env,
          DCC_SNAPSHOT_TEST_ROOT: base,
          HOME: home,
          USERPROFILE: home,
          TEMP: path.join(home, 'temp'),
          TMP: path.join(home, 'temp'),
          TMPDIR: path.join(home, 'temp'),
          LOCALAPPDATA: path.join(base, 'local'),
          APPDATA: path.join(base, 'roaming'),
          DSH_HOME: path.join(base, 'dsh'),
          DSH_PROFILE_DIR: path.join(base, 'dsh', 'profiles', 'desktop'),
        },
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr || result.stdout)
      process.stdout.write(result.stdout)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }
} else {
  // Never let a manually invoked child operate on the real environment.
  const base = process.env.DCC_SNAPSHOT_TEST_ROOT
  assert.ok(base && path.basename(base).startsWith('dcc-snapshots-'), 'missing isolated fixture root')
  assert.equal(process.env.TEMP, path.join(base, 'home', 'temp'))
  assert.equal(process.env.HOME, path.join(base, 'home'))
  assert.equal(process.env.USERPROFILE, path.join(base, 'home'))
  assert.equal(process.env.LOCALAPPDATA, path.join(base, 'local'))
  assert.equal(process.env.DSH_HOME, path.join(base, 'dsh'))
  assert.equal(process.env.DSH_PROFILE_DIR, path.join(base, 'dsh', 'profiles', 'desktop'))
  const { apply } = await import('../lib/index.js')
  const { isSafePath } = await import('../lib/cleaner.js')
  const { TEMP_DIR } = await import('../lib/paths.js')
  const ids = ['dsh-temp-misc']
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)

  const mode = process.argv[3]
  assert.ok(['default', 'week', 'all'].includes(mode))
  const age = mode === 'all' ? { olderThanHours: null } : mode === 'week' ? { olderThanHours: 168 } : {}
  {
    // Each age policy starts with a separate fixture, with no previous cleanup.
    const oldSnapshot = path.join(TEMP_DIR, 'dsh-workspace-changes-old')
    const freshSnapshot = path.join(TEMP_DIR, 'DSH-WORKSPACE-CHANGES-fresh')
    const ordinary = path.join(TEMP_DIR, 'dsh-misc-old')
    const nested = path.join(ordinary, 'children', 'dsh-workspace-changes-nested')
    const kept = new Map([
      [path.join(oldSnapshot, 'git', 'old.bin'), 'old-snapshot'],
      [path.join(oldSnapshot, 'git', 'fresh.bin'), 'fresh-snapshot'],
      [path.join(freshSnapshot, 'index'), 'fresh-tree'],
      [path.join(nested, 'objects', 'entry'), 'nested-snapshot'],
      [path.join(TEMP_DIR, 'unrelated'), 'not-dsh'],
    ])
    const oldCache = path.join(ordinary, 'cache.bin')
    const freshCache = path.join(TEMP_DIR, 'dsh-misc-fresh')
    const nearMatch = path.join(TEMP_DIR, 'dsh-workspace-changesX-ordinary')
    for (const [file, data] of [...kept, [oldCache, 'cache'], [freshCache, 'fresh'], [nearMatch, 'near']]) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, data)
    }
    for (const entry of [
      path.join(oldSnapshot, 'git', 'old.bin'), path.join(oldSnapshot, 'git'), oldSnapshot,
      path.join(nested, 'objects', 'entry'), path.join(nested, 'objects'), nested,
      path.join(ordinary, 'children'), oldCache, ordinary, nearMatch,
    ]) {
      await utimes(entry, old, old)
    }

    const tools = new Map()
    let route
    apply({
      effect(factory) { factory() },
      tools: { register(tool) { tools.set(tool.name, tool); return () => {} } },
      webServer: { register(value) { route = value; return () => {} } },
    }, {
      pluginCacheDiscovery: false,
      pluginCacheExtraPaths: [oldSnapshot],
      pluginLeftoverDiscovery: false,
      pluginLeftoverExtraPaths: [oldSnapshot],
      pluginLeftoverMinAgeHours: 0,
    })
    async function http(endpoint, body) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))])
      req.method = 'POST'
      req.url = '/dsh-cache-cleaner/api/' + endpoint
      req.headers = { 'content-type': 'application/json' }
      let response
      const res = {
        statusCode: 200,
        setHeader() {},
        end(value) { response = JSON.parse(String(value)) },
      }
      await route.handler(req, res, { id: 'fixture' })
      assert.equal(response.ok, true, JSON.stringify(response))
      return response.value
    }
    const input = { ids, ...age }
    const includeFresh = age.olderThanHours === null
    const expectedBytes = Buffer.byteLength('cache' + 'near' + (includeFresh ? 'fresh' : ''))
    const expectedFiles = includeFresh ? 3 : 2
    const scan = await tools.get('cache_scan').execute(input)
    assert.equal(scan.totals.bytes, expectedBytes, 'agent scan must not count protected snapshots: ' + JSON.stringify(scan.targets))
    assert.equal(scan.totals.files, expectedFiles)
    assert.equal((await http('scan', input)).totals.bytes, expectedBytes, 'settings scan matches')
    const preview = await tools.get('cache_clean').execute({ ...input, dryRun: true })
    assert.equal(preview.totals.freedBytes, expectedBytes, 'agent dry run must not count protected snapshots')
    assert.equal(preview.totals.removedFiles, expectedFiles)
    assert.equal((await http('clean', { ...input, dryRun: true })).totals.freedBytes, expectedBytes)

    // Direct and descendant paths stay fenced, including declared plugin paths.
    for (const location of [oldSnapshot, freshSnapshot, nested, path.join(oldSnapshot, 'git', 'old.bin')]) {
      for (const mode of ['entry', 'contents']) {
        assert.equal(isSafePath(location, mode), false)
        assert.equal(isSafePath(location, mode, true), false)
      }
    }
    const extras = { ids: ['plugin-caches', 'plugin-leftovers'], olderThanHours: null }
    assert.equal((await tools.get('cache_scan').execute(extras)).totals.bytes, 0)
    assert.equal((await tools.get('cache_clean').execute(extras)).totals.freedBytes, 0)

    // Exercise real deletion through both entry points across the modes.
    // Verify bytes, not just paths.
    const clean = mode === 'week' ? await tools.get('cache_clean').execute(input) : await http('clean', input)
    assert.equal(clean.totals.freedBytes, expectedBytes)
    assert.equal(clean.totals.removedFiles, expectedFiles)
    assert.equal((await tools.get('cache_clean').execute(input)).totals.freedBytes, 0)
    for (const [file, data] of kept) assert.equal(await readFile(file, 'utf8'), data)
    await assert.rejects(stat(oldCache), { code: 'ENOENT' })
    await assert.rejects(stat(nearMatch), { code: 'ENOENT' })
    if (includeFresh) await assert.rejects(stat(freshCache), { code: 'ENOENT' })
    else assert.equal(await readFile(freshCache, 'utf8'), 'fresh')
  }
  console.log('OK workspace snapshots (' + mode + '): direct/nested/declared paths, agent and HTTP scan/preview/cleanup')
}
