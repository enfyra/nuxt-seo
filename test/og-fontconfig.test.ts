import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureChromiumFontconfig } from '../src/runtime/server/utils/og-fontconfig'

function buildTarEntry(filePath: string, body: string): Buffer {
  const header = Buffer.alloc(512, 0)
  Buffer.from(filePath, 'utf8').copy(header, 0, 0, 100)
  Buffer.from('0000644\0', 'ascii').copy(header, 100)
  Buffer.from('0000000\0', 'ascii').copy(header, 108)
  Buffer.from('0000000\0', 'ascii').copy(header, 116)
  const payload = Buffer.from(body, 'utf8')
  Buffer.from(`${payload.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124)
  Buffer.from('00000000000\0', 'ascii').copy(header, 136)
  Buffer.from('        ', 'ascii').copy(header, 148)
  header[156] = 48
  Buffer.from('ustar\0', 'ascii').copy(header, 257)
  Buffer.from('00', 'ascii').copy(header, 263)
  let checksum = 0
  for (const byte of header) checksum += byte
  Buffer.from(`${checksum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148)
  const padding = (512 - (payload.length % 512)) % 512
  return Buffer.concat([header, payload, Buffer.alloc(padding, 0)])
}

function buildArchive(entries: Array<{ path: string, body: string }>): Buffer {
  const blocks = entries.map(entry => buildTarEntry(entry.path, entry.body))
  blocks.push(Buffer.alloc(1024, 0))
  return brotliCompressSync(Buffer.concat(blocks))
}

describe('ensureChromiumFontconfig', () => {
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'nuxt-seo-fontconfig-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.resetModules()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  })

  it('extracts bundled @sparticuz/chromium fonts and writes XML fontconfig when system fontconfig is missing', async () => {
    const cacheRoot = join(directory, 'cache')
    const missingSystemConf = join(directory, 'no-etc-fonts.conf')

    const result = await ensureChromiumFontconfig({
      cacheRoot,
      env: {},
      systemFontconfigPath: missingSystemConf,
    })

    expect(result.FONTCONFIG_PATH).toBe(join(cacheRoot, '.fonts'))
    expect(result.FONTCONFIG_FILE).toBe(join(cacheRoot, '.fonts', 'fonts.conf'))
    const xml = await readFile(result.FONTCONFIG_FILE!, 'utf8')
    expect(xml).toContain(`<dir>${join(cacheRoot, '.fonts', 'ttf')}</dir>`)
    expect(xml).toContain(`<cachedir>${join(cacheRoot, '.fonts', 'cache')}</cachedir>`)
    const extracted = await readdir(join(cacheRoot, '.fonts', 'ttf'))
    expect(extracted).toContain('OpenSans-Regular.ttf')

    const resolver = vi.fn(() => null)
    const reused = await ensureChromiumFontconfig({
      cacheRoot,
      env: {},
      systemFontconfigPath: missingSystemConf,
      resolveArchivePath: resolver,
    })
    expect(reused).toEqual(result)
    expect(resolver).not.toHaveBeenCalled()
  })

  it('skips extraction when system or explicit env fontconfig already exists', async () => {
    const cacheRoot = join(directory, 'cache')
    const existingConf = join(directory, 'existing.conf')
    await writeFile(existingConf, '<fontconfig></fontconfig>')

    expect(await ensureChromiumFontconfig({
      cacheRoot,
      env: { FONTCONFIG_FILE: existingConf },
      systemFontconfigPath: join(directory, 'missing.conf'),
    })).toEqual({})

    const existingDir = join(directory, 'fc-dir')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(existingDir, { recursive: true })
    await writeFile(join(existingDir, 'fonts.conf'), '<fontconfig></fontconfig>')

    expect(await ensureChromiumFontconfig({
      cacheRoot,
      env: { FONTCONFIG_PATH: existingDir },
      systemFontconfigPath: join(directory, 'missing.conf'),
    })).toEqual({})

    expect(await ensureChromiumFontconfig({
      cacheRoot,
      env: {},
      systemFontconfigPath: existingConf,
    })).toEqual({})

    expect(existsSync(join(cacheRoot, '.fonts'))).toBe(false)
  })

  it('ignores traversal, absolute, and non-font tar entries while extracting valid fonts', async () => {
    const archivePath = join(directory, 'synthetic.tar.br')
    await writeFile(archivePath, buildArchive([
      { path: '../evil.ttf', body: 'bad' },
      { path: '/etc/evil.ttf', body: 'bad' },
      { path: 'fonts/fonts.conf', body: 'skip' },
      { path: 'fonts/Open_Sans/Safe-Regular.ttf', body: 'TTFDATA' },
    ]))

    const cacheRoot = join(directory, 'cache')
    const result = await ensureChromiumFontconfig({
      cacheRoot,
      env: {},
      systemFontconfigPath: join(directory, 'missing.conf'),
      resolveArchivePath: () => archivePath,
    })

    expect(result.FONTCONFIG_FILE).toBe(join(cacheRoot, '.fonts', 'fonts.conf'))
    const files = await readdir(join(cacheRoot, '.fonts', 'ttf'))
    expect(files).toEqual(['Safe-Regular.ttf'])
    expect(await readFile(join(cacheRoot, '.fonts', 'ttf', 'Safe-Regular.ttf'), 'utf8')).toBe('TTFDATA')
    expect(existsSync(join(directory, 'evil.ttf'))).toBe(false)
  })

  it('passes extracted FONTCONFIG_FILE and FONTCONFIG_PATH to puppeteer.launch in production renderOgImage', async () => {
    const capturedOptions: Array<Record<string, unknown>> = []
    vi.doMock('puppeteer-core', () => ({
      default: {
        launch: async (opts: Record<string, unknown>) => {
          capturedOptions.push(opts)
          return {
            newPage: async () => ({
              setViewport: async () => {},
              setUserAgent: async () => {},
              goto: async () => ({ status: () => 200 }),
              evaluate: async () => {},
              addStyleTag: async () => {},
              screenshot: async () => Buffer.from('png'),
            }),
            close: async () => {},
          }
        },
      },
    }))
    vi.doMock('@sparticuz/chromium', () => ({
      default: { args: ['--no-sandbox'], executablePath: async () => '/tmp/chromium' },
    }))
    vi.doMock('sharp', () => ({
      default: (input: Buffer) => {
        const chain: Record<string, unknown> = {}
        for (const name of ['resize', 'webp', 'jpeg', 'png']) chain[name] = () => chain
        chain.toBuffer = async () => input
        return chain
      },
    }))
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>()
      return {
        ...actual,
        existsSync: (target: Parameters<typeof actual.existsSync>[0]) => {
          if (String(target) === '/etc/fonts/fonts.conf') return false
          return actual.existsSync(target)
        },
      }
    })
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        access: async (target: Parameters<typeof actual.access>[0]) => {
          if (String(target) === '/etc/fonts/fonts.conf') {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          }
          return actual.access(target)
        },
      }
    })

    const workspace = join(directory, 'app-cwd')
    vi.spyOn(process, 'cwd').mockReturnValue(workspace)
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('FONTCONFIG_FILE', '')
    vi.stubEnv('FONTCONFIG_PATH', '')

    const { renderOgImage } = await import('../src/runtime/server/utils/og-renderer')
    const buffer = await renderOgImage({
      origin: 'https://example.test',
      path: '/',
      facebook: false,
      config: { enabled: true },
    })

    expect(buffer.toString()).toBe('png')
    expect(capturedOptions).toHaveLength(1)
    const launchEnv = capturedOptions[0]!.env as Record<string, string | undefined>
    expect(launchEnv.FONTCONFIG_PATH).toBe(join(workspace, '.enfyra-og-cache', '.fonts'))
    expect(launchEnv.FONTCONFIG_FILE).toBe(join(workspace, '.enfyra-og-cache', '.fonts', 'fonts.conf'))
    expect(existsSync(launchEnv.FONTCONFIG_FILE!)).toBe(true)

    const existingConf = join(directory, 'existing-launch.conf')
    await writeFile(existingConf, '<fontconfig></fontconfig>')
    vi.stubEnv('FONTCONFIG_FILE', existingConf)
    await renderOgImage({
      origin: 'https://example.test',
      path: '/existing',
      facebook: false,
      config: { enabled: true },
    })
    expect(capturedOptions[1]!.env).toBeUndefined()
  })
})
