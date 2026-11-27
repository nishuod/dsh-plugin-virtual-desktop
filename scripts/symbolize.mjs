import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_MAP = new Map([...B64].map((ch, idx) => [ch, idx]))

function decodeVlqSegment(segment) {
  const values = []
  let index = 0
  while (index < segment.length) {
    let result = 0
    let shift = 0
    let continuation = true
    while (continuation) {
      if (index >= segment.length) throw new Error('Malformed VLQ segment')
      const digit = B64_MAP.get(segment[index++])
      if (digit === undefined) throw new Error(`Invalid base64 VLQ char: ${segment[index - 1]}`)
      continuation = (digit & 32) !== 0
      result += (digit & 31) << shift
      shift += 5
    }
    const negative = (result & 1) === 1
    const magnitude = result >> 1
    values.push(negative ? -magnitude : magnitude)
  }
  return values
}

export function decodeSourceMap(rawMap) {
  const map = typeof rawMap === 'string' ? JSON.parse(rawMap) : rawMap
  const sources = Array.isArray(map.sources) ? map.sources : []
  const names = Array.isArray(map.names) ? map.names : []
  const lines = []
  let sourceIndex = 0
  let sourceLine = 0
  let sourceColumn = 0
  let nameIndex = 0

  for (const rawLine of String(map.mappings ?? '').split(';')) {
    const segments = []
    let generatedColumn = 0
    if (rawLine.length > 0) {
      for (const rawSeg of rawLine.split(',')) {
        if (!rawSeg) continue
        const fields = decodeVlqSegment(rawSeg)
        generatedColumn += fields[0]
        if (fields.length >= 4) {
          sourceIndex += fields[1]
          sourceLine += fields[2]
          sourceColumn += fields[3]
          let name
          if (fields.length >= 5) {
            nameIndex += fields[4]
            name = names[nameIndex]
          }
          segments.push({
            generatedColumn,
            source: sources[sourceIndex] ?? '<unknown>',
            line: sourceLine + 1,
            column: sourceColumn + 1,
            ...(name ? { name } : {}),
          })
        }
      }
    }
    lines.push(segments)
  }
  return { lines, sources, names }
}

export function lookupPosition(decoded, generatedLine, generatedColumn) {
  const lineIndex = generatedLine - 1
  if (lineIndex < 0 || lineIndex >= decoded.lines.length) return null
  const segments = decoded.lines[lineIndex]
  if (!segments.length) return null
  const targetCol = Math.max(0, generatedColumn - 1)
  let best = segments[0]
  for (const seg of segments) {
    if (seg.generatedColumn <= targetCol) best = seg
    else break
  }
  const normalizedSource = best.source.replace(/^(\.\.[\\/])+/, '').replace(/\\/g, '/')
  return {
    source: normalizedSource,
    line: best.line,
    column: best.column,
    ...(best.name ? { name: best.name } : {}),
  }
}

const FRAME_PATTERN = /((?:file:\/\/\/)?(?:[A-Za-z]:)?[^\s():]*?[\\/]lib[\\/]([A-Za-z0-9._-]+\.js)|(?:^|[\s(])(lib[\\/]([A-Za-z0-9._-]+\.js))):(\d+):(\d+)/g

export async function symbolizeStack(stackText, mapDir = resolve('artifacts/sourcemaps')) {
  const cache = new Map()
  async function loadMap(jsFile) {
    if (cache.has(jsFile)) return cache.get(jsFile)
    const candidates = [
      join(mapDir, `${jsFile}.map`),
      resolve('lib', `${jsFile}.map`),
    ]
    for (const candidate of candidates) {
      try {
        const parsed = decodeSourceMap(await readFile(candidate, 'utf8'))
        cache.set(jsFile, parsed)
        return parsed
      } catch {}
    }
    cache.set(jsFile, null)
    return null
  }

  const frames = []
  const outputLines = []
  for (const line of String(stackText).split(/\r?\n/)) {
    let rewritten = line
    const matches = [...line.matchAll(FRAME_PATTERN)]
    for (const match of matches) {
      const jsFile = basename(match[2] ?? match[4])
      const genLine = Number(match[5])
      const genCol = Number(match[6])
      const decoded = await loadMap(jsFile)
      if (!decoded) continue
      const mapped = lookupPosition(decoded, genLine, genCol)
      if (!mapped) continue
      const originalTarget = `${mapped.source}:${mapped.line}:${mapped.column}`
      const fullLoc = `${match[1] ?? match[3]}:${genLine}:${genCol}`
      rewritten = rewritten.replace(fullLoc, `${originalTarget} /* ${jsFile}:${genLine}:${genCol} */`)
      frames.push({
        generated: { file: jsFile, line: genLine, column: genCol },
        original: mapped,
      })
    }
    outputLines.push(rewritten)
  }
  return { text: outputLines.join('\n'), frames }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  let mapDir = resolve('artifacts/sourcemaps')
  let stackText = ''
  let filePath = ''
  let asJson = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--map-dir' && args[i + 1]) { mapDir = resolve(args[++i]) }
    else if (args[i] === '--stack' && args[i + 1]) { stackText = args[++i] }
    else if (args[i] === '--file' && args[i + 1]) { filePath = args[++i] }
    else if (args[i] === '--json') { asJson = true }
  }
  if (filePath) {
    stackText = await readFile(filePath, 'utf8')
  } else if (!stackText && !process.stdin.isTTY) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    stackText = Buffer.concat(chunks).toString('utf8')
  }
  if (!stackText.trim()) {
    console.error('Usage: node scripts/symbolize.mjs [--map-dir <dir>] [--file <stack.txt> | --stack "<trace>" | < stdin] [--json]')
    process.exit(1)
  }
  const result = await symbolizeStack(stackText, mapDir)
  if (asJson) console.log(JSON.stringify(result, null, 2))
  else console.log(result.text)
}
