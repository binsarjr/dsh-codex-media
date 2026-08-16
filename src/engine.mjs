/**
 * Core engine for dsh-codex-media.
 *
 * Runs one analysis task through a local OpenAI Codex CLI
 * (`codex exec --json`) or a direct HTTP API, and returns the assistant's
 * answer. Zero runtime dependencies: only Node built-ins.
 *
 * Transports:
 * - `cli`             spawn `codex exec --json` (default; uses the CLI's own auth)
 * - `api-compatible`  OpenAI-compatible `chat/completions` with a native
 *                     `file` content block (evonic-style) or `image_url`
 * - `api-responses`   official OpenAI Responses API (`input_file`/`input_image`)
 *
 * @module dsh-codex-media/engine
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import {
  API_TRANSPORTS,
  TRANSPORT_NAMES,
  apiOptions,
  callChatCompletions,
  callImagesGeneration,
  callResponses,
  dataUriFor,
  mimeFor,
} from './api-client.mjs'

export const KIND_IMAGE = 'image'
export const KIND_DOCUMENT = 'document'

/** File extensions accepted per analysis kind. */
export const ALLOWED_EXTENSIONS = {
  [KIND_IMAGE]: new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']),
  [KIND_DOCUMENT]: new Set([
    '.pdf', '.docx', '.xlsx', '.pptx', '.rtf',
    '.txt', '.md', '.csv', '.tsv', '.html', '.json',
  ]),
}

/** Size caps per kind (bytes). */
export const DEFAULT_MAX_BYTES = {
  [KIND_IMAGE]: 20 * 1024 * 1024,
  [KIND_DOCUMENT]: 50 * 1024 * 1024,
}

/** Default per-call wall-clock budget. */
export const DEFAULT_TIMEOUT_MS = 300_000

/**
 * Validate one analysis request.
 *
 * @param {object} request
 * @param {'image' | 'document'} request.kind - Analysis kind.
 * @param {string} request.path - Absolute or workspace-relative file path.
 * @param {string} [request.cwd] - Base for relative paths. Defaults to `process.cwd()`.
 * @returns {{ absPath: string } | { error: string }}
 */
export function validateInput({ kind, path, cwd = process.cwd() }) {
  if (kind !== KIND_IMAGE && kind !== KIND_DOCUMENT) {
    return { error: `unknown kind "${kind}" (use "${KIND_IMAGE}" or "${KIND_DOCUMENT}")` }
  }
  if (typeof path !== 'string' || path.trim() === '') return { error: 'path is required' }
  if (typeof cwd !== 'string' || cwd.trim() === '') return { error: 'cwd must be a non-empty string' }
  const ext = extname(path).toLowerCase()
  if (!ALLOWED_EXTENSIONS[kind].has(ext)) {
    const allowed = [...ALLOWED_EXTENSIONS[kind]].join(', ')
    return { error: `unsupported ${kind} file type "${ext || '(no extension)'}"; allowed: ${allowed}` }
  }
  return { absPath: isAbsolute(path) ? path : resolve(cwd, path) }
}

/** Stat the file and reject missing, non-regular, or oversized inputs. */
async function checkFile(absPath, capBytes) {
  let info
  try {
    info = await stat(absPath)
  } catch (error) {
    throw new Error(`cannot access "${absPath}": ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!info.isFile()) throw new Error(`"${absPath}" is not a regular file`)
  if (info.size > capBytes) {
    throw new Error(`"${absPath}" is ${info.size} bytes; limit for this kind is ${capBytes} bytes`)
  }
  return info
}

/** Read the whole file, re-checking the cap against real bytes. */
async function readCapped(absPath, capBytes) {
  await checkFile(absPath, capBytes)
  const bytes = await readFile(absPath)
  if (bytes.byteLength > capBytes) {
    throw new Error(`"${absPath}" grew past the ${capBytes} byte limit while reading`)
  }
  if (extname(absPath).toLowerCase() === '.pdf' && bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error(`"${absPath}" does not contain a valid PDF signature`)
  }
  return bytes
}

/**
 * Spawn one `codex exec --json` run and settle with its streams.
 *
 * Kills the process tree context on timeout or external abort and reports
 * which one fired.
 */
function spawnOnce({ codexBin, argv, cwd, timeoutMs, signal }) {
  return new Promise((settle) => {
    const child = spawn(codexBin, argv, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let killedBy = null
    let settled = false

    const cleanup = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      killedBy = 'timeout'
      child.kill('SIGTERM')
    }, timeoutMs)
    const onAbort = () => {
      killedBy = 'abort'
      child.kill('SIGTERM')
    }

    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      cleanup()
      settle({ spawnError: error.message })
    })
    child.on('close', (code, sig) => {
      cleanup()
      settle({ code, sig, killedBy, stdout, stderr })
    })
  })
}

/**
 * Parse `codex exec --json` output for the assistant's answer.
 * The answer is the text of the last `item.completed` event whose item is an
 * `agent_message`.
 */
export function extractAnswer(jsonl) {
  let answer
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    const item = event?.item
    if (
      event?.type === 'item.completed'
      && item?.type === 'agent_message'
      && typeof item?.text === 'string'
      && item.text !== ''
    ) {
      answer = item.text
    }
  }
  return answer
}

/** Extract the `turn.completed` usage object when present. */
export function extractUsage(jsonl) {
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (event?.type === 'turn.completed' && event?.usage !== undefined) return event.usage
  }
  return undefined
}

/** Resolve the transport name, failing loud on unknown values. */
export function resolveTransport(transport) {
  const name = transport ?? process.env.CODEX_ANALYSIS_TRANSPORT ?? 'cli'
  if (!TRANSPORT_NAMES.includes(name)) {
    throw new Error(`unknown transport "${name}"; use one of: ${TRANSPORT_NAMES.join(', ')}`)
  }
  return name
}

/** The CLI transport: one codex sub-agent run per model attempt. */
async function runCli({
  kind,
  absPath,
  question,
  codexBin,
  models,
  timeoutMs,
  signal,
}) {
  const workDir = dirname(absPath)
  const fileName = basename(absPath)
  const attempts = models.length > 0 ? models : [undefined]
  const failures = []

  for (const model of attempts) {
    const argv = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only']
    if (model !== undefined) argv.push('--model', model)
    if (kind === KIND_IMAGE) {
      // `--image` is variadic in the Codex CLI, so `--` separates it from the
      // prompt; without it the prompt would be consumed as a second image.
      argv.push('--image', absPath, '--', question)
    } else {
      argv.push('--cd', workDir, `${question}\n\nFile to analyze (in the working directory): ${fileName}`)
    }

    const run = await spawnOnce({ codexBin, argv, cwd: workDir, timeoutMs, signal })
    if (run.spawnError !== undefined) {
      failures.push(`model ${model ?? '(codex default)'}: failed to start "${codexBin}": ${run.spawnError}`)
      continue
    }
    const answer = extractAnswer(run.stdout)
    if (run.code === 0 && answer !== undefined) {
      return { answer, model: model ?? '(codex default)', usage: extractUsage(run.stdout) }
    }
    const reason = run.killedBy !== null
      ? `killed by ${run.killedBy}`
      : `exit ${run.code} (signal ${run.sig ?? 'none'})`
    const stderrTail = run.stderr.trim().split('\n').slice(-5).join('\n')
    failures.push(
      `model ${model ?? '(codex default)'}: ${reason}${stderrTail !== '' ? `\nstderr:\n${stderrTail}` : ''}`,
    )
    if (signal?.aborted === true) break
  }
  return { failures }
}

/** The direct API transports: one HTTP call per model attempt. */
async function runApi({
  transport,
  kind,
  absPath,
  question,
  models,
  timeoutMs,
  maxBytes,
  signal,
}) {
  if (models.length === 0) {
    throw new Error(
      `transport "${transport}" requires an explicit model list: set `
      + `${kind === KIND_IMAGE ? 'CODEX_ANALYSIS_IMAGE_MODELS' : 'CODEX_ANALYSIS_DOCUMENT_MODELS'}`,
    )
  }
  const { apiKey, baseUrl } = apiOptions()
  const bytes = await readCapped(absPath, maxBytes)
  const dataUri = dataUriFor(mimeFor(absPath), bytes)
  const fileName = basename(absPath)
  const call = transport === 'api-responses' ? callResponses : callChatCompletions
  const failures = []

  for (const model of models) {
    try {
      const result = await call({
        baseUrl,
        apiKey,
        model,
        kind,
        fileName,
        dataUri,
        question,
        timeoutMs,
        signal,
      })
      return { answer: result.answer, model, usage: result.usage }
    } catch (error) {
      failures.push(`model ${model}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (signal?.aborted === true) break
  }
  return { failures }
}

/** Strip ANSI escape sequences and trailing whitespace from CLI output. */
function cleanCliOutput(text) {
  return String(text)
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\r/g, '')
    .trim()
}

/**
 * The Hermes Agent transport: one `hermes -z` (oneshot) run per model
 * attempt. Hermes reads the file itself with its own vision/file tools and
 * prints the final answer to stdout. No sandbox flag is needed — Hermes
 * applies its own approval policy in oneshot mode.
 */
async function runHermes({
  kind,
  absPath,
  question,
  models,
  timeoutMs,
  signal,
  hermesBin = 'hermes',
}) {
  const workDir = dirname(absPath)
  const attempts = models.length > 0 ? models : [undefined]
  const failures = []

  for (const model of attempts) {
    const prompt = `${question}\n\nFile to analyze: ${absPath}`
    const argv = ['-z', prompt]
    if (model !== undefined) argv.push('-m', model)
    const run = await spawnOnce({ codexBin: hermesBin, argv, cwd: workDir, timeoutMs, signal })
    if (run.spawnError !== undefined) {
      failures.push(`model ${model ?? '(hermes default)'}: failed to start "${hermesBin}": ${run.spawnError}`)
      continue
    }
    const answer = cleanCliOutput(run.stdout)
    if (run.code === 0 && answer !== '') {
      return { answer, model: model ?? '(hermes default)', usage: extractUsage(run.stdout) }
    }
    const reason = run.killedBy !== null
      ? `killed by ${run.killedBy}`
      : `exit ${run.code} (signal ${run.sig ?? 'none'})`
    const stderrTail = run.stderr.trim().split('\n').slice(-5).join('\n')
    failures.push(
      `model ${model ?? '(hermes default)'}: ${reason}${stderrTail !== '' ? `\nstderr:\n${stderrTail}` : ''}`,
    )
    if (signal?.aborted === true) break
  }
  return { failures }
}

/**
 * Run one analysis task.
 *
 * @param {object} request
 * @param {'image' | 'document'} request.kind
 * @param {string} request.path
 * @param {string} request.question
 * @param {'cli' | 'hermes' | 'api-compatible' | 'api-responses'} [request.transport]
 *   Defaults to `CODEX_ANALYSIS_TRANSPORT` or `cli`.
 * @param {string} [request.codexBin] - Codex executable (CLI transport only).
 * @param {string} [request.hermesBin] - Hermes Agent executable (hermes transport only).
 * @param {string[]} [request.models] - Model fallback order; `[]` = the CLI's
 *   configured default, an error on API transports.
 * @param {string} [request.cwd]
 * @param {number} [request.timeoutMs]
 * @param {number} [request.maxBytes]
 * @param {AbortSignal} [request.signal]
 * @returns {Promise<{ answer: string, model: string, usage?: object }>}
 * @throws {Error} when every model attempt fails; the message lists each failure.
 */
export async function runAnalysis({
  kind,
  path,
  question,
  transport,
  codexBin = 'codex',
  hermesBin = 'hermes',
  models = [],
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes,
  signal,
}) {
  if (typeof question !== 'string' || question.trim() === '') {
    throw new Error('question must be a non-empty string')
  }
  const validated = validateInput({ kind, path, cwd })
  if (validated.error !== undefined) throw new Error(validated.error)
  const name = resolveTransport(transport)
  const cap = maxBytes ?? DEFAULT_MAX_BYTES[kind]

    const outcome = name === 'hermes'
    ? await runHermes({
      kind,
      absPath: validated.absPath,
      question,
      models,
      timeoutMs,
      signal,
    })
    : API_TRANSPORTS.includes(name)
      ? await runApi({
      transport: name,
      kind,
      absPath: validated.absPath,
      question,
      models,
      timeoutMs,
      maxBytes: cap,
      signal,
    })
    : await runCli({
      kind,
      absPath: validated.absPath,
      question,
      codexBin,
      models,
      timeoutMs,
      signal,
    })

  if (outcome.failures === undefined) return outcome
  throw new Error(`codex analysis failed for "${path}" [${name}]\n${outcome.failures.join('\n')}`)
}

const GENERATION_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const GENERATION_MODEL_DEFAULT = 'gpt-image-1'

/**
 * Generate one image and save it to a local file.
 *
 * Transports:
 * - `hermes` *(default)* — one `hermes -z` oneshot; Hermes uses its own
 *   configured image-generation backend (e.g. `image_gen.provider:
 *   openai-codex`, which authenticates through the ChatGPT/Codex login — no
 *   API key needed). No sandbox flag is required; Hermes applies its own
 *   approval policy.
 * - `cli` — the Codex agent runs the OpenAI Images API itself; requires
 *   `OPENAI_API_KEY` in the process environment and a `workspace-write`
 *   sandbox.
 * - `api-compatible` / `api-responses` — direct `/images/generations` call
 *   with `CODEX_ANALYSIS_API_KEY`; deterministic, no agent involved.
 *
 * @param {object} request
 * @param {string} request.prompt - What to generate.
 * @param {string} [request.outputPath] - Where to save; defaults to
 *   `generated-<timestamp>.png` in `cwd` (or the process cwd).
 * @param {string} [request.model] - Override the configured generation model.
 * @param {string} [request.size] - API-transport size hint, e.g. `1024x1024`.
 * @param {string} [request.transport] - Defaults to
 *   `CODEX_ANALYSIS_GENERATION_TRANSPORT` or `CODEX_ANALYSIS_TRANSPORT` or `hermes`.
 * @returns {Promise<{ path: string, model: string, answer?: string, bytes?: number }>}
 */
export async function generateImage({
  prompt,
  outputPath,
  transport,
  model,
  size = '1024x1024',
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  codexBin = 'codex',
  hermesBin = 'hermes',
  signal,
}) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error('prompt must be a non-empty string')
  }
  const resolved = outputPath && outputPath.trim() !== ''
    ? (isAbsolute(outputPath) ? outputPath : resolve(cwd ?? process.cwd(), outputPath))
    : resolve(cwd ?? process.cwd(), `generated-${Date.now()}.png`)
  const ext = extname(resolved).toLowerCase()
  if (!GENERATION_EXTENSIONS.has(ext)) {
    throw new Error(`unsupported output type "${ext || '(none)'}"; use .png, .jpg, .jpeg, or .webp`)
  }
  const name = resolveTransport(transport ?? process.env.CODEX_ANALYSIS_GENERATION_TRANSPORT ?? 'hermes')
  await mkdir(dirname(resolved), { recursive: true })

  if (name === 'hermes') {
    const workDir = dirname(resolved)
    const instructions = `Generate an image for this prompt: ${prompt}\n\nSave the image to: ${resolved}. Verify the file exists and is non-empty before finishing, then reply with one short sentence.`
    const argv = ['-z', instructions]
    if (model !== undefined && model !== '') argv.push('-m', model)
    // Hermes sometimes exits 0 without writing the file on the first attempt;
    // retry once, and surface its answer text when the file is still missing.
    let run
    for (let attempt = 1; attempt <= 2; attempt++) {
      run = await spawnOnce({ codexBin: hermesBin, argv, cwd: workDir, timeoutMs, signal })
      if (run.spawnError !== undefined) {
        throw new Error(`failed to start "${hermesBin}": ${run.spawnError}`)
      }
      if (run.code !== 0) {
        const stderrTail = run.stderr.trim().split('\n').slice(-5).join('\n')
        throw new Error(`hermes generation failed (exit ${run.code}): ${stderrTail}`)
      }
      try {
        await checkFile(resolved, DEFAULT_MAX_BYTES[KIND_IMAGE])
        break
      } catch (error) {
        if (attempt === 2) {
          const answer = cleanCliOutput(run.stdout)
          throw new Error(`hermes exited 0 but did not write "${resolved}" (attempt ${attempt}): ${answer.slice(0, 400)}`)
        }
      }
    }
    return { path: resolved, model: model ?? '(hermes default)', answer: cleanCliOutput(run.stdout) }
  }

  if (name === 'cli') {
    const workDir = dirname(resolved)
    const fileName = basename(resolved)
    const instructions = `Generate an image for this prompt: ${prompt}\n\nSave the image to "${fileName}" in the current working directory. Use the OpenAI Images API (POST https://api.openai.com/v1/images/generations with model ${GENERATION_MODEL_DEFAULT} and response_format b64_json) with the OPENAI_API_KEY environment variable; write the decoded bytes to the file. Verify the file exists and is non-empty before finishing, then reply with one short sentence.`
    const argv = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--cd', workDir]
    if (model !== undefined && model !== '') argv.push('--model', model)
    argv.push('--', instructions)
    const run = await spawnOnce({ codexBin, argv, cwd: workDir, timeoutMs, signal })
    if (run.spawnError !== undefined) {
      throw new Error(`failed to start "${codexBin}": ${run.spawnError}`)
    }
    if (run.code !== 0) {
      const stderrTail = run.stderr.trim().split('\n').slice(-5).join('\n')
      throw new Error(`codex generation failed (exit ${run.code}): ${stderrTail}`)
    }
    await checkFile(resolved, DEFAULT_MAX_BYTES[KIND_IMAGE])
    return { path: resolved, model: model ?? '(codex default)', answer: extractAnswer(run.stdout) ?? '' }
  }

  if (!API_TRANSPORTS.includes(name)) {
    throw new Error(`transport "${name}" cannot generate images`)
  }
  const { apiKey, baseUrl } = apiOptions()
  const result = await callImagesGeneration({
    baseUrl,
    apiKey,
    model: model ?? GENERATION_MODEL_DEFAULT,
    prompt,
    size,
    timeoutMs,
    signal,
  })
  await mkdir(dirname(resolved), { recursive: true })
  await writeFile(resolved, result.bytes)
  return { path: resolved, bytes: result.bytes.length, model: result.model }
}
