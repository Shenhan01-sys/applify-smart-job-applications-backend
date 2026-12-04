import { isPublicHttpUrl } from './apply-channel.js'
import { verifyPublicUrlDns, type DnsLookupFn } from './public-url-dns.service.js'

// STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/off-portal-extract.test.ts) | E2E BELUM
/**
 * Pembaca metadata halaman lowongan untuk Impor Link Off-Portal (UAT-015 a).
 *
 * Dipakai hanya bila pengguna menempel tautan saja (atau teks sangat singkat) sehingga judul, perusahaan, dan lokasi
 * belum terbaca dari teks. Server membuka halaman publiknya satu kali dan membaca, berurutan:
 *   1. JSON-LD `JobPosting` (title, hiringOrganization.name, jobLocation, jobLocationType, description);
 *   2. OpenGraph (`og:title`, `og:site_name`, `og:description`) dan `<title>`, termasuk pola
 *      "Role @ Company", "Role - Company", "Role at Company", "Role | Company".
 *
 * Keamanan (SSRF): hanya `https:`, tanpa userinfo atau port khusus, host harus lolos `isPublicHttpUrl`, DNS di-resolve dan
 * semua alamatnya harus publik (`verifyPublicUrlDns`) SEBELUM setiap hop, redirect dikejar manual (maksimal 3, tiap hop
 * divalidasi ulang), batas waktu 5 detik untuk seluruh rantai, dan isi respons paling banyak 512 KB.
 * Semua kegagalan (timeout, 403, diblokir, bukan HTML, terlalu besar) mengembalikan null: pemanggil jatuh ke parser teks.
 * Fungsi ini tidak pernah melempar.
 */

export const PAGE_FETCH_TIMEOUT_MS = 5_000
export const PAGE_FETCH_MAX_BYTES = 512 * 1024
export const PAGE_FETCH_MAX_REDIRECTS = 3
const PAGE_DESCRIPTION_MAX_CHARS = 4_000

const USER_AGENT = 'Mozilla/5.0 (compatible; ApplifyBot/1.0; +https://applify-smart-job-applications.vercel.app)'

export type PageMetadataSource = 'json-ld' | 'opengraph' | 'title'

export interface JobPageMetadata {
  title: string | null
  company: string | null
  location: string | null
  description: string | null
  source: PageMetadataSource
}

export type JobPageFetcher = (url: string) => Promise<JobPageMetadata | null>

// ───────────────────────────────────────────────────────────── ekstraksi HTML

const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  rsquo: "'",
  lsquo: "'",
  ldquo: '"',
  rdquo: '"',
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' '
      try {
        return String.fromCodePoint(code)
      } catch {
        return ' '
      }
    }
    return ENTITY_MAP[body.toLowerCase()] ?? whole
  })
}

function tidy(value: string | null | undefined): string {
  return decodeHtmlEntities(String(value ?? ''))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** HTML deskripsi (JSON-LD / OG) menjadi teks polos dengan jeda baris di akhir blok. */
export function htmlToPlainText(html: string, maxChars: number = PAGE_DESCRIPTION_MAX_CHARS): string {
  const withBreaks = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]*>/g, ' ')
  return decodeHtmlEntities(withBreaks)
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, maxChars)
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  if (!m) return null
  return m[1] ?? m[2] ?? m[3] ?? null
}

function metaContent(html: string, key: string): string | null {
  const re = /<meta\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const tag = m[0]
    const k = attr(tag, 'property') ?? attr(tag, 'name')
    if (k && k.toLowerCase() === key) {
      const c = attr(tag, 'content')
      if (c !== null) return c
    }
  }
  return null
}

function jsonLdBlocks(html: string): unknown[] {
  const out: unknown[] = []
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const body = m[1].trim()
    if (!body) continue
    try {
      out.push(JSON.parse(body))
    } catch {
      /* blok rusak diabaikan */
    }
  }
  return out
}

function collectJobPostings(node: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (!node || depth > 4) return
  if (Array.isArray(node)) {
    for (const n of node) collectJobPostings(n, out, depth + 1)
    return
  }
  if (typeof node !== 'object') return
  const obj = node as Record<string, unknown>
  const type = obj['@type']
  const types = Array.isArray(type) ? type : [type]
  if (types.some((t) => t === 'JobPosting')) out.push(obj)
  if (obj['@graph']) collectJobPostings(obj['@graph'], out, depth + 1)
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function organizationName(org: unknown): string {
  if (typeof org === 'string') return tidy(org)
  if (Array.isArray(org)) return organizationName(org[0])
  if (org && typeof org === 'object') return tidy(asString((org as Record<string, unknown>).name))
  return ''
}

function placeToLocation(place: unknown): string {
  if (Array.isArray(place)) {
    const parts = place.map(placeToLocation).filter(Boolean)
    return [...new Set(parts)].slice(0, 3).join('; ')
  }
  if (typeof place === 'string') return tidy(place)
  if (!place || typeof place !== 'object') return ''
  const p = place as Record<string, unknown>
  const addr = p.address
  if (typeof addr === 'string') return tidy(addr)
  if (addr && typeof addr === 'object') {
    const a = addr as Record<string, unknown>
    const country = a.addressCountry && typeof a.addressCountry === 'object' ? asString((a.addressCountry as Record<string, unknown>).name) : asString(a.addressCountry)
    const parts = [asString(a.addressLocality), asString(a.addressRegion), country].map(tidy).filter(Boolean)
    const uniq = parts.filter((v, i) => parts.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
    return uniq.join(', ')
  }
  return tidy(asString(p.name))
}

function locationFromPosting(p: Record<string, unknown>): string | null {
  const physical = placeToLocation(p.jobLocation)
  const remote = String(p.jobLocationType ?? '').toUpperCase() === 'TELECOMMUTE'
  const reqs = p.applicantLocationRequirements
  const reqNames = (Array.isArray(reqs) ? reqs : reqs ? [reqs] : [])
    .map((r) => (r && typeof r === 'object' ? tidy(asString((r as Record<string, unknown>).name)) : ''))
    .filter(Boolean)
  if (remote) {
    const where = physical || reqNames.join(', ')
    return where ? `Remote (${where})` : 'Remote'
  }
  return physical || null
}

/**
 * Pecah judul halaman menjadi posisi dan perusahaan. Pola yang dikenal: "Role @ Company", "Role at Company",
 * "Role - Company", "Role | Company", dan "Role - Company | Career Page". Tanpa pola, seluruh teks dianggap posisi.
 */
export function splitTitleAndCompany(rawTitle: string, siteName?: string | null): { title: string; company: string | null } {
  let text = tidy(rawTitle)
  if (!text) return { title: '', company: null }
  // Buang akhiran generik halaman karier ("| Career Page", "| Careers", "- Jobs").
  text = text.replace(/\s*[|–—-]\s*(career page|careers?|jobs?|lowongan|karir|karier)\s*$/i, '').trim()
  const site = tidy(siteName)
  const sepPatterns: RegExp[] = [/^(.+?)\s+@\s+(.+)$/, /^(.+?)\s+at\s+(.+)$/i, /^(.+?)\s+[–—|-]\s+(.+)$/]
  for (const re of sepPatterns) {
    const m = re.exec(text)
    if (m && m[1].trim().length >= 2 && m[2].trim().length >= 2) {
      // "Role - Company | Extra": ambil bagian sebelum "|" berikutnya sebagai perusahaan.
      const company = m[2].split(/\s+\|\s+/)[0].trim()
      return { title: m[1].trim(), company: company || null }
    }
  }
  if (site && text.toLowerCase().endsWith(site.toLowerCase()) && text.length > site.length + 2) {
    const head = text.slice(0, text.length - site.length).replace(/[\s|–—-]+$/, '').trim()
    if (head) return { title: head, company: site }
  }
  return { title: text, company: site || null }
}

/** Baca metadata lowongan dari HTML. Null bila tidak ada judul yang bisa dipercaya. */
export function extractJobPageMetadata(html: string): JobPageMetadata | null {
  if (typeof html !== 'string' || !html.trim()) return null

  // Prioritas 1: JSON-LD JobPosting.
  const postings: Record<string, unknown>[] = []
  for (const block of jsonLdBlocks(html)) collectJobPostings(block, postings)
  for (const p of postings) {
    const title = tidy(asString(p.title))
    if (!title) continue
    const company = organizationName(p.hiringOrganization) || null
    const rawDesc = asString(p.description)
    const description = rawDesc ? htmlToPlainText(rawDesc) : ''
    return { title, company, location: locationFromPosting(p), description: description || null, source: 'json-ld' }
  }

  // Prioritas 2: OpenGraph dan <title>.
  const ogTitle = metaContent(html, 'og:title')
  const siteName = metaContent(html, 'og:site_name')
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? null
  const rawTitle = tidy(titleTag) || tidy(ogTitle)
  // Judul "@ Company" dari <title> lebih informatif daripada og:title yang kadang hanya berisi posisi.
  const candidate = /\s@\s|\sat\s|\s[–—|-]\s/i.test(tidy(titleTag)) ? tidy(titleTag) : tidy(ogTitle) || tidy(titleTag)
  if (!candidate && !rawTitle) return null
  const split = splitTitleAndCompany(candidate || rawTitle, siteName)
  if (!split.title) return null
  const ogDesc = metaContent(html, 'og:description') ?? metaContent(html, 'description')
  const description = ogDesc ? htmlToPlainText(ogDesc) : ''
  const source: PageMetadataSource = ogTitle ? 'opengraph' : 'title'
  return { title: split.title, company: split.company, location: null, description: description || null, source }
}

// ───────────────────────────────────────────────────────────── pengambilan aman

export interface PageFetchOptions {
  fetchImpl?: typeof fetch
  /** Hanya tes: pengganti DNS. Tanpa ini, fetch nyata selalu memeriksa DNS (anti rebinding). */
  dnsLookup?: DnsLookupFn
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
}

/** True bila URL aman untuk dibuka server: https saja, tanpa userinfo, tanpa port khusus, host publik. */
export function isSafePageFetchUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'https:') return false
  if (u.username || u.password) return false
  if (u.port && u.port !== '443') return false
  return isPublicHttpUrl(u.href)
}

async function readLimitedText(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  if (!res.body) {
    const t = await res.text()
    return Buffer.byteLength(t, 'utf8') > maxBytes ? null : t
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks))
}

/** Ambil HTML halaman publik dengan semua batas keamanan. Null pada kegagalan apa pun. */
export async function fetchPublicPageHtml(rawUrl: string, opts: PageFetchOptions = {}): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? PAGE_FETCH_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? PAGE_FETCH_MAX_BYTES
  const maxRedirects = opts.maxRedirects ?? PAGE_FETCH_MAX_REDIRECTS
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    let url = new URL(rawUrl)
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (!isSafePageFetchUrl(url.href)) return null
      // DNS dicek sebelum setiap hop pada fetch nyata, atau bila resolver disuntikkan (tes).
      if (opts.dnsLookup || fetchImpl === fetch) {
        const dns = await verifyPublicUrlDns(url.href, { lookup: opts.dnsLookup, timeoutMs: Math.min(timeoutMs, 4_000) })
        if (!dns.ok) return null
      }
      const res = await fetchImpl(url.href, {
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
        },
      })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!loc) return null
        url = new URL(loc, url)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return null
      }
      const type = (res.headers.get('content-type') ?? '').toLowerCase()
      if (type && !type.includes('html') && !type.includes('xml')) {
        await res.body?.cancel().catch(() => {})
        return null
      }
      return await readLimitedText(res, maxBytes)
    }
    return null
  } catch {
    return null
  }
}

/** Ambil halaman lowongan lalu baca metadatanya. Tidak pernah melempar. */
export async function fetchJobPageMetadata(rawUrl: string, opts: PageFetchOptions = {}): Promise<JobPageMetadata | null> {
  try {
    const html = await fetchPublicPageHtml(rawUrl, opts)
    return html ? extractJobPageMetadata(html) : null
  } catch {
    return null
  }
}

export function createJobPageFetcher(opts: PageFetchOptions = {}): JobPageFetcher {
  return (url) => fetchJobPageMetadata(url, opts)
}
