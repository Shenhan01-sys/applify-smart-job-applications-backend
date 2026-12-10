// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE SESI LINKEDIN (api/routes/linkedin-session.ts)
 *
 * PERAN FILE
 * Endpoint khusus untuk mengelola sesi login LinkedIn pengguna: cek status (GET /status), panduan cara mengambil cookie
 * (GET /instructions), impor cookie dari browser (POST /import), verifikasi sesi (POST /verify), dan perpanjang masa berlaku (POST /refresh).
 * Cookie yang dipakai adalah `li_at` (wajib), `JSESSIONID`, dan `bcookie`. Penyimpanan terenkripsi sebenarnya dikerjakan rute
 * umum api/routes/sessions.ts; file ini membungkusnya khusus untuk LinkedIn.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (halaman src/routes/linkedin-session.tsx lewat src/services/automationApi.ts). Didaftarkan di api/index.ts dengan prefix `/api/linkedin` di dalam blok ber-auth.
 * - Memanggil: services/session-manager.service.ts (`checkSession`, `getLinkedInSession`, `verifyLinkedInSession`,
 *   `getLoginInstructions`), services/session-crypto.ts (cek kunci enkripsi), dan Supabase (tabel platform_sessions) untuk /refresh.
 * - /import memanggil POST /api/sessions/linkedin pada SERVER YANG SAMA lewat `fetch` ke `http://localhost:<PORT>`, lalu
 *   meneruskan header Authorization pengguna. Jadi permintaan itu melewati authMiddleware sekali lagi.
 * - Sesi yang tersimpan dibaca kembali oleh `getLinkedInSession` (services/session-manager.service.ts), yang mendekripsinya.
 *
 * ANALOGI LARAVEL
 * Seperti satu controller dengan lima method yang memanggil Service class (`SessionManagerService`). Pola `fetch` ke
 * `localhost` setara dengan sebuah controller yang memanggil route lain via `Http::post(url('/api/sessions/linkedin'))`
 * alih-alih memanggil class-nya langsung; itu tidak umum di Laravel.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest -> parsing JSON -> preHandler `authMiddleware` (isi request.user) -> handler ->
 * panggil service/Supabase -> JSON -> onSend -> respons.
 *
 * DAFTAR ISI
 * - `LinkedinSessionRoutesOptions` : opsi plugin (`db` tiruan untuk tes).
 * - `replyConfigError` : jawaban 503 bila kunci enkripsi sesi tidak layak.
 * - `linkedinSessionRoutes` : plugin; GET /status, GET /instructions, POST /import, POST /verify, POST /refresh.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa /import memanggil API sendiri lewat HTTP, bukan fungsi?" Alasan pastinya tidak tercatat di kode; dugaannya
 *   supaya logika enkripsi dan upsert hanya ada di satu tempat (sessions.ts). Konsekuensinya: butuh server bisa memanggil dirinya
 *   lewat `localhost:PORT`, dan satu permintaan jadi dua kali melewati auth.
 * - "Bagaimana LinkedIn dilindungi?" Cookie dienkripsi sebelum disimpan, kunci tidak punya nilai bawaan, dan tidak ada
 *   endpoint yang mengembalikan cookie terdekripsi.
 * - "Apa yang terjadi bila `li_at` tidak dikirim?" Dijawab 400 'Missing required cookies (li_at)'; tidak ada yang disimpan.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Objek tunggal berisi logika sesi: cek status sesi, ambil sesi LinkedIn, verifikasi sesi, teks petunjuk login.
import { sessionManagerService } from '../../services/session-manager.service.js'
// `sessionKeyProblem()` = teks masalah bila kunci SESSION_ENCRYPTION_KEY tidak layak (atau null bila layak).
// `SessionKeyConfigError` = kelas galat dari enkripsi/dekripsi bila kunci tidak layak; dicek dengan `instanceof`.
import { SessionKeyConfigError, sessionKeyProblem } from '../../services/session-crypto.js'

// Opsi plugin; `db` hanya diisi tes (database tiruan dengan method `from`). Produksi memuat klien Supabase asli saat dipakai.
/** Hanya tes yang mengisi `db`; produksi memuat klien Supabase server saat pertama dipakai. */
export interface LinkedinSessionRoutesOptions extends FastifyPluginOptions {
  db?: { from(table: string): any }  // klien database tiruan (tes) yang punya method `from`
}

// Penolong: catat masalah konfigurasi ke log (tanpa nilai kunci) dan jawab 503 dengan `code: 'session_encryption_not_configured'`.
// Parameter bertipe `any` (tidak dicek TypeScript). Nilai kembali: objek `reply` yang sudah dikirim, supaya pemanggil bisa `return` langsung.
/** 503: kunci enkripsi sesi tidak layak. Galat konfigurasi dicatat di log server, tanpa nilai kunci. */
function replyConfigError(request: any, reply: any, problem: string) {
  // Catat masalah konfigurasi ke log, tanpa nilai kunci.
  request.log.error(`[config] ${problem}`)
  // Balas 503 dengan kode session_encryption_not_configured.
  return reply.status(503).send({ error: problem, code: 'session_encryption_not_configured' })
}  // akhir: function replyConfigError(request: any, reply: any, pro...

/**
 * Plugin Fastify untuk kelompok /api/linkedin (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; `opts.db` hanya diisi tes). Nilai kembali: Promise kosong. Efek samping: mendaftarkan lima rute.
 */
export async function linkedinSessionRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute dipasang
  opts: LinkedinSessionRoutesOptions  // opsi untuk tes
) {
  // Mengambil klien Supabase secara malas: `opts.db` bila ada (tes), kalau tidak muat klien asli lewat dynamic import agar modul ini aman di-import tanpa menyalakan server.
  const getDb = async () => opts.db ?? (await import('../index.js')).supabase

  // GET /api/linkedin/status : status sesi LinkedIn pengguna (ada/tidak, aktif/kedaluwarsa), dihitung `sessionManagerService.checkSession(userId, 'linkedin')`.
  // Jawaban: apa pun yang dikembalikan service. Galat dicatat (dipotong 200 karakter) dan dijawab 500.
  // Get LinkedIn session status
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/status', async (request, reply) => {
    // Pola setiap handler: id pengguna dari `request.user` (diisi authMiddleware); kosong berarti 401.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // Pemeriksaan dibungkus try.
    try {
      // Hitung status sesi LinkedIn pengguna (checkSession di services/session-manager.service.ts).
      const status = await sessionManagerService.checkSession(userId, 'linkedin')
      // Kembalikan status itu apa adanya.
      return status
    // Tangkap galat dari service.
    } catch (error: any) {
      // Catat galat (dipotong 200 karakter).
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: status failed')
      return reply.status(500).send({ error: 'Gagal memeriksa sesi LinkedIn' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.get('/status', async (request, reply) =>

  // GET /api/linkedin/instructions : teks petunjuk dan daftar cookie yang dibutuhkan (`li_at`, `JSESSIONID`, `bcookie`).
  // `recommendedApproach: 'manual_browser_login'` hanya label bagi frontend. Parameter pertama `_request` tidak dipakai (awalan `_`). Tidak menyentuh database.
  // Get login instructions
  // Auth: authMiddleware sudah memverifikasi token; handler tidak butuh userId karena isinya sama untuk semua pengguna.
  // Validasi: tidak ada masukan yang dibaca.
  app.get('/instructions', async (_request, reply) => {
    // Kembalikan petunjuk login dan daftar cookie yang dibutuhkan.
    return {
      platform: 'linkedin',  // nama platform
      instructions: sessionManagerService.getLoginInstructions('linkedin'),  // teks petunjuk dari service
      requiredCookies: ['li_at', 'JSESSIONID', 'bcookie'],  // cookie yang wajib ada
      recommendedApproach: 'manual_browser_login',  // saran pendekatan untuk frontend (hanya label)
    }  // akhir: return
  })  // akhir: app.get('/instructions', async (_request, reply) =>

  // POST /api/linkedin/import
  // Badan: `{ cookies: { li_at, ... }, userAgent?, expiresDays? }` (bawaan 30 hari). Jawaban: `{ success, message, expiresAt, session }`.
  // Langkah kerja:
  // 1. Pastikan ada `cookies.li_at`; bila tidak, 400.
  // 2. Cek kunci enkripsi sesi (`sessionKeyProblem`); bila tidak layak, 503 sebelum apa pun dikirim.
  // 3. Hitung `expiresAt` = sekarang + `expiresDays` hari; susun `sessionData` (cookies, userAgent, waktu impor).
  // 4. `fetch` POST ke `http://localhost:<PORT>/api/sessions/linkedin` dengan header Authorization milik pengguna; di sanalah data dienkripsi dan disimpan.
  // 5. Bila jawaban tidak ok, lempar galat; bila ok, kembalikan ringkasan.
  // Efek samping: menulis ke platform_sessions (tidak langsung, lewat rute sesi).
  // Kasus tepi: `expiresDays` tidak divalidasi tipenya; jika klien mengirimnya sebagai teks, penjumlahan `getDate() + expiresDays`
  // menjadi penyambungan teks. Pesan galat di blok `catch` bawah ("Gagal memeriksa sesi LinkedIn", log 'status failed') tampaknya
  // tersalin dari rute /status dan tidak sesuai dengan operasi impor.
  // Kalau diubah: mengganti `localhost` ke host lain mengirim token pengguna ke host itu; menghapus pemeriksaan `li_at` membuat sesi kosong tersimpan.
  // Import session from browser
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/import', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Destructuring dengan nilai bawaan: `expiresDays` bernilai 30 bila tidak dikirim. `as any` mematikan pengecekan tipe karena bentuk badan tidak dideklarasikan.
    const { cookies, userAgent, expiresDays = 30 } = request.body as any

    // `li_at` = cookie utama sesi login LinkedIn. Tanpa cookie ini sesi tidak ada gunanya, jadi permintaan ditolak lebih awal.
    if (!cookies || !cookies.li_at) {
      return reply.status(400).send({ error: 'Missing required cookies (li_at)' })  // 400 Bad Request: cookie li_at wajib ada
    }

    // Tanpa kunci enkripsi yang sah, cookie tidak diterima (tidak ada kunci bawaan).
    const problem = sessionKeyProblem()
    // Kunci enkripsi tidak layak: balas 503 lewat replyConfigError.
    if (problem) return replyConfigError(request, reply, problem)

    // Penyimpanan dibungkus try.
    try {
      // `new Date()` = waktu sekarang. `setDate(getDate() + n)` memajukan tanggal n hari (JavaScript otomatis menggeser bulan bila lewat akhir bulan).
      const expiresAt = new Date()
      // Majukan tanggal kedaluwarsa sebanyak `expiresDays` hari.
      expiresAt.setDate(expiresAt.getDate() + expiresDays)

      // Susun data sesi yang akan disimpan.
      const sessionData = {
        cookies,  // cookie dari klien
        // `||` memakai teks User-Agent bawaan bila klien tidak mengirim `userAgent` (atau mengirim teks kosong).
        userAgent: userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        importedAt: new Date().toISOString(),  // waktu impor
      }  // akhir: const sessionData =

      // Panggilan HTTP ke server sendiri. Pesan permintaan membawa token Bearer pengguna (`request.headers.authorization`) supaya rute sesi bisa mengenali pemilik sesi.
      // `process.env.PORT || 4000` = port yang sama dengan server ini (lihat api/index.ts).
      // Save to platform_sessions (encrypted by sessions route handler)
      const res = await fetch(`http://localhost:${process.env.PORT || 4000}/api/sessions/linkedin`, {
        method: 'POST',  // metode POST
        headers: {  // header permintaan
          Authorization: request.headers.authorization || '',  // teruskan token Bearer pengguna
          'Content-Type': 'application/json',  // tipe isi JSON
        },
        body: JSON.stringify({  // badan JSON
          session_data: sessionData,  // data sesi (dienkripsi oleh rute sesi)
          expires_at: expiresAt.toISOString(),  // tanggal kedaluwarsa
        }),
      })

      // Rute sesi menolak: lempar galat berisi pesan dari rute itu.
      if (!res.ok) {
        const err = await res.text()  // baca teks galat
        throw new Error(err)  // lempar galat (ditangkap di catch)
      }

      // Baca hasil dari rute sesi.
      const result = await res.json()

      // Kembalikan hasil impor.
      return {
        success: true,  // penanda berhasil
        message: 'LinkedIn session imported successfully',  // pesan untuk UI
        expiresAt: expiresAt.toISOString(),  // tanggal kedaluwarsa
        session: result,  // data sesi dari rute sesi
      }  // akhir: return
    // Tangkap galat.
    } catch (error: any) {
      // Catat galat. Pesan log sama dengan rute status (kemungkinan salinan dari rute itu).
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: status failed')
      return reply.status(500).send({ error: 'Gagal memeriksa sesi LinkedIn' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/import', async (request, reply) =>

  // POST /api/linkedin/verify : memeriksa apakah sesi LinkedIn tersimpan masih berlaku.
  // Langkah: ambil sesi terdekripsi lewat `getLinkedInSession` (null bila tidak ada -> jawab `{ valid: false }`), lalu `verifyLinkedInSession` menilai sesi itu.
  // Jawaban: `{ valid, message }`. `SessionKeyConfigError` dijawab 503; galat lain 500.
  // Verify current session
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/verify', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Pemeriksaan dibungkus try.
    try {
      // Ambil sesi LinkedIn terdekripsi milik pengguna.
      const sessionData = await sessionManagerService.getLinkedInSession(userId)

      // Tidak ada sesi tersimpan: kembalikan valid false.
      if (!sessionData) {
        return { valid: false, message: 'No session found' }  // tidak valid karena sesi tidak ada
      }

      // Verifikasi sesi (verifyLinkedInSession di services/session-manager.service.ts).
      const isValid = await sessionManagerService.verifyLinkedInSession(sessionData)

      // Kembalikan hasil verifikasi.
      return {
        valid: isValid,  // apakah sesi valid
        message: isValid ? 'Session is valid' : 'Session invalid or expired',  // pesan untuk UI
      }
    // Tangkap galat.
    } catch (error: any) {
      // Kunci enkripsi bermasalah: balas 503 lewat replyConfigError.
      if (error instanceof SessionKeyConfigError) return replyConfigError(request, reply, error.message)
      // Catat galat.
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: verify failed')
      return reply.status(500).send({ error: 'Gagal memverifikasi sesi LinkedIn' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/verify', async (request, reply) =>

  // POST /api/linkedin/refresh : memperpanjang `expires_at` sesi LinkedIn 30 hari dari sekarang (tidak mengubah cookie).
  // Langkah: cari baris sesi milik pengguna (404 bila tidak ada), hitung tanggal baru, UPDATE `expires_at` dan `updated_at`.
  // Setara SQL: SELECT * FROM platform_sessions WHERE user_id = :u AND platform = 'linkedin' LIMIT 1;
  // UPDATE platform_sessions SET expires_at = :baru, updated_at = now() WHERE id = :id.
  // Catatan: ini hanya memperpanjang tanggal di database; cookie LinkedIn yang kedaluwarsa di sisi LinkedIn tidak diperbarui oleh rute ini.
  // Refresh session
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/refresh', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Pembaruan dibungkus try.
    try {
      // Get existing session
      const supabase = await getDb()
      // Cari baris sesi LinkedIn milik pengguna: SELECT * FROM platform_sessions WHERE user_id = :u AND platform =
      // 'linkedin' (satu baris).
      const { data: existing } = await supabase
        .from('platform_sessions')  // FROM platform_sessions
        // Mengambil semua kolom baris sesi (termasuk ciphertext `session_data`) hanya untuk mengetahui `existing.id`; isinya tidak dikirim ke klien.
        .select('*')
        .eq('user_id', userId)  // WHERE user_id = :userId
        .eq('platform', 'linkedin')  // AND platform = 'linkedin'
        .single()  // tepat satu baris

      // Tidak ada sesi: balas 404.
      if (!existing) {
        return reply.status(404).send({ error: 'No LinkedIn session found to refresh' })  // 404 Not Found
      }

      // Extend expiry by 30 days
      const newExpiresAt = new Date()
      // Majukan tanggal 30 hari dari sekarang.
      newExpiresAt.setDate(newExpiresAt.getDate() + 30)

      // Perbarui kedaluwarsa: UPDATE platform_sessions SET expires_at = :baru, updated_at = now() WHERE id = :id.
      const { error } = await supabase
        .from('platform_sessions')  // tabel platform_sessions
        .update({  // SET kolom berikut
          expires_at: newExpiresAt.toISOString(),  // kedaluwarsa baru
          updated_at: new Date().toISOString(),  // waktu pembaruan
        })
        .eq('id', existing.id)  // WHERE id = id sesi yang ditemukan

      // Galat database: catat lalu balas 500.
      if (error) {
        request.log.error({ err: String(error.message ?? error).slice(0, 200) }, 'linkedin-session: refresh failed')  // catat galat
        return reply.status(500).send({ error: 'Gagal memperbarui sesi LinkedIn' })  // 500 dengan pesan umum
      }

      // Kembalikan hasil pembaruan.
      return {
        success: true,  // penanda berhasil
        message: 'Session refreshed',  // pesan untuk UI
        newExpiresAt: newExpiresAt.toISOString(),  // tanggal kedaluwarsa baru
      }  // akhir: return
    // Tangkap galat tak terduga.
    } catch (error: any) {
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: status failed')  // catat galat (pesan log sama dengan rute status, kemungkinan salinan)
      return reply.status(500).send({ error: 'Gagal memeriksa sesi LinkedIn' })  // 500 dengan pesan umum (sama dengan rute status)
    }
  })  // akhir: app.post('/refresh', async (request, reply) =>
}  // akhir: 
