// STATUS BL-022: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { readFileSync } from 'node:fs'

/**
 * Data nyata Dealls untuk BL-005 dan BL-022 (diambil 4 Des 2026): jawaban API pencarian, halaman detail tiga lowongan,
 * dan baris tabel jobs production untuk lowongan yang sama. Lihat tests/fixtures/dealls-bl005/.
 */
const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/dealls-bl005/${name}`, import.meta.url), 'utf8'))

export const DEXA_KEY = 'software-quality-assurance-engineer-4~dexa-group'
export const BITHEALTH_ANALYST_KEY = 'data-analyst-92~bithealth'
export const BITHEALTH_AI_KEY = 'senior-ai-engineer-1~bithealth'

export const searchDocs: any[] = load('search-docs-2026-12-04.json').docs
const pageFixtures: Record<string, { nextData: unknown; jobPostingLd: unknown }> = load('pages-2026-12-04.json').pages
/** Baris `jobs` production (bentuk asli, sebelum kolom detail_state ada). Urutan: Dexa, BitHealth Data Analyst, BitHealth Senior AI. */
export const prodRows: Array<Record<string, any>> = load('jobs-rows-prod-2026-12-04.json').rows

export const pageUrl = (key: string) => `https://dealls.com/loker/${key}`

/** HTML halaman Dealls dari fixture: JSON-LD JobPosting dan __NEXT_DATA__, seperti halaman asli. */
export function pageHtml(key: string, mutate?: (nextData: any) => void): string {
  const p = pageFixtures[key]
  const nextData = JSON.parse(JSON.stringify(p.nextData))
  mutate?.(nextData)
  return (
    `<!DOCTYPE html><html lang="id"><head><script type="application/ld+json" data-next-head="">${JSON.stringify(p.jobPostingLd)}</script>` +
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></head><body><div id="__next"></div></body></html>`
  )
}

export interface FakePortal {
  impl: typeof fetch
  calls: string[]
}

/** fetch tiruan untuk halaman detail: URL lowongan -> HTML fixture; selain itu 404. `gate` menahan semua jawaban sampai dilepas. */
export function fakePortalFetch(opts: { status?: Record<string, number>; html?: Record<string, string>; gate?: Promise<void> } = {}): FakePortal {
  const calls: string[] = []
  const impl = (async (input: any) => {
    const url = String(input)
    calls.push(url)
    if (opts.gate) await opts.gate
    const key = Object.keys(pageFixtures).find((k) => pageUrl(k) === url)
    const status = (key && opts.status?.[key]) || (key ? 200 : 404)
    if (status !== 200) return new Response('x', { status })
    return new Response((key && opts.html?.[key]) ?? pageHtml(key!), { status: 200, headers: { 'content-type': 'text/html' } })
  }) as unknown as typeof fetch
  return { impl, calls }
}

/** Salinan baris production dengan penanda detail_state (seperti sesudah migrasi). */
export const withState = (row: Record<string, any>, detail_state: string | null) => ({ ...row, detail_state })
