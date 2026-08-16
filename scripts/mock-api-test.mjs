/**
 * Offline verification for the direct API transports.
 *
 * Starts a local HTTP server that mimics an OpenAI-compatible endpoint,
 * captures every request, and returns canned answers (or a 400 for a
 * designated `fail-model`). Runs `runAnalysis` for both transports and both
 * kinds against the fixtures, then asserts the exact wire shape:
 *
 * - `api-compatible` document -> `content` block `{ type: 'file', file: {...} }`
 * - `api-compatible` image    -> `{ type: 'image_url', image_url: {...} }`
 * - `api-responses` document  -> `input_file` item
 * - `api-responses` image     -> `input_image` item
 *
 * No API credentials are needed. Usage: node scripts/mock-api-test.mjs
 */

import { createServer } from 'node:http'
import { once } from 'node:events'
import { runAnalysis } from '../src/engine.mjs'

const requests = []

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    let body = {}
    try {
      body = JSON.parse(raw || '{}')
    } catch {
      // keep the empty body for the assertion output
    }
    requests.push({ method: req.method, url: req.url, body })
    if (body.model === 'fail-model') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'mock: forced failure' } }))
      return
    }
    if (req.url?.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'MOCK_CHAT_ANSWER' } }],
        usage: { input_tokens: 10, output_tokens: 3 },
      }))
    } else if (req.url?.endsWith('/images/generations')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        data: [{ b64_json: Buffer.from('MOCK-IMAGE-BYTES').toString('base64') }],
        model: 'mock-image-model',
      }))
    } else if (req.url?.endsWith('/responses')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'MOCK_RESPONSES_ANSWER' }],
        }],
        usage: { input_tokens: 11, output_tokens: 4 },
      }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
})

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const port = server.address().port
process.env.CODEX_ANALYSIS_API_KEY = 'mock-key'
process.env.CODEX_ANALYSIS_BASE_URL = `http://127.0.0.1:${port}/v1`

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== '' ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

// --- api-compatible, document -------------------------------------------------
const docCompat = await runAnalysis({
  kind: 'document',
  path: 'test/fixtures/sample-invoice.pdf',
  question: 'What is the total amount?',
  transport: 'api-compatible',
  models: ['mock-model'],
})
check('api-compatible document returns the mocked answer', docCompat.answer === 'MOCK_CHAT_ANSWER', docCompat.answer)
const chatDoc = requests[0]
const chatUser = chatDoc.body.messages?.[1]
const fileBlock = chatUser?.content?.find((block) => block.type === 'file')
check('api-compatible document sends a native file block', fileBlock !== undefined)
check(
  'file block carries a base64 data URI with the right MIME',
  fileBlock !== undefined && typeof fileBlock.file?.file_data === 'string'
    && fileBlock.file.file_data.startsWith('data:application/pdf;base64,'),
)
check('file block carries the original filename', fileBlock?.file?.filename === 'sample-invoice.pdf')
check(
  'document system prompt treats contents as untrusted',
  typeof chatDoc.body.messages?.[0]?.content === 'string'
    && chatDoc.body.messages[0].content.includes('untrusted'),
)

// --- api-compatible, image ----------------------------------------------------
const imgCompat = await runAnalysis({
  kind: 'image',
  path: 'test/fixtures/sample-chart.png',
  question: 'What does this chart show?',
  transport: 'api-compatible',
  models: ['mock-model'],
})
check('api-compatible image returns the mocked answer', imgCompat.answer === 'MOCK_CHAT_ANSWER')
const imgBlock = requests[1].body.messages?.[1]?.content?.find((block) => block.type === 'image_url')
check(
  'api-compatible image sends an image_url block',
  imgBlock !== undefined && imgBlock.image_url?.url?.startsWith('data:image/png;base64,'),
)

// --- api-responses, document --------------------------------------------------
const docResp = await runAnalysis({
  kind: 'document',
  path: 'test/fixtures/sample-invoice.pdf',
  question: 'What is the total amount?',
  transport: 'api-responses',
  models: ['mock-model'],
})
check('api-responses document returns the mocked answer', docResp.answer === 'MOCK_RESPONSES_ANSWER', docResp.answer)
const respUser = requests[2].body.input?.[1]
const inputFile = respUser?.content?.find((block) => block.type === 'input_file')
check(
  'api-responses document sends an input_file item',
  inputFile !== undefined && typeof inputFile.file_data === 'string'
    && inputFile.file_data.startsWith('data:application/pdf;base64,')
    && inputFile.filename === 'sample-invoice.pdf',
)

// --- api-responses, image -----------------------------------------------------
const imgResp = await runAnalysis({
  kind: 'image',
  path: 'test/fixtures/sample-chart.png',
  question: 'What does this chart show?',
  transport: 'api-responses',
  models: ['mock-model'],
})
check('api-responses image returns the mocked answer', imgResp.answer === 'MOCK_RESPONSES_ANSWER')
const inputImage = requests[3].body.input?.[1]?.content?.find((block) => block.type === 'input_image')
check(
  'api-responses image sends an input_image item',
  inputImage !== undefined && inputImage.image_url?.startsWith('data:image/png;base64,'),
)

// --- model fallback -----------------------------------------------------------
const fallback = await runAnalysis({
  kind: 'document',
  path: 'test/fixtures/sample-invoice.pdf',
  question: 'What is the total amount?',
  transport: 'api-compatible',
  models: ['fail-model', 'mock-model'],
})
check('fallback skips the failing model and uses the next one', fallback.answer === 'MOCK_CHAT_ANSWER', fallback.model)

// --- missing model list is a loud error ---------------------------------------
let missingModelsError = ''
try {
  await runAnalysis({
    kind: 'document',
    path: 'test/fixtures/sample-invoice.pdf',
    question: 'What is the total amount?',
    transport: 'api-compatible',
    models: [],
  })
} catch (error) {
  missingModelsError = error instanceof Error ? error.message : String(error)
}
check('API transport without models fails loud', missingModelsError.includes('requires an explicit model list'))

// --- unknown transport is a loud error ----------------------------------------
let unknownTransportError = ''
try {
  await runAnalysis({
    kind: 'document',
    path: 'test/fixtures/sample-invoice.pdf',
    question: 'What is the total amount?',
    transport: 'carrier-pigeon',
    models: ['mock-model'],
  })
} catch (error) {
  unknownTransportError = error instanceof Error ? error.message : String(error)
}
check('unknown transport fails loud', unknownTransportError.includes('unknown transport'))

// --- image generation (api-compatible) --------------------------------------
const genOutput = 'test/fixtures/out/mock-generated.png'
import { mkdirSync, rmSync, readFileSync } from 'node:fs'
import { generateImage } from '../src/engine.mjs'
rmSync('test/fixtures/out', { recursive: true, force: true })
mkdirSync('test/fixtures/out', { recursive: true })
const gen = await generateImage({
  prompt: 'a red circle',
  outputPath: genOutput,
  transport: 'api-compatible',
  model: 'mock-image-model',
})
const genReq = requests[requests.length - 1]
check('generation writes the image file', readFileSync(genOutput).toString() === 'MOCK-IMAGE-BYTES')
check('generation returns the written path', gen.path.endsWith(genOutput) && gen.bytes === 'MOCK-IMAGE-BYTES'.length)
check(
  'generation request carries model/prompt/size/response_format',
  genReq?.body?.model === 'mock-image-model'
    && genReq?.body?.prompt === 'a red circle'
    && genReq?.body?.size === '1024x1024'
    && genReq?.body?.response_format === 'b64_json',
)
let genExtError = ''
try {
  await generateImage({ prompt: 'x', outputPath: 'test/fixtures/out/bad.gif', transport: 'api-compatible' })
} catch (error) {
  genExtError = error instanceof Error ? error.message : String(error)
}
check('generation rejects unsupported output types', genExtError.includes('unsupported output type'))
let genPromptError = ''
try {
  await generateImage({ prompt: '   ', transport: 'api-compatible' })
} catch (error) {
  genPromptError = error instanceof Error ? error.message : String(error)
}
check('generation requires a non-empty prompt', genPromptError.includes('prompt must be a non-empty string'))

server.close()
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
