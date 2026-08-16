/**
 * CLI smoke test for the engine.
 *
 * Usage:
 *   node scripts/smoke.mjs image <path> "<question>" [--model <m>] [--transport <t>]
 *   node scripts/smoke.mjs document <path> "<question>" [--model <m>] [--transport <t>]
 *   node scripts/smoke.mjs generate "<prompt>" [-o <out.png>] [--model <m>] [--transport <t>]
 *
 * Transports default to `CODEX_ANALYSIS_TRANSPORT` (analyze) or `hermes`
 * (generate, unless `CODEX_ANALYSIS_GENERATION_TRANSPORT` is set).
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { KIND_DOCUMENT, KIND_IMAGE, generateImage, runAnalysis } from '../src/engine.mjs'

const argv = process.argv.slice(2)
const kindArg = argv[0]

const flagValue = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}
const model = flagValue('--model')
const transport = flagValue('--transport')

if (kindArg === 'generate') {
  const flagStarts = ['--model', '--transport', '-o']
    .map((name) => argv.indexOf(name))
    .filter((index) => index !== -1)
  const promptEnd = flagStarts.length === 0 ? argv.length : Math.min(...flagStarts)
  const prompt = argv.slice(1, promptEnd).join(' ').trim()
  if (prompt === '') {
    console.error('usage: node scripts/smoke.mjs generate "<prompt>" [-o <out.png>] [--model <m>] [--transport <t>]')
    process.exit(2)
  }
  const started = Date.now()
  try {
    const result = await generateImage({ prompt, outputPath: flagValue('-o') ?? join(homedir(), '.dsh', '.codex_media', 'default', `generated-${Date.now()}.png`), model, transport })
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    console.log(`--- generated (model: ${result.model}, ${seconds}s) ---`)
    console.log(result.path)
    if (result.answer !== undefined) console.log(result.answer)
    if (result.bytes !== undefined) console.log(`${result.bytes} bytes`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
  process.exit(process.exitCode ?? 0)
}

const filePath = argv[1]
if (kindArg !== 'image' && kindArg !== 'document') {
  console.error('usage: node scripts/smoke.mjs image|document|generate ...')
  process.exit(2)
}

const flagStarts = ['--model', '--transport']
  .map((name) => argv.indexOf(name))
  .filter((index) => index !== -1)
const end = flagStarts.length === 0 ? argv.length : Math.min(...flagStarts)
const question = argv.slice(2, end).join(' ') || 'Describe this file.'

const kind = kindArg === 'image' ? KIND_IMAGE : KIND_DOCUMENT
const started = Date.now()
try {
  const result = await runAnalysis({ kind, path: filePath, question, models: model ? [model] : [], transport })
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`--- answer (model: ${result.model}, ${seconds}s) ---`)
  console.log(result.answer)
  if (result.usage !== undefined) console.log(`\nusage: ${JSON.stringify(result.usage)}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
