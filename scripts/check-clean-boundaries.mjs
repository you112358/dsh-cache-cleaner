/* Isolated regression: ancestor aliases, broad configured roots, nested age,
 * and consistent scan/dry-run/real-clean accounting. Never run against a real home. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.argv[2] !== '--fixture') {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dcc-boundaries-'))
  try {
    const home = path.join(base, 'home')
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture'], {
      env: {
        ...process.env,
        DCC_BOUNDARY_TEST_ROOT: base,
        HOME: home, USERPROFILE: home,
        TEMP: path.join(base, 'temp'), TMP: path.join(base, 'temp'), TMPDIR: path.join(base, 'temp'),
        LOCALAPPDATA: path.join(base, 'local'), APPDATA: path.join(base, 'roaming'),
        DSH_HOME: path.join(home, '.dsh'), DSH_PROFILE_DIR: path.join(home, '.dsh', 'profiles', 'desktop'),
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    process.stdout.write(result.stdout)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
} else {
  const base = process.env.DCC_BOUNDARY_TEST_ROOT
  assert.ok(base && path.basename(base).startsWith('dcc-boundaries-'))
  const { createCleaner, isSafePath } = await import('../lib/cleaner.js')
  const { HOME_DIR, DSH_HOME, LOCAL_APP_DATA, TEMP_DIR } = await import('../lib/paths.js')
  assert.equal(HOME_DIR, path.join(base, 'home'))
  assert.equal(DSH_HOME, path.join(base, 'home', '.dsh'))
  assert.equal(LOCAL_APP_DATA, path.join(base, 'local'))
  assert.equal(TEMP_DIR, path.join(base, 'temp'))
  const old = new Date(Date.now() - 8 * 86400000)
  async function file(location, contents) {
    await mkdir(path.dirname(location), { recursive: true })
    await writeFile(location, contents)
  }

  // A symlink/junction in an ancestor is not detected by lstat of its child.
  const protectedCache = path.join(DSH_HOME, 'sessions', 'cache')
  const secret = path.join(protectedCache, 'session.json')
  await file(secret, 'protected')
  const alias = path.join(HOME_DIR, 'alias')
  await symlink(path.dirname(protectedCache), alias, 'junction')
  const throughAlias = path.join(alias, 'cache')
  const aliased = createCleaner({
    pluginCacheDiscovery: false, pluginCacheExtraPaths: [throughAlias],
    pluginLeftoverDiscovery: false, pluginLeftoverExtraPaths: [throughAlias],
    pluginLeftoverMinAgeHours: 0,
  })
  const pluginIds = { ids: ['plugin-caches', 'plugin-leftovers'], olderThanHours: null }
  assert.equal((await aliased.scan(pluginIds)).totals.bytes, 0, 'ancestor alias must be excluded')
  assert.equal((await aliased.clean({ ...pluginIds, dryRun: true })).totals.freedBytes, 0)
  assert.equal((await aliased.clean(pluginIds)).totals.freedBytes, 0)
  assert.equal(await readFile(secret, 'utf8'), 'protected')

  // Explicit extra paths must never promote the user/DSH/local-app root itself
  // to a cache. Reject an unsafe parent before pruning safe child candidates.
  await file(path.join(HOME_DIR, 'document.txt'), 'document')
  await file(path.join(LOCAL_APP_DATA, 'settings.txt'), 'settings')
  const safe = path.join(HOME_DIR, 'demo', 'cache')
  const safeFile = path.join(safe, 'cache.bin')
  await file(safeFile, 'safe')
  for (const root of [HOME_DIR, DSH_HOME, LOCAL_APP_DATA, path.dirname(DSH_HOME)]) {
    assert.equal(isSafePath(root, 'entry', true), false)
    assert.equal(isSafePath(root, 'contents', true), false)
  }
  const broad = createCleaner({ pluginCacheDiscovery: false, pluginCacheExtraPaths: [HOME_DIR, DSH_HOME, LOCAL_APP_DATA, safe] })
  const selected = { ids: ['plugin-caches'], olderThanHours: null }
  assert.equal((await broad.scan(selected)).totals.bytes, 4)
  assert.equal((await broad.clean({ ...selected, dryRun: true })).totals.freedBytes, 4)
  assert.equal((await broad.clean(selected)).totals.freedBytes, 4)
  await assert.rejects(stat(safeFile), { code: 'ENOENT' })
  assert.equal(await readFile(secret, 'utf8'), 'protected')
  assert.equal(await readFile(path.join(HOME_DIR, 'document.txt'), 'utf8'), 'document')
  assert.equal(await readFile(path.join(LOCAL_APP_DATA, 'settings.txt'), 'utf8'), 'settings')

  // Old top-level entry, newer deep file, and an entirely stale ordinary
  // entry. The 7-day/default policies protect the *whole* mixed-age tree.
  const mixed = path.join(TEMP_DIR, 'dsh-subprocess-mixed')
  const fresh = path.join(mixed, 'nested', 'fresh.bin')
  const stale = path.join(mixed, 'stale.bin')
  const oldOnly = path.join(TEMP_DIR, 'dsh-subprocess-old')
  await file(fresh, 'fresh')
  await file(stale, 'stale')
  await file(path.join(oldOnly, 'stale.bin'), 'old')
  for (const location of [stale, path.join(mixed, 'nested'), mixed, path.join(oldOnly, 'stale.bin'), oldOnly]) {
    await utimes(location, old, old)
  }
  const cleaner = createCleaner()
  const ids = ['dsh-temp-subprocess']
  for (const age of [{}, { olderThanHours: 168 }]) {
    const input = { ids, ...age }
    const scan = await cleaner.scan(input)
    assert.equal(scan.totals.bytes, 3, 'fresh descendant must protect outer tree')
    assert.equal(scan.totals.freshBytes, 10)
    assert.equal(scan.totals.freshFiles, 2)
    const preview = await cleaner.clean({ ...input, dryRun: true })
    assert.equal(preview.totals.freedBytes, 3)
    assert.equal(preview.totals.fresh, 1)
  }
  const clean = await cleaner.clean({ ids, olderThanHours: 168 })
  assert.equal(clean.totals.freedBytes, 3)
  assert.equal(await readFile(fresh, 'utf8'), 'fresh')
  assert.equal(await readFile(stale, 'utf8'), 'stale')
  await assert.rejects(stat(oldOnly), { code: 'ENOENT' })
  // Everything is explicitly age-unrestricted for ordinary cache entries.
  assert.equal((await cleaner.clean({ ids, olderThanHours: null })).totals.freedBytes, 10)
  await assert.rejects(stat(mixed), { code: 'ENOENT' })
  console.log('OK boundaries: ancestor junction, protected roots, nested freshness and real cleanup')
}
