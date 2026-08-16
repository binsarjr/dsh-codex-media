/**
 * DeepSeek Harness native composition plugin for dsh-codex-media.
 *
 * Registers `analyze_image`, `analyze_document`, and `generate_image` on
 * `ctx.tools`. Generated images land in a single per-workspace media
 * directory (`~/.dsh/.codex_media/<workspaceId>/` by default), served to the
 * web UI through a `/_codex-media` prefix route on `ctx.webServer`, and the
 * tool result carries a ready-to-paste markdown `display` snippet so the
 * agent can render the image inline in the chat.
 *
 * Configuration (env): CODEX_ANALYSIS_TRANSPORT, CODEX_ANALYSIS_GENERATION_TRANSPORT,
 * CODEX_ANALYSIS_GENERATION_MODEL, CODEX_ANALYSIS_MEDIA_ROOT,
 * CODEX_ANALYSIS_PUBLIC_URL, CODEX_ANALYSIS_TIMEOUT_MS.
 *
 * @module dsh-codex-media/dsh-plugin
 */

import { createReadStream } from 'node:fs'
import { readdir, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { KIND_DOCUMENT, KIND_IMAGE, generateImage, runAnalysis } from './engine.mjs'

export const name = 'dsh-codex-media'
// webServer is a hard dependency for the media route: declaring it makes
// the loader wait until the HTTP carrier is mounted (a bare ctx.get at
// apply time can race bundle mount order) and lets apply read ctx.webServer.
export const inject = ['tools', 'webServer']

const list = (raw) => (raw ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item !== '')

const MEDIA_ROOT = resolve(process.env.CODEX_ANALYSIS_MEDIA_ROOT || join(homedir(), '.dsh', '.codex_media'))
const PUBLIC_BASE = (process.env.CODEX_ANALYSIS_PUBLIC_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const MEDIA_TTL_MS = 24 * 60 * 60 * 1000
const CONTENT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.json': 'application/json', '.csv': 'text/csv', '.html': 'text/html',
}

/** Diagnostics surfaced in every generate_image result. */
let WEB_SERVER_VISIBLE = false
let ROUTE_ERROR = null

/** Absolute media URL for one file inside MEDIA_ROOT, or null. */
function mediaUrlFor(absPath) {
  const target = resolve(absPath)
  if (!target.startsWith(MEDIA_ROOT + sep)) return null
  const rel = target.slice(MEDIA_ROOT.length + 1).split(sep).map(encodeURIComponent).join('/')
  return `${PUBLIC_BASE}/_codex-media/${rel}`
}

/** Delete generated files older than MEDIA_TTL_MS (best-effort). */
async function sweepMedia() {
  try {
    const entries = await readdir(MEDIA_ROOT, { withFileTypes: true })
    const now = Date.now()
    for (const entry of entries) {
      const full = join(MEDIA_ROOT, entry.name)
      const files = entry.isDirectory() ? await readdir(full) : [entry.name]
      for (const file of files) {
        const filePath = entry.isDirectory() ? join(full, file) : full
        try {
          const info = await stat(filePath)
          if (info.isFile() && now - info.mtimeMs > MEDIA_TTL_MS) await unlink(filePath)
        } catch {
          // raced or already gone
        }
      }
    }
  } catch {
    // media root missing or unreadable — nothing to sweep
  }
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
  const webServer = ctx.webServer
  if (webServer !== undefined) {
    WEB_SERVER_VISIBLE = true
    try {
      const dispose = webServer.register({
        kind: 'prefix',
        path: '/_codex-media',
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? '/', 'http://local')
            const rel = decodeURIComponent(url.pathname.slice('/_codex-media/'.length))
            const file = resolve(MEDIA_ROOT, rel)
            if (!file.startsWith(MEDIA_ROOT + sep) || rel === '') {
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
      })
      ctx.effect(() => dispose)
    } catch (error) {
      ROUTE_ERROR = String(error && error.message ? error.message : error)
      console.error('[dsh-codex-media] media route registration failed: ' + ROUTE_ERROR)
    }
  }
  const timer = ctx.get('timer')
  if (timer !== undefined) {
    ctx.effect(() => timer.interval(sweepMedia, 6 * 60 * 60 * 1000))
  }
  void sweepMedia()

  ctx.tools.register(makeTool(KIND_IMAGE))
  ctx.tools.register(makeTool(KIND_DOCUMENT))
  ctx.tools.register({
    name: 'generate_image',
    description: 'Generate an image from a text prompt. The image is saved to the session media directory and served back to the web UI; the result includes a markdown `display` snippet — embed it verbatim in your reply so the image renders inline in the chat. Uses Hermes Agent (ChatGPT/Codex auth, no API key) by default; set CODEX_ANALYSIS_GENERATION_TRANSPORT to use the OpenAI Images API instead.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to generate, e.g. "a red circle on a white background".' },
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
          answer: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          bytes: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          url: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          display: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          diagnostics: {
            type: 'object',
            properties: {
              mediaRoot: { type: 'string' },
              webServerVisible: { type: 'boolean' },
              routeError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              sessionCwd: { type: 'string' },
              workspaceKey: { type: 'string' },
            },
            required: ['mediaRoot', 'webServerVisible'],
            additionalProperties: false,
          },
        },
        required: ['path', 'model', 'diagnostics'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Generated image saved to: ${value.path}${value.display !== undefined && value.display !== null ? `\n${value.display}\nInclude the markdown snippet above in your reply to display the image.` : ''}${value.answer !== undefined && value.answer !== null ? `\n${value.answer}` : ''}${value.bytes !== undefined && value.bytes !== null ? `\n${value.bytes} bytes` : ''}\ndiagnostics: ${JSON.stringify(value.diagnostics ?? null)}`,
      }],
    },
    async execute(args, exec) {
      // Per-workspace media directory under the single media root.
      let workspaceKey = 'default'
      let sessionCwd = process.cwd()
      try {
        const header = exec.agent && exec.agent.session ? exec.agent.session.requestHeader() : undefined
        if (header !== undefined && typeof header.cwd === 'string' && header.cwd !== '') {
          sessionCwd = header.cwd
        }
      } catch (error) {
        console.error('[dsh-codex-media] session cwd read failed: ' + String(error && error.message ? error.message : error))
      }
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined) {
        try {
          const workspace = await registry.resolveByPath(sessionCwd)
          if (workspace !== undefined && workspace.id !== undefined) workspaceKey = String(workspace.id)
        } catch (error) {
          console.error('[dsh-codex-media] workspace lookup failed: ' + String(error && error.message ? error.message : error))
        }
      }
      if (workspaceKey === 'default') {
        const slug = sessionCwd.split(sep).filter(Boolean).pop() || 'default'
        workspaceKey = slug.replace(/[^A-Za-z0-9._-]/g, '_')
      }

      const outputPath = join(MEDIA_ROOT, workspaceKey, `generated-${Date.now()}.png`)
      const result = await generateImage({
        prompt: args.prompt,
        outputPath,
        model: args.model ?? config.generationModel,
        transport: config.generationTransport,
        timeoutMs: config.timeoutMs,
        signal: exec.signal,
      })
      const url = mediaUrlFor(outputPath)
      return {
        path: result.path,
        model: result.model,
        answer: result.answer ?? null,
        bytes: result.bytes ?? null,
        url,
        display: url !== null ? `![generated image](${url})` : null,
        diagnostics: {
          mediaRoot: MEDIA_ROOT,
          webServerVisible: WEB_SERVER_VISIBLE,
          routeError: ROUTE_ERROR,
          sessionCwd,
          workspaceKey,
        },
      }
    },
    timeoutMs: config.timeoutMs,
    isConcurrencySafe: () => true,
  })
}
