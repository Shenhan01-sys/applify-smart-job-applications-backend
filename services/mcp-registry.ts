/*
 * =====================================================================================================
 * services/mcp-registry.ts  |  REGISTRI KLIEN SUMBER LOWONGAN (satu pintu ke 13 sumber lowongan)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Menyimpan satu objek singleton `mcpRegistry` yang berisi semua klien pengambil lowongan (Greenhouse, Lever,
 *   Ashby, Workable, SmartRecruiters, Breezy, JobStreet, Glints, Kalibrr, Dealls, LinkedIn, Teamtailor, Manatal)
 *   dengan nama pendek sebagai kunci ('greenhouse', 'dealls', dst.). Juga memuat daftar papan (board) ATS bawaan per
 *   perusahaan dari config/job-boards.json. Kode lain cukup meminta klien lewat nama, tanpa tahu cara kerja tiap portal.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipakai oleh services/job-aggregation.service.ts (aggregateJobs memanggil mcpRegistry.get(nama), .describe(), dan
 *   .boardsFor(nama)). Rantai rutenya: POST /api/automation/search (api/routes/automation.ts) ->
 *   services/automation.service.ts (searchJobs) -> job-aggregation.service.ts -> file ini -> kelas klien di folder
 *   mcp/<portal>/index.ts. Registri yang sama dipakai juga oleh server MCP (mcp/server.ts) dan skrip mcp/smoke-portals.ts.
 *   Kelas-kelas klien di folder mcp/ adalah kelas TypeScript biasa (turunan BaseMCPClient, mcp/shared/types.ts)
 *   yang dipanggil langsung di dalam proses backend; mcp/server.ts membungkus registri yang sama menjadi server MCP.
 *
 * ANALOGI LARAVEL
 *   Mirip Service Container / Manager (seperti `Socialite` atau `Storage::disk('s3')`): satu pintu yang
 *   menyimpan banyak "driver" dan mengembalikan driver berdasarkan nama. register() = bind(), get() = make().
 *
 * DAFTAR ISI
 *   BoardEntry         bentuk satu papan ATS ({ slug, name?, source? })
 *   loadBoards()       membaca config/job-boards.json (ada jalur cadangan dan env JOB_BOARDS_CONFIG)
 *   MCPRegistry        class: register(), get(), list(), describe(), boardsFor(), properti boards
 *   mcpRegistry        instance tunggal yang diekspor dan dipakai semua modul
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa sumber lowongan didaftarkan lewat registri, bukan di-import langsung di tiap tempat?
 *   J: Supaya penambahan portal baru cukup satu baris register() di constructor. Pencarian, daftar platform
 *      untuk UI, dan tool MCP otomatis ikut mengenalinya lewat list() dan describe().
 *   T: Apa yang terjadi bila config/job-boards.json tidak ada?
 *   J: loadBoards mencetak peringatan dan mengembalikan objek kosong. Portal Indonesia (JobStreet, Glints, dst.)
 *      tetap jalan karena tidak butuh daftar papan; hanya ATS per-perusahaan (Greenhouse, Lever, ...) yang
 *      kehilangan daftar perusahaan bawaan.
 *   T: Mengapa jalur config dicoba lebih dari satu?
 *   J: Saat dijalankan dengan tsx, file ini ada di backend/services; saat sudah dikompilasi, ada di
 *      dist/services sehingga config berada satu tingkat lebih jauh. Kedua jalur dicoba berurutan.
 */
// Modul bawaan Node.js: readFileSync = membaca file secara sinkron; dirname/join = menyusun path; fileURLToPath =
// mengubah URL file:// menjadi path biasa (dibutuhkan karena ES module tidak punya __dirname).
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'  // dirname dan join untuk merakit jalur berkas
import { fileURLToPath } from 'node:url'  // fileURLToPath mengubah URL modul menjadi jalur berkas
// Kelas klien per sumber lowongan (folder mcp/<nama>/index.ts). Tiap kelas mengimplementasikan cara mengambil
// lowongan dari satu portal. Kelompok ATS global (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Breezy,
// Teamtailor, Manatal) memakai API/feed publik per perusahaan; JobStreet, Glints, Kalibrr, Dealls adalah portal
// Indonesia; LinkedIn butuh sesi browser.
import { GreenhouseMCPClient } from '../mcp/greenhouse/index.js'
import { LeverMCPClient } from '../mcp/lever/index.js'  // klien Lever
import { AshbyMCPClient } from '../mcp/ashby/index.js'  // klien Ashby
import { WorkableMCPClient } from '../mcp/workable/index.js'  // klien Workable
import { SmartRecruitersMCPClient } from '../mcp/smartrecruiters/index.js'  // klien SmartRecruiters
import { BreezyMCPClient } from '../mcp/breezy/index.js'  // klien Breezy
import { LinkedInMCPClient } from '../mcp/linkedin/index.js'  // klien LinkedIn
import { JobStreetMCPClient } from '../mcp/jobstreet/index.js'  // klien JobStreet
import { GlintsMCPClient } from '../mcp/glints/index.js'  // klien Glints
import { KalibrrMCPClient } from '../mcp/kalibrr/index.js'  // klien Kalibrr
import { DeallsMCPClient } from '../mcp/dealls/index.js'  // klien Dealls
import { TeamtailorMCPClient } from '../mcp/teamtailor/index.js'  // klien Teamtailor
import { ManatalMCPClient } from '../mcp/manatal/index.js'  // klien Manatal
// BaseMCPClient = kelas dasar abstrak semua klien (mcp/shared/types.ts): menentukan displayName, kind, requiresCompany, dst.
import { BaseMCPClient } from '../mcp/shared/types.js'

// Satu papan ATS bawaan untuk satu perusahaan: slug = pengenal di URL ATS (mis. "gitlab" di boards.greenhouse.io/gitlab),
// name = nama tampilan (opsional), source = asal data (opsional).
export interface BoardEntry {
  slug: string  // slug papan (bagian URL papan perusahaan di ATS)
  name?: string  // nama tampilan (opsional)
  source?: string  // sumber catatan (opsional)
}

/**
 * Membaca daftar papan ATS bawaan dari file config/job-boards.json.
 *
 * Nilai kembali: Record kunci = nama platform ('greenhouse', 'lever', ...), nilai = array BoardEntry. Kosong ({}) bila
 * tidak ada file yang bisa dibaca.
 * Langkah kerja:
 *   1. Susun daftar kandidat path: env JOB_BOARDS_CONFIG (bila diisi), lalu ../config/job-boards.json, lalu
 *      ../../config/job-boards.json (untuk saat berjalan dari dist/services). `filter(Boolean)` membuang entri env
 *      yang kosong; `as string[]` meyakinkan TypeScript bahwa hasilnya string semua.
 *   2. Coba satu per satu: baca, JSON.parse, lalu ubah tiap kunci. Kunci berawalan "_" (komentar di JSON) dan nilai
 *      bukan array dilewati. Elemen berupa string "slug" diubah menjadi { slug }, elemen tanpa slug dibuang.
 *   3. Bila gagal (file tidak ada atau JSON rusak): hanya bila itu path dari env JOB_BOARDS_CONFIG, cetak peringatan
 *      (kode galatnya dipotong 120 karakter agar log tidak membengkak); lalu lanjut ke kandidat berikutnya.
 *   4. Tidak ada kandidat yang berhasil: cetak peringatan dan kembalikan {}.
 * Efek samping: membaca file dan menulis ke console. Tidak menyentuh database.
 * Kalau diubah: bila try/catch dihapus, file config yang rusak membuat seluruh server gagal start saat module
 * ini di-import.
 */
/** Muat daftar papan ATS dari config/job-boards.json (path relatif terhadap file ini, aman untuk tsx maupun dist/). */
function loadBoards(): Record<string, BoardEntry[]> {
  // import.meta.url = URL file ini; fileURLToPath mengubahnya menjadi path, dirname mengambil foldernya.
  // Pengganti `__dirname` di CommonJS / `base_path()` di Laravel.
  const here = dirname(fileURLToPath(import.meta.url))
  // Daftar jalur kandidat berkas konfigurasi (urutan = prioritas).
  const candidates = [
    process.env.JOB_BOARDS_CONFIG,  // jalur dari env JOB_BOARDS_CONFIG (bila ada)
    join(here, '..', 'config', 'job-boards.json'),  // config/job-boards.json relatif ke folder layanan
    join(here, '..', '..', 'config', 'job-boards.json'), // saat berjalan dari dist/services
  ].filter(Boolean) as string[]  // buang entri kosong
  // Coba satu per satu.
  for (const p of candidates) {
    // try: baca dan urai JSON.
    try {
      // Baca berkas lalu urai JSON.
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      // Hasil: peta platform ke daftar papan.
      const out: Record<string, BoardEntry[]> = {}
      // Object.entries mengubah objek JSON jadi array pasangan [kunci, nilai]. `(v as any[])` = pernyataan tipe agar
      // .map dikenali; elemen string diubah ke bentuk objek { slug }, lalu `e?.slug` (optional chaining) membuang yang tak punya slug.
      for (const [k, v] of Object.entries(raw)) {
        // Lewati kunci berawalan "_" (catatan) dan nilai yang bukan larik.
        if (k.startsWith('_') || !Array.isArray(v)) continue
        // Elemen teks menjadi { slug }; objek dipakai apa adanya; buang yang tanpa slug.
        out[k] = (v as any[]).map((e) => (typeof e === 'string' ? { slug: e } : e)).filter((e) => e?.slug)
      }
      // Berhasil dimuat: kembalikan.
      return out
    } catch (err: any) {  // berkas tidak ada atau JSON rusak
      // Hanya bila jalur berasal dari env: catat peringatan (kandidat lain dilewati diam-diam).
      if (p === process.env.JOB_BOARDS_CONFIG) {
        // Peringatan dengan kode galat saja.
        console.warn(`[mcp-registry] gagal memuat JOB_BOARDS_CONFIG (${p}): ${String(err?.code ?? err?.message ?? 'error').slice(0, 120)}`)
      }
      /* coba kandidat berikutnya */
    }
  }
  // Tak satu pun ditemukan: peringatan.
  console.warn('[mcp-registry] config/job-boards.json tidak ditemukan; daftar papan ATS kosong')
  // Daftar papan kosong.
  return {}
}

/**
 * Kelas registri: menyimpan klien dalam Map (nama -> klien) dan daftar papan ATS.
 *
 * Efek samping konstruktor: membuat satu instance tiap kelas klien dan membaca file config (loadBoards).
 * Kalau diubah: menghapus satu baris register() membuat platform itu hilang dari pencarian dan dari daftar describe().
 */
export class MCPRegistry {
  // Map = kamus kunci-nilai bawaan JavaScript. `private` = hanya boleh diakses dari dalam kelas ini.
  private clients: Map<string, BaseMCPClient> = new Map()  // peta nama platform ke klien MCP
  // `readonly` = tidak boleh ditimpa setelah konstruktor selesai. Diisi sekali oleh loadBoards().
  readonly boards: Record<string, BoardEntry[]>  // daftar papan ATS per platform

  // Konstruktor mendaftarkan semua sumber. Urutan register() menentukan urutan di list() dan describe().
  constructor() {
    // ATS global (API publik per perusahaan)
    this.register('greenhouse', new GreenhouseMCPClient())
    this.register('lever', new LeverMCPClient())  // klien Lever
    this.register('ashby', new AshbyMCPClient())  // klien Ashby
    this.register('workable', new WorkableMCPClient())  // klien Workable
    this.register('smartrecruiters', new SmartRecruitersMCPClient())  // klien SmartRecruiters
    // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/breezy-discovery.test.ts) | E2E BELUM
    this.register('breezy', new BreezyMCPClient())
    // Portal lowongan Indonesia (endpoint pencarian publik)
    this.register('jobstreet', new JobStreetMCPClient())
    this.register('glints', new GlintsMCPClient())  // klien Glints
    this.register('kalibrr', new KalibrrMCPClient())  // klien Kalibrr
    this.register('dealls', new DeallsMCPClient())  // klien Dealls
    // Butuh sesi browser
    this.register('linkedin', new LinkedInMCPClient())
    // ATS terbuka lainnya (REQ-059): papan per perusahaan lewat feed publik, formulir tanpa login. Dipisah dari blok ATS di atas.
    // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
    this.register('teamtailor', new TeamtailorMCPClient())
    this.register('manatal', new ManatalMCPClient())  // klien Manatal
    // Muat daftar papan dari konfigurasi.
    this.boards = loadBoards()
  }

  /** Mendaftarkan (atau menimpa) klien dengan nama tertentu. Dipanggil di konstruktor; bisa juga dari tes. */
  register(name: string, client: BaseMCPClient) {
    // Simpan klien di peta menurut nama.
    this.clients.set(name, client)
  }

  /** Mengembalikan klien menurut nama, atau undefined bila nama itu tidak terdaftar (dipakai aggregateJobs untuk menyaring platform tak dikenal). */
  get(name: string): BaseMCPClient | undefined {
    // Ambil klien (undefined bila tidak ada).
    return this.clients.get(name)
  }

  /** Daftar nama semua sumber terdaftar, sesuai urutan pendaftaran. `Array.from(map.keys())` mengubah iterator kunci menjadi array. */
  list(): string[] {
    // Daftar nama yang terdaftar.
    return Array.from(this.clients.keys())
  }

  /** Metadata semua sumber (untuk tool MCP list_platforms & dokumentasi). */
  describe() {
    // Mengembalikan, untuk tiap sumber: nama, nama tampilan (jika klien tak punya, pakai nama), jenis (kind),
    // apakah wajib menyebut perusahaan (requiresCompany), dan slug papan bawaan. Tanda `!` setelah get() = "pasti ada".
    // Untuk tiap platform terdaftar.
    return this.list().map((name) => {
      // Ambil klien (pasti ada).
      const c = this.clients.get(name)!
      // Ringkasan untuk antarmuka.
      return {
        name,  // nama platform
        displayName: c.displayName || name,  // nama tampilan, atau nama platform bila kosong
        kind: c.kind,  // jenis klien
        requiresCompany: c.requiresCompany,  // butuh nama perusahaan atau tidak
        defaultBoards: (this.boards[name] ?? []).map((b) => b.slug),  // slug papan bawaan
      }
    })
  }

  /** Papan default untuk satu sumber ATS. */
  boardsFor(platform: string): BoardEntry[] {
    // `??` : bila tidak ada entri untuk platform itu (mis. portal Indonesia), kembalikan array kosong.
    // Daftar papan platform, kosong bila tidak ada.
    return this.boards[platform] ?? []
  }
}

// Instance tunggal (singleton) dipakai bersama seluruh backend. Dibuat saat file ini pertama kali di-import.
export const mcpRegistry = new MCPRegistry()
