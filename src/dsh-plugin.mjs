/**
 * DeepSeek Harness native composition plugin for dsh-codex-media.
 *
 * Registers `analyze_image` and `analyze_document` directly on `ctx.tools`
 * with raw JSON-Schema definitions (the same shape `dsh-mcp-client` builds
 * from MCP tools). Model-facing names have no `mcp__` prefix.
 *
 * The MCP row in `cordis.example.yml` is the recommended integration; load
 * this file as a plugin row only when native tool names are required.
 * Configuration comes from the same environment variables as the MCP server
 * (see `src/mcp-server.mjs`).
 *
 * @module dsh-codex-media/dsh-plugin
 */

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { KIND_DOCUMENT, KIND_IMAGE, generateImage, runAnalysis } from './engine.mjs'

export const name = 'dsh-codex-media'
export const inject = ['tools']

const list = (raw) => (raw ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item !== '')

// Media allowlist. Env override (colon-separated) wins; otherwise every
// registered workspace root; otherwise the process cwd. Sorted longest-first
// so nested roots match the most specific one.
let MEDIA_ROOTS = []
const PUBLIC_BASE = (process.env.CODEX_ANALYSIS_PUBLIC_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const CONTENT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.json': 'application/json', '.csv': 'text/csv', '.html': 'text/html',
}

/** Root index containing the file, or -1. */
function rootIndexFor(absPath) {
  const target = resolve(absPath)
  for (let i = 0; i < MEDIA_ROOTS.length; i++) {
    const root = MEDIA_ROOTS[i]
    if (target === root || target.startsWith(root + sep)) return i
  }
  return -1
}

/** Absolute media URL for one file inside any allowed root, or null. */
function mediaUrlFor(absPath) {
  const index = rootIndexFor(absPath)
  if (index === -1) return null
  const root = MEDIA_ROOTS[index]
  const target = resolve(absPath)
  const rel = target.slice(root.length + 1).split(sep).map(encodeURIComponent).join('/')
  return `${PUBLIC_BASE}/_codex-media/${index}/${rel}`
}

const config = {
  transport: process.env.CODEX_ANALYSIS_TRANSPORT || 'cli',
  generationTransport: process.env.CODEX_ANALYSIS_GENERATION_TRANSPORT,
  generationModel: process.env.CODEX_ANALYSIS_GENERATION_MODEL,
  timeoutMs: Number(process.env.CODEX_ANALYSIS_TIMEOUT_MS || 300_000),
  imageModels: list(process.env.CODEX_ANALYSIS_IMAGE_MODELS),
  documentModels: list(process.env.CODEX_ANALYSIS_DOCUMENT_MODELS),
}

/** Raw ToolDefinition for one analysis kind. */
function makeTool(kind) {
  const isImage = kind === KIND_IMAGE
  return {
    name: isImage ? 'analyze_image' : 'analyze_document',
    description: isImage
      ? 'Describe a local image file or answer a focused question about it. The image is sent to a vision-capable model through the local OpenAI Codex CLI and only the answer is returned.'
      : 'Analyze a local document (PDF, Office, or text file) or answer a focused question about it. The file is read by a model through the local OpenAI Codex CLI and only the answer is returned.',
    parameters: {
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
          description: 'Optional model override with fallback order. Defaults to the configured routing.',
        },
      },
      required: ['path', 'question'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          answer: { type: 'string' },
          model: { type: 'string' },
          usage: {
            type: 'object',
            properties: {
              input_tokens: { type: 'number' },
              output_tokens: { type: 'number' },
              cached_input_tokens: { type: 'number' },
              cache_write_input_tokens: { type: 'number' },
              reasoning_output_tokens: { type: 'number' },
            },
            additionalProperties: true,
          },
        },
        required: ['answer', 'model'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value.answer) }],
    },
    async execute(args, exec) {
      const models = args.models ?? (isImage ? config.imageModels : config.documentModels)
      return runAnalysis({
        kind,
        path: args.path,
        question: args.question,
        transport: config.transport,
        models,
        timeoutMs: config.timeoutMs,
        signal: exec.signal,
      })
    },
    timeoutMs: config.timeoutMs,
    isConcurrencySafe: () => true,
  }
}

export async function apply(ctx) {
  if (MEDIA_ROOTS.length === 0) {
    const envRoots = (process.env.CODEX_ANALYSIS_MEDIA_ROOT || '')
      .split(':').map((item) => item.trim()).filter((item) => item !== '')
      .map((item) => resolve(item))
    const registry = ctx.get('workspaceRegistry')
    let workspaceRoots = []
    if (registry !== undefined) {
      try {
        const workspaces = await registry.list()
        workspaceRoots = workspaces.map((workspace) => workspace.path).filter((item) => typeof item === 'string')
      } catch (error) {
        console.error('[dsh-codex-media] workspace registry read failed: ' + String(error && error.message ? error.message : error))
      }
    }
    const roots = envRoots.length > 0 ? envRoots : (workspaceRoots.length > 0 ? workspaceRoots : [process.cwd()])
    MEDIA_ROOTS = [...new Set(roots.map((item) => resolve(item)))].sort((a, b) => b.length - a.length)
    console.log('[dsh-codex-media] media roots: ' + MEDIA_ROOTS.join(' | '))
  }
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/_codex-media',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://local')
          const parts = decodeURIComponent(url.pathname.slice('/_codex-media/'.length)).split('/')
          const index = Number(parts[0])
          const rel = parts.slice(1).join('/')
          const root = MEDIA_ROOTS[index]
          if (root === undefined || rel === '') {
            res.writeHead(404).end()
            return
          }
          const file = resolve(root, rel)
          if (!file.startsWith(root + sep)) {
            res.writeHead(403).end()
            return
          }
          const info = await stat(file)
          if (!info.isFile()) {
            res.writeHead(404).end()
            return
          }
          const ext = file.slice(file.lastIndexOf('.'))
          res.writeHead(200, {
            'content-type': CONTENT_TYPES[ext.toLowerCase()] ?? 'application/octet-stream',
            'content-length': info.size,
            'cache-control': 'no-store',
          })
          createReadStream(file).pipe(res)
        } catch (error) {
          res.writeHead(404).end()
        }
      },
    }))
  }
  ctx.tools.register(makeTool(KIND_IMAGE))
  ctx.tools.register(makeTool(KIND_DOCUMENT))
  ctx.tools.register({
    name: 'generate_image',
    description: 'Generate an image from a text prompt and save it to a local file. Uses Hermes Agent (ChatGPT/Codex auth, no API key) by default; set CODEX_ANALYSIS_GENERATION_TRANSPORT to use the OpenAI Images API instead.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to generate, e.g. "a red circle on a white background".' },
        outputPath: { type: 'string', description: 'Absolute path where the image should be saved (.png/.jpg/.jpeg/.webp). Defaults to generated-<timestamp>.png in the working directory.' },
        model: { type: 'string', description: 'Optional model override (e.g. gpt-5.6-sol for Hermes).' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          model: { type: 'string' },
          answer: { type: 'string' },
          bytes: { type: 'number' },
        },
        required: ['path', 'model'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Generated image saved to: ${value.path}${value.url !== undefined && value.url !== null ? `\n![generated image](${value.url})` : ''}${value.answer !== undefined ? `\n${value.answer}` : ''}${value.bytes !== undefined ? `\n${value.bytes} bytes` : ''}`,
      }],
    },
    async execute(args, exec) {
      return generateImage({
        prompt: args.prompt,
        outputPath: args.outputPath,
        model: args.model ?? config.generationModel,
        transport: config.generationTransport,
        timeoutMs: config.timeoutMs,
        signal: exec.signal,
      })
    },
    timeoutMs: config.timeoutMs,
    isConcurrencySafe: () => true,
  })
}
