// What the step shows on GitHub: the CLI's lines in a folded group, a one-line result, annotations on the package
// files, and a job summary. The SDK's CLI answers with one JSON object under --json (SDK 0.3.0 and later); newer
// versions add errors, hints and changes to it. With an older CLI the step still writes the summary from what it knows.
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

/** The first SDK version whose CLI takes --json. */
export const JSON_SINCE = '0.3.0'

/** a >= b for versions such as 0.6.0 or 1.0.0-rc.1; a pre-release counts as its release. */
export function atLeast(a, b) {
  const parts = (v) => v.split('-')[0].split('.').map(Number)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  }
  return true
}

/** The SDK version the step runs: the one asked for, or the one installed at or above cwd, or undefined. */
export function sdkVersionOf(sdkVersion, cwd, read = (file) => readFileSync(file, 'utf8')) {
  if (sdkVersion) return sdkVersion
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      const version = JSON.parse(read(join(dir, 'node_modules', '@hypersona-org', 'sdk', 'package.json'))).version
      return typeof version === 'string' ? version : undefined
    }
    catch {
      // Not installed here; look one folder up.
    }
    if (dirname(dir) === dir) return undefined
  }
}

/** The CLI's JSON answer, or undefined when stdout holds none (an older CLI, or npx printing first). */
export function parseAnswer(stdout) {
  const text = (stdout ?? '').trim()
  const start = text.startsWith('{') ? 0 : text.indexOf('\n{') + 1
  if (start === 0 && !text.startsWith('{')) return undefined
  try {
    const value = JSON.parse(text.slice(start))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  }
  catch {
    return undefined
  }
}

/**
 * Text as the service wrote it, without control characters: a service that is not Hypersona could otherwise send
 * terminal escapes or a line that GitHub reads as a workflow command. Tabs and line ends stay where `lines` is true.
 */
export function clean(text, lines = false) {
  let out = ''
  for (const ch of String(text ?? '')) {
    const c = ch.codePointAt(0) ?? 0
    const control = c < 32 || (c >= 127 && c < 160)
    if (!control || (lines && (c === 9 || c === 10))) out += ch
    else if (c === 10 || c === 9) out += ' '
  }
  return out
}

/** A line of the CLI's output in the log: never a workflow command, which starts with "::". */
export function logLine(text) {
  const line = clean(text)
  return line.startsWith('::') ? ` ${line}` : line
}

const escapeData = (text) => clean(text, true).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const escapeProperty = (text) => escapeData(text).replace(/:/g, '%3A').replace(/,/g, '%2C')

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

/** The first line, counted from 1, at or after `from` that names `term` as a whole word, or 0. */
function lineOf(lines, term, from = 0) {
  if (!term) return 0
  const word = new RegExp(String.raw`(^|[^\w])${escapeRegExp(term)}($|[^\w])`)
  for (let i = from; i < lines.length; i++) {
    if (word.test(lines[i])) return i + 1
  }
  return 0
}

/** The first line at or after `from` that holds `term` in double quotes, or 0. */
function quoted(lines, term, from) {
  if (!term) return 0
  const index = lines.findIndex((line, i) => i >= from && line.includes(`"${term}"`))
  return index + 1
}

/**
 * Where a finding is in the package files: the line that first names its shape, then the first line after it that
 * names its property. A finding about the whole package goes on the only file, without a line, or nowhere.
 */
export function locate(finding, files) {
  for (const { path, text } of files) {
    const lines = text.split(/\r?\n/)
    const shape = lineOf(lines, finding.shape)
    if (!shape) continue
    // A property is declared with its name as a literal ("name"); a word match alone would hit hsd:name.
    const property = quoted(lines, finding.property, shape - 1) || lineOf(lines, finding.property, shape - 1)
    return { file: path, line: property || shape }
  }
  return files.length === 1 ? { file: files[0].path } : {}
}

/** The package files the manifest lists, read from cwd, with paths from the workspace root as GitHub wants them. */
export function packageFiles(manifest, cwd, workspace, read = (file) => readFileSync(file, 'utf8')) {
  const listed = Array.isArray(manifest.publish?.files) ? manifest.publish.files : []
  const files = []
  for (const name of listed) {
    if (typeof name !== 'string') continue
    const full = resolve(cwd, name)
    try {
      files.push({ path: relative(workspace, full).split(sep).join('/'), text: read(full) })
    }
    catch {
      // A missing file is the CLI's to report.
    }
  }
  return files
}

/** One ::error or ::warning line per finding, placed on the package file where it can be. */
export function annotations(answer, files) {
  const lines = []
  const add = (kind, finding) => {
    if (!finding || typeof finding.message !== 'string') return
    const { file, line } = locate(finding, files)
    const title = escapeProperty('ShapeHub ' + (finding.code ?? kind))
    const where = [file && `file=${escapeProperty(file)}`, line && `line=${line}`, `title=${title}`]
    lines.push(`::${kind} ${where.filter(Boolean).join(',')}::${escapeData(finding.message)}`)
  }
  for (const finding of list(answer?.errors)) add('error', finding)
  for (const finding of list(answer?.hints)) add('warning', finding)
  return lines
}

const list = (value) => (Array.isArray(value) ? value : [])

/** A Markdown table cell: one line, no pipe that would end it, nothing that turns into HTML. */
export function cell(text) {
  const value = clean(text ?? '').trim()
  return value === '' ? '-' : value.replace(/\\/g, '\\\\').replace(/\|/g, String.raw`\|`).replace(/</g, '&lt;').replace(/>/g, '&gt;')
    // A link or an image quoted from a package file stays text.
    .replace(/[[\]!]/g, (ch) => '\\' + ch)
}

const code = (text) => `\`${clean(text).replace(/`/g, "'")}\``

export const TITLES = {
  check: { ok: 'Checked', fail: 'Check failed' },
  draft: { ok: 'Draft saved', fail: 'Draft not saved' },
  release: { ok: 'Released', fail: 'Release failed' },
}

const NEXT = {
  check: 'Merging to the default branch saves this as a draft that only your account can use.',
  draft: (version) => {
    const tag = 'v' + version
    const command = code('git tag ' + tag + ' && git push origin ' + tag)
    return `Try the draft in your own apps, then release it with a tag: ${command}.`
  },
  release: 'The version is out and never changes. Bump `publish.version` in hypersona.json for the next one.',
}

function nextStep(mode, version, ok) {
  if (!ok) return 'Fix what is listed above and push again. `npx hypersona check` shows the same on your computer.'
  const next = NEXT[mode]
  return typeof next === 'function' ? next(version) : next
}

/** The trigger, as "push of main at 1a2b3c4" or "pull request #7 at 1a2b3c4". */
function trigger(env) {
  const raw = env.GITHUB_REF ?? ''
  const pull = /^refs\/pull\/(\d+)\//.exec(raw)
  const ref = raw.replace(/^refs\/(heads|tags)\//, '')
  const what = pull ? `pull request #${pull[1]}` : [env.GITHUB_EVENT_NAME, ref && `of ${ref}`].filter(Boolean).join(' ')
  const sha = (env.GITHUB_SHA ?? '').slice(0, 7)
  return [what, sha && `at ${sha}`].filter(Boolean).join(' ')
}

/**
 * The job summary for one run, in GitHub Markdown. `run` holds mode, label (name and version), version, base,
 * address, before and after (statuses), ok, the CLI's JSON answers in order, and the messages they printed.
 */
export function summary(run, env) {
  const { mode, label, version, ok, answers = [], messages = [] } = run
  const title = run.title ?? `${TITLES[mode]?.[ok ? 'ok' : 'fail'] ?? mode}: ${label}`
  const errors = answers.flatMap((answer) => list(answer.errors))
  const hints = answers.flatMap((answer) => list(answer.hints))
  const out = [`### ${ok ? '✓' : '✗'} ${cell(title)}`, '', ...facts(run, env), '', ...findings(errors, hints), ...changeTable(answers)]
  const failure = answers.map((answer) => answer.error?.message).find(Boolean)
  if (!ok && failure && !errors.length) out.push(`> ${cell(failure)}`, '')
  if (run.next !== '') out.push(`**Next:** ${run.next ?? nextStep(mode, version, ok)}`, '')
  if (messages.length) {
    out.push('<details><summary>Command output</summary>', '', '```text', ...messages.map((line) => clean(line).replace(/```/g, "'''")), '```', '', '</details>', '')
  }
  return out.join('\n')
}

/** Status, address, service, trigger and time, as a two-column table. */
function facts({ base, address, before, after, answers = [] }, env) {
  const status = before === after ? cell(after) : `${cell(before)} → ${cell(after)}`
  const rows = ['| | |', '| --- | --- |', `| Status | ${status} |`]
  if (address) rows.push(`| Address | ${cell(address)} |`)
  rows.push(`| Service | ${cell(base)} |`)
  const how = trigger(env)
  if (how) rows.push(`| Trigger | ${cell(how)} |`)
  const time = answers.at(-1)?.durationMs
  if (typeof time === 'number') rows.push(`| Time | ${(time / 1000).toFixed(1)} s |`)
  return rows
}

function findings(errors, hints) {
  if (!errors.length && !hints.length) return []
  const rows = ['#### Findings', '', '| | Code | What | Where |', '| --- | --- | --- | --- |']
  for (const [mark, finding] of [...errors.map((f) => ['✗', f]), ...hints.map((f) => ['!', f])]) {
    const where = [finding.shape, finding.property].filter(Boolean).join('.')
    rows.push(`| ${mark} | ${cell(finding.code)} | ${cell(finding.message)} | ${cell(where)} |`)
  }
  return [...rows, '']
}

function changeTable(answers) {
  const changes = list(answers.find((answer) => list(answer.changes).length)?.changes)
  if (!changes.length) return []
  const from = answers.find((answer) => answer.previous)?.previous
  const heading = from ? `#### Changes since ${cell(from)}` : '#### Changes'
  const rows = [heading, '', '| Change | Shape | Property | Was | Now |', '| --- | --- | --- | --- | --- |']
  for (const change of changes) {
    rows.push(`| ${cell(change.change)} | ${cell(change.shape)} | ${cell(change.property)} | ${cell(change.was)} | ${cell(change.now)} |`)
  }
  return [...rows, '']
}
