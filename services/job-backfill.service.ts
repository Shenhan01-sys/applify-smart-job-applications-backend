// `import type` = impor khusus tipe TypeScript (hilang saat dikompilasi). SupabaseClient = tipe klien Supabase
// (library pengakses database Postgres lewat REST), analogi koneksi DB / query builder Laravel.
/*
 * =====================================================================================================
 * services/job-backfill.service.ts  |  BACKFILL DETAIL LOWONGAN LAMA (tugas administrator)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Mengisi ulang (backfill) detail lowongan lama di tabel `jobs` yang masih "ringkas": deskripsi pendek,
 *   syarat kosong, atau gaji belum ada. Lowongan itu berasal dari JobStreet dan Dealls (BACKFILL_PLATFORMS).
 *   Pekerjaan nyata (membuka halaman lowongan dan membaca isinya) dilakukan enrichJob() di
 *   job-detail.service.ts; file ini hanya MEMILIH lowongan mana dan MENJALANKANNYA satu per satu dengan jeda.
 *   Perkembangan pekerjaan disimpan di variabel modul `state` (di memori proses, bukan di database).
 *
 * POSISI DI ALUR APPLIFY
 *   Admin (id ada di env BACKFILL_ADMIN_IDS) memanggil route di api/routes/jobs.ts:
 *     POST /api/jobs/backfill         -> isBackfillAdmin -> selectBackfillTargets -> runBackfill (di latar, 202 Accepted)
 *     GET  /api/jobs/backfill/status  -> backfillState (membaca progres)
 *   runBackfill memanggil enrichJob() (services/job-detail.service.ts), fungsi yang sama dengan tombol detail
 *   (POST /api/jobs/:id/enrich). Tes: tests/job-backfill.test.ts.
 *
 * ANALOGI LARAVEL
 *   Seperti Artisan command / queued Job satu kali jalan yang diprakarsai admin, dengan "progress" yang
 *   disimpan di variabel (bukan di tabel jobs_batches). Cek isBackfillAdmin mirip Gate/policy sederhana
 *   berbasis daftar id di .env.
 *
 * DAFTAR ISI
 *   BACKFILL_PLATFORMS, BACKFILL_MAX_LIMIT, BACKFILL_DELAY_MS, THIN_DESCRIPTION   konstanta batas
 *   BackfillState, fresh(), backfillState(), resetBackfillState()   keadaan progres dalam memori
 *   isBackfillAdmin()       siapa yang boleh menjalankan
 *   isThin()                kriteria lowongan "ringkas"
 *   selectBackfillTargets() query pemilihan id lowongan
 *   runBackfill()           loop berurutan dengan jeda
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa tidak sekaligus paralel saja supaya cepat?
 *   J: Supaya tidak membebani situs sumber (JobStreet/Dealls). Dibuat berurutan dengan jeda 800 ms antarhalaman.
 *   T: Bagaimana mencegah dua backfill berjalan bersamaan?
 *   J: Variabel `state.running`. runBackfill langsung mengembalikan false bila masih true; route juga memberi 409.
 *   T: Kalau server restart di tengah backfill, apa yang terjadi?
 *   J: Progres (state) hilang karena hanya di memori. Lowongan yang sudah diperkaya tetap tersimpan di database
 *      (enrichJob menulis ke tabel jobs). Admin cukup memulai lagi; lowongan yang sudah lengkap tidak dipilih lagi oleh isThin.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
// enrichJob = fungsi yang membuka halaman lowongan lalu memperbarui baris `jobs` (job-detail.service.ts).
// EnrichResult = tipe hasilnya ({ status, enriched, reason, job }).
import { enrichJob, type EnrichResult } from './job-detail.service.js'

// `as const` = array dianggap tuple read-only dengan tipe literal ('jobstreet' | 'dealls'), bukan string[] biasa.
// Dipakai sebagai daftar nilai kolom platform_source yang boleh di-backfill.
/**
 * Backfill detail lowongan lama (deskripsi, syarat, gaji) dari halaman JobStreet dan Dealls.
 *
 * Latar: sebelum 20 November 2026 pemindai hanya menyimpan ringkasan dan membuang gaji. Pembanding gaji butuh data
 * gaji nyata, jadi lowongan terbaru yang masih ringkas diambil ulang satu per satu, berurutan, dengan jeda antarhalaman
 * supaya tidak membebani situs sumber. Hanya satu backfill berjalan dalam satu proses.
 */
export const BACKFILL_PLATFORMS = ['jobstreet', 'dealls'] as const
// Batas atas jumlah lowongan sekali backfill (dipakai menjepit parameter limit di selectBackfillTargets).
export const BACKFILL_MAX_LIMIT = 2000
// Jeda (ms) antarlowongan supaya situs sumber tidak kebanjiran permintaan.
export const BACKFILL_DELAY_MS = 800
// Deskripsi dengan panjang kurang dari 600 karakter dianggap "ringkas" (lihat isThin).
const THIN_DESCRIPTION = 600

/**
 * Bentuk catatan progres backfill: running (sedang jalan?), total (jumlah target), done (sudah diproses),
 * enriched (berhasil diperkaya), salaryAdded (yang berhasil mendapat gaji baru), failed (gagal),
 * reasons (hitungan alasan hasil: kunci = teks alasan, nilai = jumlah), serta waktu mulai/selesai (ISO) dan
 * id pengguna yang memulai.
 */
export interface BackfillState {
  running: boolean  // sedang berjalan
  total: number  // jumlah target
  done: number  // sudah diproses
  enriched: number  // berhasil diperkaya
  salaryAdded: number  // jumlah gaji yang berhasil ditambahkan
  failed: number  // jumlah gagal
  reasons: Record<string, number>  // alasan dan hitungannya
  startedAt: string | null  // waktu mulai
  finishedAt: string | null  // waktu selesai
  startedBy: string | null  // pemicu
}

// Pembuat state kosong (semua nol/null). Dipanggil sebagai nilai awal dan untuk reset.
const fresh = (): BackfillState => ({
  running: false, total: 0, done: 0, enriched: 0, salaryAdded: 0, failed: 0, reasons: {},  // keadaan awal: tidak berjalan dan semua hitungan 0
  startedAt: null, finishedAt: null, startedBy: null,  // waktu dan pemicu kosong
})

// Variabel tingkat modul (satu salinan per proses Node). Karena itu "hanya satu backfill berjalan per proses";
// bila ada beberapa server/instance, masing-masing punya state sendiri.
let state: BackfillState = fresh()

/**
 * Mengembalikan SALINAN state saat ini untuk dibaca route status. Salinan dangkal `{ ...state }` plus salinan
 * `reasons` supaya pemanggil tidak bisa mengubah state internal secara tidak sengaja.
 */
export function backfillState(): BackfillState {
  // Salinan keadaan (supaya pemanggil tidak mengubah aslinya).
  return { ...state, reasons: { ...state.reasons } }
}

// Mengembalikan state ke kosong. Hanya dipakai tes (lihat tests/job-backfill.test.ts).
/** Hanya untuk tes. */
export function resetBackfillState(): void {
  // Kembalikan ke keadaan awal.
  state = fresh()
}

/**
 * Memeriksa apakah userId boleh memulai backfill.
 * Parameter: userId bertipe unknown (apa saja; hanya string tak kosong yang diterima), env = isi BACKFILL_ADMIN_IDS
 * (nilai bawaan parameter dibaca saat fungsi dipanggil, jadi tes bisa mengoper nilai lain).
 * Langkah: pisah teks env dengan koma, trim tiap id, buang yang kosong (`filter(Boolean)`), cek apakah userId termasuk.
 * Nilai kembali: true/false. Env kosong berarti tidak ada admin sama sekali (aman secara bawaan).
 * Kalau diubah: menghapus pengecekan `typeof userId !== 'string'` memungkinkan id berupa angka/objek lolos ke includes().
 */
/** Pengguna yang boleh memulai backfill: daftar id dari env BACKFILL_ADMIN_IDS (dipisah koma). Kosong berarti tidak ada. */
export function isBackfillAdmin(userId: unknown, env: string | undefined = process.env.BACKFILL_ADMIN_IDS): boolean {
  // Hanya teks tidak kosong yang bisa menjadi admin.
  if (typeof userId !== 'string' || !userId) return false
  // Daftar admin dari env (dipisah koma); admin bila id ada di daftar.
  return (env ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(userId)
}

/**
 * Kriteria lowongan "ringkas" yang perlu diisi ulang: deskripsi kurang dari 600 karakter ATAU daftar syarat kosong
 * ATAU gaji minimum belum ada. `r.salary_min == null` memakai `==` longgar sehingga true untuk null maupun undefined.
 * Kalau diubah: mengganti `||` menjadi `&&` membuat hanya lowongan yang kurang di ketiga hal yang dipilih (jauh lebih sedikit).
 */
const isThin = (r: any): boolean => {
  // Panjang deskripsi (0 bila bukan teks).
  const d = typeof r.description === 'string' ? r.description.length : 0
  // Jumlah persyaratan (0 bila bukan larik).
  const req = Array.isArray(r.requirements) ? r.requirements.length : 0
  // Tipis bila deskripsi pendek, persyaratan kosong, atau gaji belum ada.
  return d < THIN_DESCRIPTION || req === 0 || r.salary_min == null
}

/**
 * Memilih id lowongan yang akan di-backfill.
 * Parameter: db (hanya butuh method `from`, yaitu `Pick<SupabaseClient, 'from'>`) dan limit (jumlah maksimum).
 * Nilai kembali: Promise array id (string).
 * Padanan SQL query Supabase di bawah:
 *   SELECT id, description, requirements, salary_min, external_url, created_at
 *   FROM jobs
 *   WHERE status = 'active' AND platform_source IN ('jobstreet','dealls') AND external_url LIKE 'https://%'
 *   ORDER BY created_at DESC LIMIT n*2
 * Lalu di JavaScript: saring yang isThin, ambil n pertama. Diambil 2x lebih banyak (n * 2) sebagai cadangan karena
 * sebagian baris sudah lengkap dan akan dibuang isThin (alasan angka 2 tidak tercatat; kemungkinan tebakan praktis).
 * Kasus tepi: error dari database dilempar sebagai Error; limit dijepit ke rentang 1..BACKFILL_MAX_LIMIT.
 * Kalau diubah: menghapus filter `.eq('status', 'active')` membuat lowongan yang sudah ditutup ikut dibuka ulang.
 */
/** Lowongan aktif JobStreet/Dealls terbaru yang masih ringkas atau belum bergaji. */
export async function selectBackfillTargets(db: Pick<SupabaseClient, 'from'>, limit: number): Promise<string[]> {
  // Jepit limit ke 1..2000 (floor = bulatkan ke bawah).
  const n = Math.max(1, Math.min(BACKFILL_MAX_LIMIT, Math.floor(limit)))
  // Destructuring hasil query Supabase: { data, error }. Supabase tidak melempar; galat dikembalikan di `error`.
  // `[...BACKFILL_PLATFORMS]` menyalin tuple read-only menjadi array biasa karena .in() meminta array yang bisa diubah.
  const { data, error } = await db
    .from('jobs')  // tabel lowongan
    .select('id, description, requirements, salary_min, external_url, created_at')  // kolom yang dibutuhkan
    .eq('status', 'active')  // hanya yang aktif
    .in('platform_source', [...BACKFILL_PLATFORMS])  // hanya platform yang didukung
    .like('external_url', 'https://%')  // hanya tautan https
    .order('created_at', { ascending: false })  // terbaru dulu
    .limit(n * 2)  // ambil dua kali lipat untuk disaring
  // Galat database: lempar.
  if (error) throw new Error(error.message)
  // `data ?? []` = array kosong bila data null. `as any[]` = penegasan tipe. Lalu: saring yang ringkas, ambil n pertama, ubah id jadi string.
  return ((data ?? []) as any[]).filter(isThin).slice(0, n).map((r) => String(r.id))
}

// Tipe fungsi pemerkaya (parameter: klien DB dan id; hasil: Promise<EnrichResult>). Dibuat sebagai tipe agar tes bisa menyuntikkan pengganti.
type Enrich = (db: SupabaseClient, id: string) => Promise<EnrichResult>

/**
 * Menjalankan backfill untuk daftar id secara BERURUTAN (satu per satu, dengan jeda).
 * Parameter: db (klien Supabase dengan hak penuh), ids (daftar id dari selectBackfillTargets), opts:
 *   startedBy (id pemulai), delayMs (jeda), enrich dan sleep (hanya untuk tes, bisa diganti tiruan).
 * Nilai kembali: Promise<boolean>; false bila backfill lain masih berjalan, true bila selesai satu putaran penuh.
 * Langkah:
 *   1. Bila state.running, kembali false.
 *   2. Tetapkan enrich/sleep/delay (bawaan: enrichJob asli, setTimeout, BACKFILL_DELAY_MS).
 *   3. Reset state dengan running=true, total, waktu mulai, dan pemulai.
 *   4. Untuk tiap id: baca salary_min sebelumnya, panggil enrich, hitung hasilnya per alasan, tambah enriched/salaryAdded/failed.
 *   5. Galat satu lowongan ditangkap (try/catch) dan dihitung gagal; loop berlanjut ke id berikutnya.
 *   6. Tunggu `delay` antarlowongan (kecuali setelah yang terakhir).
 *   7. Blok finally: running=false dan catat waktu selesai, apa pun yang terjadi.
 * Efek samping: enrichJob menulis tabel jobs; state dimutasi; permintaan jaringan ke JobStreet/Dealls.
 * Kalau diubah: menghapus `await sleep(delay)` membuat semua halaman diminta tanpa jeda (risiko diblokir situs sumber).
 */
/**
 * Jalankan backfill berurutan. Mengembalikan false bila backfill lain masih berjalan. Galat satu lowongan tidak
 * menghentikan yang lain.
 */
export async function runBackfill(
  db: SupabaseClient,  // klien database
  ids: string[],  // daftar id lowongan
  opts: { startedBy: string; delayMs?: number; enrich?: Enrich; sleep?: (ms: number) => Promise<void> },  // opsi: pemicu, jeda, pengaya, dan fungsi tidur (untuk tes)
): Promise<boolean> {  // hasil: true bila berhasil dimulai
  // Penjaga agar tidak ada dua backfill sekaligus dalam satu proses.
  if (state.running) return false
  // `??` = pakai opts.enrich bila ada, kalau tidak pakai enrichJob asli. Tiga baris ini membuat fungsi mudah diuji tanpa jaringan.
  const enrich: Enrich = opts.enrich ?? ((d, id) => enrichJob(d, id))
  // Fungsi tidur (bawaan setTimeout).
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  // Jeda antar lowongan.
  const delay = opts.delayMs ?? BACKFILL_DELAY_MS
  // Mulai state baru: spread dari state kosong lalu menimpa beberapa field.
  state = { ...fresh(), running: true, total: ids.length, startedAt: new Date().toISOString(), startedBy: opts.startedBy }
  // try: bagian finally di bawah selalu menandai selesai.
  try {
    // Untuk tiap id.
    for (const id of ids) {
      // try: galat satu lowongan tidak menghentikan yang lain.
      try {
        // Padanan SQL: SELECT salary_min FROM jobs WHERE id = :id LIMIT 1 (maybeSingle = satu baris atau null, tidak galat bila tidak ada).
        // Dibaca SEBELUM enrich untuk tahu apakah gaji benar-benar baru ditambahkan.
        const before = await db.from('jobs').select('salary_min').eq('id', id).maybeSingle()
        // Perkaya lowongan ini (ambil detail dari halaman sumber).
        const r = await enrich(db, id)
        // Menghitung kemunculan tiap alasan hasil (pola "counter" dalam objek: mulai dari 0 lalu tambah 1).
        state.reasons[r.reason] = (state.reasons[r.reason] ?? 0) + 1
        // Berhasil diperkaya:
        if (r.enriched) {
          // hitung.
          state.enriched++
          // Gaji dihitung "ditambahkan" hanya bila sebelumnya kosong dan sekarang terisi. `?.` = akses aman bila before.data atau r.job null.
          if (before.data?.salary_min == null && r.job?.salary_min != null) state.salaryAdded++
        // Dianggap gagal bila status 'error' atau teks alasan memuat kata "gagal" (regex sederhana /gagal/). Selain itu (mis. sudah lengkap) tidak dihitung gagal.
        } else if (r.status === 'error' || /gagal/.test(r.reason)) {
          // Gagal, atau alasan berisi "gagal": hitung gagal.
          state.failed++
        }
      } catch (e) {  // galat saat memperkaya satu lowongan
        // Hitung gagal.
        state.failed++
        // Kunci hitungan galat dipotong 80 karakter agar objek reasons tidak membengkak oleh pesan panjang.
        const key = `galat: ${(e as Error)?.message ?? 'tidak diketahui'}`.slice(0, 80)
        // Catat alasan galat.
        state.reasons[key] = (state.reasons[key] ?? 0) + 1
      }
      // Hitung selesai.
      state.done++
      // Jeda hanya bila masih ada id berikutnya.
      if (state.done < ids.length) await sleep(delay)
    }
  } finally {  // selalu jalan
    // Blok `finally` di atas selalu dijalankan (juga saat ada galat tak terduga) sehingga running tidak macet di true.
    state.running = false
    // Catat waktu selesai.
    state.finishedAt = new Date().toISOString()
  }
  // Berhasil dimulai.
  return true
}
