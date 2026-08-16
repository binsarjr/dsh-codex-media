/**
 * Generate the test fixtures under `test/fixtures/` with Node built-ins only:
 *
 * - `sample-chart.png`   A synthetic chart (gradient background, yellow disc,
 *                        three blue bars) for vision tests.
 * - `sample-invoice.pdf` A one-page text invoice for document tests.
 *
 * Usage: node scripts/make-fixtures.mjs
 */

import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const fixturesDir = join(root, 'test', 'fixtures')

// ---- minimal PNG encoder ----------------------------------------------------

const CRC_TABLE = new Int32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c
}

function crc32(buf) {
  let crc = -1
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff]
  return (crc ^ -1) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([length, typeBuf, data, crc])
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0 // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---- fixture drawing ----------------------------------------------------------

function makeChartPng() {
  const width = 360
  const height = 220
  const rgba = Buffer.alloc(width * height * 4)

  const setPixel = (x, y, r, g, b) => {
    const i = (y * width + x) * 4
    rgba[i] = r
    rgba[i + 1] = g
    rgba[i + 2] = b
    rgba[i + 3] = 255
  }

  // Vertical gradient background (navy -> teal).
  for (let y = 0; y < height; y++) {
    const t = y / (height - 1)
    const r = Math.round(24 + t * (56 - 24))
    const g = Math.round(32 + t * (180 - 32))
    const b = Math.round(72 + t * (160 - 72))
    for (let x = 0; x < width; x++) setPixel(x, y, r, g, b)
  }

  // Yellow disc, left side.
  const cx = 95
  const cy = 90
  const radius = 42
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx
      const dy = y - cy
      if (dx * dx + dy * dy <= radius * radius) setPixel(x, y, 255, 205, 60)
    }
  }

  // Three blue bars, right side (a bar chart silhouette).
  const bars = [
    { x: 200, w: 32, h: 70 },
    { x: 250, w: 32, h: 130 },
    { x: 300, w: 32, h: 95 },
  ]
  const baseline = 190
  for (const bar of bars) {
    for (let y = baseline - bar.h; y < baseline; y++) {
      for (let x = bar.x; x < bar.x + bar.w; x++) setPixel(x, y, 80, 140, 255)
    }
  }

  // White baseline under the bars.
  for (let x = 170; x < width - 10; x++) setPixel(x, baseline, 255, 255, 255)

  return encodePng(width, height, rgba)
}

// ---- minimal PDF writer ------------------------------------------------------

function makeInvoicePdf() {
  const lines = [
    'INVOICE',
    '',
    'PT Nusantara Teknologi',
    'Invoice Number: INV-2026-0042',
    'Date: 2026-08-16',
    'Customer: PT Maju Jaya Abadi',
    '',
    'Item: Server hosting (12 months)   Rp 12.000.000',
    'Item: Setup fee                    Rp    500.000',
    '',
    'Total: Rp 12.500.000',
    'Due date: 2026-09-30',
    'Payment: Bank transfer to BCA 123-456-7890',
  ]

  const esc = (text) => text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const font = '/F1 14 Tf'
  const lineHeight = 20
  const startY = 760
  const streamText = lines.map((line, index) => {
    const y = startY - index * lineHeight
    return `BT ${font} 72 ${y} Td (${esc(line)}) Tj ET`
  }).join('\n')

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(streamText)} >>\nstream\n${streamText}\nendstream`,
  ]

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefStart = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`
  pdf += `startxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

// ---- write -------------------------------------------------------------------

mkdirSync(fixturesDir, { recursive: true })
writeFileSync(join(fixturesDir, 'sample-chart.png'), makeChartPng())
writeFileSync(join(fixturesDir, 'sample-invoice.pdf'), makeInvoicePdf())
console.log(`fixtures written to ${fixturesDir}`)
