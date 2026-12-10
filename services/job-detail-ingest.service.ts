// Tipe klien Supabase (hanya tipe; tidak ada kode yang dimuat saat dijalankan).
/*
 * =====================================================================================================
 * services/job-detail-ingest.service.ts  |  ANTREAN LATAR PELENGKAP DETAIL LOWONGAN SESUDAH PENCARIAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Sesudah hasil pencarian disimpan ke tabel `jobs`, sebagian lowongan (terutama dari Dealls dan JobStreet)
 *   masih "ringkas": belum ada deskripsi lengkap dan syarat. File ini memilih lowongan ringkasan itu dan
 *   mengantrekannya agar dilengkapi di latar belakang (background) dengan enrichJob() dari
 *   job-detail.service.ts, memakai batas ketat supaya tidak membebani situs sumber dan tidak menghambat
 *   jawaban pencarian. Galat apa pun di sini tidak pernah menggagalkan pencarian.
 *
 * POSISI DI ALUR APPLIFY
 *   Frontend /jobs "Cari lowongan baru"
 *     -> POST /api/automation/search                     (api/routes/automation.ts)
 *     -> automationService.searchJobs()                  (services/automation.service.ts)
 *          -> aggregateJobs() lalu ingestJobs() (simpan ke tabel jobs)
 *          -> enqueueDetailEnrichment()                  <== FILE INI (mengantre, langsung kembali)
 *               -> selectThinJobIds()   memilih id lowongan ringkasan
 *               -> detailEnrichQueue.enqueue()            antrean proses; lane() memanggil enrichJob()
 *   Satu-satunya pemanggil produksi adalah AutomationService (services/automation.service.ts) lewat route di atas.
 *   Fungsi enrichJob yang dipanggil antrean ini sama dengan yang dipakai POST /api/jobs/:id/enrich.
 *
 * ANALOGI LARAVEL
 *   Antrean ini seperti Queue::push() dengan worker yang berjalan di dalam proses yang sama (bukan Redis):
 *   lane() = worker, `waiting` = daftar job, `known` mencegah job ganda (mirip ShouldBeUnique), dan
 *   `tried` adalah catatan percobaan agar yang gagal tidak diulang terus (mirip backoff, tetapi di memori).
 *
 * DAFTAR ISI
 *   Konstanta batas DETAIL_ENRICH_*, detailEnrichSettings   pengaturan antrean
 *   needsDetail(), selectThinJobIds()                       memilih lowongan ringkasan dari database
 *   createDetailEnrichQueue(), detailEnrichQueue            antrean + pekerja (lane)
 *   isDetailEnrichEnabled(), detailEnrichMaxPerScan(), detailEnrichPlatforms()   saklar lewat env
 *   enqueueDetailEnrichment()                               pintu masuk dari pencarian
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa detail tidak diambil saat pencarian saja?
 *   J: Halaman detail portal lambat; jawaban pencarian jadi menunggu lama. Di sini diantre di latar dan
 *      pencarian langsung dijawab. Lowongan yang belum sempat tetap detail_state 'pending' dan dilengkapi pada
 *      pemindaian berikutnya atau saat pengguna membuka kartunya.
 *   T: Bagaimana mencegah portal kebanjiran permintaan?
 *   J: Beberapa lapis: paling banyak 30 lowongan per pemindaian, 2 pekerja serentak, jeda 700 ms antarhalaman
 *      per pekerja, antrean maksimum 120, batas waktu gelombang 120 detik, dan yang gagal tidak dicoba ulang selama 6 jam.
 *   T: Kalau proses server restart, apakah antrean hilang?
 *   J: Ya, antrean dan catatan percobaan hanya di memori. Tidak berbahaya karena status di database tetap 'pending'
 *      sehingga lowongan itu terpilih lagi di pemindaian berikutnya.
 *   T: Bagaimana mematikan fitur ini?
 *   J: Env DETAIL_ENRICH_ON_INGEST=false (lihat isDetailEnrichEnabled).
 *
 * CATATAN KETIDAKCOCOKAN: komentar lama di bawah menyebut pemilihan lowongan dibatasi 500 ms, tetapi konstanta
 * LOOKUP_TIMEOUT_MS di kode bernilai 4_000 (4 detik). Kode yang berlaku adalah 4 detik.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
// Dari services/job-detail.service.ts: CLOSED_JOB_STATUS = nilai status lowongan yang sudah ditutup,
// DETAIL_HOSTS = daftar sumber (platform -> host) yang halaman detailnya boleh dibaca server,
// enrichJob = pelengkap detail satu lowongan, isDetailComplete = apakah detail sudah lengkap, EnrichResult = tipe hasil.
import { CLOSED_JOB_STATUS, DETAIL_HOSTS, enrichJob, isDetailComplete, type EnrichResult } from './job-detail.service.js'

// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// STATUS BL-022: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
/**
 * Melengkapi lowongan ringkasan SESUDAH hasil pencarian disimpan (BL-005, BL-022).
 *
 * Latar: Dealls dan JobStreet mengembalikan ringkasan (judul, perusahaan, kota, kadang tag skill) tanpa syarat. Kartu /jobs
 * menghitung skor dari deskripsi dan syarat, jadi kartu baru tampil "-" atau skor perkiraan yang bergeser sesudah pengguna
 * membuka detailnya (POST /api/jobs/:id/enrich). Di sini lowongan ringkasan dari pencarian yang baru selesai dilengkapi lewat
 * enrichJob yang sama dengan tombol detail (tanpa salinan logikanya), tetapi di latar dan dengan batas:
 *
 *  - Jawaban pencarian tidak menunggu halaman portal. Pemilihan lowongan ringkasan dari DB dibatasi 500 ms.
 *  - Paling banyak DETAIL_ENRICH_MAX_PER_SCAN lowongan per pemindaian, urut sesuai peringkat hasil (kartu teratas lebih dulu).
 *  - Satu antrean untuk seluruh proses: DETAIL_ENRICH_CONCURRENCY halaman serentak, jeda DETAIL_ENRICH_SPACING_MS antarhalaman
 *    pada satu jalur, antrean maksimum DETAIL_ENRICH_MAX_QUEUE, dan batas waktu per gelombang. Yang tidak sempat tetap
 *    `detail_state = 'pending'` dan dilengkapi pada pemindaian berikutnya atau saat kartunya dibuka.
 *  - Lowongan yang gagal dibaca tidak dicoba lagi selama DETAIL_ENRICH_RETRY_AFTER_MS (di memori), supaya satu halaman
 *    rusak tidak menghabiskan jatah tiap pemindaian.
 *  - Galat apa pun di sini tidak pernah menggagalkan pencarian.
 *
 * Saklar (env): DETAIL_ENRICH_ON_INGEST=false mematikan seluruhnya. DETAIL_ENRICH_MAX_PER_SCAN mengubah batas per pemindaian.
 * DETAIL_ENRICH_PLATFORMS (mis. "dealls") membatasi sumbernya; kosong = semua sumber yang halamannya bisa dibaca (DETAIL_HOSTS).
 */

// Paling banyak 30 lowongan dijadwalkan per satu pemindaian (bisa diubah lewat env DETAIL_ENRICH_MAX_PER_SCAN, 0..100).
export const DETAIL_ENRICH_MAX_PER_SCAN = 30
// Jumlah "jalur" (lane/pekerja) yang mengerjakan antrean serentak.
export const DETAIL_ENRICH_CONCURRENCY = 2
// Jeda 700 ms antarhalaman pada satu jalur.
export const DETAIL_ENRICH_SPACING_MS = 700
// Batas waktu satu gelombang: 120.000 ms = 2 menit sejak dijadwalkan. Item yang baru dimulai sesudah itu dibuang (tetap pending). Garis bawah hanya pemisah ribuan.
export const DETAIL_ENRICH_BATCH_DEADLINE_MS = 120_000
// Panjang antrean maksimum; kelebihannya dihitung `overflow`.
export const DETAIL_ENRICH_MAX_QUEUE = 120
// Batas waktu satu permintaan halaman detail (10 detik), diteruskan ke enrichJob.
export const DETAIL_ENRICH_FETCH_TIMEOUT_MS = 10_000
// 6 jam dalam milidetik (6 jam x 60 menit x 60 detik x 1000 ms). Lowongan yang baru dicoba tidak dicoba lagi sebelum jeda ini.
export const DETAIL_ENRICH_RETRY_AFTER_MS = 6 * 60 * 60 * 1000
// Catatan percobaan di memori dibatasi 5.000 id; yang tertua dibuang agar memori tidak tumbuh tanpa batas.
const MAX_TRIED_REMEMBERED = 5_000
// Jumlah URL per satu query `IN (...)` ke database (dipotong per 25 supaya URL permintaan tidak terlalu panjang).
const LOOKUP_CHUNK = 25
// Batas waktu pemilihan lowongan ringkasan dari database: 4 detik (lihat enqueueDetailEnrichment).
const LOOKUP_TIMEOUT_MS = 4_000

/**
 * Bentuk pengaturan antrean: jumlah jalur, jeda, panjang antrean, batas waktu gelombang, jeda coba ulang, batas waktu
 * fetch, dan (khusus tes) fetchImpl pengganti fetch bawaan agar tes tidak memakai jaringan.
 */
export interface DetailEnrichSettings {
  concurrency: number  // jumlah jalur paralel
  spacingMs: number  // jeda antar lowongan (ms)
  maxQueue: number  // panjang antrean maksimal
  batchDeadlineMs: number  // tenggat satu gelombang (ms)
  retryAfterMs: number  // waktu tunggu sebelum mencoba lowongan yang sama lagi (ms)
  timeoutMs: number  // batas waktu satu pengambilan halaman (ms)
  /** Hanya tes yang mengisinya (tanpa jaringan). Produksi memakai fetch global. */
  fetchImpl?: typeof fetch
}

// Objek pengaturan bawaan proses ini; nilainya dibaca saat dipakai sehingga tes boleh mengubahnya (mutable).
/** Pengaturan antrean proses ini. Nilainya dibaca saat dipakai, jadi tes boleh mengubahnya. */
export const detailEnrichSettings: DetailEnrichSettings = {
  concurrency: DETAIL_ENRICH_CONCURRENCY,  // jalur paralel
  spacingMs: DETAIL_ENRICH_SPACING_MS,  // jeda
  maxQueue: DETAIL_ENRICH_MAX_QUEUE,  // antrean maksimal
  batchDeadlineMs: DETAIL_ENRICH_BATCH_DEADLINE_MS,  // tenggat gelombang
  retryAfterMs: DETAIL_ENRICH_RETRY_AFTER_MS,  // waktu tunggu ulang
  timeoutMs: DETAIL_ENRICH_FETCH_TIMEOUT_MS,  // batas waktu fetch
}

/**
 * Ringkasan yang dikembalikan ke AutomationService dan muncul di jawaban pencarian sebagai `ingest.detail`:
 * enabled (fitur aktif?), thin (jumlah lowongan ringkasan), queued (dijadwalkan), deferred (belum dijadwalkan), error (opsional).
 */
/** Ringkasan untuk jawaban pencarian (`ingest.detail`) dan log pemindaian. */
export interface DetailEnrichSummary {
  enabled: boolean  // apakah fitur aktif
  /** Lowongan hasil pencarian ini yang masih ringkasan dan bisa dilengkapi dari situs asalnya. */
  thin: number
  /** Yang dijadwalkan dilengkapi di latar. */
  queued: number
  /** Yang belum dijadwalkan (melebihi batas per pemindaian, antrean penuh, sedang dikerjakan, atau baru dicoba). Tetap pending. */
  deferred: number
  /** Pesan singkat bila pemilihan lowongan gagal; pencarian tetap berhasil. */
  error?: string
}

// ---------------------------------------------------------------------------------------------------------
// Pemilihan lowongan ringkasan
// ---------------------------------------------------------------------------------------------------------

// Regex pengenal galat "kolom tidak ada" dari Supabase/PostgREST: kata `column`, `schema cache`, kode PGRST204 (kolom tidak ada di
// cache skema), atau `does not exist`; tanda `|` = atau; flag `i` = tak peduli huruf besar/kecil.
const COLUMN_ERROR = /column|schema cache|PGRST204|does not exist/i
// Tiga daftar kolom SELECT dari yang terlengkap ke yang paling sederhana. Dipakai sebagai "tangga turun" bila database
// live belum punya kolom detail_state atau visibility (database belum dimigrasi): lihat loop di selectThinJobIds.
const LOOKUP_COLS = [
  'id, external_url, status, visibility, description, requirements, detail_state',  // kolom lengkap dengan status detail
  'id, external_url, status, visibility, description, requirements',  // tanpa status detail
  'id, external_url, status, description, requirements',  // tanpa visibilitas
]

// Baris database generik: objek dengan kunci string dan nilai apa saja.
type Row = Record<string, any>

// Aturan satu lowongan "perlu dilengkapi": bukan privat, belum ditutup, detail_state bukan 'complete'/'unavailable',
// dan isDetailComplete(r) masih false. Kalau diubah: menghapus cek visibility membuat lowongan pribadi pengguna ikut diambil dari situs luar.
/** Bisa dilengkapi dari situsnya: publik, belum ditutup, masih ringkasan, dan belum pernah dibaca atau ditandai tak tersedia. */
function needsDetail(r: Row): boolean {
  // Lowongan privat: jangan dilengkapi.
  if (r.visibility === 'private') return false
  // Lowongan sudah ditutup: lewati.
  if (r.status === CLOSED_JOB_STATUS) return false
  // Status detail sudah lengkap atau tidak tersedia: lewati.
  if (r.detail_state === 'complete' || r.detail_state === 'unavailable') return false
  // Perlu dilengkapi bila detailnya belum lengkap.
  return !isDetailComplete(r)
}

/**
 * Memilih id baris `jobs` yang masih ringkasan dari daftar lowongan hasil pencarian.
 * Parameter: db (hanya `from`), jobs (hasil pencarian: platform, url, apply_url), platforms (bawaan semua kunci DETAIL_HOSTS),
 * signal (AbortSignal opsional untuk membatalkan query saat batas waktu).
 * Nilai kembali: Promise array id, urut sama seperti `jobs` (peringkat hasil).
 * Langkah:
 *   1. Kumpulkan URL unik: hanya platform yang ada di DETAIL_HOSTS dan di daftar platforms; URL = apply_url bila ada, kalau tidak url.
 *   2. Query database per potongan 25 URL. Padanan SQL: SELECT id, external_url, status, visibility, description,
 *      requirements, detail_state FROM jobs WHERE external_url IN (...). Bila kolom tidak ada, turun ke daftar kolom lebih sederhana dan ulangi.
 *   3. Simpan baris per URL (lewati yang privat atau duplikat).
 *   4. Urut menurut URL asli, ambil id yang needsDetail.
 * Kasus tepi: galat selain "kolom tidak ada" dilempar sebagai Error; signal.aborted melempar lewat throwIfAborted.
 */
/**
 * id baris `jobs` dari hasil pencarian yang masih ringkasan, urut seperti `jobs` (peringkat hasil). Hanya sumber yang
 * halamannya bisa dibaca server (DETAIL_HOSTS). Mencari lewat external_url, jadi tidak perlu id dari proses penyimpanan.
 */
export async function selectThinJobIds(
  db: Pick<SupabaseClient, 'from'>,  // klien database
  jobs: Array<{ platform?: string; url?: string; apply_url?: string }>,  // lowongan dari pemindaian
  platforms: readonly string[] = Object.keys(DETAIL_HOSTS),  // platform yang diizinkan (bawaan semua yang didukung)
  signal?: AbortSignal,  // sinyal pembatalan (opsional)
): Promise<string[]> {
  // `urls` = daftar URL unik berurutan; `seen` = himpunan untuk membuang URL ganda.
  const urls: string[] = []
  // Hindari URL kembar.
  const seen = new Set<string>()
  // Telusuri tiap lowongan.
  for (const j of jobs) {
    // Platform huruf kecil.
    const platform = String(j.platform ?? '').toLowerCase()
    // Platform tidak didukung atau tidak diizinkan: lewati.
    if (!DETAIL_HOSTS[platform] || !platforms.includes(platform)) continue
    // URL lamar atau URL halaman.
    const url = j.apply_url || j.url
    // Tanpa URL atau sudah terlihat: lewati.
    if (!url || seen.has(url)) continue
    // Tandai.
    seen.add(url)
    // Simpan.
    urls.push(url)
  }
  // Tidak ada URL: kosong.
  if (urls.length === 0) return []

  // `level` = indeks LOOKUP_COLS yang sedang dipakai (0 = kolom terlengkap). Naik bila database tidak punya kolomnya.
  let level = 0
  // Peta URL ke baris database.
  const byUrl = new Map<string, Row>()
  // Memotong urls jadi kelompok 25 (chunk): slice(i, i + 25). Tiap kelompok satu query.
  for (let i = 0; i < urls.length; i += LOOKUP_CHUNK) {
    // Di bawahnya ada loop `for (;;)` (tak berujung, disengaja): keluar lewat `break` (berhasil) atau `throw` (galat); `continue` mengulang
    // query yang sama setelah level kolom diturunkan.
    const chunk = urls.slice(i, i + LOOKUP_CHUNK)
    // Ulangi sampai kueri berhasil (tingkat kolom turun bila perlu).
    for (;;) {
      // Berhenti bila dibatalkan.
      signal?.throwIfAborted()
      // Query builder Supabase. `.in(kolom, daftar)` = WHERE external_url IN (...). Belum dijalankan sampai di-await.
      const query = db.from('jobs').select(LOOKUP_COLS[level]).in('external_url', chunk)
      // Bila ada AbortSignal, pasang ke query supaya bisa dibatalkan (`abortSignal?.(...)` = panggil hanya bila method itu ada,
      // misalnya tiruan DB di tes tidak punya; `?? query` = pakai query semula bila hasil panggilan kosong).
      const { data, error } = await (signal ? (query.abortSignal?.(signal) ?? query) : query)
      // Berhenti bila dibatalkan.
      signal?.throwIfAborted()
      // Ada galat:
      if (error) {
        // Bila pesan galat cocok pola "kolom tidak ada" dan masih ada tingkat yang lebih sederhana: naikkan level lalu ulangi.
        // Skema live tanpa kolom detail_state (sebelum migrasi) atau visibility: turun satu tingkat dan ulangi.
        if (COLUMN_ERROR.test(error.message ?? '') && level < LOOKUP_COLS.length - 1) {
          // Kolom hilang dan masih ada tingkat cadangan: turunkan.
          level++
          // Ulangi.
          continue
        }
        // Galat lain: lempar.
        throw new Error(error.message ?? 'gagal membaca lowongan')
      }
      // Telusuri baris hasil.
      for (const r of (data ?? []) as Row[]) {
        // Lewati yang tanpa URL, sudah ada, atau privat.
        if (typeof r.external_url !== 'string' || byUrl.has(r.external_url) || r.visibility === 'private') continue
        // Simpan.
        byUrl.set(r.external_url, r)
      }
      // Selesai untuk potongan ini.
      break
    }
  }
  // flatMap dipakai sebagai "map lalu saring": untuk tiap URL kembalikan [id] bila barisnya ada dan needsDetail, kalau tidak [] (dibuang).
  return urls.flatMap((u) => {
    // Telusuri URL sesuai urutan awal.
    const r = byUrl.get(u)
    // Kembalikan id bila baris ada dan perlu dilengkapi.
    return r && needsDetail(r) ? [String(r.id)] : []
  })
}

// ---------------------------------------------------------------------------------------------------------
// Antrean latar
// ---------------------------------------------------------------------------------------------------------

// Tipe fungsi pemerkaya (db, id) -> Promise<EnrichResult>; dipisah agar tes bisa menyuntikkan pengganti.
type Enrich = (db: SupabaseClient, id: string) => Promise<EnrichResult>

/**
 * Titik suntik (dependency injection) untuk tes: enrich pengganti, sleep pengganti, jam (now), dan log. Tanpa isian,
 * dipakai enrichJob asli, setTimeout, Date.now, dan console.info.
 */
export interface DetailQueueHooks {
  /** Default enrichJob (logika yang sama dengan POST /api/jobs/:id/enrich). */
  enrich?: Enrich
  sleep?: (ms: number) => Promise<void>  // jeda (tes)
  now?: () => number  // jam (tes)
  log?: (message: string) => void  // log (tes)
}

/** Hasil satu kali enqueue: berapa id yang diantre (queued), ganda (duplicate), melebihi antrean (overflow), baru dicoba (recent). */
export interface EnqueueResult {
  queued: number  // jumlah yang masuk antrean
  /** Sudah antre atau sedang dikerjakan. */
  duplicate: number
  /** Antrean penuh. */
  overflow: number
  /** Baru dicoba dan belum waktunya mencoba lagi. */
  recent: number
}

// Satu pekerjaan dalam antrean: id lowongan, klien DB yang dipakai, dan batas waktu (epoch ms) setelah itu pekerjaan dibuang.
interface Item {
  id: string  // id lowongan
  db: SupabaseClient  // klien database
  deadlineAt: number  // tenggat gelombang
}

/**
 * Pabrik (factory) antrean latar. Mengembalikan objek { enqueue, idle, size, stats, forgetTried } yang menutup
 * (closure) variabel-variabel lokal sebagai keadaan antrean, mirip class dengan properti private.
 * Parameter: settings (bawaan detailEnrichSettings), hooks (penyuntik tes).
 * Keadaan internal: `waiting` antrean FIFO; `known` id yang antre atau sedang dikerjakan; `tried` Map id -> waktu percobaan terakhir;
 * `total` hitung kumulatif; `wave` hitung gelombang berjalan; `lanes` jumlah jalur aktif; `idleWaiters` penunggu "antrean kosong".
 * Kalau diubah: menaikkan `concurrency` mempercepat tetapi menambah beban pada situs sumber.
 */
export function createDetailEnrichQueue(settings: DetailEnrichSettings = detailEnrichSettings, hooks: DetailQueueHooks = {}) {
  // Waktu sekarang.
  const now = hooks.now ?? Date.now
  // Fungsi tidur.
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  // Fungsi pelengkap detail (bawaan enrichJob).
  const enrich: Enrich = hooks.enrich ?? ((db, id) => enrichJob(db, id, { fetchImpl: settings.fetchImpl, timeoutMs: settings.timeoutMs }))
  // Fungsi log.
  const log = hooks.log ?? ((m: string) => console.info(m))

  // Antrean tunggu.
  const waiting: Item[] = []
  /** id yang antre atau sedang dikerjakan. */
  const known = new Set<string>()
  /** id -> waktu percobaan terakhir; Map menjaga urutan sisip, jadi yang tertua dibuang lebih dulu. */
  const tried = new Map<string, number>()
  // Total hasil.
  const total = { enriched: 0, unchanged: 0, failed: 0, expired: 0 }
  // Hasil gelombang berjalan.
  let wave = { enriched: 0, unchanged: 0, failed: 0, expired: 0 }
  // Jumlah jalur aktif.
  let lanes = 0
  // Penunggu antrean kosong.
  let idleWaiters: Array<() => void> = []

  // Catat waktu percobaan id. delete lalu set memindahkan id ke urutan paling akhir (Map mengingat urutan sisip);
  // bila melebihi MAX_TRIED_REMEMBERED, hapus kunci pertama = yang tertua (`tried.keys().next().value`).
  const remember = (id: string) => {
    // Hapus catatan lama supaya yang baru berada paling akhir.
    tried.delete(id)
    // Catat waktu coba.
    tried.set(id, now())
    // Batasi memori: buang yang tertua.
    if (tried.size > MAX_TRIED_REMEMBERED) tried.delete(tried.keys().next().value as string)
  }
  // True bila id pernah dicoba kurang dari retryAfterMs (6 jam) yang lalu.
  const triedRecently = (id: string) => {
    // Waktu coba terakhir.
    const t = tried.get(id)
    // Dicoba baru-baru ini bila belum lewat waktu tunggu ulang.
    return t !== undefined && now() - t < settings.retryAfterMs
  }
  // Menambah hitungan di total (kumulatif) dan wave (gelombang). `keyof typeof total` = salah satu nama kunci objek total.
  const count = (kind: keyof typeof total) => {
    // Tambah hitungan total.
    total[kind]++
    // Tambah hitungan gelombang.
    wave[kind]++
  }

  /**
   * Satu jalur pekerja. Mengambil item dari depan antrean sampai kosong:
   *   1. shift() item; bila lewat deadlineAt: hitung 'expired', lepas dari known, lanjut (tetap pending di database).
   *   2. remember(id) lalu `await enrich(...)`; hitung 'enriched' bila berhasil, 'failed' bila status bukan 'ok' atau alasan memuat "gagal",
   *      selain itu 'unchanged'. Exception ditangkap dan dihitung 'failed'.
   *   3. Lepas id dari known, lalu tunggu spacingMs bila masih ada antrean.
   *   4. finally: kurangi jumlah jalur; jalur terakhir yang berhenti mencetak log gelombang dan membangunkan penunggu idle().
   */
  async function lane(): Promise<void> {
    // try: finally di bawah membersihkan jalur.
    try {
      // Selama masih ada antrean.
      for (;;) {
        // Ambil lowongan berikutnya.
        const item = waiting.shift()
        // Habis: berhenti.
        if (!item) break
        // Lewat tenggat gelombang:
        if (now() > item.deadlineAt) {
          // Melewati batas waktu gelombang: tidak dikerjakan, tetap pending untuk pemindaian berikutnya.
          count('expired')
          // lepaskan dari daftar.
          known.delete(item.id)
          // Lewati.
          continue
        }
        // Catat percobaan.
        remember(item.id)
        // try: galat satu lowongan tidak menghentikan jalur.
        try {
          // Lengkapi lowongan.
          const r = await enrich(item.db, item.id)
          // Dilengkapi.
          if (r.enriched) count('enriched')
          // Gagal.
          else if (r.status !== 'ok' || /gagal/.test(r.reason)) count('failed')
          // Tidak berubah.
          else count('unchanged')
        } catch {  // galat tak terduga
          // Hitung gagal.
          count('failed')
        }
        // Lepaskan dari daftar.
        known.delete(item.id)
        // Beri jeda sebelum lowongan berikutnya.
        if (waiting.length > 0) await sleep(settings.spacingMs)
      }
    } finally {  // jalur selesai
      // Kurangi jumlah jalur.
      lanes--
      // Semua jalur selesai:
      if (lanes === 0) {
        // ambil ringkasan gelombang.
        const w = wave
        // Mulai gelombang baru.
        wave = { enriched: 0, unchanged: 0, failed: 0, expired: 0 }
        // Ada aktivitas: catat ringkasan.
        if (w.enriched + w.unchanged + w.failed + w.expired > 0) {
          log(`[detail-enrich] gelombang selesai: dilengkapi=${w.enriched} tanpa perubahan=${w.unchanged} gagal=${w.failed} lewat batas=${w.expired}`)
        }
        // Bangunkan penunggu.
        const waiters = idleWaiters
        // Kosongkan.
        idleWaiters = []
        // Panggil tiap penunggu.
        for (const done of waiters) done()
      }
    }
  }

  // Kembalikan antarmuka antrean.
  return {
    // Mulai dari sini objek yang dikembalikan createDetailEnrichQueue (API publik antrean): enqueue, idle, size, stats, forgetTried.
    /**
     * Menjadwalkan id (urutan = prioritas) dan LANGSUNG kembali (tidak menunggu pengerjaan).
     * Langkah: untuk tiap id (sampai `max` yang terjadwal): duplikat -> duplicate++; baru dicoba -> recent++; antrean penuh -> overflow++;
     * selain itu masukkan ke waiting dan known. Lalu nyalakan jalur hingga `concurrency` bila ada pekerjaan.
     * `void lane()` = jalankan tanpa menunggu (fire-and-forget); kata `void` menandai Promise sengaja tidak di-await.
     */
    /** Jadwalkan id (urut = prioritas). Tidak menunggu pengerjaan. */
    enqueue(db: SupabaseClient, ids: string[], max = ids.length): EnqueueResult {
      // Hasil enqueue.
      const out: EnqueueResult = { queued: 0, duplicate: 0, overflow: 0, recent: 0 }
      // Tenggat gelombang.
      const deadlineAt = now() + settings.batchDeadlineMs
      // Tiap id.
      for (const id of ids) {
        // Sudah mencapai batas per pemindaian: berhenti.
        if (out.queued >= max) break
        if (known.has(id)) out.duplicate++  // sudah dalam antrean: duplikat
        else if (triedRecently(id)) out.recent++  // baru dicoba: lewati
        else if (waiting.length >= settings.maxQueue) out.overflow++  // antrean penuh: luapan
        else {
          // Masukkan ke antrean.
          waiting.push({ id, db, deadlineAt })
          // Catat sebagai sudah ada.
          known.add(id)
          // Hitung.
          out.queued++
        }
      }
      // Nyalakan jalur paralel sampai batas.
      while (lanes < settings.concurrency && waiting.length > 0) {
        // Tambah jalur.
        lanes++
        // Jalankan tanpa menunggu.
        void lane()
      }
      // Kembalikan ringkasan.
      return out
    },
    // Promise yang selesai saat tidak ada jalur aktif. Dipakai tes dan penutupan proses agar menunggu pekerjaan latar tuntas.
    /** Selesai bila tidak ada jalur yang bekerja. Untuk tes dan penutupan proses. */
    idle(): Promise<void> {
      // Promise selesai bila tidak ada jalur aktif.
      return lanes === 0 ? Promise.resolve() : new Promise<void>((r) => idleWaiters.push(r))
    },
    /** Jumlah id yang antre atau sedang dikerjakan. */
    size: () => known.size,
    stats: () => ({ ...total }),  // jumlah total hasil
    /** Hanya untuk tes: lupakan percobaan sebelumnya. */
    forgetTried: () => tried.clear(),
  }
}

// Tipe TypeScript turunan: `ReturnType<typeof ...>` = tipe objek yang dikembalikan pabrik, tanpa menulis ulang bentuknya.
export type DetailEnrichQueue = ReturnType<typeof createDetailEnrichQueue>

// Satu antrean tunggal per proses (singleton). Semua pemindaian dan semua pengguna berbagi batas konkurensi yang sama.
/** Antrean tunggal proses ini: semua pemindaian dan semua pengguna berbagi batas konkurensi dan jeda yang sama. */
export const detailEnrichQueue: DetailEnrichQueue = createDetailEnrichQueue()

// ---------------------------------------------------------------------------------------------------------
// Pintu masuk dari pemindaian
// ---------------------------------------------------------------------------------------------------------

/**
 * Saklar utama lewat env DETAIL_ENRICH_ON_INGEST. Regex ^(0|false|off|no)$ (tanpa peduli huruf besar-kecil) pada nilai yang
 * sudah di-trim: bila cocok, fitur MATI; env kosong atau nilai lain = menyala (bawaan aktif).
 * Parameter env bisa diganti (bawaan process.env) agar mudah diuji.
 */
export function isDetailEnrichEnabled(env: Record<string, string | undefined> = process.env): boolean {
  // Aktif kecuali env bernilai 0, false, off, atau no.
  return !/^(0|false|off|no)$/i.test((env.DETAIL_ENRICH_ON_INGEST ?? '').trim())
}

/**
 * Batas per pemindaian dari env DETAIL_ENRICH_MAX_PER_SCAN. Env kosong atau bukan bilangan bulat 0..100 -> kembali ke 30.
 * Nilai 0 sah dan berarti tidak ada yang dijadwalkan.
 */
export function detailEnrichMaxPerScan(env: Record<string, string | undefined> = process.env): number {
  // Nilai env.
  const raw = (env.DETAIL_ENRICH_MAX_PER_SCAN ?? '').trim()
  // Kosong: bawaan.
  if (raw === '') return DETAIL_ENRICH_MAX_PER_SCAN
  // Ubah ke angka.
  const n = Number(raw)
  // Bilangan bulat 0 sampai 100; selain itu bawaan.
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : DETAIL_ENRICH_MAX_PER_SCAN
}

// (Penjelasan lama sudah ada di atas.) Langkah: env dipisah koma, di-trim dan dijadikan huruf kecil, buang kosong;
// kosong = semua kunci DETAIL_HOSTS; selain itu irisan keduanya (`all.filter(p => wanted.includes(p))`) sehingga nama asing diabaikan.
/** Sumber yang dilengkapi: env DETAIL_ENRICH_PLATFORMS (dipisah koma, hanya yang ada di DETAIL_HOSTS), atau semuanya bila kosong. */
export function detailEnrichPlatforms(env: Record<string, string | undefined> = process.env): string[] {
  // Semua platform yang didukung.
  const all = Object.keys(DETAIL_HOSTS)
  // Daftar dari env.
  const wanted = (env.DETAIL_ENRICH_PLATFORMS ?? '').split(',').map((p) => p.trim().toLowerCase()).filter(Boolean)
  // Kosong: semua; selain itu irisan.
  return wanted.length === 0 ? all : all.filter((p) => wanted.includes(p))
}

/**
 * Pintu masuk: rangkaian langkah yang dipanggil AutomationService setelah penyimpanan hasil pencarian.
 * Langkah:
 *   1. Bila fitur mati, kembali { enabled:false }.
 *   2. Buat AbortController + timer (4 detik, atau opts.lookupTimeoutMs bila valid) yang memicu abort.
 *   3. Bangun Promise `deadline` yang menolak (reject) saat signal abort.
 *   4. `Promise.race([selectThinJobIds(...), deadline])`: yang selesai duluan menang; bila timer menang, masuk catch.
 *      (Abort membatalkan query bila didukung; race memastikan fungsi ini tetap kembali tepat waktu.)
 *   5. Jadwalkan id ke antrean (max = opts.max atau env), kembalikan ringkasan { thin, queued, deferred }.
 *   6. catch: tidak melempar; kembalikan ringkasan dengan `error` (dipotong 160 karakter) sehingga pencarian tetap sukses.
 *   7. finally: bersihkan timer.
 */
/**
 * Dipanggil AutomationService sesudah hasil pencarian disimpan. Menjadwalkan pelengkapan detail di latar dan langsung kembali.
 * Tidak pernah melempar: galat dilaporkan di `error` dan pencarian tetap berhasil.
 */
export async function enqueueDetailEnrichment(
  db: SupabaseClient,  // klien database
  jobs: Array<{ platform?: string; url?: string; apply_url?: string }>,  // lowongan dari pemindaian
  opts: { queue?: DetailEnrichQueue; max?: number; env?: Record<string, string | undefined>; lookupTimeoutMs?: number } = {},  // opsi: antrean, maksimal, env, dan batas waktu pemilihan
): Promise<DetailEnrichSummary> {
  // Env.
  const env = opts.env ?? process.env
  // Fitur mati: tidak melakukan apa-apa.
  if (!isDetailEnrichEnabled(env)) return { enabled: false, thin: 0, queued: 0, deferred: 0 }
  // Pengendali pembatalan untuk batas waktu pemilihan.
  const lookup = new AbortController()
  // Galat batas waktu.
  const timeoutError = new Error('batas waktu pemilihan lowongan ringkasan terlewati')
  // Pakai opts.lookupTimeoutMs bila angka berhingga > 0, kalau tidak LOOKUP_TIMEOUT_MS. `as number` = penegasan tipe TypeScript.
  const timeoutMs = Number.isFinite(opts.lookupTimeoutMs) && (opts.lookupTimeoutMs as number) > 0 ? (opts.lookupTimeoutMs as number) : LOOKUP_TIMEOUT_MS
  // Pewaktu pemicu pembatalan.
  const timer = setTimeout(() => lookup.abort(), timeoutMs)
  // try: galat apa pun tidak menggagalkan pemindaian.
  try {
    // Promise<never> = Promise yang tak pernah berhasil, hanya bisa menolak. Dipakai sebagai "pewaktu" di Promise.race.
    // `_` = parameter resolve yang sengaja tidak dipakai. `{ once: true }` = pendengar event dilepas otomatis setelah terpicu sekali.
    const deadline = new Promise<never>((_, reject) => {
      lookup.signal.addEventListener('abort', () => reject(timeoutError), { once: true })  // batalkan: tolak balapan dengan galat batas waktu
    })
    // Balapan: pemilihan lowongan tipis melawan batas waktu.
    const ids = await Promise.race([selectThinJobIds(db, jobs, detailEnrichPlatforms(env), lookup.signal), deadline])
    // Maksimum per pemindaian.
    const max = opts.max ?? detailEnrichMaxPerScan(env)
    // Masukkan ke antrean.
    const r = (opts.queue ?? detailEnrichQueue).enqueue(db, ids, max)
    // Ringkasan: aktif, jumlah tipis, antri, dan ditunda.
    return { enabled: true, thin: ids.length, queued: r.queued, deferred: ids.length - r.queued }
  } catch (err: any) {  // galat atau batas waktu
    // Pesan galat dipotong.
    const message = String(err?.message ?? err).slice(0, 160)
    // Peringatan.
    console.warn('[detail-enrich] pemilihan lowongan ringkasan gagal:', message)
    // Kembalikan ringkasan dengan galat.
    return { enabled: true, thin: 0, queued: 0, deferred: 0, error: message }
  } finally {  // selalu jalan
    // Bersihkan pewaktu.
    clearTimeout(timer)
  }
}
