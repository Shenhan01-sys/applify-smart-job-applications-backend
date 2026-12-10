/**
 * services/extension-presence.ts: mencatat "terakhir terlihat" Ekstensi Browser pengguna di database (sinyal kehadiran).
 *
 * PERAN FILE
 * Setiap kali ekstensi menyapa backend (polling klaim tugas tiap menit atau heartbeat), file ini menulis waktu sekarang ke kolom `user_automation_settings.extension_last_seen_at`.
 * Worker membaca kolom itu untuk memutuskan apakah tugas yang gagal boleh dialihkan ke ekstensi. Penulisan dibatasi (throttle) satu kali per pengguna per 30 detik agar polling tidak membanjiri database,
 * dan aman bila kolom belum ada (migrasi belum diterapkan).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/extension.ts pada POST /api/extension/jobs/claim dan POST /api/extension/jobs/:id/heartbeat (`recordExtensionSeen`).
 * - Dibaca (melalui kolom database, bukan impor) oleh worker (`worker/src/lib/extensionFallback.ts`), yang memakai jendela 180 detik yang sama dengan `EXTENSION_PRESENCE_WINDOW_MS`.
 * - Tidak mengimpor modul proyek lain.
 *
 * ANALOGI LARAVEL
 * Mirip middleware "update last_seen" yang menulis `$user->touch('last_seen_at')`, tetapi diberi pembatas frekuensi (seperti `RateLimiter`) agar tidak menulis di setiap request.
 *
 * DAFTAR ISI
 * - EXTENSION_LAST_SEEN_COLUMN, SETTINGS_TABLE: nama kolom dan tabel.
 * - EXTENSION_PRESENCE_MIN_WRITE_MS, EXTENSION_PRESENCE_WINDOW_MS, EXTENSION_PRESENCE_MISSING_COLUMN_BACKOFF_MS: angka waktu.
 * - PresenceDb, lastAttempt, MAX_TRACKED_USERS: antarmuka DB dan penyimpan frekuensi di memori.
 * - isMissingColumn, resetExtensionPresenceThrottle, recordExtensionSeen: fungsi.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa penulisan dibatasi 30 detik? Ekstensi polling tiap menit plus heartbeat; tanpa batas, tiap request menjadi satu UPDATE.
 * 2. Apa yang terjadi bila kolom belum ada di database? Galat (kode 42703 atau PGRST204) diperlakukan sebagai "kolom belum ada": penulisan ditunda 10 menit dan klaim/heartbeat tidak pernah gagal karenanya.
 * 3. Apakah pembatas bekerja bila ada beberapa instance backend? Tidak; `lastAttempt` ada di memori satu proses, jadi tiap instance membatasi sendiri (dampaknya hanya penulisan sedikit lebih sering).
 */
// STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
/**
 * Sinyal kehadiran Ekstensi Browser (REQ-056): kapan ekstensi pengguna terakhir terlihat. `POST /api/extension/jobs/claim` (polling
 * ekstensi tiap menit) dan heartbeat menulis `user_automation_settings.extension_last_seen_at`. Worker membacanya
 * (`worker/src/lib/extensionFallback.ts`) untuk memutuskan apakah tugas yang gagal boleh dialihkan ke ekstensi tanpa bertanya.
 *
 * Aman sebelum migrasi (`migrations/DRAFT_2026-12-05_extension_last_seen_at.sql`): kolom belum ada (42703 / PGRST204) tidak pernah
 * menggagalkan klaim atau heartbeat; penulisan dilewati sampai jeda panjang berikutnya lalu dicoba lagi. Penulisan dibatasi satu kali
 * per pengguna per 30 detik supaya polling tidak membanjiri database.
 */

// Nama kolom yang ditulis. Dipakai juga untuk mengenali galat "kolom tidak ada" lewat teks pesan galat (lihat `isMissingColumn`).
export const EXTENSION_LAST_SEEN_COLUMN = 'extension_last_seen_at'
// Tabel pengaturan otomasi per pengguna (satu baris per pengguna, kunci `user_id`).
const SETTINGS_TABLE = 'user_automation_settings'

// Jeda minimum 30 detik (`30_000` ms; garis bawah hanya pemisah ribuan).
/** Jeda minimum antara dua penulisan untuk pengguna yang sama. */
export const EXTENSION_PRESENCE_MIN_WRITE_MS = 30_000
// Jendela "tersambung": 180 detik (3 menit). Konstanta ini TIDAK dipakai di file ini; ia disediakan agar nilainya sama dengan sisi worker.
/** Ekstensi dianggap tersambung bila terlihat dalam jendela ini (sama dengan worker/src/lib/extensionFallback.ts). */
export const EXTENSION_PRESENCE_WINDOW_MS = 180_000
// Penundaan penulisan sesudah ketahuan kolom belum ada: `10 * 60_000` = 10 menit (migrasi bisa diterapkan kapan saja, jadi dicoba lagi nanti).
/** Sesudah kolom ternyata belum ada, jangan coba menulis lagi selama ini (migrasi bisa diterapkan kapan saja). */
export const EXTENSION_PRESENCE_MISSING_COLUMN_BACKOFF_MS = 10 * 60_000

// Antarmuka database yang disyaratkan: cukup punya `.from(tabel)`. Sengaja sempit agar mudah ditiru di tes.
export interface PresenceDb {
  from(table: string): any  // query tabel
}

// Peta di memori: `userId -> waktu percobaan tulis terakhir (ms)`. `Map` = kamus kunci-nilai. Hilang saat proses restart (tidak masalah).
const lastAttempt = new Map<string, number>()
// Batas ukuran peta (5000 pengguna) agar memori tidak membengkak; di atas itu entri lama dibersihkan.
const MAX_TRACKED_USERS = 5000

// isMissingColumn: true bila galat database menandakan kolom `extension_last_seen_at` tidak ada. Kode `42703` = Postgres "undefined_column"; `PGRST204` = PostgREST "kolom tidak ditemukan di schema cache";
// atau teks pesan galat menyebut nama kolom (`new RegExp(nama, 'i')`: regex dibuat dari nama kolom, tidak peduli huruf besar/kecil). `String(err.message ?? '')` mencegah galat bila pesan kosong.
function isMissingColumn(err: any): boolean {
  if (!err) return false  // tanpa galat: false
  return err.code === '42703' || err.code === 'PGRST204' || new RegExp(EXTENSION_LAST_SEEN_COLUMN, 'i').test(String(err.message ?? ''))  // kode Postgres 42703, PostgREST PGRST204, atau pesan menyebut nama kolom
}

// resetExtensionPresenceThrottle: mengosongkan peta `lastAttempt`. Hanya dipakai tes agar tiap tes mulai bersih.
/** Hanya untuk tes: kosongkan batas frekuensi. */
export function resetExtensionPresenceThrottle(): void {
  lastAttempt.clear()  // kosongkan peta
}

/**
 * recordExtensionSeen: mencatat bahwa ekstensi pengguna terlihat sekarang.
 *
 * Parameter: `db` (klien Supabase), `userId`, `now` (bawaan sekarang). Nilai kembali: `true` bila penulisan benar-benar berhasil, selain itu `false`. TIDAK PERNAH melempar galat.
 *
 * Langkah kerja:
 * 1. Throttle: bila percobaan terakhir pengguna ini kurang dari 30 detik lalu, kembalikan false tanpa menyentuh database.
 * 2. Bila peta sudah >= 5000 entri, hapus entri yang sudah lewat 30 detik (pembersihan). Catat percobaan sekarang.
 * 3. UPDATE. Padanan SQL: `UPDATE user_automation_settings SET extension_last_seen_at = <ISO sekarang> WHERE user_id = ? RETURNING id`.
 * 4. Bila galat "kolom tidak ada": tunda percobaan berikutnya 10 menit (trik: waktu percobaan dicatat di MASA DEPAN sehingga selisih baru melewati 30 detik 10 menit kemudian) dan return false. Galat lain: peringatan di log, return false.
 * 5. Bila ada baris yang ter-update: return true.
 * 6. Bila tidak ada baris (pengguna belum punya pengaturan): INSERT baris baru `{ user_id, extension_last_seen_at }` dengan nilai bawaan tabel. Galat duplikat (23505, ada balapan) diabaikan; galat lain dicatat sebagai peringatan.
 * 7. `catch` terluar menelan semua galat tak terduga dengan peringatan.
 *
 * Efek samping: menulis `user_automation_settings`. Kalau diubah: bila throttle dibuang, setiap polling menjadi satu UPDATE database; bila `catch` dibuang, galat database bisa menggagalkan klaim tugas ekstensi.
 */
/**
 * Catat bahwa ekstensi pengguna terlihat sekarang. Mengembalikan true bila sebuah penulisan benar-benar berhasil.
 * Tidak pernah melempar: kegagalan hanya menjadi peringatan atau diam (kolom belum ada).
 */
export async function recordExtensionSeen(db: PresenceDb, userId: string, now: Date = new Date()): Promise<boolean> {
  try {  // galat apa pun ditelan: kehadiran tidak boleh menggagalkan permintaan
    const nowMs = now.getTime()  // waktu sekarang (ms)
    const prev = lastAttempt.get(userId)  // percobaan tulis terakhir pengguna ini
    if (prev !== undefined && nowMs - prev < EXTENSION_PRESENCE_MIN_WRITE_MS) return false  // belum 30 detik: lewati penulisan
    if (lastAttempt.size >= MAX_TRACKED_USERS) {  // peta terlalu besar
      for (const [id, at] of lastAttempt) if (nowMs - at >= EXTENSION_PRESENCE_MIN_WRITE_MS) lastAttempt.delete(id)  // buang entri yang sudah lewat jeda
    }
    lastAttempt.set(userId, nowMs)  // catat percobaan ini sebelum menulis
    const iso = now.toISOString()  // waktu sekarang (ISO)

    // `.select('id')` sesudah `.update(...)` meminta baris yang diubah dikembalikan; panjang `data` dipakai untuk mengetahui apakah ada baris yang cocok. Kunci objek `[EXTENSION_LAST_SEEN_COLUMN]: iso` memakai nama kolom dari konstanta (computed property name).
    // Padanan SQL: `UPDATE user_automation_settings SET extension_last_seen_at = ? WHERE user_id = ? RETURNING id`.
    const upd = await db.from(SETTINGS_TABLE).update({ [EXTENSION_LAST_SEEN_COLUMN]: iso }).eq('user_id', userId).select('id')
    if (upd?.error) {  // ada galat
      if (isMissingColumn(upd.error)) {  // kolom belum ada
        // Penjelasan perhitungan: `nowMs + BACKOFF - MIN_WRITE` dicatat sebagai "percobaan terakhir". Cek throttle berikutnya `now - prev < MIN_WRITE` baru salah setelah `now > nowMs + BACKOFF`, yaitu 10 menit.
        // Tahan percobaan berikutnya lebih lama: tanggal tulis ditaruh di masa depan sehingga jeda efektifnya BACKOFF.
        lastAttempt.set(userId, nowMs + EXTENSION_PRESENCE_MISSING_COLUMN_BACKOFF_MS - EXTENSION_PRESENCE_MIN_WRITE_MS)
        return false  // tidak menulis
      }
      console.warn(`[extension-presence] update gagal: ${upd.error.message}`)  // catat peringatan (tanpa data rahasia)
      return false  // tidak menulis
    }
    if (Array.isArray(upd?.data) && upd.data.length > 0) return true  // ada baris yang diubah: berhasil

    // Padanan SQL: `INSERT INTO user_automation_settings (user_id, extension_last_seen_at) VALUES (?, ?) RETURNING id`.
    // Pengguna belum punya baris pengaturan otomasi: dibuat dengan default tabel (pola yang sama dengan saveExtensionAutoUse).
    const ins = await db.from(SETTINGS_TABLE).insert({ user_id: userId, [EXTENSION_LAST_SEEN_COLUMN]: iso }).select('id')
    if (ins?.error) {  // INSERT gagal
      if (!isMissingColumn(ins.error) && ins.error.code !== '23505') console.warn(`[extension-presence] insert gagal: ${ins.error.message}`)  // catat, kecuali kolom belum ada atau bentrok balapan (kode 23505)
      return false  // tidak menulis
    }
    return true  // berhasil
  } catch (err: any) {  // galat tak terduga
    console.warn(`[extension-presence] dilewati: ${String(err?.message ?? err)}`)  // catat peringatan
    return false  // tidak menulis
  }
}
