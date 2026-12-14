import { existsSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { brotliDecompress } from 'node:zlib'

const decompressBrotli = promisify(brotliDecompress)
const SAFE_FONT_FILENAME_RE = /^[\w.-]+\.(?:ttf|otf)$/i

export interface EnsureChromiumFontconfigOptions {
  cacheRoot?: string
  env?: NodeJS.ProcessEnv
  systemFontconfigPath?: string
  resolveArchivePath?: () => string | null
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  }
  catch {
    return false
  }
}

async function hasExtractedFonts(directory: string): Promise<boolean> {
  try {
    const entries = await readdir(directory)
    return entries.some(entry => SAFE_FONT_FILENAME_RE.test(entry))
  }
  catch {
    return false
  }
}

function defaultResolveArchivePath(): string | null {
  try {
    const require = createRequire(import.meta.url)
    let dir = dirname(require.resolve('@sparticuz/chromium'))
    for (let depth = 0; depth < 4; depth++) {
      const candidate = join(dir, 'bin', 'fonts.tar.br')
      if (existsSync(candidate)) return candidate
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  catch {
    // Fall through to output/working-directory lookups when bundled under Nitro.
  }
  for (const candidate of [
    join(process.cwd(), 'node_modules', '@sparticuz', 'chromium', 'bin', 'fonts.tar.br'),
    join(process.cwd(), '.output', 'server', 'node_modules', '@sparticuz', 'chromium', 'bin', 'fonts.tar.br'),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function readTarString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8')
}

function extractSafeTarFonts(tar: Buffer): Array<{ fileName: string, data: Buffer }> {
  const fonts: Array<{ fileName: string, data: Buffer }> = []
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const name = readTarString(header, 0, 100)
    const prefix = readTarString(header, 345, 500)
    const entryPath = prefix ? `${prefix}/${name}` : name
    const sizeText = readTarString(header, 124, 136).trim()
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0
    const typeFlag = header[156]
    offset += 512
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) break
    const data = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    const isRegularFile = typeFlag === 0 || typeFlag === 48
    if (!isRegularFile || size === 0) continue
    if (!entryPath || entryPath.startsWith('/') || entryPath.includes('\\')) continue
    if (entryPath.split('/').includes('..')) continue
    const fileName = basename(entryPath)
    if (!SAFE_FONT_FILENAME_RE.test(fileName)) continue
    fonts.push({ fileName, data })
  }
  return fonts
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&apos;')
}

async function writeFileAtomic(target: string, content: Buffer | string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content)
    await rename(temporary, target)
  }
  finally {
    await rm(temporary, { force: true })
  }
}

export async function ensureChromiumFontconfig(
  options: EnsureChromiumFontconfigOptions = {},
): Promise<Record<string, string>> {
  const env = options.env ?? process.env
  if (env.FONTCONFIG_FILE && await fileExists(env.FONTCONFIG_FILE)) return {}
  if (env.FONTCONFIG_PATH && await fileExists(join(env.FONTCONFIG_PATH, 'fonts.conf'))) return {}
  if (await fileExists(options.systemFontconfigPath ?? '/etc/fonts/fonts.conf')) return {}

  const cacheRoot = options.cacheRoot ?? join(process.cwd(), '.enfyra-og-cache')
  const fontsRoot = join(cacheRoot, '.fonts')
  const fontsDir = join(fontsRoot, 'ttf')
  const cacheDir = join(fontsRoot, 'cache')
  const confFile = join(fontsRoot, 'fonts.conf')

  if (await fileExists(confFile) && await hasExtractedFonts(fontsDir)) {
    return {
      FONTCONFIG_PATH: fontsRoot,
      FONTCONFIG_FILE: confFile,
    }
  }

  const archivePath = (options.resolveArchivePath ?? defaultResolveArchivePath)()
  if (!archivePath) return {}

  let fonts: Array<{ fileName: string, data: Buffer }>
  try {
    const compressed = await readFile(archivePath)
    const tar = await decompressBrotli(compressed)
    fonts = extractSafeTarFonts(tar)
  }
  catch {
    return {}
  }

  if (!fonts.length) return {}

  await mkdir(fontsDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  for (const font of fonts) {
    await writeFileAtomic(join(fontsDir, font.fileName), font.data)
  }

  const xml = [
    '<?xml version="1.0"?>',
    '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">',
    '<fontconfig>',
    `  <dir>${escapeXml(fontsDir)}</dir>`,
    `  <cachedir>${escapeXml(cacheDir)}</cachedir>`,
    '</fontconfig>',
    '',
  ].join('\n')
  await writeFileAtomic(confFile, xml)

  return {
    FONTCONFIG_PATH: fontsRoot,
    FONTCONFIG_FILE: confFile,
  }
}
