/**
 * CLI smoke test for the engine.
 *
 * Usage:
 *   node scripts/smoke.mjs image <path> "<question>" [--model <m>] [--transport <t>]
 *   node scripts/smoke.mjs document <path> "<question>" [--model <m>] [--transport <t>]
 *
 * The transport defaults to `CODEX_ANALYSIS_TRANSPORT` or `cli`.
 */

import { KIND_DOCUMENT, KIND_IMAGE, runAnalysis } from '../src/engine.mjs'

const argv = process.argv.slice(2)
const kindArg = argv[0]
const filePath = argv[1]
if (kindArg !== 'image' && kindArg !== 'document') {
  console.error('usage: node scripts/smoke.mjs image|document <path> "<question>" [--model <m>] [--transport <t>]')
  process.exit(2)
}

const modelIndex = argv.indexOf('--model')
const models = modelIndex === -1 ? [] : [argv[modelIndex + 1]]
const transportIndex = argv.indexOf('--transport')
const transport = transportIndex === -1 ? undefined : argv[transportIndex + 1]
const end = Math.min(
  modelIndex === -1 ? argv.length : modelIndex,
  transportIndex === -1 ? argv.length : transportIndex,
)
const question = argv.slice(2, end).join(' ') || 'Describe this file.'

const kind = kindArg === 'image' ? KIND_IMAGE : KIND_DOCUMENT
const started = Date.now()
try {
  const result = await runAnalysis({ kind, path: filePath, question, models, transport })
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`--- answer (model: ${result.model}, ${seconds}s) ---`)
  console.log(result.answer)
  if (result.usage !== undefined) console.log(`\nusage: ${JSON.stringify(result.usage)}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
