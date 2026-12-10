/*
 * SKRIP UJI ASAP AGREGASI PORTAL (mcp/smoke-portals.ts)
 *
 * PERAN FILE
 * Skrip yang dijalankan manual dari terminal (bukan bagian server) untuk membuktikan secara empiris bahwa agregasi multi-portal bekerja: memanggil `aggregateJobs` untuk beberapa kata kunci, merangkum hasil per sumber
 * (jumlah diambil, lolos saring, galat, latensi, contoh lowongan), lalu menulis berkas bukti JSON. Opsional: menguji jalur MCP (menyalakan server MCP lewat stdio dan memanggil tool), dan menyimpan hasil ke tabel `jobs`.
 * Cara pakai (dari komentar di dalam file): `npm run smoke:portals` dengan opsi `--platforms`, `--keywords`, `--location`, `--via-mcp`, `--persist`.
 *
 * POSISI DI ALUR APPLIFY
 * - Tidak dipanggil oleh aplikasi. Skrip `smoke:portals` di package.json menjalankannya lewat `tsx`.
 * - Memanggil: `mcpRegistry` (services/mcp-registry.ts), `aggregateJobs` (services/job-aggregation.service.ts), dan bila `--persist`: `ingestJobs` (services/job-ingest.service.ts) dengan klien Supabase memakai SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY dari `.env`.
 * - Bila `--via-mcp`: memakai SDK MCP (`Client`, `StdioClientTransport`) untuk menjalankan mcp/server.ts sebagai proses anak dan memanggil tool `search_all_platforms`.
 * - Keluaran: berkas `proof-aggregation-<waktu>.json` dan `proof-aggregation-latest.json` di folder uat/aggregation (satu tingkat di atas folder backend: project/uat/aggregation).
 *
 * ANALOGI LARAVEL
 * Seperti perintah Artisan buatan sendiri (`php artisan smoke:portals`) yang memanggil layanan dan mencetak ringkasan; bukan route HTTP.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Mengapa ada skrip ini?" Agar setiap angka klaim (berapa sumber berhasil, berapa lowongan unik) dapat ditelusuri ke lowongan asli lewat URL-nya, dengan bukti yang disimpan sebagai JSON.
 * - "Apa risiko `--persist`?" Opsi itu menulis ke tabel `jobs` pada database yang ditunjuk `.env`. Jangan dijalankan terhadap database produksi tanpa disengaja; tanpa opsi itu skrip hanya membaca dari portal.
 */
import 'dotenv/config'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mcpRegistry } from '../services/mcp-registry.js'
import { aggregateJobs, AggregateResult } from '../services/job-aggregation.service.js'

/**
 * Smoke test & bukti empiris agregasi multi-portal.
 *
 *   npm run smoke:portals                         # semua sumber non-browser, 4 kata kunci
 *   npm run smoke:portals -- --platforms kalibrr,jobstreet --keywords "data analyst"
 *   npm run smoke:portals -- --via-mcp            # + uji jalur MCP (spawn server stdio, panggil tool)
 *   npm run smoke:portals -- --persist            # + simpan hasil ke tabel jobs (butuh SUPABASE_* di .env)
 *
 * Output: project/uat/aggregation/proof-aggregation-<timestamp>.json (+ salinan proof-aggregation-latest.json)
 * Berisi per sumber: papan yang dicoba, jumlah diambil, lolos filter, error, latensi, dan contoh lowongan
 * (judul, perusahaan, lokasi, URL) sehingga setiap angka bisa ditelusuri ke URL lowongan aslinya.
 */

// Folder tempat file ini berada. `import.meta.url` = alamat berkas modul ini (pengganti `__dirname` pada modul ES); `fileURLToPath` mengubahnya menjadi jalur biasa; `dirname` mengambil foldernya.
const here = dirname(fileURLToPath(import.meta.url))
// Argumen baris perintah: `process.argv` berisi [node, skrip, ...argumen], jadi `slice(2)` mengambil argumen pengguna saja.
const args = process.argv.slice(2)
// Pembaca opsi bernilai: cari `--<nama>` di argumen dan kembalikan nilai sesudahnya (atau `undefined` bila tidak ada). Contoh: `--location Jakarta` memberi 'Jakarta'.
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
// Pembaca opsi saklar: benar bila `--<nama>` ada (tanpa nilai), mis. `--via-mcp` dan `--persist`.
const has = (name: string) => args.includes(`--${name}`)

// Kumpulan kata kunci yang diuji: dari `--keywords` (dipisah tanda `|`) atau empat kata kunci bawaan. `?.` = hanya bila opsinya ada; `??` = nilai kanan bila kiri null/undefined. `PLATFORMS` (daftar sumber, dipisah koma, kosong = semua sumber bawaan non-browser) dan `LOCATION` (bawaan 'Indonesia') di bawahnya dibaca dengan cara yang sama.
const KEYWORD_SETS = arg('keywords')?.split('|') ?? ['software engineer', 'data analyst', 'marketing', 'accounting']
const PLATFORMS = arg('platforms')?.split(',').map((s) => s.trim()).filter(Boolean)
const LOCATION = arg('location') ?? 'Indonesia'

// Menguji jalur MCP end-to-end: menyalakan server MCP sebagai proses anak (stdio), menyambungkan klien MCP, membaca daftar tool, memanggil `search_all_platforms` dengan kata kunci pertama, mengukur waktu sambung dan panggilan, lalu merangkum hasilnya. Ini jalur yang dipakai worker saat mencari lowongan.
async function viaMcp() {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const backendRoot = resolve(here, '..')
  // Transport stdio: menjalankan `tsx mcp/server.ts` sebagai proses anak dan berbicara lewat input/output standar. Env penuh diteruskan (proxy, JOB_BOARDS_CONFIG, GLINTS_BROWSER_FALLBACK) karena bawaan SDK hanya meneruskan sebagian kecil variabel. `stderr: 'ignore'` membuang log proses anak.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(backendRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(backendRoot, 'mcp', 'server.ts')],
    cwd: backendRoot,
    // Teruskan env penuh (proxy, JOB_BOARDS_CONFIG, GLINTS_BROWSER_FALLBACK) — default SDK hanya meneruskan PATH/HOME dkk.
    env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
    stderr: 'ignore',
  })
  const client = new Client({ name: 'applify-smoke', version: '1.0.0' })
  const t0 = Date.now()
  await client.connect(transport)
  const tools = await client.listTools()
  const t1 = Date.now()
  // Memanggil tool MCP `search_all_platforms` dengan kata kunci, lokasi, daftar platform, dan batas 10 lowongan per sumber. Jawaban berupa teks JSON pada `content[0].text`, di-parse di bawah.
  const res: any = await client.callTool({
    name: 'search_all_platforms',
    arguments: { keywords: KEYWORD_SETS[0], location: LOCATION, platforms: PLATFORMS, limitPerSource: 10 },
  })
  const t2 = Date.now()
  await client.close()
  const text = res?.content?.[0]?.text ?? '{}'
  const parsed = JSON.parse(text)
  return {
    tools: tools.tools.map((t) => t.name),
    connectAndListMs: t1 - t0,
    callMs: t2 - t1,
    keywords: KEYWORD_SETS[0],
    total: parsed.total,
    perSource: (parsed.stats ?? []).map((s: any) => ({ platform: s.platform, afterFilter: s.afterFilter, errors: s.errors.length })),
  }
}

// Fungsi utama. Alur: (1) untuk tiap kata kunci panggil `aggregateJobs` (batas 25 per sumber) dan, bila `--persist`, simpan ke database; (2) rangkum per sumber lintas kata kunci; (3) susun objek bukti `proof`; (4) tulis JSON ke folder uat/aggregation; (5) cetak ringkasan.
async function main() {
  const startedAt = new Date()
  console.log(`Sumber terdaftar: ${mcpRegistry.list().join(', ')}`)
  const runs: Array<{ keywords: string; result: AggregateResult; ingest?: any }> = []

  for (const keywords of KEYWORD_SETS) {
    // Menjalankan agregasi sungguhan ke portal (lewat registry in-process, bukan lewat server MCP). `result` berisi daftar lowongan dan statistik per sumber (`stats`: diambil, lolos saring, galat, latensi).
    const result = await aggregateJobs({ keywords, location: LOCATION, platforms: PLATFORMS, limitPerSource: 25 })
    let ingest: any
    // Hanya bila `--persist`: buat klien Supabase dengan kunci service-role dari `.env` dan simpan hasil lewat `ingestJobs` (menulis ke tabel `jobs`). Impor dinamis `await import(...)` memuat modul hanya saat dibutuhkan.
    if (has('persist')) {
      const { createClient } = await import('@supabase/supabase-js')
      const { ingestJobs } = await import('../services/job-ingest.service.js')
      const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
      ingest = await ingestJobs(sb, result.jobs)
    }
    runs.push({ keywords, result, ingest })
    const line = result.stats.map((s) => `${s.platform}=${s.afterFilter}${s.errors.length ? `(!${s.errors.length})` : ''}`).join('  ')
    console.log(`[${keywords}] total=${result.total} ${line} (${result.durationMs} ms)`)
  }

  // Ringkasan per sumber lintas semua kata kunci: jumlah diambil, jumlah lolos saring, jumlah kata kunci yang menghasilkan sesuatu, daftar galat (maksimum 8), latensi, dan contoh lowongan (maksimum 5). `??=` membuat entri baru bila belum ada.
  // Ringkasan per sumber lintas kata kunci
  const perSource: Record<string, any> = {}
  for (const run of runs) {
    for (const s of run.result.stats) {
      const agg = (perSource[s.platform] ??= {
        platform: s.platform, displayName: s.displayName, kind: s.kind, boards: s.boards,
        fetched: 0, kept: 0, runsWithResults: 0, errors: [] as string[], latencyMs: [] as number[], samples: [] as any[],
      })
      agg.fetched += s.fetched
      agg.kept += s.afterFilter
      if (s.afterFilter > 0) agg.runsWithResults++
      agg.latencyMs.push(s.ms)
      for (const e of s.errors) if (agg.errors.length < 8) agg.errors.push(`[${run.keywords}] ${e}`)
    }
    for (const j of run.result.jobs) {
      const agg = perSource[j.platform]
      if (agg && agg.samples.length < 5) {
        agg.samples.push({ keywords: run.keywords, title: j.title, company: j.company, location: j.location, url: j.url, relevance: j.relevance })
      }
    }
  }
  const sources = Object.values(perSource)
  const uniqueUrls = new Set(runs.flatMap((r) => r.result.jobs.map((j) => j.url)))

  // Objek bukti yang ditulis ke JSON: deskripsi, waktu, lingkungan (versi Node dan platform), kata kunci, ringkasan (sumber dicoba, sumber berhasil, lowongan unik berdasarkan URL, total lolos saring), detail per sumber, hasil uji MCP, dan hasil penyimpanan ke database bila diminta.
  const proof = {
    description: 'Bukti agregasi lowongan multi-portal Applify (klien MCP + filter lokasi + ranking relevansi deterministik).',
    generatedAt: new Date().toISOString(),
    startedAt: startedAt.toISOString(),
    environment: { node: process.version, platform: process.platform },
    location: LOCATION,
    keywordSets: KEYWORD_SETS,
    platformsRequested: PLATFORMS ?? 'default (semua non-browser)',
    summary: {
      sourcesTried: sources.length,
      sourcesWithResults: sources.filter((s: any) => s.kept > 0).length,
      uniqueVacancies: uniqueUrls.size,
      totalKeptAcrossRuns: sources.reduce((a: number, s: any) => a + s.kept, 0),
    },
    sources,
    viaMcp: has('via-mcp') ? await viaMcp().catch((e) => ({ error: String(e?.message ?? e) })) : 'tidak dijalankan (pakai --via-mcp)',
    ingest: has('persist') ? runs.map((r) => ({ keywords: r.keywords, ...r.ingest })) : 'tidak dijalankan (pakai --persist)',
  }

  // Folder keluaran: dua tingkat di atas folder mcp (yaitu project/), lalu `uat/aggregation`. `mkdirSync(..., { recursive: true })` membuatnya bila belum ada. Nama berkas memakai cap waktu (karakter `:` dan `.` diganti `-`), dan salinan `proof-aggregation-latest.json` selalu diperbarui.
  const outDir = resolve(here, '..', '..', 'uat', 'aggregation')
  mkdirSync(outDir, { recursive: true })
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-')
  const file = join(outDir, `proof-aggregation-${stamp}.json`)
  writeFileSync(file, JSON.stringify(proof, null, 2))
  writeFileSync(join(outDir, 'proof-aggregation-latest.json'), JSON.stringify(proof, null, 2))
  console.log(`\nSumber berhasil: ${proof.summary.sourcesWithResults}/${proof.summary.sourcesTried} · lowongan unik: ${proof.summary.uniqueVacancies}`)
  console.log(`Bukti tersimpan: ${file}`)
}

// Menjalankan `main()`; bila ada galat tak tertangani, cetak ke stderr dan keluar dengan kode 1 (menandakan gagal bagi shell atau CI).
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
