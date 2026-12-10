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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Kelas klien per sumber lowongan (folder mcp/<nama>/index.ts). Tiap kelas mengimplementasikan cara mengambil
// lowongan dari satu portal. Kelompok ATS global (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Breezy,
// Teamtailor, Manatal) memakai API/feed publik per perusahaan; JobStreet, Glints, Kalibrr, Dealls adalah portal
// Indonesia; LinkedIn butuh sesi browser.
import { GreenhouseMCPClient } from '../mcp/greenhouse/index.js'
import { LeverMCPClient } from '../mcp/lever/index.js'
import { AshbyMCPClient } from '../mcp/ashby/index.js'
import { WorkableMCPClient } from '../mcp/workable/index.js'
import { SmartRecruitersMCPClient } from '../mcp/smartrecruiters/index.js'
import { BreezyMCPClient } from '../mcp/breezy/index.js'
import { LinkedInMCPClient } from '../mcp/linkedin/index.js'
import { JobStreetMCPClient } from '../mcp/jobstreet/index.js'
import { GlintsMCPClient } from '../mcp/glints/index.js'
import { KalibrrMCPClient } from '../mcp/kalibrr/index.js'
import { DeallsMCPClient } from '../mcp/dealls/index.js'
import { TeamtailorMCPClient } from '../mcp/teamtailor/index.js'
import { ManatalMCPClient } from '../mcp/manatal/index.js'
// BaseMCPClient = kelas dasar abstrak semua klien (mcp/shared/types.ts): menentukan displayName, kind, requiresCompany, dst.
import { BaseMCPClient } from '../mcp/shared/types.js'

// Satu papan ATS bawaan untuk satu perusahaan: slug = pengenal di URL ATS (mis. "gitlab" di boards.greenhouse.io/gitlab),
// name = nama tampilan (opsional), source = asal data (opsional).
export interface BoardEntry {
  slug: string
  name?: string
  source?: string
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
  const candidates = [
    process.env.JOB_BOARDS_CONFIG,
    join(here, '..', 'config', 'job-boards.json'),
    join(here, '..', '..', 'config', 'job-boards.json'), // saat berjalan dari dist/services
  ].filter(Boolean) as string[]
  for (const p of candidates) {
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      const out: Record<string, BoardEntry[]> = {}
      // Object.entries mengubah objek JSON jadi array pasangan [kunci, nilai]. `(v as any[])` = pernyataan tipe agar
      // .map dikenali; elemen string diubah ke bentuk objek { slug }, lalu `e?.slug` (optional chaining) membuang yang tak punya slug.
      for (const [k, v] of Object.entries(raw)) {
        if (k.startsWith('_') || !Array.isArray(v)) continue
        out[k] = (v as any[]).map((e) => (typeof e === 'string' ? { slug: e } : e)).filter((e) => e?.slug)
      }
      return out
    } catch (err: any) {
      if (p === process.env.JOB_BOARDS_CONFIG) {
        console.warn(`[mcp-registry] gagal memuat JOB_BOARDS_CONFIG (${p}): ${String(err?.code ?? err?.message ?? 'error').slice(0, 120)}`)
      }
      /* coba kandidat berikutnya */
    }
  }
  console.warn('[mcp-registry] config/job-boards.json tidak ditemukan; daftar papan ATS kosong')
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
  private clients: Map<string, BaseMCPClient> = new Map()
  // `readonly` = tidak boleh ditimpa setelah konstruktor selesai. Diisi sekali oleh loadBoards().
  readonly boards: Record<string, BoardEntry[]>

  // Konstruktor mendaftarkan semua sumber. Urutan register() menentukan urutan di list() dan describe().
  constructor() {
    // ATS global (API publik per perusahaan)
    this.register('greenhouse', new GreenhouseMCPClient())
    this.register('lever', new LeverMCPClient())
    this.register('ashby', new AshbyMCPClient())
    this.register('workable', new WorkableMCPClient())
    this.register('smartrecruiters', new SmartRecruitersMCPClient())
    // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/breezy-discovery.test.ts) | E2E BELUM
    this.register('breezy', new BreezyMCPClient())
    // Portal lowongan Indonesia (endpoint pencarian publik)
    this.register('jobstreet', new JobStreetMCPClient())
    this.register('glints', new GlintsMCPClient())
    this.register('kalibrr', new KalibrrMCPClient())
    this.register('dealls', new DeallsMCPClient())
    // Butuh sesi browser
    this.register('linkedin', new LinkedInMCPClient())
    // ATS terbuka lainnya (REQ-059): papan per perusahaan lewat feed publik, formulir tanpa login. Dipisah dari blok ATS di atas.
    // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
    this.register('teamtailor', new TeamtailorMCPClient())
    this.register('manatal', new ManatalMCPClient())
    this.boards = loadBoards()
  }

  /** Mendaftarkan (atau menimpa) klien dengan nama tertentu. Dipanggil di konstruktor; bisa juga dari tes. */
  register(name: string, client: BaseMCPClient) {
    this.clients.set(name, client)
  }

  /** Mengembalikan klien menurut nama, atau undefined bila nama itu tidak terdaftar (dipakai aggregateJobs untuk menyaring platform tak dikenal). */
  get(name: string): BaseMCPClient | undefined {
    return this.clients.get(name)
  }

  /** Daftar nama semua sumber terdaftar, sesuai urutan pendaftaran. `Array.from(map.keys())` mengubah iterator kunci menjadi array. */
  list(): string[] {
    return Array.from(this.clients.keys())
  }

  /** Metadata semua sumber (untuk tool MCP list_platforms & dokumentasi). */
  describe() {
    // Mengembalikan, untuk tiap sumber: nama, nama tampilan (jika klien tak punya, pakai nama), jenis (kind),
    // apakah wajib menyebut perusahaan (requiresCompany), dan slug papan bawaan. Tanda `!` setelah get() = "pasti ada".
    return this.list().map((name) => {
      const c = this.clients.get(name)!
      return {
        name,
        displayName: c.displayName || name,
        kind: c.kind,
        requiresCompany: c.requiresCompany,
        defaultBoards: (this.boards[name] ?? []).map((b) => b.slug),
      }
    })
  }

  /** Papan default untuk satu sumber ATS. */
  boardsFor(platform: string): BoardEntry[] {
    // `??` : bila tidak ada entri untuk platform itu (mis. portal Indonesia), kembalikan array kosong.
    return this.boards[platform] ?? []
  }
}

// Instance tunggal (singleton) dipakai bersama seluruh backend. Dibuat saat file ini pertama kali di-import.
export const mcpRegistry = new MCPRegistry()
