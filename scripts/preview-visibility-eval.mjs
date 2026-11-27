import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const DEFAULT_MIN_VARIANCE = 25 // stddev < 5 on 0..255 grayscale is treated as solid/flat
const DEFAULT_MAX_MAD = 45
const DEFAULT_MIN_SSIM = 0.45

function round(value, digits = 4) {
  return Number(value.toFixed(digits))
}

/**
 * Extract the inner client area of a host preview window capture so the window
 * title bar ("Harness — 画中画预览") and DWM frame never mask a solid-black or
 * solid-white client canvas.
 */
export async function extractClientRegion(input, inset) {
  const image = sharp(input)
  const meta = await image.metadata()
  const width = meta.width ?? 0
  const height = meta.height ?? 0
  if (width < 4 || height < 4) {
    throw new Error(`Image dimensions too small for preview evaluation: ${width}x${height}`)
  }
  const top = inset?.top ?? Math.min(Math.floor(height / 3), Math.max(36, Math.round(height * 0.065)))
  const bottom = inset?.bottom ?? Math.min(Math.floor(height / 6), Math.max(8, Math.round(width * 0.01)))
  const left = inset?.left ?? Math.min(Math.floor(width / 6), Math.max(8, Math.round(width * 0.01)))
  const right = inset?.right ?? Math.min(Math.floor(width / 6), Math.max(8, Math.round(width * 0.01)))
  const extractWidth = Math.max(2, width - left - right)
  const extractHeight = Math.max(2, height - top - bottom)
  const buffer = await sharp(input)
    .extract({ left, top, width: extractWidth, height: extractHeight })
    .png()
    .toBuffer()
  return {
    buffer,
    originalSize: { width, height },
    clientRect: { x: left, y: top, width: extractWidth, height: extractHeight },
  }
}

/** Compute grayscale distribution and variance to reject solid black/white/flat frames. */
export async function measureGrayscaleStats(input, minVariance = DEFAULT_MIN_VARIANCE) {
  const { data, info } = await sharp(input)
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const count = data.length
  if (count === 0) throw new Error('Empty image buffer')

  let sum = 0
  let minLum = 255
  let maxLum = 0
  let nearBlack = 0
  let nearWhite = 0
  const histogram = new Uint32Array(256)
  for (let i = 0; i < count; i++) {
    const v = data[i]
    sum += v
    histogram[v]++
    if (v < minLum) minLum = v
    if (v > maxLum) maxLum = v
    if (v <= 8) nearBlack++
    if (v >= 247) nearWhite++
  }
  const mean = sum / count
  let sqDiffSum = 0
  for (let i = 0; i < count; i++) {
    const d = data[i] - mean
    sqDiffSum += d * d
  }
  const variance = sqDiffSum / count
  const stddev = Math.sqrt(variance)
  const nearBlackRatio = nearBlack / count
  const nearWhiteRatio = nearWhite / count

  // Also check dominant +/-4 luminance band so a 1-2px titlebar/border bleed cannot
  // disguise a 98%+ solid-black, solid-white, or flat canvas as "textured".
  let maxBandCount = 0
  for (let center = 0; center < 256; center++) {
    let band = 0
    for (let v = Math.max(0, center - 4); v <= Math.min(255, center + 4); v++) band += histogram[v]
    if (band > maxBandCount) maxBandCount = band
  }
  const dominantBandRatio = maxBandCount / count

  let classification = 'textured'
  if (nearBlackRatio >= 0.98) {
    classification = 'solid-black'
  } else if (nearWhiteRatio >= 0.98) {
    classification = 'solid-white'
  } else if (variance < minVariance || dominantBandRatio >= 0.98) {
    if (mean <= 12 && nearBlackRatio >= 0.95) classification = 'solid-black'
    else if (mean >= 243 && nearWhiteRatio >= 0.95) classification = 'solid-white'
    else classification = 'solid-color'
  }

  return {
    width: info.width,
    height: info.height,
    mean: round(mean, 2),
    variance: round(variance, 2),
    stddev: round(stddev, 2),
    minLum,
    maxLum,
    nearBlackRatio: round(nearBlackRatio, 4),
    nearWhiteRatio: round(nearWhiteRatio, 4),
    dominantBandRatio: round(dominantBandRatio, 4),
    classification,
    isSolid: classification !== 'textured',
  }
}

/**
 * Downsample both images to an identical grayscale grid and compute:
 * - meanAbsDiff (MAD, 0..255; lower is closer)
 * - ssim (patch-averaged structural similarity, -1..1; higher is closer)
 */
export async function compareGrayscaleSimilarity(imageA, imageB, gridWidth = 160, gridHeight = 90) {
  const toGrid = async (buf) => {
    const { data } = await sharp(buf)
      .greyscale()
      .resize(gridWidth, gridHeight, { fit: 'fill', kernel: 'cubic' })
      .raw()
      .toBuffer({ resolveWithObject: true })
    return data
  }
  const [a, b] = await Promise.all([toGrid(imageA), toGrid(imageB)])
  const n = a.length
  let absSum = 0
  for (let i = 0; i < n; i++) absSum += Math.abs(a[i] - b[i])
  const meanAbsDiff = absSum / n

  // 8x8 non-overlapping patch SSIM (standard luminance/contrast/structure constants for L=255)
  const c1 = (0.01 * 255) ** 2
  const c2 = (0.03 * 255) ** 2
  const block = 8
  let ssimSum = 0
  let blocks = 0
  for (let by = 0; by + block <= gridHeight; by += block) {
    for (let bx = 0; bx + block <= gridWidth; bx += block) {
      let sumA = 0
      let sumB = 0
      const m = block * block
      for (let dy = 0; dy < block; dy++) {
        const row = (by + dy) * gridWidth + bx
        for (let dx = 0; dx < block; dx++) {
          sumA += a[row + dx]
          sumB += b[row + dx]
        }
      }
      const muA = sumA / m
      const muB = sumB / m
      let varA = 0
      let varB = 0
      let cov = 0
      for (let dy = 0; dy < block; dy++) {
        const row = (by + dy) * gridWidth + bx
        for (let dx = 0; dx < block; dx++) {
          const da = a[row + dx] - muA
          const db = b[row + dx] - muB
          varA += da * da
          varB += db * db
          cov += da * db
        }
      }
      varA /= m
      varB /= m
      cov /= m
      const num = (2 * muA * muB + c1) * (2 * cov + c2)
      const den = (muA * muA + muB * muB + c1) * (varA + varB + c2)
      ssimSum += den === 0 ? 1 : num / den
      blocks++
    }
  }
  const ssim = blocks > 0 ? ssimSum / blocks : 0
  return {
    grid: { width: gridWidth, height: gridHeight },
    meanAbsDiff: round(meanAbsDiff, 2),
    ssim: round(ssim, 4),
  }
}

/**
 * Evaluate whether a host-side preview capture actually renders matching child-session
 * content rather than a blank, black, white, or unrelated surface.
 */
export async function evaluatePreviewVisibility(options) {
  const {
    hostImage,
    childImage,
    hostClientInset,
    childRegionOnDesktop,
    childDesktopSize = { width: 1920, height: 1080 },
    hostDesktopName,
    minVariance = DEFAULT_MIN_VARIANCE,
    maxMad = DEFAULT_MAX_MAD,
    minSsim = DEFAULT_MIN_SSIM,
  } = options

  const isRealUserDesktop = typeof hostDesktopName === 'string' && hostDesktopName.toLowerCase() === 'default'
  const environmentKind = hostDesktopName === undefined
    ? 'unknown'
    : isRealUserDesktop
      ? 'real-user-desktop'
      : 'sandboxed-or-non-default'

  const client = await extractClientRegion(hostImage, hostClientInset)
  const hostStats = await measureGrayscaleStats(client.buffer, minVariance)

  let childStats = null
  let similarity = null
  let comparisonMode = 'none'

  if (childImage) {
    childStats = await measureGrayscaleStats(childImage, minVariance)
    let hostCompareBuffer = client.buffer
    if (childRegionOnDesktop && childDesktopSize?.width > 0 && childDesktopSize?.height > 0) {
      comparisonMode = 'projected-window-subregion'
      const cw = client.clientRect.width
      const ch = client.clientRect.height
      const sx = cw / childDesktopSize.width
      const sy = ch / childDesktopSize.height
      const left = Math.max(0, Math.min(cw - 2, Math.round(childRegionOnDesktop.x * sx)))
      const top = Math.max(0, Math.min(ch - 2, Math.round(childRegionOnDesktop.y * sy)))
      const width = Math.max(2, Math.min(cw - left, Math.round(childRegionOnDesktop.width * sx)))
      const height = Math.max(2, Math.min(ch - top, Math.round(childRegionOnDesktop.height * sy)))
      hostCompareBuffer = await sharp(client.buffer)
        .extract({ left, top, width, height })
        .png()
        .toBuffer()
    } else {
      comparisonMode = 'full-client-vs-child'
    }
    similarity = await compareGrayscaleSimilarity(hostCompareBuffer, childImage)
  }

  let visibleContentPassed = false
  let reason = 'ok'

  if (hostStats.isSolid) {
    visibleContentPassed = false
    reason = hostStats.classification // solid-black | solid-white | solid-color
  } else if (!childImage) {
    visibleContentPassed = false
    reason = 'missing-child-reference'
  } else if (childStats.isSolid) {
    visibleContentPassed = false
    reason = `reference-${childStats.classification}`
  } else if (similarity.meanAbsDiff > maxMad || similarity.ssim < minSsim) {
    visibleContentPassed = false
    reason = 'content-mismatch'
  } else {
    visibleContentPassed = true
    reason = 'matched'
  }

  let verdict
  if (!visibleContentPassed) {
    verdict = reason === 'missing-child-reference' ? 'inconclusive' : 'fail'
  } else if (environmentKind === 'real-user-desktop') {
    verdict = 'pass-real-desktop'
  } else if (environmentKind === 'sandboxed-or-non-default') {
    verdict = 'pass-controlled-sandbox'
  } else {
    verdict = 'inconclusive'
  }

  return {
    verdict,
    visibleContentPassed,
    realDesktopVerified: verdict === 'pass-real-desktop',
    environmentKind,
    hostDesktopName: hostDesktopName ?? null,
    reason,
    comparisonMode,
    thresholds: { minVariance, maxMad, minSsim },
    hostOriginalSize: client.originalSize,
    hostClientRect: client.clientRect,
    hostStats,
    childStats,
    similarity,
  }
}

/**
 * Re-evaluate an existing evidence JSON directory (e.g., evidence/live-preview-final)
 * using the strict content-variance and similarity evaluator.
 */
export async function rejudgeLivePreviewEvidence(evidenceJsonPath) {
  const absPath = resolve(evidenceJsonPath)
  const dir = dirname(absPath)
  const raw = JSON.parse(await readFile(absPath, 'utf8'))
  const hostDesktopName = raw.environment?.hostDesktopName
  const childDesktopSize = raw.steps?.phaseA_hidden?.pipDisplay?.actual ?? { width: 1920, height: 1080 }
  // DesktopFixture.cs places its form at (250, 100) with size 900x680 on the 1920x1080 child desktop.
  const childRegionOnDesktop = { x: 250, y: 100, width: 900, height: 680 }

  const pairs = [
    { name: 'host-preview-visible-1', hostFile: 'host-preview-visible-1.png', childFile: 'child-fixture-before-click.png' },
    { name: 'host-preview-after-min-restore', hostFile: 'host-preview-after-min-restore.png', childFile: 'child-fixture-after-click.png' },
    { name: 'host-preview-after-x-reopen', hostFile: 'host-preview-after-x-reopen.png', childFile: 'child-fixture-after-click.png' },
  ]

  const checks = []
  for (const pair of pairs) {
    const hostPath = join(dir, pair.hostFile)
    const childPath = join(dir, pair.childFile)
    const [hostImage, childImage] = await Promise.all([
      readFile(hostPath),
      readFile(childPath).catch(() => undefined),
    ])
    const evaluation = await evaluatePreviewVisibility({
      hostImage,
      childImage,
      childRegionOnDesktop,
      childDesktopSize,
      hostDesktopName,
    })
    checks.push({ name: pair.name, hostFile: pair.hostFile, childFile: pair.childFile, ...evaluation })
  }

  const allContentPassed = checks.every(c => c.visibleContentPassed)
  const allRealDesktopPassed = checks.every(c => c.realDesktopVerified)
  return {
    evaluatedAt: new Date().toISOString(),
    sourceEvidence: absPath,
    priorRecordedPassed: raw.passed,
    hostDesktopName: hostDesktopName ?? null,
    overallVerdict: allRealDesktopPassed ? 'pass-real-desktop' : allContentPassed ? 'pass-controlled-sandbox' : 'fail',
    allContentPassed,
    allRealDesktopPassed,
    summary: allRealDesktopPassed
      ? 'All host preview captures show matching non-solid child content on the real Default desktop.'
      : !allContentPassed
        ? `Rejected prior passed=${raw.passed}: host preview captures failed content visibility (${checks.map(c => `${c.name}:${c.reason}`).join(', ')}).`
        : `Content matched only in non-default/sandboxed desktop (${hostDesktopName}); cannot count as real-desktop pass.`,
    checks,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const flagIdx = process.argv.indexOf('--rejudge')
  if (flagIdx !== -1) {
    const target = process.argv[flagIdx + 1]
    if (!target) throw new Error('--rejudge requires a path to live-preview-evidence.json')
    const outIdx = process.argv.indexOf('--out')
    const outFile = outIdx !== -1 ? process.argv[outIdx + 1] : undefined
    const report = await rejudgeLivePreviewEvidence(target)
    const json = JSON.stringify(report, null, 2) + '\n'
    if (outFile) await writeFile(resolve(outFile), json)
    console.log(json)
    if (!report.allRealDesktopPassed) process.exitCode = 1
  }
}
