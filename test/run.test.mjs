import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cliCommand, main, publishedAddress, resolveMode, safeBase, versionAddress, withoutTrailingSlashes } from '../run.mjs'
import { annotations, atLeast, cell, clean, locate, logLine, parseAnswer, sdkVersionOf, summary } from '../report.mjs'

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
async function step({ inputs = {}, event = 'push', ref = 'refs/heads/main', status = 404, cliCodes = {}, cliOut = {}, payload } = {}) {
  const { dir, eventPath, outputPath } = workspace(payload)
  const summaryPath = join(dir, 'summary.md')
  const env = {
    GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, GITHUB_WORKSPACE: fixture,
    GITHUB_STEP_SUMMARY: summaryPath, GITHUB_SHA: '1a2b3c4d5e6f',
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
      calls.push({ command, cmd, argv, env: options.env, capture: options.capture })
      const queue = codes[cmd]
      const code = Array.isArray(queue) ? (queue.length ? queue.shift() : 0) : (queue ?? 0)
      return cmd in cliOut ? { code, stdout: cliOut[cmd] } : code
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
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
  return { code, calls, fetched, lines, outputs, file: read(outputPath), summary: read(summaryPath) }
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

/** What the CLI prints under --json, as SDK 0.7.0 does. */
const answer = (fields) => JSON.stringify({ ok: true, messages: [], durationMs: 1234, ...fields })

describe('what the step shows', () => {
  const newSdk = { 'sdk-version': '0.7.0' }

  it('asks a CLI that knows --json for its answer, and folds its lines into a group', async () => {
    const r = await step({ inputs: newSdk, cliOut: { 'publish --draft': answer({ messages: ['✓ Draft saved: board 1.0.0', '  Only your account can use it.'], status: 'draft' }) } })
    assert.equal(r.code, 0)
    assert.equal(r.calls[0].argv.at(-1), '--json')
    assert.equal(r.calls[0].capture, true)
    const group = r.lines.indexOf('::group::hypersona publish --draft')
    assert.ok(group >= 0)
    assert.deepEqual(r.lines.slice(group + 1, group + 4), ['✓ Draft saved: board 1.0.0', '  Only your account can use it.', '::endgroup::'])
    assert.equal(r.lines.at(-1), '✓ Draft saved: board 1.0.0 (draft)')
  })

  it('runs an older CLI as before, without --json, and still writes the summary', async () => {
    const r = await step({ inputs: { 'sdk-version': '0.2.0' } })
    assert.equal(r.code, 0)
    assert.ok(!r.calls[0].argv.includes('--json'))
    assert.equal(r.calls[0].capture, false)
    assert.ok(!r.lines.some((l) => l.startsWith('::group::')))
    assert.match(r.summary, /^### ✓ Draft saved: board 1\.0\.0$/m)
    assert.match(r.summary, /\| Status \| absent → draft \|/)
    assert.match(r.summary, /\| Trigger \| push of main at 1a2b3c4 \|/)
    assert.match(r.summary, /git tag v1\.0\.0 && git push origin v1\.0\.0/)
  })

  it('puts each finding on the line of the package file that names it', async () => {
    const failed = answer({
      ok: false, messages: ['✗ board 1.0.0 has 1 error and 1 hint'],
      errors: [{ code: 'no_path', message: 'The property name of the shape Card has no hsd:path.', shape: 'Card', property: 'name' }],
      hints: [{ code: 'no_description', message: 'Card has no description.', shape: 'Card', property: null }],
      error: { code: 'failed', message: '' },
    })
    const r = await step({ inputs: newSdk, event: 'pull_request', ref: 'refs/pull/1/merge', cliCodes: { check: 1 }, cliOut: { check: failed } })
    assert.equal(r.code, 1)
    assert.ok(r.lines.includes('::error file=shape/board.ttl,line=14,title=ShapeHub no_path::The property name of the shape Card has no hsd:path.'))
    assert.ok(r.lines.includes('::warning file=shape/board.ttl,line=8,title=ShapeHub no_description::Card has no description.'))
    assert.equal(r.lines.at(-1), '✗ Check failed: board 1.0.0')
    assert.match(r.summary, /^### ✗ Check failed: board 1\.0\.0$/m)
    assert.match(r.summary, /\| ✗ \| no_path \| The property name of the shape Card has no hsd:path\. \| Card\.name \|/)
    assert.match(r.summary, /\| ! \| no_description \|/)
    assert.match(r.summary, /<details><summary>Command output<\/summary>/)
    assert.match(r.summary, /\| Trigger \| pull request #1 at 1a2b3c4 \|/)
  })

  it('lists the changes since the previous version', async () => {
    const changes = [{ shape: 'Card', property: 'title', change: 'added', was: null, now: 'xsd:string' }]
    const r = await step({ inputs: newSdk, cliOut: { 'publish --draft': answer({ previous: '0.9.0', changes }) } })
    assert.match(r.summary, /#### Changes since 0\.9\.0/)
    assert.match(r.summary, /\| added \| Card \| title \| - \| xsd:string \|/)
  })

  it('never lets a line from the CLI become a workflow command', async () => {
    const r = await step({ inputs: newSdk, cliOut: { 'publish --draft': answer({ messages: ['::add-mask::x', `bad\u001b[31mred`] }) } })
    assert.ok(r.lines.includes(' ::add-mask::x'))
    assert.ok(r.lines.includes('bad[31mred'))
  })

  it('says why nothing was sent', async () => {
    const r = await step({ inputs: { 'publish-key': '' } })
    assert.match(r.summary, /### ✓ Nothing sent: board 1\.0\.0/)
    assert.match(r.summary, /No publish key/)
  })

  it('says a released version was left alone', async () => {
    const r = await step({ status: 'published' })
    assert.match(r.summary, /### ✓ Already released: board 1\.0\.0/)
    assert.match(r.summary, /\| Status \| published \|/)
  })

  it('writes a summary when the step stops on a wrong input', async () => {
    const r = await step({ inputs: { 'wait-seconds': 'soon' } })
    assert.equal(r.code, 1)
    assert.match(r.summary, /### ✗ The step stopped/)
    assert.match(r.summary, /wait-seconds is a whole number/)
  })
})

describe('report helpers', () => {
  it('compares versions', () => {
    assert.ok(atLeast('0.3.0', '0.3.0'))
    assert.ok(atLeast('0.10.0', '0.3.0'))
    assert.ok(atLeast('1.0.0-rc.1', '0.3.0'))
    assert.ok(!atLeast('0.2.9', '0.3.0'))
  })

  it('finds the installed SDK above the working directory', () => {
    const files = { '/repo/node_modules/@hypersona-org/sdk/package.json': '{"version":"0.6.0"}' }
    const read = (file) => {
      if (file in files) return files[file]
      throw new Error('missing')
    }
    assert.equal(sdkVersionOf('', '/repo/app', read), '0.6.0')
    assert.equal(sdkVersionOf('0.7.0', '/repo/app', read), '0.7.0')
    assert.equal(sdkVersionOf('', '/elsewhere', read), undefined)
  })

  it('reads the answer after lines npx printed first, and nothing from plain lines', () => {
    assert.deepEqual(parseAnswer('npm notice\n{"ok":true}'), { ok: true })
    assert.equal(parseAnswer('✓ Checked'), undefined)
    assert.equal(parseAnswer(''), undefined)
  })

  it('cleans text and table cells', () => {
    assert.equal(clean('a\u0007b\nc'), 'ab c')
    assert.equal(clean('a\tb\nc', true), 'a\tb\nc')
    assert.equal(cell('a | <b>'), String.raw`a \| &lt;b&gt;`)
    assert.equal(cell(null), '-')
    assert.equal(cell('![x](https://example.org/a.png)'), String.raw`\!\[x\](https://example.org/a.png)`)
    assert.equal(logLine('::error::x'), ' ::error::x')
  })

  it('places a finding about the whole package on the only file, without a line', () => {
    assert.deepEqual(locate({ code: 'invalid_slug', message: 'x' }, [{ path: 'shape/a.ttl', text: '' }]), { file: 'shape/a.ttl' })
    assert.deepEqual(locate({ code: 'invalid_slug', message: 'x' }, []), {})
  })

  it('escapes what GitHub reads in an annotation', () => {
    const [line] = annotations({ errors: [{ code: 'a,b', message: '100% wrong\nreally' }] }, [])
    assert.equal(line, '::error title=ShapeHub a%2Cb::100%25 wrong%0Areally')
  })

  it('shows the status alone for a status run', () => {
    const text = summary({ mode: 'status', label: 'board 1.0.0', base: BASE, before: 'draft', after: 'draft', ok: true, title: 'Status: board 1.0.0', next: '' }, {})
    assert.match(text, /\| Status \| draft \|/)
    assert.ok(!text.includes('**Next:**'))
  })
})

describe('withoutTrailingSlashes', () => {
  it('drops only the slashes at the end', () => {
    const cases = [['', ''], ['/', ''], ['///', ''], ['https://a', 'https://a'], ['https://a/', 'https://a'], ['https://a/b//', 'https://a/b'], ['/a', '/a'], ['a/ ', 'a/ ']]
    for (const [text, expected] of cases) assert.equal(withoutTrailingSlashes(text), expected)
  })
})
