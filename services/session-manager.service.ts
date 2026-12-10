/**
 * ============================================================================
 * services/session-manager.service.ts : pengelola sesi login platform (khusus LinkedIn)
 * ============================================================================
 *
 * PERAN FILE
 * Satu kelas, `SessionManagerService`, yang mengurus data sesi login di tabel `platform_sessions`:
 * memeriksa apakah pengguna punya sesi yang masih berlaku (`checkSession`), membaca dan mendekripsi sesi
 * LinkedIn (`getLinkedInSession`), memeriksa kelayakannya (`verifyLinkedInSession`), memberi petunjuk
 * login manual (`getLoginInstructions`), dan menghapus sesi kedaluwarsa (`cleanupExpiredSessions`).
 * Penyimpanan sesi (enkripsi lalu insert/update) BUKAN di sini, melainkan di api/routes/sessions.ts.
 *
 * POSISI DI ALUR APPLIFY
 * Pemakai langsung hanya api/routes/linkedin-session.ts (prefix /api/linkedin):
 * - `GET  /api/linkedin/status`       -> `checkSession(userId, 'linkedin')`
 * - `GET  /api/linkedin/instructions` -> `getLoginInstructions('linkedin')`
 * - `POST /api/linkedin/verify`       -> `getLinkedInSession` lalu `verifyLinkedInSession`
 * (`POST /api/linkedin/import` menyimpan lewat rute /api/sessions/linkedin; `POST /api/linkedin/refresh`
 * memperpanjang kedaluwarsa langsung lewat Supabase, tanpa kelas ini.)
 * File ini memanggil services/session-crypto.ts (`decryptSession`) dan mengimpor `LinkedInMCPClient`
 * (mcp/linkedin/index.js). Klien Supabase dimuat dari api/index.ts saat pertama dipakai.
 *
 * ANALOGI LARAVEL
 * Mirip sebuah Service class / Repository Laravel yang membungkus model `PlatformSession`
 * (`PlatformSession::where('user_id', $id)->where('platform', 'linkedin')->first()`), dipanggil dari controller.
 *
 * DAFTAR ISI
 * - SessionManagerService.constructor(client?) : klien DB opsional (untuk tes)
 * - db() : ambil klien Supabase (lazy)
 * - checkSession(userId, platform) : ada tidaknya sesi dan masih valid atau tidak
 * - getLinkedInSession(userId) : sesi LinkedIn terdekripsi atau null
 * - verifyLinkedInSession(sessionData) : cek sederhana keberadaan cookie li_at
 * - getLoginInstructions(platform) : teks petunjuk login manual
 * - cleanupExpiredSessions() : hapus baris kedaluwarsa
 * - sessionManagerService : instance tunggal (singleton)
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Apakah `verifyLinkedInSession` benar-benar membuka LinkedIn untuk menguji sesi?
 * J: Tidak. Walau komentar lama menyebut "testing a page load", kode hanya memeriksa apakah objek sesi memuat
 *    cookie `li_at` (`!!sessionData?.cookies?.li_at`). Komentar di dalam fungsi mengakui bahwa pengujian
 *    dengan browser sungguhan "would need to be implemented". Jadi `valid: true` artinya cookie ADA, bukan
 *    sesinya terbukti masih aktif di LinkedIn.
 * T: Kenapa klien Supabase dimuat lewat `import()` dinamis di `db()`?
 * J: Supaya modul ini bisa di-import (mis. oleh tes) tanpa langsung menyalakan server di api/index.ts, yang
 *    berisi `app.listen`. Impor dinamis baru terjadi saat metode pertama kali dipanggil.
 * T: Apa yang terjadi bila kunci berubah dan sesi lama tidak bisa dibuka?
 * J: `decryptSession` melempar SessionDecryptError; `getLinkedInSession` menangkapnya, mencatat satu baris di
 *    log, dan mengembalikan null. Rute menjawab `valid: false, message: 'No session found'`; pengguna perlu
 *    mengimpor ulang sesinya.
 */

// Klien MCP LinkedIn (modul internal mcp/linkedin). MCP di proyek ini = modul adaptor portal kerja.
// Dibuat sebagai properti dan sebagai variabel lokal di bawah, tetapi keduanya tidak dipakai (lihat catatan di bawah).
import { LinkedInMCPClient } from '../mcp/linkedin/index.js'
// decryptSession = buka string "v2:..." menjadi objek sesi. SessionDecryptError = galat bila tidak bisa dibuka.
import { SessionDecryptError, decryptSession } from './session-crypto.js'

export class SessionManagerService {  // layanan pengelola sesi login portal pengguna (disimpan terenkripsi)
  // CATATAN: properti ini dibuat tetapi tidak dibaca di mana pun di file ini (kemungkinan sisa dari rencana
  // membuka browser sungguhan; dugaan, tidak tercatat). Konstruktor LinkedInMCPClient ringan (hanya mengisi
  // nama dan opsi, tidak membuka browser), jadi tidak berbahaya, hanya tidak terpakai.
  private linkedinClient = new LinkedInMCPClient()

  /**
   * `client` hanya diisi di tes. Tanpa itu, klien Supabase milik server dimuat saat pertama dipakai
   * (bukan saat modul di-import, supaya modul ini bisa di-import tanpa menyalakan server).
   *
   * `private readonly client?: {...}` = "parameter properti" TypeScript: otomatis membuat properti `this.client`.
   * Tipe `{ from(table: string): any }` hanya menuntut objek punya method `from(...)` seperti klien Supabase.
   */
  constructor(private readonly client?: { from(table: string): any }) {}

  /**
   * Ambil klien database. Memakai klien suntikan (tes) bila ada; kalau tidak, impor dinamis `api/index.js`
   * dan ambil ekspor `supabase`. `as unknown as {...}` = pengecoran tipe dua tahap agar TypeScript menerima.
   */
  private async db(): Promise<{ from(table: string): any }> {
    return this.client ?? ((await import('../api/index.js')).supabase as unknown as { from(table: string): any })  // klien yang disuntikkan bila ada; kalau tidak, ambil klien Supabase bawaan dari modul api (diimpor saat dibutuhkan)
  }

  /**
   * Check if user has a valid session for a platform
   *
   * Parameter : `userId` id pengguna (uuid), `platform` mis. 'linkedin'.
   * Kembali   : `{ hasSession, isValid, expiresAt?, lastUsed? }`. `hasSession: false` bila baris tidak ada
   *             atau kueri galat; `isValid` = `is_active` dan belum lewat `expires_at`.
   * Padanan SQL: SELECT * FROM platform_sessions WHERE user_id = :userId AND platform = :platform LIMIT 1
   *             (`.single()` meminta tepat satu baris; bila nol atau lebih dari satu baris, hasilnya `error`).
   * Catatan   : `select('*')` ikut mengambil kolom `session_data` terenkripsi ke memori server, padahal hanya
   *             kolom tanggal dan flag yang dipakai. Tidak ikut dikirim ke klien. Tidak ada dekripsi di sini.
   * Kalau diubah: mengganti `expiresAt > now` menjadi `>=` hanya menggeser batas satu milidetik; menghapus
   *             pengecekan `is_active` membuat sesi yang dinonaktifkan tetap dianggap valid.
   */
  async checkSession(userId: string, platform: string): Promise<{
    hasSession: boolean  // sudah punya sesi
    isValid: boolean  // sesi masih berlaku
    expiresAt?: string  // waktu kedaluwarsa
    lastUsed?: string  // terakhir dipakai
  }> {  // hasil: status sesi berlaku atau tidak
    // Ambil klien database.
    const supabase = await this.db()
    // Rantai query-builder Supabase: from(tabel).select(kolom).eq(kolom, nilai) = WHERE kolom = nilai.
    const { data, error } = await supabase
      .from('platform_sessions')  // tabel sesi platform
      .select('*')  // semua kolom
      .eq('user_id', userId)  // milik pengguna
      .eq('platform', platform)  // untuk platform ini
      .single()  // tepat satu baris (galat bila tidak ada)

    // Tidak ada baris atau ada galat: tidak punya sesi.
    if (error || !data) {
      // Kembalikan tidak ada sesi dan tidak valid.
      return { hasSession: false, isValid: false }
    }

    // Waktu sekarang.
    const now = new Date()
    // `expires_at` kosong (null) berarti tidak kedaluwarsa.
    const expiresAt = data.expires_at ? new Date(data.expires_at) : null
    // Valid bila aktif dan belum kedaluwarsa (atau tanpa batas).
    const isValid = data.is_active && (!expiresAt || expiresAt > now)

    // Kembalikan status sesi.
    return {
      hasSession: true,  // ada baris sesi
      isValid,  // valid atau tidak
      expiresAt: data.expires_at,  // waktu kedaluwarsa
      lastUsed: data.last_used_at,  // terakhir dipakai
    }
  }

  /**
   * Data sesi LinkedIn yang sudah didekripsi, atau null bila tidak ada sesi atau sesinya tidak dapat dibaca.
   * Melempar SessionKeyConfigError bila SESSION_ENCRYPTION_KEY tidak layak (kosong, pendek, atau nilai contoh):
   * sesi tidak dibaca tanpa kunci yang sah, dan tidak ada kunci bawaan (session-crypto.ts).
   *
   * Parameter : `userId` id pengguna.
   * Kembali   : objek sesi (mis. `{ cookies: { li_at }, userAgent, importedAt }`) atau null.
   * Padanan SQL: SELECT session_data FROM platform_sessions WHERE user_id = :userId AND platform = 'linkedin' LIMIT 1
   * Langkah   : 1) ambil baris; bila galat/tidak ada -> null;
   *             2) `decryptSession(data.session_data?.encrypted)`; `?.` = aman bila `session_data` null;
   *             3) SessionDecryptError ditelan: log satu baris, kembalikan null;
   *             4) galat lain (termasuk SessionKeyConfigError) dilempar lagi agar rute menjawab 503.
   * Kalau diubah: menelan SessionKeyConfigError juga akan menyembunyikan salah-konfigurasi kunci sebagai
   *             "tidak ada sesi".
   */
  async getLinkedInSession(userId: string): Promise<any> {
    // Ambil klien database.
    const supabase = await this.db()
    // Ambil kolom session_data milik pengguna untuk LinkedIn.
    const { data, error } = await supabase
      .from('platform_sessions')  // tabel sesi platform
      .select('session_data')  // kolom sesi terenkripsi
      .eq('user_id', userId)  // milik pengguna
      .eq('platform', 'linkedin')  // LinkedIn
      .single()  // tepat satu baris

    // Tidak ada baris atau ada galat: tidak ada sesi.
    if (error || !data) {
      // Kembalikan null.
      return null
    }

    // try: dekripsi bisa gagal bila kunci berubah atau data rusak.
    try {
      // Buka enkripsi "v2:..." menjadi objek sesi.
      return decryptSession(data.session_data?.encrypted)
    } catch (err) {  // gagal mendekripsi
      // Galat dekripsi yang dikenal: sesi tak terbaca dengan kunci sekarang.
      if (err instanceof SessionDecryptError) {
        // Catat pesan galat (tidak memuat isi sesi).
        console.error('LinkedIn session cannot be decrypted with the current key:', err.message)
        // Kembalikan null (sesi dianggap tidak ada).
        return null
      }
      // Galat lain: lempar ke pemanggil.
      throw err
    }
  }

  /**
   * Verify LinkedIn session by testing a page load
   *
   * CATATAN KEJUJURAN: komentar di atas (komentar lama, tidak diubah) menjanjikan uji pemuatan halaman, tetapi
   * kode saat ini hanya memeriksa keberadaan cookie `li_at` di objek sesi. Variabel `client` di dalam `try`
   * dibuat lalu tidak dipakai (dead code).
   *
   * Parameter : `sessionData` objek sesi hasil getLinkedInSession.
   * Kembali   : true bila `sessionData.cookies.li_at` ada dan tidak kosong; selain itu false.
   *             `!!x` mengubah nilai apa pun menjadi boolean; `?.` mencegah galat bila `cookies` tidak ada.
   * Efek samping: `new LinkedInMCPClient()` dibuat tetapi tidak dipakai (konstruktornya ringan, tidak membuka browser).
   * Kalau diubah: mengganti dengan uji browser sungguhan membuat `verify` bisa benar-benar mendeteksi sesi basi.
   */
  async verifyLinkedInSession(sessionData: any): Promise<boolean> {
    // try: pemeriksaan bisa melempar galat.
    try {
      // Initialize browser with session
      const client = new LinkedInMCPClient()
      // This would need to be implemented with actual browser context
      // For now, return based on the decrypted session holding the LinkedIn login cookie
      return !!sessionData?.cookies?.li_at
    } catch (error) {  // galat saat memeriksa
      // Catat hanya 120 karakter pertama pesan.
      console.error('Session verification failed:', String((error as any)?.message ?? error).slice(0, 120))
      // Anggap sesi tidak valid.
      return false
    }
  }

  /**
   * Get instructions for user to login manually
   *
   * Parameter : `platform` mis. 'linkedin' atau 'jobstreet'.
   * Kembali   : teks petunjuk (bahasa Inggris, ditampilkan di antarmuka). Platform lain mendapat kalimat umum
   *             `Login to <platform> and export session cookies.` lewat operator `||`.
   * Kalau diubah: menambah platform = menambah satu kunci di objek `instructions`.
   */
  getLoginInstructions(platform: string): string {
    // Peta nama platform ke teks petunjuk.
    const instructions: Record<string, string> = {
      // Petunjuk LinkedIn (daftar langkah dalam bahasa Inggris).
      linkedin: `To enable LinkedIn automation:
1. Open Chrome browser
2. Login to LinkedIn with your credentials
3. Stay logged in (do not logout)
4. Export cookies using browser dev tools or extension
5. Paste the exported session data in the field below

Alternatively, our team can help setup persistent browser profiles.`,
      // Petunjuk JobStreet.
      jobstreet: `To enable JobStreet automation:
1. Login to JobStreet Indonesia (jobstreet.co.id)
2. Keep browser session active
3. Export session cookies
4. Paste below for automation use`,
    }

    // Platform tak dikenal: petunjuk umum.
    return instructions[platform] || `Login to ${platform} and export session cookies.`
  }

  /**
   * Delete expired sessions
   *
   * Padanan SQL: DELETE FROM platform_sessions WHERE expires_at < now() AND expires_at IS NOT NULL
   *             (`.lt` = "less than"; `.neq('expires_at', null)` dimaksudkan sebagai "tidak null").
   * Kembali   : jumlah baris yang dihapus, atau 0 bila galat.
   * CATATAN   : (1) Hasil `delete()` tanpa `.select()` umumnya tidak mengembalikan baris, jadi `data` biasanya
   *             null dan fungsi cenderung selalu mengembalikan 0 walau baris terhapus (dugaan; perilaku persis
   *             tergantung versi supabase-js). (2) Dalam hasil pencarian di folder backend dan worker fungsi ini
   *             tidak dipanggil dari mana pun selain definisinya (dead code).
   */
  async cleanupExpiredSessions(): Promise<number> {
    // Ambil klien database.
    const supabase = await this.db()
    // Hapus sesi yang sudah kedaluwarsa. SQL padanan: DELETE FROM platform_sessions WHERE expires_at < now() AND expires_at IS NOT NULL.
    const { data, error } = await supabase
      .from('platform_sessions')  // tabel sesi platform
      .delete()  // hapus
      .lt('expires_at', new Date().toISOString())  // yang batasnya sudah lewat
      .neq('expires_at', null)  // abaikan yang tanpa batas

    // Galat database.
    if (error) {
      // Catat hanya kode galat.
      console.error('Failed to cleanup sessions:', String((error as any)?.code ?? (error as any)?.message ?? 'db_error').slice(0, 120))
      // Kembalikan 0.
      return 0
    }

    // Jumlah baris yang dihapus (0 bila tak ada).
    return (data as any[])?.length || 0
  }
}

// Instance tunggal yang diimpor rute (`sessionManagerService.checkSession(...)`). Tanpa argumen konstruktor,
// sehingga klien Supabase asli dipakai.
export const sessionManagerService = new SessionManagerService()
