// Checks, drafts and releases a Hypersona shape package with the SDK's own CLI. No dependencies: it runs on the
// runner's Node, and the CLI does the work that talks to ShapeHub with the publish key.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { JSON_SINCE, TITLES, annotations, atLeast, logLine, packageFiles, parseAnswer, sdkVersionOf, summary } from './report.mjs'

export const MODES = ['auto', 'check', 'draft', 'release', 'status']
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SAFE_ARG = /^[0-9A-Za-z@._/\\-]+$/

/** An input as GitHub passes it to a JavaScript action, trimmed, or the fallback when it is empty. */
/** `text` without the slashes at its end, read without a backtracking regular expression. */
export function withoutTrailingSlashes(text) {
  let end = text.length
  while (end > 0 && text[end - 1] === '/') end--
  return text.slice(0, end)
}

export function input(env, name, fallback = '') {
  const value = env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`]
  return value === undefined || value.trim() === '' ? fallback : value.trim()
}

/** The publish key travels in a header, so the service is https, or http on this computer for tests. */
export function safeBase(base) {
  let url
  try {
    url = new URL(base)
  }
  catch {
    return false
  }
  if (url.username || url.password || url.search || url.hash) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

/** What auto does for the event that started the run. */
export function resolveMode(mode, env, event) {
  if (!MODES.includes(mode)) throw new Error(`mode is one of ${MODES.join(', ')}, not "${mode}".`)
  if (mode !== 'auto') return mode
  const name = env.GITHUB_EVENT_NAME ?? ''
  const ref = env.GITHUB_REF ?? ''
  // pull_request_target runs with secrets, and a workflow that checks out the pull request's head would hand the key
  // to the CLI that head installs. auto sends nothing then; name a mode to choose otherwise.
  if (name === 'pull_request_target') return 'skip'
  if (['pull_request', 'merge_group'].includes(name)) return 'check'
  if (ref.startsWith('refs/tags/v')) return 'release'
  const branch = event?.repository?.default_branch
  if (branch && ref === `refs/heads/${branch}`) return 'draft'
  return 'check'
}

/** The address of the manifest's version, or undefined when the manifest names no developer. */
export function versionAddress(base, manifest) {
  const { developer } = manifest
  const { name, version } = manifest.publish ?? {}
  if (typeof name !== 'string' || typeof version !== 'string') {
    throw new Error('The manifest describes no package under "publish", with a name and a version.')
  }
  if (typeof developer !== 'string') return undefined
  return `${withoutTrailingSlashes(base)}/shapes/${encodeURIComponent(developer)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
}

/** ShapeHub's own address for the hosted services (THU-860). Any other Hypersona serves ShapeHub at {base}/shapes. */
const HUBS = new Map([
  ['https://app.hypersona.org', 'https://shapehub.org'],
  ['https://app.staging.hypersona.org', 'https://staging.shapehub.org'],
])

/**
 * The address the version is known by: at ShapeHub's own address when the manifest names the package there
 * ("address": "shapehub" under "publish") and the service has one, else the address under the service. Its status is
 * read under the service either way, which serves both.
 */
export function publishedAddress(base, manifest) {
  const under = versionAddress(base, manifest)
  const hub = HUBS.get(withoutTrailingSlashes(base))
  if (!under || !hub || manifest.publish?.address !== 'shapehub') return under
  const { name, version } = manifest.publish
  return `${hub}/${encodeURIComponent(manifest.developer)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
}

/** Draft, published or absent. A version's record is read by its address without a credential. */
export async function probe(address, fetchImpl = fetch) {
  const response = await fetchImpl(address, { headers: { Accept: 'application/json' }, redirect: 'error' })
  if (response.status === 404) return 'absent'
  if (response.status !== 200) throw new Error(`${address} answered ${response.status}.`)
  const body = /** @type {{ status?: string }} */ (await response.json())
  return body.status === 'published' ? 'published' : 'draft'
}

/** The command line that runs the SDK's CLI: the project's own, or the exact version asked for. */
export function cliCommand(sdkVersion, args) {
  if (sdkVersion === '') return ['npx', ['--no-install', 'hypersona', ...args]]
  if (!EXACT_VERSION.test(sdkVersion)) throw new Error(`sdk-version is an exact version such as 0.2.0, not "${sdkVersion}".`)
  return ['npx', ['--yes', '--package', `@hypersona-org/sdk@${sdkVersion}`, 'hypersona', ...args]]
}

function defaultRun(command, args, options) {
  // On Windows npx is npx.cmd, which Node starts only through the shell. Every argument is a fixed word, an exact
  // version or a manifest path that SAFE_ARG allows, so the shell sees nothing it would read as syntax.
  const windows = process.platform === 'win32'
  if (windows && !args.every((arg) => SAFE_ARG.test(arg))) throw new Error('An argument for the CLI holds a character the Windows shell would read.')
  // With --json the CLI's answer is read from stdout; what it writes to stderr, and npx's own lines, still show.
  const { capture, ...rest } = options
  const stdio = capture ? ['inherit', 'pipe', 'inherit'] : 'inherit'
  const result = spawnSync(command, args, { ...rest, stdio, shell: windows, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  return { code: result.status ?? 1, stdout: result.stdout ?? '' }
}

/** What a run answers: an exit code, or the code and what the CLI wrote to stdout. */
const ran = (value) => (typeof value === 'number' ? { code: value, stdout: '' } : { code: value.code, stdout: value.stdout ?? '' })

/** A summary is at most 1 MiB, so keep the end of a long output. */
const MAX_MESSAGES = 400

/**
 * Runs the step and answers its exit code. Everything it touches comes in through `deps`, so tests run it without a
 * runner, a network or the SDK.
 */
export async function main(deps = {}) {
  const env = deps.env ?? process.env
  const log = deps.log ?? ((line) => console.log(line))
  const run = deps.run ?? defaultRun
  const wait = deps.sleep ?? sleep
  const fetchImpl = deps.fetch ?? fetch
  const outputs = {}
  const output = (key, value) => {
    outputs[key] = value
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  }
  // What the job summary shows; filled in as the step learns it.
  /** @type {Record<string, any> & { answers: object[], messages: string[] }} */
  const shown = { answers: [], messages: [] }
  const finish = (fields, code) => {
    Object.assign(shown, fields)
    writeSummary(env, shown, log)
    return code
  }
  try {
    const base = withoutTrailingSlashes(input(env, 'base'))
    const key = input(env, 'publish-key')
    if (key) log(`::add-mask::${key}`)
    if (!safeBase(base)) throw new Error('base is an https address with no user, query or fragment, such as https://app.hypersona.org.')
    shown.base = base
    const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : undefined
    const mode = resolveMode(input(env, 'mode', 'auto'), env, event)
    const workspace = env.GITHUB_WORKSPACE ?? process.cwd()
    const cwd = resolve(workspace, input(env, 'working-directory', '.'))
    const manifestFile = input(env, 'manifest', 'hypersona.json')
    if (!SAFE_ARG.test(manifestFile)) throw new Error('manifest is a path of letters, digits, dots, dashes, underscores and slashes.')
    const manifest = JSON.parse(readFileSync(resolve(cwd, manifestFile), 'utf8'))
    const sdkVersion = input(env, 'sdk-version')
    const verify = input(env, 'verify-bindings', 'false') === 'true'
    const waitSeconds = Number(input(env, 'wait-seconds', '60'))
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 600) throw new Error('wait-seconds is a whole number from 0 to 600.')
    const installed = sdkVersionOf(sdkVersion, cwd)
    const asJson = installed !== undefined && EXACT_VERSION.test(installed) && atLeast(installed, JSON_SINCE)
    const files = asJson ? packageFiles(manifest, cwd, workspace) : []

    const cliEnv = { ...env, HYPERSONA_BASE_URL: base, HYPERSONA_PUBLISH_TOKEN: key }
    const cli = (...args) => {
      const [command, argv] = cliCommand(sdkVersion, ['shapes', ...args, '--manifest', manifestFile, ...(asJson ? ['--json'] : [])])
      const { code, stdout } = ran(run(command, argv, { cwd, env: cliEnv, capture: asJson }))
      if (asJson) show(`hypersona ${args.join(' ')}`, stdout, code)
      return code
    }
    const show = (title, stdout, code) => {
      const answer = parseAnswer(stdout)
      const lines = answer ? [...list(answer.messages), ...list(answer.warnings)] : stdout.split(/\r?\n/).filter(Boolean)
      if (answer && code !== 0 && answer.error?.message) lines.push(...String(answer.error.message).split('\n'))
      log(`::group::${title}`)
      for (const line of lines) log(logLine(line))
      log('::endgroup::')
      for (const line of annotations(answer, files)) log(line)
      if (answer) shown.answers.push(answer)
      shown.messages.push(`$ ${title}`, ...lines)
      if (shown.messages.length > MAX_MESSAGES) shown.messages.splice(0, shown.messages.length - MAX_MESSAGES)
    }

    const label = `${manifest.publish?.name} ${manifest.publish?.version}`
    Object.assign(shown, { mode, label, version: manifest.publish?.version })

    if (mode === 'skip') {
      log('::notice::auto sends nothing on pull_request_target, which runs with your secrets. Set mode to check to check there.')
      output('mode', 'skipped')
      return finish({ ok: true, title: `Nothing sent: ${label}`, next: 'Set `mode: check` to check on `pull_request_target`.' }, 0)
    }

    if (!key && mode !== 'status') {
      log(`::notice::No publish key, so nothing was sent to ${base}. A pull request from a fork gets no secrets.`)
      output('mode', 'skipped')
      return finish({ ok: true, title: `Nothing sent: ${label}`, next: 'No publish key. A pull request from a fork gets no secrets; otherwise set `publish-key`.' }, 0)
    }

    const address = versionAddress(base, manifest)
    const before = address ? await probe(address, fetchImpl) : 'absent'
    const where = publishedAddress(base, manifest)
    if (where) output('address', where)
    Object.assign(shown, { address: where, before, after: before })

    if (mode === 'status') {
      log(`${label} on ${base}: ${before}`)
      output('mode', 'status')
      output('status', before)
      return finish({ ok: true, title: `Status: ${label}`, next: '' }, 0)
    }

    let after = before
    if (before === 'published') {
      log(`${label} is already published at ${where}. A version never changes, so there is nothing to ${mode}.`)
      shown.title = `Already released: ${label}`
      shown.next = 'Nothing was sent. Bump `publish.version` in hypersona.json for the next version.'
    }
    else {
      log(`${mode} ${label} on ${base} (now ${before})`)
      let code
      if (mode === 'check') code = cli('check')
      else {
        // A release saves the tagged commit as the draft first, so what is released is what the tag holds.
        code = cli('publish', '--draft')
        if (code === 0 && mode === 'release') code = cli('release')
      }
      if (code !== 0) {
        output('mode', mode)
        output('status', before)
        headline(log, false, `${TITLES[mode]?.fail ?? mode}: ${label}`)
        return finish({ ok: false }, code)
      }
      if (mode === 'draft') after = 'draft'
      if (mode === 'release') after = 'published'
    }
    output('mode', mode)
    output('status', after)
    shown.after = after

    if (verify && mode !== 'check' && after === 'published') {
      // Each instance of the service learns a new version on its own, so a version released a moment ago can still
      // answer 404 for a short while.
      const deadline = Date.now() + waitSeconds * 1000
      for (;;) {
        if (cli('pull', '--check') === 0) break
        if (Date.now() >= deadline) {
          const message = `The bindings do not match what ${base} serves for ${label}. Run hypersona pull and commit the result.`
          log(`::error::${message}`)
          return finish({ ok: false, title: `Bindings out of date: ${label}`, next: 'Run `npx hypersona pull` and commit the result.' }, 1)
        }
        await wait(10_000)
      }
    }
    headline(log, true, shown.title ?? `${TITLES[mode]?.ok ?? mode}: ${label} (${after})`)
    return finish({ ok: true }, 0)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`::error::${message}`)
    return finish({ ok: false, title: 'The step stopped', next: message.replace(/\.$/, '') + '.', label: shown.label ?? '' }, 1)
  }
  finally {
    deps.onOutputs?.(outputs)
  }
}

const list = (value) => (Array.isArray(value) ? value : [])

/** The step's result as the last line of its log, where a reader looks first. */
function headline(log, ok, text) {
  log(`${ok ? '✓' : '✗'} ${text}`)
}

/** Appends the job summary. A summary that cannot be written never fails the step. */
function writeSummary(env, shown, log) {
  if (!env.GITHUB_STEP_SUMMARY || !shown.base) return
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary(shown, env)}\n`)
  }
  catch (error) {
    log(`::warning::The job summary was not written: ${error instanceof Error ? error.message : String(error)}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
