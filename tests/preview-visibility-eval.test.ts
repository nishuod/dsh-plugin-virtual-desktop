import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
// @ts-ignore test helper module
import { evaluatePreviewVisibility, measureGrayscaleStats } from '../scripts/preview-visibility-eval.mjs'

async function makeWindowFrame(clientPng, { width = 1042, height = 623, titleHeight = 38, border = 9 } = {}) {
  const clientW = width - border * 2
  const clientH = height - titleHeight - border
  const resizedClient = await sharp(clientPng).resize(clientW, clientH, { fit: 'fill' }).png().toBuffer()
  // Simulate a light Windows titlebar with dark text-like stripes so titlebar variance is high
  // even when the client area itself is completely solid black or white.
  const titlebar = await sharp({
    create: { width, height: titleHeight, channels: 3, background: { r: 243, g: 243, b: 243 } },
  })
    .composite([{
      input: await sharp({ create: { width: 160, height: 14, channels: 3, background: { r: 30, g: 30, b: 30 } } }).png().toBuffer(),
      left: 16,
      top: 12,
    }])
    .png()
    .toBuffer()
  return await sharp({ create: { width, height, channels: 3, background: { r: 180, g: 180, b: 180 } } })
    .composite([
      { input: titlebar, left: 0, top: 0 },
      { input: resizedClient, left: border, top: titleHeight },
    ])
    .png()
    .toBuffer()
}

test('preview evaluator rejects solid-black, solid-white, and solid-gray client areas even with a realistic titlebar', async () => {
  const childFixture = await readFile(resolve('docs/images/fixture-screenshot-before.png'))
  for (const [label, bg, expectedReason] of [
    ['black', { r: 0, g: 0, b: 0 }, 'solid-black'],
    ['white', { r: 255, g: 255, b: 255 }, 'solid-white'],
    ['gray', { r: 128, g: 128, b: 128 }, 'solid-color'],
  ] as const) {
    const client = await sharp({ create: { width: 1024, height: 576, channels: 3, background: bg } }).png().toBuffer()
    const hostWindow = await makeWindowFrame(client)
    const result = await evaluatePreviewVisibility({
      hostImage: hostWindow,
      childImage: childFixture,
      hostDesktopName: 'Default',
    })
    assert.equal(result.visibleContentPassed, false, `${label} must fail content visibility`)
    assert.equal(result.verdict, 'fail', `${label} verdict must be fail`)
    assert.equal(result.reason, expectedReason, `${label} expected ${expectedReason}, got ${result.reason}`)
    assert.equal(result.realDesktopVerified, false)
    assert.ok(result.hostStats.variance < 25)
  }
})

test('preview evaluator passes matching real child content on Default desktop and flags sandboxed desktops separately', async () => {
  const childFixture = await readFile(resolve('docs/images/fixture-screenshot-before.png'))
  const childMeta = await sharp(childFixture).metadata()
  // Compose a simulated 1920x1080 child desktop containing the controlled fixture at (250, 100)
  const simulatedChildDesktop = await sharp({
    create: { width: 1920, height: 1080, channels: 3, background: { r: 24, g: 38, b: 64 } },
  })
    .composite([{ input: childFixture, left: 250, top: 100 }])
    .png()
    .toBuffer()
  // SmartSizing scales the 1920x1080 child desktop into the 1024x576 host preview client area
  const hostWindow = await makeWindowFrame(simulatedChildDesktop)

  // 1) Full child desktop comparison on real Default desktop -> pass-real-desktop
  const fullDesktopResult = await evaluatePreviewVisibility({
    hostImage: hostWindow,
    childImage: simulatedChildDesktop,
    hostDesktopName: 'Default',
  })
  assert.equal(fullDesktopResult.verdict, 'pass-real-desktop', JSON.stringify(fullDesktopResult))
  assert.equal(fullDesktopResult.visibleContentPassed, true)
  assert.equal(fullDesktopResult.realDesktopVerified, true)
  assert.ok(fullDesktopResult.hostStats.variance > 100)
  assert.ok(fullDesktopResult.similarity.ssim > 0.8)
  assert.ok(fullDesktopResult.similarity.meanAbsDiff < 15)

  // 2) Projected window subregion comparison using only the fixture window frame
  const projectedResult = await evaluatePreviewVisibility({
    hostImage: hostWindow,
    childImage: childFixture,
    childRegionOnDesktop: { x: 250, y: 100, width: childMeta.width ?? 900, height: childMeta.height ?? 680 },
    childDesktopSize: { width: 1920, height: 1080 },
    hostDesktopName: 'Default',
  })
  assert.equal(projectedResult.verdict, 'pass-real-desktop', JSON.stringify(projectedResult))
  assert.equal(projectedResult.comparisonMode, 'projected-window-subregion')
  assert.ok(projectedResult.similarity.ssim > 0.7)

  // 3) Same matching pixels on an exebox-* sandbox desktop must NEVER report pass-real-desktop
  const sandboxResult = await evaluatePreviewVisibility({
    hostImage: hostWindow,
    childImage: simulatedChildDesktop,
    hostDesktopName: 'exebox-2J3AWSWNDLSHOOTIUUYQC6YW2C',
  })
  assert.equal(sandboxResult.visibleContentPassed, true)
  assert.equal(sandboxResult.verdict, 'pass-controlled-sandbox')
  assert.equal(sandboxResult.realDesktopVerified, false)
})

test('preview evaluator rejects textured but unrelated content as content-mismatch', async () => {
  const childFixture = await readFile(resolve('docs/images/fixture-screenshot-before.png'))
  // High-variance checkerboard unrelated to the child fixture
  const w = 1024
  const h = 576
  const raw = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dark = ((Math.floor(x / 32) + Math.floor(y / 32)) % 2) === 0
      const v = dark ? 10 : 240
      const i = (y * w + x) * 3
      raw[i] = v
      raw[i + 1] = v
      raw[i + 2] = v
    }
  }
  const unrelatedClient = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer()
  const hostWindow = await makeWindowFrame(unrelatedClient)
  const stats = await measureGrayscaleStats(unrelatedClient)
  assert.equal(stats.isSolid, false)

  const result = await evaluatePreviewVisibility({
    hostImage: hostWindow,
    childImage: childFixture,
    hostDesktopName: 'Default',
  })
  assert.equal(result.visibleContentPassed, false)
  assert.equal(result.verdict, 'fail')
  assert.equal(result.reason, 'content-mismatch')
})

test('preview evaluator still classifies a 99% solid-black canvas with 2px bright titlebar bleed as solid-black', async () => {
  const childFixture = await readFile(resolve('docs/images/fixture-screenshot-before.png'))
  const client = await sharp({ create: { width: 818, height: 454, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer()
  const hostWindow = await makeWindowFrame(client, { width: 834, height: 498, titleHeight: 38, border: 8 })
  const result = await evaluatePreviewVisibility({
    hostImage: hostWindow,
    childImage: childFixture,
    hostDesktopName: 'Default',
  })
  assert.equal(result.verdict, 'fail')
  assert.equal(result.reason, 'solid-black')
  assert.equal(result.hostStats.classification, 'solid-black')
  assert.ok(result.hostStats.nearBlackRatio >= 0.98)
})
