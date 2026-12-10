// STATUS BL-022: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// Helper (bukan tes): fixture data nyata Dealls (jawaban API pencarian, halaman detail, dan baris tabel jobs production) untuk tes detail lowongan.
// Dipakai oleh tes status detail lowongan dan tes ingest detail lowongan (unit dan integrasi). Fixture JSON ada di tests/fixtures (subfolder khusus Dealls) dan tidak diubah.
// Konsep: fixture = data contoh tetap yang dibaca tes (padanan factory/seeder di Laravel, tetapi diambil dari data nyata agar bentuknya sama dengan produksi).
import { readFileSync } from 'node:fs'  // readFileSync: membaca file JSON fixture sebagai teks

/**
 * Data nyata Dealls untuk BL-005 dan BL-022 (diambil 4 Des 2026): jawaban API pencarian, halaman detail tiga lowongan,
 * dan baris tabel jobs production untuk lowongan yang sama. Lihat tests/fixtures/dealls-bl005/.
 */
const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/dealls-bl005/${name}`, import.meta.url), 'utf8'))  // load(nama): baca file JSON dari folder fixture lalu parse

export const DEXA_KEY = 'software-quality-assurance-engineer-4~dexa-group'  // kunci lowongan Dealls (QA Engineer di Dexa Group)
export const BITHEALTH_ANALYST_KEY = 'data-analyst-92~bithealth'  // kunci lowongan Data Analyst di BitHealth
export const BITHEALTH_AI_KEY = 'senior-ai-engineer-1~bithealth'  // kunci lowongan Senior AI Engineer di BitHealth

export const searchDocs: any[] = load('search-docs-2026-12-04.json').docs  // hasil API pencarian: array dokumen lowongan
const pageFixtures: Record<string, { nextData: unknown; jobPostingLd: unknown }> = load('pages-2026-12-04.json').pages  // isi halaman detail per kunci: __NEXT_DATA__ dan JSON-LD JobPosting
/** Baris `jobs` production (bentuk asli, sebelum kolom detail_state ada). Urutan: Dexa, BitHealth Data Analyst, BitHealth Senior AI. */
export const prodRows: Array<Record<string, any>> = load('jobs-rows-prod-2026-12-04.json').rows  // baris tabel jobs di production

export const pageUrl = (key: string) => `https://dealls.com/loker/${key}`  // pageUrl: URL halaman lowongan dari kuncinya

/** HTML halaman Dealls dari fixture: JSON-LD JobPosting dan __NEXT_DATA__, seperti halaman asli. */
// pageHtml: merakit HTML halaman Dealls dari fixture; `mutate` boleh mengubah data sebelum dimasukkan (untuk membuat kasus uji khusus).
export function pageHtml(key: string, mutate?: (nextData: any) => void): string {
  const p = pageFixtures[key]  // ambil fixture halaman
  const nextData = JSON.parse(JSON.stringify(p.nextData))  // salinan dalam agar fixture asli tidak berubah
  mutate?.(nextData)  // terapkan ubahan bila ada
  return (  // gabungkan dua script: JSON-LD JobPosting dan __NEXT_DATA__ seperti halaman asli
    `<!DOCTYPE html><html lang="id"><head><script type="application/ld+json" data-next-head="">${JSON.stringify(p.jobPostingLd)}</script>` +
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></head><body><div id="__next"></div></body></html>`
  )
}

export interface FakePortal {  // bentuk hasil fetch palsu: fungsi fetch dan daftar URL yang dipanggil
  impl: typeof fetch
  calls: string[]
}

/** fetch tiruan untuk halaman detail: URL lowongan -> HTML fixture; selain itu 404. `gate` menahan semua jawaban sampai dilepas. */
// fakePortalFetch: pengganti fetch untuk portal; URL yang dikenal dijawab HTML fixture, selain itu 404. `gate` menahan jawaban sampai dilepas.
export function fakePortalFetch(opts: { status?: Record<string, number>; html?: Record<string, string>; gate?: Promise<void> } = {}): FakePortal {
  const calls: string[] = []  // daftar URL yang diminta (untuk assert)
  const impl = (async (input: any) => {  // fungsi fetch palsu
    const url = String(input)  // ubah input menjadi string URL
    calls.push(url)  // catat panggilan
    if (opts.gate) await opts.gate  // tunggu gerbang bila ada (meniru jaringan lambat)
    const key = Object.keys(pageFixtures).find((k) => pageUrl(k) === url)  // cari kunci fixture yang URL-nya cocok
    const status = (key && opts.status?.[key]) || (key ? 200 : 404)  // status: pilihan tes, 200 bila dikenal, 404 bila tidak
    if (status !== 200) return new Response('x', { status })  // status bukan 200: balas teks singkat
    return new Response((key && opts.html?.[key]) ?? pageHtml(key!), { status: 200, headers: { 'content-type': 'text/html' } })  // status 200: balas HTML (ditimpa tes atau dari fixture)
  }) as unknown as typeof fetch
  return { impl, calls }  // kembalikan fungsi dan catatan panggilan
}

/** Salinan baris production dengan penanda detail_state (seperti sesudah migrasi). */
export const withState = (row: Record<string, any>, detail_state: string | null) => ({ ...row, detail_state })  // withState: salinan baris production dengan kolom detail_state ditambahkan
