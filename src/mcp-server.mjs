/**
 * Zero-dependency MCP server exposing `analyze_image` and `analyze_document`.
 *
 * stdio transport, newline-delimited JSON-RPC 2.0 (legacy `Content-Length`
 * framing is also accepted). Configuration comes from environment variables:
 *
 * - `CODEX_ANALYSIS_CODEX_BIN`         Codex executable (default: `codex`)
 * - `CODEX_ANALYSIS_TIMEOUT_MS`        Per-call budget (default: 300000)
 * - `CODEX_ANALYSIS_IMAGE_MODELS`      Comma-separated vision model fallback order
 * - `CODEX_ANALYSIS_DOCUMENT_MODELS`   Comma-separated document model fallback order
 * - `CODEX_ANALYSIS_MAX_IMAGE_BYTES`   (default: 20971520)
 * - `CODEX_ANALYSIS_MAX_DOCUMENT_BYTES` (default: 52428800)
 *
 * @module dsh-codex-media/mcp-server
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND_DOCUMENT, KIND_IMAGE, generateImage, runAnalysis } from './engine.mjs'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const list = (raw) => (raw ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item !== '')

const config = {
  codexBin: process.env.CODEX_ANALYSIS_CODEX_BIN || 'codex',
  transport: process.env.CODEX_ANALYSIS_TRANSPORT || 'cli',
  timeoutMs: Number(process.env.CODEX_ANALYSIS_TIMEOUT_MS || 300_000),
  imageModels: list(process.env.CODEX_ANALYSIS_IMAGE_MODELS),
  documentModels: list(process.env.CODEX_ANALYSIS_DOCUMENT_MODELS),
  generationTransport: process.env.CODEX_ANALYSIS_GENERATION_TRANSPORT,
  generationModel: process.env.CODEX_ANALYSIS_GENERATION_MODEL,
  maxImageBytes: Number(process.env.CODEX_ANALYSIS_MAX_IMAGE_BYTES || 20 * 1024 * 1024),
  maxDocumentBytes: Number(process.env.CODEX_ANALYSIS_MAX_DOCUMENT_BYTES || 50 * 1024 * 1024),
}

/** MCP tool declaration for one analysis kind. */
function toolSchema(kind) {
  const isImage = kind === KIND_IMAGE
  return {
    name: isImage ? 'analyze_image' : 'analyze_document',
    description: isImage
      ? 'Describe a local image file or answer a focused question about it. The image is sent to a vision-capable model through the local OpenAI Codex CLI and only the answer is returned.'
      : 'Analyze a local document (PDF, Office, or text file) or answer a focused question about it. The file is read by a model through the local OpenAI Codex CLI and only the answer is returned.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: `Absolute or workspace-relative path to the ${isImage ? 'image' : 'document'} file.`,
        },
        question: {
          type: 'string',
          description: 'The question to ask about the file, e.g. "Describe this chart."',
        },
        models: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional model override with fallback order. Defaults to the server-configured routing.',
        },
      },
      required: ['path', 'question'],
      additionalProperties: false,
    },
  }
}

const GENERATE_TOOL = {
  name: 'generate_image',
  description: 'Generate an image from a text prompt and save it to a local file. Uses Hermes Agent (ChatGPT/Codex auth, no API key) by default; set CODEX_ANALYSIS_GENERATION_TRANSPORT to use the OpenAI Images API instead.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'What to generate, e.g. "a red circle on a white background".' },
      outputPath: { type: 'string', description: 'Absolute path where the image should be saved (.png/.jpg/.jpeg/.webp). Defaults to generated-<timestamp>.png in the server working directory.' },
      model: { type: 'string', description: 'Optional model override (e.g. gpt-5.6-sol for Hermes).' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
}

const TOOLS = [toolSchema(KIND_IMAGE), toolSchema(KIND_DOCUMENT), GENERATE_TOOL]

/** Execute one MCP tool call through the engine. */
async function callTool(name, args) {
  if (name === 'generate_image') {
    const result = await generateImage({
      prompt: args.prompt,
      outputPath: args.outputPath,
      model: args.model ?? config.generationModel,
      transport: config.generationTransport,
      timeoutMs: config.timeoutMs,
    })
    const envRoots = (process.env.CODEX_ANALYSIS_MEDIA_ROOT || '')
      .split(':').map((item) => item.trim()).filter((item) => item !== '')
    const mediaRoots = (envRoots.length > 0 ? envRoots : [process.cwd()]).map((item) => resolve(item)).sort((a, b) => b.length - a.length)
    const publicBase = (process.env.CODEX_ANALYSIS_PUBLIC_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
    const target = resolve(result.path)
    let mediaUrl = null
    for (let i = 0; i < mediaRoots.length; i++) {
      if (target === mediaRoots[i] || target.startsWith(mediaRoots[i] + sep)) {
        mediaUrl = `${publicBase}/_codex-media/${i}/${target.slice(mediaRoots[i].length + 1).split(sep).map(encodeURIComponent).join('/')}`
        break
      }
    }
    return {
      content: [{ type: 'text', text: `Generated image saved to: ${result.path}${mediaUrl !== null ? `\n![generated image](${mediaUrl})` : ''}` }],
      structuredContent: {
        path: result.path,
        model: result.model,
        answer: result.answer ?? null,
        bytes: result.bytes ?? null,
        url: mediaUrl,
      },
    }
  }
  const kind = name === 'analyze_image' ? KIND_IMAGE : KIND_DOCUMENT
  const models = args.models ?? (kind === KIND_IMAGE ? config.imageModels : config.documentModels)
  const result = await runAnalysis({
    kind,
    path: args.path,
    question: args.question,
    transport: config.transport,
    codexBin: config.codexBin,
    models,
    timeoutMs: config.timeoutMs,
    maxBytes: kind === KIND_IMAGE ? config.maxImageBytes : config.maxDocumentBytes,
  })
  return {
    content: [{ type: 'text', text: result.answer }],
    structuredContent: {
      answer: result.answer,
      model: result.model,
      usage: result.usage ?? null,
    },
  }
}

// ---- JSON-RPC wire protocol ------------------------------------------------

const log = (...values) => process.stderr.write(`[dsh-codex-media] ${values.join(' ')}\n`)

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const makeResult = (id, result) => ({ jsonrpc: '2.0', id, result })
const makeError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

function handle(message) {
  if (message === null || typeof message !== 'object' || message.jsonrpc !== '2.0') return
  const { id, method, params } = message
  const isNotification = id === undefined

  if (method === 'initialize') {
    const offered = Array.isArray(params?.protocolVersions)
      ? params.protocolVersions
      : [params?.protocolVersion]
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.find((v) => offered.includes(v))
    if (protocolVersion === undefined) {
      send(makeError(id, -32602, `unsupported protocol version; supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`))
      return
    }
    send(makeResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: pkg.name, version: pkg.version },
    }))
    return
  }

  if (isNotification) return // notifications/initialized, notifications/cancelled, ...

  switch (method) {
    case 'ping':
      send(makeResult(id, {}))
      return
    case 'tools/list':
      send(makeResult(id, { tools: TOOLS }))
      return
    case 'tools/call': {
      const name = params?.name
      if (!TOOLS.some((tool) => tool.name === name)) {
        send(makeError(id, -32602, `unknown tool: ${String(name)}`))
        return
      }
      const args = typeof params?.arguments === 'object' && params.arguments !== null
        ? params.arguments
        : {}
      callTool(name, args).then(
        (result) => send(makeResult(id, result)),
        (error) => send(makeResult(id, {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        })),
      )
      return
    }
    case 'resources/list':
      send(makeResult(id, { resources: [] }))
      return
    case 'prompts/list':
      send(makeResult(id, { prompts: [] }))
      return
    default:
      send(makeError(id, -32601, `method not found: ${String(method)}`))
  }
}

function dispatch(text) {
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return // drop malformed frames
  }
  handle(message)
}

// ---- framing: newline-delimited JSON plus legacy Content-Length ------------

let buffer = ''

function drain() {
  for (;;) {
    if (buffer.startsWith('Content-Length:')) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        if (buffer.length > 64 * 1024) buffer = '' // malformed header block
        return
      }
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd))
      const bodyStart = headerEnd + 4
      if (lengthMatch === null) {
        buffer = ''
        return
      }
      const length = Number(lengthMatch[1])
      if (buffer.length < bodyStart + length) return
      dispatch(buffer.slice(bodyStart, bodyStart + length))
      buffer = buffer.slice(bodyStart + length)
      continue
    }
    const newline = buffer.indexOf('\n')
    if (newline === -1) return
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (line.trim() !== '') dispatch(line)
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  drain()
})
process.stdin.on('end', () => {
  if (buffer.trim() !== '') drain()
  log('stdin closed, exiting')
})

log(`started v${pkg.version} (transport: ${config.transport}, codex: ${config.codexBin}, timeout: ${config.timeoutMs}ms)`)
