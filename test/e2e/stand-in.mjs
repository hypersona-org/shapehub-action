// A stand-in for ShapeHub on localhost, for the end-to-end workflow: it answers the calls the SDK's CLI and the
// action make, keeps one version's status in memory, and writes every request to the log file it is given.
// Usage: node stand-in.mjs <port> <log file>
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [port, logFile] = [Number(process.argv[2] ?? 8787), process.argv[3] ?? 'stand-in.log']
const KEY = 'Bearer hsp_e2e'
const base = `http://localhost:${port}`
const address = `${base}/shapes/ada/board/1.0.0`
let status

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const keyed = req.headers.authorization === KEY
    appendFileSync(logFile, `${req.method} ${req.url} ${req.headers.authorization ? (keyed ? 'key' : 'wrong-key') : 'no-key'}\n`)
    const report = { ok: true, developer: 'ada', slug: 'board', version: '1.0.0', address, errors: [], hints: [], changes: [] }
    if (req.method === 'GET' && req.url === '/shapes/ada/board/1.0.0') {
      return status ? send(res, 200, { developer: 'ada', slug: 'board', version: '1.0.0', address, status }) : send(res, 404, { code: 'not_found' })
    }
    if (!keyed) return send(res, 401, { detail: 'No valid publish key.', code: 'unauthorized' })
    if (req.method === 'POST' && req.url === '/shapes/checks') {
      if (body.includes('BROKEN')) {
        return send(res, 200, { ...report, ok: false, errors: [{ code: 'syntax', message: 'The package is not Turtle.' }] })
      }
      return send(res, 200, body === '' ? { ok: true, developer: 'ada' } : report)
    }
    if (req.method === 'PUT' && req.url === '/shapes/ada/board/1.0.0') {
      if (status === 'published') return send(res, 409, { detail: 'This version is published.', code: 'version_exists' })
      status = 'draft'
      return send(res, 200, { ...report, draft: true })
    }
    if (req.method === 'PATCH' && req.url === '/shapes/ada/board/1.0.0') {
      if (status !== 'draft') return send(res, 404, { code: 'not_found' })
      status = 'published'
      return send(res, 200, { address, status, review: 'waiting' })
    }
    return send(res, 404, { code: 'not_found' })
  })
}).listen(port, () => console.log(`stand-in ShapeHub on ${base}`))
