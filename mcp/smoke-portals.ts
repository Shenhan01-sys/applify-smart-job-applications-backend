// KONSEP MCP (Model Context Protocol): protokol terbuka (diprakarsai Anthropic) supaya aplikasi AI memanggil kemampuan
// luar lewat antarmuka seragam. Server MCP memajang sekumpulan "tool" (fungsi bernama beserta skema parameternya, mirip
// endpoint API plus validasinya). Klien MCP (agen AI atau worker) meminta daftar tool lalu memanggilnya. Di Applify,
// tiap portal lowongan punya satu kelas klien (adapter) yang mengambil data dari API portal itu; kelas ini dipakai
// langsung oleh backend lewat services/mcp-registry.ts dan juga dibungkus oleh server MCP sungguhan di mcp/server.ts
// sebagai tool search_jobs, search_all_platforms, get_job_details, dan list_platforms. Jadi file ini lapisan adapter di
// balik tool, bukan server MCP-nya. Khusus file ini: `viaMcp()` memerankan KLIEN MCP. Ia menyalakan server MCP
// (mcp/server.ts) sebagai proses anak, tersambung lewat stdio (input/output standar), meminta daftar tool (`listTools`),
// lalu memanggil tool `search_all_platforms` (`callTool`). Ini skrip bantu pengembangan dan UAT, bukan bagian aplikasi
// yang berjalan di production.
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
import 'dotenv/config'  // memuat file `.env` ke `process.env` (dotenv: setara `.env` yang dibaca otomatis oleh Laravel)
import { mkdirSync, writeFileSync } from 'node:fs'  // `mkdirSync` membuat folder, `writeFileSync` menulis berkas (modul `fs` bawaan Node)
import { dirname, join, resolve } from 'node:path'  // `dirname`, `join`, `resolve`: utilitas path berkas bawaan Node
import { fileURLToPath } from 'node:url'  // `fileURLToPath` mengubah `import.meta.url` (alamat modul ini) menjadi path berkas
import { mcpRegistry } from '../services/mcp-registry.js'  // `mcpRegistry`: daftar semua klien portal terdaftar (services/mcp-registry.ts)
import { aggregateJobs, AggregateResult } from '../services/job-aggregation.service.js'  // `aggregateJobs`: pencarian lintas portal sekaligus; `AggregateResult` = tipe hasilnya (services/job-aggregation.service.ts)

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
const here = dirname(fileURLToPath(import.meta.url))  // folder tempat file skrip ini berada
// Argumen baris perintah: `process.argv` berisi [node, skrip, ...argumen], jadi `slice(2)` mengambil argumen pengguna saja.
const args = process.argv.slice(2)
// Pembaca opsi bernilai: cari `--<nama>` di argumen dan kembalikan nilai sesudahnya (atau `undefined` bila tidak ada). Contoh: `--location Jakarta` memberi 'Jakarta'.
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`)  // posisi opsi `--nama` di argumen (-1 bila tidak ada)
  return i >= 0 ? args[i + 1] : undefined  // bila ada, kembalikan argumen sesudahnya; kalau tidak, undefined
}
// Pembaca opsi saklar: benar bila `--<nama>` ada (tanpa nilai), mis. `--via-mcp` dan `--persist`.
const has = (name: string) => args.includes(`--${name}`)  // `includes` benar bila saklar ada di argumen

// Kumpulan kata kunci yang diuji: dari `--keywords` (dipisah tanda `|`) atau empat kata kunci bawaan. `?.` = hanya bila opsinya ada; `??` = nilai kanan bila kiri null/undefined. `PLATFORMS` (daftar sumber, dipisah koma, kosong = semua sumber bawaan non-browser) dan `LOCATION` (bawaan 'Indonesia') di bawahnya dibaca dengan cara yang sama.
const KEYWORD_SETS = arg('keywords')?.split('|') ?? ['software engineer', 'data analyst', 'marketing', 'accounting']  // pecah kata kunci per tanda `|`; bila `--keywords` tidak diberikan, pakai empat bawaan
const PLATFORMS = arg('platforms')?.split(',').map((s) => s.trim()).filter(Boolean)  // daftar platform dari `--platforms` dipisah koma, dirapikan dan dibuang yang kosong (undefined = semua platform bawaan)
const LOCATION = arg('location') ?? 'Indonesia'  // lokasi dari `--location`, bawaan "Indonesia"

// Menguji jalur MCP end-to-end: menyalakan server MCP sebagai proses anak (stdio), menyambungkan klien MCP, membaca daftar tool, memanggil `search_all_platforms` dengan kata kunci pertama, mengukur waktu sambung dan panggilan, lalu merangkum hasilnya. Ini jalur yang dipakai worker saat mencari lowongan.
async function viaMcp() {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')  // impor dinamis: pustaka klien MCP baru dimuat saat `viaMcp()` dipanggil
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')  // transport stdio: klien berbicara dengan proses server lewat input/output standar
  const backendRoot = resolve(here, '..')  // folder root backend (satu tingkat di atas folder mcp)
  // Transport stdio: menjalankan `tsx mcp/server.ts` sebagai proses anak dan berbicara lewat input/output standar. Env penuh diteruskan (proxy, JOB_BOARDS_CONFIG, GLINTS_BROWSER_FALLBACK) karena bawaan SDK hanya meneruskan sebagian kecil variabel. `stderr: 'ignore'` membuang log proses anak.
  const transport = new StdioClientTransport({
    command: process.execPath,  // jalankan Node yang sama dengan proses ini
    args: [join(backendRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(backendRoot, 'mcp', 'server.ts')],  // argumen: skrip CLI `tsx` (penjalan TypeScript) lalu file server MCP
    cwd: backendRoot,  // jalankan proses anak dari folder backend
    // Teruskan env penuh (proxy, JOB_BOARDS_CONFIG, GLINTS_BROWSER_FALLBACK) — default SDK hanya meneruskan PATH/HOME dkk.
    env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
    stderr: 'ignore',  // buang keluaran galat proses anak agar tidak mengotori layar
  })
  const client = new Client({ name: 'applify-smoke', version: '1.0.0' })  // buat klien MCP bernama "applify-smoke"
  const t0 = Date.now()  // waktu mulai (untuk mengukur latensi sambung)
  await client.connect(transport)  // sambungkan klien ke server (proses anak dijalankan, saling berjabat tangan)
  const tools = await client.listTools()  // minta daftar tool yang dipajang server
  const t1 = Date.now()  // waktu setelah sambung dan daftar tool
  // Memanggil tool MCP `search_all_platforms` dengan kata kunci, lokasi, daftar platform, dan batas 10 lowongan per sumber. Jawaban berupa teks JSON pada `content[0].text`, di-parse di bawah.
  const res: any = await client.callTool({
    name: 'search_all_platforms',  // nama tool yang dipanggil
    arguments: { keywords: KEYWORD_SETS[0], location: LOCATION, platforms: PLATFORMS, limitPerSource: 10 },  // argumen tool: kata kunci pertama, lokasi, platform, dan batas 10 per sumber
  })
  const t2 = Date.now()  // waktu setelah pemanggilan tool
  await client.close()  // tutup sambungan (proses anak ikut berhenti)
  const text = res?.content?.[0]?.text ?? '{}'  // jawaban tool: teks JSON pada `content[0].text`; bila kosong pakai "{}"
  const parsed = JSON.parse(text)  // ubah teks JSON jadi objek
  return {  // ringkasan hasil uji MCP
    tools: tools.tools.map((t) => t.name),  // nama semua tool yang tersedia
    connectAndListMs: t1 - t0,  // waktu sambung dan daftar tool (ms)
    callMs: t2 - t1,  // waktu pemanggilan tool (ms)
    keywords: KEYWORD_SETS[0],  // kata kunci yang diuji
    total: parsed.total,  // jumlah lowongan hasil
    perSource: (parsed.stats ?? []).map((s: any) => ({ platform: s.platform, afterFilter: s.afterFilter, errors: s.errors.length })),  // statistik per sumber: platform, jumlah lolos saring, jumlah galat
  }
}

// Fungsi utama. Alur: (1) untuk tiap kata kunci panggil `aggregateJobs` (batas 25 per sumber) dan, bila `--persist`, simpan ke database; (2) rangkum per sumber lintas kata kunci; (3) susun objek bukti `proof`; (4) tulis JSON ke folder uat/aggregation; (5) cetak ringkasan.
async function main() {
  const startedAt = new Date()  // waktu mulai proses
  console.log(`Sumber terdaftar: ${mcpRegistry.list().join(', ')}`)  // cetak daftar sumber yang terdaftar
  const runs: Array<{ keywords: string; result: AggregateResult; ingest?: any }> = []  // penampung hasil tiap kata kunci

  for (const keywords of KEYWORD_SETS) {  // ulangi untuk tiap kata kunci
    // Menjalankan agregasi sungguhan ke portal (lewat registry in-process, bukan lewat server MCP). `result` berisi daftar lowongan dan statistik per sumber (`stats`: diambil, lolos saring, galat, latensi).
    const result = await aggregateJobs({ keywords, location: LOCATION, platforms: PLATFORMS, limitPerSource: 25 })
    let ingest: any  // penampung hasil penyimpanan ke database (bila `--persist`)
    // Hanya bila `--persist`: buat klien Supabase dengan kunci service-role dari `.env` dan simpan hasil lewat `ingestJobs` (menulis ke tabel `jobs`). Impor dinamis `await import(...)` memuat modul hanya saat dibutuhkan.
    if (has('persist')) {  // hanya bila diberi `--persist`
      const { createClient } = await import('@supabase/supabase-js')  // impor klien Supabase
      const { ingestJobs } = await import('../services/job-ingest.service.js')  // impor fungsi penyimpan lowongan ke tabel `jobs`
      const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)  // buat klien Supabase dengan URL dan kunci service-role dari `.env` (kunci tidak dicetak)
      ingest = await ingestJobs(sb, result.jobs)  // simpan hasil ke database
    }
    runs.push({ keywords, result, ingest })  // simpan hasil kata kunci ini
    const line = result.stats.map((s) => `${s.platform}=${s.afterFilter}${s.errors.length ? `(!${s.errors.length})` : ''}`).join('  ')  // satu baris ringkas: platform=jumlah lolos (dan jumlah galat bila ada)
    console.log(`[${keywords}] total=${result.total} ${line} (${result.durationMs} ms)`)  // cetak ringkasan baris kata kunci
  }

  // Ringkasan per sumber lintas semua kata kunci: jumlah diambil, jumlah lolos saring, jumlah kata kunci yang menghasilkan sesuatu, daftar galat (maksimum 8), latensi, dan contoh lowongan (maksimum 5). `??=` membuat entri baru bila belum ada.
  // Ringkasan per sumber lintas kata kunci
  const perSource: Record<string, any> = {}  // ringkasan per platform lintas kata kunci
  for (const run of runs) {  // untuk tiap kata kunci yang dijalankan
    for (const s of run.result.stats) {  // untuk tiap statistik sumber
      const agg = (perSource[s.platform] ??= {  // ambil ringkasan platform; `??=` membuatnya bila belum ada
        platform: s.platform, displayName: s.displayName, kind: s.kind, boards: s.boards,  // nama, tampilan, jenis, dan papan sumber
        fetched: 0, kept: 0, runsWithResults: 0, errors: [] as string[], latencyMs: [] as number[], samples: [] as any[],  // penghitung awal dan daftar kosong untuk galat, latensi, dan contoh
      })
      agg.fetched += s.fetched  // tambah jumlah yang diambil
      agg.kept += s.afterFilter  // tambah jumlah yang lolos saring
      if (s.afterFilter > 0) agg.runsWithResults++  // hitung kata kunci yang menghasilkan lowongan
      agg.latencyMs.push(s.ms)  // catat latensi
      for (const e of s.errors) if (agg.errors.length < 8) agg.errors.push(`[${run.keywords}] ${e}`)  // catat maksimal 8 galat
    }
    for (const j of run.result.jobs) {  // untuk tiap lowongan hasil
      const agg = perSource[j.platform]  // ringkasan platform lowongan itu
      if (agg && agg.samples.length < 5) {  // simpan maksimal 5 contoh per platform
        agg.samples.push({ keywords: run.keywords, title: j.title, company: j.company, location: j.location, url: j.url, relevance: j.relevance })  // contoh: kata kunci, judul, perusahaan, lokasi, URL, skor relevansi
      }
    }
  }
  const sources = Object.values(perSource)  // daftar ringkasan sumber
  const uniqueUrls = new Set(runs.flatMap((r) => r.result.jobs.map((j) => j.url)))  // URL unik lintas semua kata kunci (`Set` membuang duplikat)

  // Objek bukti yang ditulis ke JSON: deskripsi, waktu, lingkungan (versi Node dan platform), kata kunci, ringkasan (sumber dicoba, sumber berhasil, lowongan unik berdasarkan URL, total lolos saring), detail per sumber, hasil uji MCP, dan hasil penyimpanan ke database bila diminta.
  const proof = {
    description: 'Bukti agregasi lowongan multi-portal Applify (klien MCP + filter lokasi + ranking relevansi deterministik).',  // keterangan berkas bukti
    generatedAt: new Date().toISOString(),  // waktu berkas dibuat
    startedAt: startedAt.toISOString(),  // waktu proses mulai
    environment: { node: process.version, platform: process.platform },  // versi Node dan sistem operasi
    location: LOCATION,  // lokasi pencarian
    keywordSets: KEYWORD_SETS,  // kata kunci yang diuji
    platformsRequested: PLATFORMS ?? 'default (semua non-browser)',  // platform yang diminta
    summary: {  // ringkasan angka
      sourcesTried: sources.length,  // jumlah sumber yang dicoba
      sourcesWithResults: sources.filter((s: any) => s.kept > 0).length,  // jumlah sumber yang menghasilkan lowongan
      uniqueVacancies: uniqueUrls.size,  // jumlah lowongan unik berdasarkan URL
      totalKeptAcrossRuns: sources.reduce((a: number, s: any) => a + s.kept, 0),  // total lowongan lolos lintas kata kunci (`reduce` menjumlahkan)
    },
    sources,  // rincian per sumber
    viaMcp: has('via-mcp') ? await viaMcp().catch((e) => ({ error: String(e?.message ?? e) })) : 'tidak dijalankan (pakai --via-mcp)',  // hasil uji lewat MCP bila `--via-mcp`; galat dari uji ini dibungkus agar tidak menghentikan skrip
    ingest: has('persist') ? runs.map((r) => ({ keywords: r.keywords, ...r.ingest })) : 'tidak dijalankan (pakai --persist)',  // hasil penyimpanan bila `--persist`
  }

  // Folder keluaran: dua tingkat di atas folder mcp (yaitu project/), lalu `uat/aggregation`. `mkdirSync(..., { recursive: true })` membuatnya bila belum ada. Nama berkas memakai cap waktu (karakter `:` dan `.` diganti `-`), dan salinan `proof-aggregation-latest.json` selalu diperbarui.
  const outDir = resolve(here, '..', '..', 'uat', 'aggregation')  // folder keluaran: uat/aggregation
  mkdirSync(outDir, { recursive: true })  // buat folder bila belum ada
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-')  // cap waktu aman untuk nama berkas (titik dan titik dua diganti "-")
  const file = join(outDir, `proof-aggregation-${stamp}.json`)  // path berkas bukti bercap waktu
  writeFileSync(file, JSON.stringify(proof, null, 2))  // tulis berkas bukti (JSON dengan indentasi 2)
  writeFileSync(join(outDir, 'proof-aggregation-latest.json'), JSON.stringify(proof, null, 2))  // tulis juga salinan "latest"
  console.log(`\nSumber berhasil: ${proof.summary.sourcesWithResults}/${proof.summary.sourcesTried} · lowongan unik: ${proof.summary.uniqueVacancies}`)  // cetak ringkasan sumber berhasil dan lowongan unik
  console.log(`Bukti tersimpan: ${file}`)  // cetak lokasi berkas bukti
}

// Menjalankan `main()`; bila ada galat tak tertangani, cetak ke stderr dan keluar dengan kode 1 (menandakan gagal bagi shell atau CI).
main().catch((e) => {
  console.error(e)  // cetak galat ke stderr
  process.exit(1)  // keluar dengan kode 1 (tanda gagal)
})
