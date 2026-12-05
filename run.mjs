// Checks, drafts and releases a Hypersona shape package with the SDK's own CLI. No dependencies: it runs on the
// runner's Node, and the CLI does the work that talks to ShapeHub with the publish key.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export const MODES = ['auto', 'check', 'draft', 'release', 'status']
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SAFE_ARG = /^[0-9A-Za-z@._/\\-]+$/

/** An input as GitHub passes it to a JavaScript action, trimmed, or the fallback when it is empty. */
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
  return `${base.replace(/\/+$/, '')}/shapes/${encodeURIComponent(developer)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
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
  const hub = HUBS.get(base.replace(/\/+$/, ''))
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
  const result = spawnSync(command, args, { ...options, stdio: 'inherit', shell: windows })
  if (result.error) throw result.error
  return result.status ?? 1
}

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
  try {
    const base = input(env, 'base').replace(/\/+$/, '')
    const key = input(env, 'publish-key')
    if (key) log(`::add-mask::${key}`)
    if (!safeBase(base)) throw new Error('base is an https address with no user, query or fragment, such as https://app.hypersona.org.')
    const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : undefined
    const mode = resolveMode(input(env, 'mode', 'auto'), env, event)
    const cwd = resolve(env.GITHUB_WORKSPACE ?? process.cwd(), input(env, 'working-directory', '.'))
    const manifestFile = input(env, 'manifest', 'hypersona.json')
    if (!SAFE_ARG.test(manifestFile)) throw new Error('manifest is a path of letters, digits, dots, dashes, underscores and slashes.')
    const manifest = JSON.parse(readFileSync(resolve(cwd, manifestFile), 'utf8'))
    const sdkVersion = input(env, 'sdk-version')
    const verify = input(env, 'verify-bindings', 'false') === 'true'
    const waitSeconds = Number(input(env, 'wait-seconds', '60'))
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 600) throw new Error('wait-seconds is a whole number from 0 to 600.')

    const cliEnv = { ...env, HYPERSONA_BASE_URL: base, HYPERSONA_PUBLISH_TOKEN: key }
    const cli = (...args) => {
      const [command, argv] = cliCommand(sdkVersion, ['shapes', ...args, '--manifest', manifestFile])
      return run(command, argv, { cwd, env: cliEnv })
    }

    if (mode === 'skip') {
      log('::notice::auto sends nothing on pull_request_target, which runs with your secrets. Set mode to check to check there.')
      output('mode', 'skipped')
      return 0
    }

    if (!key && mode !== 'status') {
      log(`::notice::No publish key, so nothing was sent to ${base}. A pull request from a fork gets no secrets.`)
      output('mode', 'skipped')
      return 0
    }

    const address = versionAddress(base, manifest)
    const before = address ? await probe(address, fetchImpl) : 'absent'
    const shown = publishedAddress(base, manifest)
    if (shown) output('address', shown)
    const label = `${manifest.publish.name} ${manifest.publish.version}`

    if (mode === 'status') {
      log(`${label} on ${base}: ${before}`)
      output('mode', 'status')
      output('status', before)
      return 0
    }

    let after = before
    if (before === 'published') {
      log(`${label} is already published at ${shown}. A version never changes, so there is nothing to ${mode}.`)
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
        return code
      }
      if (mode === 'draft') after = 'draft'
      if (mode === 'release') after = 'published'
    }
    output('mode', mode)
    output('status', after)

    if (verify && mode !== 'check' && after === 'published') {
      // Each instance of the service learns a new version on its own, so a version released a moment ago can still
      // answer 404 for a short while.
      const deadline = Date.now() + waitSeconds * 1000
      for (;;) {
        if (cli('pull', '--check') === 0) break
        if (Date.now() >= deadline) {
          log(`::error::The bindings do not match what ${base} serves for ${label}. Run hypersona pull and commit the result.`)
          return 1
        }
        await wait(10_000)
      }
    }
    return 0
  }
  catch (error) {
    log(`::error::${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  finally {
    deps.onOutputs?.(outputs)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
