import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cliCommand, main, publishedAddress, resolveMode, safeBase, versionAddress } from '../run.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, 'fixture')
const BASE = 'https://app.hypersona.org'
const ADDRESS = `${BASE}/shapes/ada/board/1.0.0`

function workspace(event) {
  const dir = mkdtempSync(join(tmpdir(), 'shapehub-action-'))
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify(event ?? { repository: { default_branch: 'main' } }))
  return { dir, eventPath, outputPath: join(dir, 'output') }
}

/** Runs main with a fake CLI and a fake service: `status` is what the version's address answers. */
async function step({ inputs = {}, event = 'push', ref = 'refs/heads/main', status = 404, cliCodes = {}, payload } = {}) {
  const { eventPath, outputPath } = workspace(payload)
  const env = {
    GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, GITHUB_WORKSPACE: fixture,
    INPUT_BASE: BASE, 'INPUT_PUBLISH-KEY': 'hsp_test', INPUT_MODE: 'auto', INPUT_MANIFEST: 'hypersona.json',
    'INPUT_WORKING-DIRECTORY': '.', 'INPUT_SDK-VERSION': '', 'INPUT_VERIFY-BINDINGS': 'false', 'INPUT_WAIT-SECONDS': '60',
  }
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v
  const calls = []
  const fetched = []
  const lines = []
  let outputs = {}
  const codes = { ...cliCodes }
  const code = await main({
    env,
    log: (line) => lines.push(line),
    run: (command, argv, options) => {
      const cmd = argv.slice(argv.indexOf('shapes') + 1, argv.indexOf('--manifest')).join(' ')
      calls.push({ command, cmd, argv, env: options.env })
      const queue = codes[cmd]
      return Array.isArray(queue) ? (queue.length ? queue.shift() : 0) : (queue ?? 0)
    },
    sleep: async () => {},
    fetch: async (url, init) => {
      fetched.push({ url, init })
      return status === 404
        ? new Response('{}', { status: 404 })
        : new Response(JSON.stringify({ status }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
    onOutputs: (o) => { outputs = o },
  })
  return { code, calls, fetched, lines, outputs, file: existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '' }
}

describe('resolveMode', () => {
  const event = { repository: { default_branch: 'main' } }
  it('checks a pull request', () => assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge' }, event), 'check'))
  it('drafts the default branch', () => assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }, event), 'draft'))
  it('releases a v tag', () => assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.0.0' }, event), 'release'))
  it('only checks another branch', () => assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature' }, event), 'check'))
  it('only checks a tag without v', () => assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/1.0.0' }, event), 'check'))
  it('skips pull_request_target', () => assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_REF: 'refs/heads/main' }, event), 'skip'))
  it('keeps a named mode', () => assert.equal(resolveMode('release', { GITHUB_EVENT_NAME: 'pull_request' }, event), 'release'))
  it('refuses an unknown mode', () => assert.throws(() => resolveMode('deploy', {}, event), /mode is one of/))
})

describe('safeBase', () => {
  it('takes https', () => assert.ok(safeBase('https://app.staging.hypersona.org')))
  it('takes http on localhost', () => assert.ok(safeBase('http://localhost:8080')))
  it('refuses http elsewhere', () => assert.ok(!safeBase('http://app.hypersona.org')))
  it('refuses a user in the address', () => assert.ok(!safeBase('https://user@app.hypersona.org')))
  it('refuses a query', () => assert.ok(!safeBase('https://app.hypersona.org?x=1')))
  it('refuses nonsense', () => assert.ok(!safeBase('app.hypersona.org')))
})

describe('versionAddress and cliCommand', () => {
  it('builds the address from the manifest', () => {
    assert.equal(versionAddress(BASE + '/', { developer: 'ada', publish: { name: 'board', version: '1.0.0' } }), ADDRESS)
  })
  it('names the version at ShapeHub when the manifest says so and the service has a ShapeHub address', () => {
    const manifest = { developer: 'ada', publish: { name: 'board', version: '1.0.0', address: 'shapehub' } }
    assert.equal(publishedAddress('https://app.hypersona.org/', manifest), 'https://shapehub.org/ada/board/1.0.0')
    assert.equal(publishedAddress('https://app.staging.hypersona.org', manifest), 'https://staging.shapehub.org/ada/board/1.0.0')
    assert.equal(publishedAddress('http://localhost:8080', manifest), 'http://localhost:8080/shapes/ada/board/1.0.0')
    assert.equal(publishedAddress('https://app.hypersona.org', { developer: 'ada', publish: { name: 'board', version: '1.0.0' } }), 'https://app.hypersona.org/shapes/ada/board/1.0.0')
    assert.equal(publishedAddress('https://app.hypersona.org', { publish: { name: 'board', version: '1.0.0', address: 'shapehub' } }), undefined)
  })
  it('answers undefined without a developer', () => {
    assert.equal(versionAddress(BASE, { publish: { name: 'board', version: '1.0.0' } }), undefined)
  })
  it('refuses a manifest without publish', () => assert.throws(() => versionAddress(BASE, { developer: 'ada' }), /no package/))
  it('runs the installed SDK by default', () => assert.deepEqual(cliCommand('', ['shapes', 'check']), ['npx', ['--no-install', 'hypersona', 'shapes', 'check']]))
  it('runs an exact version', () => assert.deepEqual(cliCommand('0.2.0', ['x'])[1].slice(0, 3), ['--yes', '--package', '@hypersona-org/sdk@0.2.0']))
  it('refuses a range or anything else', () => {
    assert.throws(() => cliCommand('^0.2.0', []), /exact version/)
    assert.throws(() => cliCommand('0.2.0 && echo', []), /exact version/)
  })
})

describe('main', () => {
  it('checks a pull request and saves nothing', async () => {
    const r = await step({ event: 'pull_request', ref: 'refs/pull/3/merge' })
    assert.equal(r.code, 0)
    assert.deepEqual(r.calls.map((c) => c.cmd), ['check'])
    assert.equal(r.outputs.mode, 'check')
    assert.equal(r.outputs.status, 'absent')
    assert.match(r.file, /mode=check\n/)
  })

  it('gives the CLI the base and the key in its environment, never on the command line', async () => {
    const r = await step()
    assert.equal(r.calls[0].env.HYPERSONA_BASE_URL, BASE)
    assert.equal(r.calls[0].env.HYPERSONA_PUBLISH_TOKEN, 'hsp_test')
    assert.ok(!r.calls[0].argv.some((a) => a.includes('hsp_')))
    assert.ok(r.lines.includes('::add-mask::hsp_test'))
  })

  it('reads the version record without the key', async () => {
    const r = await step()
    assert.equal(r.fetched[0].url, ADDRESS)
    assert.equal(r.fetched[0].init.redirect, 'error')
    assert.equal(r.fetched[0].init.headers.Authorization, undefined)
  })

  it('saves a draft from the default branch', async () => {
    const r = await step()
    assert.deepEqual(r.calls.map((c) => c.cmd), ['publish --draft'])
    assert.equal(r.outputs.status, 'draft')
    assert.equal(r.outputs.address, ADDRESS)
  })

  it('saves the tag as the draft, then releases it', async () => {
    const r = await step({ ref: 'refs/tags/v1.0.0', status: 'draft' })
    assert.deepEqual(r.calls.map((c) => c.cmd), ['publish --draft', 'release'])
    assert.equal(r.outputs.status, 'published')
  })

  it('does not release when saving the draft fails', async () => {
    const r = await step({ ref: 'refs/tags/v1.0.0', cliCodes: { 'publish --draft': 1 } })
    assert.equal(r.code, 1)
    assert.deepEqual(r.calls.map((c) => c.cmd), ['publish --draft'])
    assert.equal(r.outputs.status, 'absent')
  })

  it('leaves a published version alone', async () => {
    for (const ref of ['refs/heads/main', 'refs/tags/v1.0.0']) {
      const r = await step({ ref, status: 'published' })
      assert.equal(r.code, 0)
      assert.deepEqual(r.calls, [])
      assert.equal(r.outputs.status, 'published')
    }
  })

  it('fails the step when the check fails', async () => {
    const r = await step({ event: 'pull_request', cliCodes: { check: 1 } })
    assert.equal(r.code, 1)
  })

  it('skips without a key, as on a pull request from a fork', async () => {
    const r = await step({ event: 'pull_request', inputs: { 'publish-key': '' } })
    assert.equal(r.code, 0)
    assert.deepEqual(r.calls, [])
    assert.deepEqual(r.fetched, [])
    assert.equal(r.outputs.mode, 'skipped')
  })

  it('sends nothing on pull_request_target with auto', async () => {
    const r = await step({ event: 'pull_request_target' })
    assert.equal(r.code, 0)
    assert.deepEqual(r.calls, [])
    assert.deepEqual(r.fetched, [])
    assert.equal(r.outputs.mode, 'skipped')
  })

  it('refuses a wait that is not a whole number', async () => {
    const r = await step({ inputs: { 'wait-seconds': '60s' } })
    assert.equal(r.code, 1)
    assert.deepEqual(r.calls, [])
  })

  it('refuses a manifest path the Windows shell would read', async () => {
    const r = await step({ inputs: { manifest: 'hypersona.json & calc' } })
    assert.equal(r.code, 1)
    assert.deepEqual(r.calls, [])
  })

  it('reports the status without a key', async () => {
    const r = await step({ inputs: { mode: 'status', 'publish-key': '' }, status: 'draft' })
    assert.equal(r.code, 0)
    assert.deepEqual(r.calls, [])
    assert.equal(r.outputs.status, 'draft')
  })

  it('refuses an http base before anything is sent', async () => {
    const r = await step({ inputs: { base: 'http://app.hypersona.org' } })
    assert.equal(r.code, 1)
    assert.deepEqual(r.calls, [])
    assert.deepEqual(r.fetched, [])
  })

  it('retries the bindings check after a release until it passes', async () => {
    const r = await step({ ref: 'refs/tags/v1.0.0', inputs: { 'verify-bindings': 'true' }, cliCodes: { 'pull --check': [1, 1, 0] } })
    assert.equal(r.code, 0)
    assert.deepEqual(r.calls.map((c) => c.cmd), ['publish --draft', 'release', 'pull --check', 'pull --check', 'pull --check'])
  })

  it('fails when the bindings never match', async () => {
    const r = await step({ status: 'published', inputs: { 'verify-bindings': 'true', 'wait-seconds': '0' }, cliCodes: { 'pull --check': 1 } })
    assert.equal(r.code, 1)
    assert.ok(r.lines.some((l) => l.startsWith('::error::The bindings do not match')))
  })

  it('does not check bindings for a draft', async () => {
    const r = await step({ inputs: { 'verify-bindings': 'true' } })
    assert.deepEqual(r.calls.map((c) => c.cmd), ['publish --draft'])
  })
})

describe('as GitHub runs it', () => {
  it('runs the project\'s own CLI through npx and asks the service over http on localhost', async () => {
    const seen = []
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'draft' }))
    })
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
    const base = `http://localhost:${server.address().port}`
    const stub = join(fixture, 'node_modules', '.bin', 'hypersona')
    chmodSync(stub, 0o755)
    const { eventPath, outputPath, dir } = workspace()
    const log = join(dir, 'cli.log')
    const env = {
      ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.0.0', GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath, GITHUB_WORKSPACE: fixture, INPUT_BASE: base, 'INPUT_PUBLISH-KEY': 'hsp_test', STUB_LOG: log,
    }
    const result = await new Promise((ok) => {
      // spawnSync would block the event loop that serves the fake service.
      import('node:child_process').then(({ spawn }) => {
        const child = spawn(process.execPath, [join(here, '..', 'run.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        child.stdout.on('data', (d) => { out += d })
        child.stderr.on('data', (d) => { out += d })
        child.on('close', (code) => ok({ code, out }))
      })
    })
    server.close()
    assert.equal(result.code, 0, result.out)
    assert.deepEqual(seen, ['GET /shapes/ada/board/1.0.0 '])
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
      `shapes publish --draft --manifest hypersona.json | ${base} | hsp_test`,
      `shapes release --manifest hypersona.json | ${base} | hsp_test`,
    ])
    assert.match(readFileSync(outputPath, 'utf8'), /status=published/)
  })
})
