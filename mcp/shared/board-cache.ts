/*
 * CACHE PAYLOAD PAPAN ATS (mcp/shared/board-cache.ts)
 *
 * PERAN FILE
 * Cache sederhana di memori (Map) dengan masa hidup pendek untuk data papan karier ATS publik (Greenhouse, Lever, Ashby, Workable).
 * Satu pencarian lintas sumber dengan banyak kata kunci akan menanyakan papan yang sama berulang kali; tanpa cache, JSON sebesar 1 sampai 1,5 MB
 * diunduh ulang setiap kali. Dengan cache, data yang sama dipakai ulang selama 5 menit.
 *
 * POSISI DI ALUR APPLIFY
 * Dipakai oleh klien ATS (mcp/greenhouse, lever, ashby, workable, breezy, teamtailor, manatal) di dalam `searchJobs`. Cache hidup di dalam satu proses (backend atau server MCP);
 * tidak dibagi antar proses atau antar host dan hilang saat proses restart.
 *
 * ANALOGI LARAVEL
 * Mirip `Cache::remember($key, $ttl, fn() => ...)` dengan driver `array`: ambil dari cache bila belum kedaluwarsa, kalau tidak jalankan closure lalu simpan.
 *
 * DAFTAR ISI
 * - `ATS_BOARD_CACHE_TTL_MS`, `ATS_BOARD_CACHE_MAX_ENTRIES` : umur entri (5 menit) dan jumlah maksimal entri (500).
 * - `CacheEntry` (tipe), `store` (Map penyimpan).
 * - `getOrFetchBoardPayload` : ambil dari cache atau jalankan fetcher. `clearBoardCache` : kosongkan cache (dipakai tes).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apa risiko cache di memori?" Data bisa basi sampai 5 menit dan tidak dibagi antar instance server; itu diterima karena lowongan jarang berubah dalam hitungan menit.
 * - "Apa yang terjadi bila cache penuh?" Entri tertua (yang pertama dimasukkan, urutan sisip Map) dibuang satu, lalu entri baru disimpan. Ini mirip antrean FIFO, bukan LRU: akses tidak memperbarui urutan.
 * - "Bagaimana ia dimatikan?" Memberi `ttlMs: 0` pada opsi membuat cache dilewati (tidak dibaca dan tidak disimpan).
 */
/**
 * Cache in-memory ringan ber-TTL singkat untuk payload papan ATS publik (Greenhouse, Lever, Ashby, Workable)
 * agar pencarian serentak dengan kata kunci berbeda tidak mengunduh ulang 1–1,5 MB JSON setiap kali (47.3 P2-07).
 * Berbatas jumlah entri agar memori proses tetap aman.
 */
// `5 * 60 * 1000` = 5 menit dalam milidetik.
export const ATS_BOARD_CACHE_TTL_MS = 5 * 60 * 1000
// UAT-038: Greenhouse menyimpan satu daftar ringan per papan (~0,1 MB) ditambah satu entri kecil (~10-30 KB) per
// lowongan yang deskripsinya diunduh (paling banyak 10 per papan), jadi 28 papan butuh sekitar 300 entri, bukan 28.
export const ATS_BOARD_CACHE_MAX_ENTRIES = 500

// Satu entri cache. `<T>` = generics: tipe nilai ditentukan pemakai (daftar lowongan, detail, dst.). `expiresAt` = waktu kedaluwarsa dalam milidetik epoch.
interface CacheEntry<T> {
  value: T  // nilai yang disimpan (tipe ditentukan pemakai)
  expiresAt: number  // waktu kedaluwarsa dalam milidetik epoch
}  // akhir: interface CacheEntry<T>

// Penyimpan cache tingkat modul (satu per proses). Kunci = teks buatan pemanggil (mis. nama platform + slug papan). `unknown` karena Map menampung berbagai jenis nilai; pembacaan di bawah memakai `as T`.
const store = new Map<string, CacheEntry<unknown>>()

/**
 * Mengambil data dari cache bila masih segar; bila tidak, menjalankan `fetcher` lalu menyimpan hasilnya.
 * Parameter: `key` (kunci cache), `fetcher` (fungsi async yang mengunduh data sebenarnya), `opts.ttlMs` (umur entri; bawaan 5 menit; 0 = matikan cache), `opts.nowMs` (jam tiruan untuk tes).
 * Nilai kembali: Promise berisi nilai (tipe `T` sama dengan hasil fetcher).
 * Langkah kerja:
 * 1. Hitung `ttlMs` dan `now`. Bila `ttlMs > 0`, cari `key`: bila ada dan belum kedaluwarsa kembalikan nilainya; bila ada tetapi kedaluwarsa, hapus.
 * 2. Jalankan `fetcher()` (di sini galat tidak ditangkap; ia merambat ke pemanggil dan tidak ada yang disimpan).
 * 3. Bila cache aktif: jika jumlah entri sudah mencapai batas, buang entri tertua (`store.keys().next().value` = kunci pertama yang disisipkan), lalu simpan `{ value, expiresAt: now + ttlMs }`.
 * Efek samping: mengubah Map. Catatan: dua pemanggil bersamaan dengan kunci sama yang belum ada keduanya menjalankan `fetcher` (tidak ada penggabungan permintaan yang sedang berjalan).
 * Kalau diubah: TTL lebih panjang mengurangi unduhan tetapi menampilkan lowongan lebih basi; menaikkan batas entri menambah pemakaian memori.
 */
export async function getOrFetchBoardPayload<T>(
  key: string,  // kunci cache (mis. nama platform dan slug papan)
  fetcher: () => Promise<T>,  // fungsi yang mengambil data segar bila cache kosong
  opts: { ttlMs?: number; nowMs?: number } = {}  // opsi: umur cache (ms) dan waktu sekarang (ms) yang bisa diganti tes
): Promise<T> {  // hasil: data dari cache atau hasil fetcher
  // Umur cache: dari opsi, kalau tidak 5 menit.
  const ttlMs = opts.ttlMs ?? ATS_BOARD_CACHE_TTL_MS
  // Waktu sekarang: dari opsi (tes) atau jam asli.
  const now = opts.nowMs ?? Date.now()
  // Umur cache 0 atau negatif berarti cache dimatikan.
  if (ttlMs > 0) {
    // Cari entri untuk kunci ini.
    const hit = store.get(key)
    // Entri ada dan belum kedaluwarsa:
    if (hit && hit.expiresAt > now) {
      return hit.value as T  // kembalikan nilai dari cache
    }
    // Entri ada tetapi sudah kedaluwarsa: buang.
    if (hit) store.delete(key)
  }  // akhir: if (ttlMs > 0)
  // Cache kosong atau kedaluwarsa: jalankan fetcher (panggilan jaringan).
  const value = await fetcher()
  // Simpan hasilnya bila cache aktif.
  if (ttlMs > 0) {
    // Cache penuh (500 entri): buang entri paling lama.
    if (store.size >= ATS_BOARD_CACHE_MAX_ENTRIES) {
      // Kunci pertama di Map adalah entri yang paling dulu dimasukkan.
      const oldest = store.keys().next().value
      // Hapus entri itu bila ada.
      if (oldest !== undefined) store.delete(oldest)
    }  // akhir: if (store.size >= ATS_BOARD_CACHE_MAX_ENTRIES)
    // Simpan nilai beserta waktu kedaluwarsa.
    store.set(key, { value, expiresAt: now + ttlMs })
  }  // akhir: if (ttlMs > 0)
  // Kembalikan data segar.
  return value
}

/**
 * Mengosongkan seluruh cache. Dipakai tes agar tiap tes mulai dari keadaan bersih.
 */
export function clearBoardCache(): void {
  // Kosongkan seluruh isi cache.
  store.clear()
}  // akhir: export function clearBoardCache(): void
