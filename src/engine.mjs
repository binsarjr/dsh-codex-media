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
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import {
  API_TRANSPORTS,
  TRANSPORT_NAMES,
  apiOptions,
  callChatCompletions,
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

/**
 * Run one analysis task.
 *
 * @param {object} request
 * @param {'image' | 'document'} request.kind
 * @param {string} request.path
 * @param {string} request.question
 * @param {'cli' | 'api-compatible' | 'api-responses'} [request.transport]
 *   Defaults to `CODEX_ANALYSIS_TRANSPORT` or `cli`.
 * @param {string} [request.codexBin] - Codex executable (CLI transport only).
 * @param {string[]} [request.models] - Model fallback order; `[]` = Codex
 *   default on the CLI transport, an error on API transports.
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

  const outcome = API_TRANSPORTS.includes(name)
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
