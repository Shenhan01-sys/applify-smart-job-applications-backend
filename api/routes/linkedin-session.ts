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
  db?: { from(table: string): any }
}

// Penolong: catat masalah konfigurasi ke log (tanpa nilai kunci) dan jawab 503 dengan `code: 'session_encryption_not_configured'`.
// Parameter bertipe `any` (tidak dicek TypeScript). Nilai kembali: objek `reply` yang sudah dikirim, supaya pemanggil bisa `return` langsung.
/** 503: kunci enkripsi sesi tidak layak. Galat konfigurasi dicatat di log server, tanpa nilai kunci. */
function replyConfigError(request: any, reply: any, problem: string) {
  request.log.error(`[config] ${problem}`)
  return reply.status(503).send({ error: problem, code: 'session_encryption_not_configured' })
}

/**
 * Plugin Fastify untuk kelompok /api/linkedin (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; `opts.db` hanya diisi tes). Nilai kembali: Promise kosong. Efek samping: mendaftarkan lima rute.
 */
export async function linkedinSessionRoutes(
  app: FastifyInstance,
  opts: LinkedinSessionRoutesOptions
) {
  // Mengambil klien Supabase secara malas: `opts.db` bila ada (tes), kalau tidak muat klien asli lewat dynamic import agar modul ini aman di-import tanpa menyalakan server.
  const getDb = async () => opts.db ?? (await import('../index.js')).supabase

  // GET /api/linkedin/status : status sesi LinkedIn pengguna (ada/tidak, aktif/kedaluwarsa), dihitung `sessionManagerService.checkSession(userId, 'linkedin')`.
  // Jawaban: apa pun yang dikembalikan service. Galat dicatat (dipotong 200 karakter) dan dijawab 500.
  // Get LinkedIn session status
  app.get('/status', async (request, reply) => {
    // Pola setiap handler: id pengguna dari `request.user` (diisi authMiddleware); kosong berarti 401.
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    try {
      const status = await sessionManagerService.checkSession(userId, 'linkedin')
      return status
    } catch (error: any) {
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: status failed')
      return reply.status(500).send({ error: 'Gagal memeriksa sesi LinkedIn' })
    }
  })

  // GET /api/linkedin/instructions : teks petunjuk dan daftar cookie yang dibutuhkan (`li_at`, `JSESSIONID`, `bcookie`).
  // `recommendedApproach: 'manual_browser_login'` hanya label bagi frontend. Parameter pertama `_request` tidak dipakai (awalan `_`). Tidak menyentuh database.
  // Get login instructions
  app.get('/instructions', async (_request, reply) => {
    return {
      platform: 'linkedin',
      instructions: sessionManagerService.getLoginInstructions('linkedin'),
      requiredCookies: ['li_at', 'JSESSIONID', 'bcookie'],
      recommendedApproach: 'manual_browser_login',
    }
  })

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
  app.post('/import', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    // Destructuring dengan nilai bawaan: `expiresDays` bernilai 30 bila tidak dikirim. `as any` mematikan pengecekan tipe karena bentuk badan tidak dideklarasikan.
    const { cookies, userAgent, expiresDays = 30 } = request.body as any

    // `li_at` = cookie utama sesi login LinkedIn. Tanpa cookie ini sesi tidak ada gunanya, jadi permintaan ditolak lebih awal.
    if (!cookies || !cookies.li_at) {
      return reply.status(400).send({ error: 'Missing required cookies (li_at)' })
    }

    // Tanpa kunci enkripsi yang sah, cookie tidak diterima (tidak ada kunci bawaan).
    const problem = sessionKeyProblem()
    if (problem) return replyConfigError(request, reply, problem)

    try {
      // `new Date()` = waktu sekarang. `setDate(getDate() + n)` memajukan tanggal n hari (JavaScript otomatis menggeser bulan bila lewat akhir bulan).
      const expiresAt = new Date()
      expiresAt.setDate(expiresAt.getDate() + expiresDays)

      const sessionData = {
        cookies,
        // `||` memakai teks User-Agent bawaan bila klien tidak mengirim `userAgent` (atau mengirim teks kosong).
        userAgent: userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        importedAt: new Date().toISOString(),
      }

      // Panggilan HTTP ke server sendiri. Pesan permintaan membawa token Bearer pengguna (`request.headers.authorization`) supaya rute sesi bisa mengenali pemilik sesi.
      // `process.env.PORT || 4000` = port yang sama dengan server ini (lihat api/index.ts).
      // Save to platform_sessions (encrypted by sessions route handler)
      const res = await fetch(`http://localhost:${process.env.PORT || 4000}/api/sessions/linkedin`, {
        method: 'POST',
        headers: {
          Authorization: request.headers.authorization || '',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          session_data: sessionData,
          expires_at: expiresAt.toISOString(),
        }),
      })

      if (!res.ok) {
        const err = await res.text()
        throw new Error(err)
      }

      const result = await res.json()

      return {
        success: true,
        message: 'LinkedIn session imported successfully',
        expiresAt: expiresAt.toISOString(),
        session: result,
      }
    } catch (error: any) {
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: status failed')
      return reply.status(500).send({ error: 'Gagal memeriksa sesi LinkedIn' })
    }
  })

  // POST /api/linkedin/verify : memeriksa apakah sesi LinkedIn tersimpan masih berlaku.
  // Langkah: ambil sesi terdekripsi lewat `getLinkedInSession` (null bila tidak ada -> jawab `{ valid: false }`), lalu `verifyLinkedInSession` menilai sesi itu.
  // Jawaban: `{ valid, message }`. `SessionKeyConfigError` dijawab 503; galat lain 500.
  // Verify current session
  app.post('/verify', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    try {
      const sessionData = await sessionManagerService.getLinkedInSession(userId)

      if (!sessionData) {
        return { valid: false, message: 'No session found' }
      }

      const isValid = await sessionManagerService.verifyLinkedInSession(sessionData)

      return {
        valid: isValid,
        message: isValid ? 'Session is valid' : 'Session invalid or expired',
      }
    } catch (error: any) {
      if (error instanceof SessionKeyConfigError) return replyConfigError(request, reply, error.message)
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: verify failed')
      return reply.status(500).send({ error: 'Gagal memverifikasi sesi LinkedIn' })
    }
  })

  // POST /api/linkedin/refresh : memperpanjang `expires_at` sesi LinkedIn 30 hari dari sekarang (tidak mengubah cookie).
  // Langkah: cari baris sesi milik pengguna (404 bila tidak ada), hitung tanggal baru, UPDATE `expires_at` dan `updated_at`.
  // Setara SQL: SELECT * FROM platform_sessions WHERE user_id = :u AND platform = 'linkedin' LIMIT 1;
  // UPDATE platform_sessions SET expires_at = :baru, updated_at = now() WHERE id = :id.
  // Catatan: ini hanya memperpanjang tanggal di database; cookie LinkedIn yang kedaluwarsa di sisi LinkedIn tidak diperbarui oleh rute ini.
  // Refresh session
  app.post('/refresh', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    try {
      // Get existing session
      const supabase = await getDb()
      const { data: existing } = await supabase
        .from('platform_sessions')
        // Mengambil semua kolom baris sesi (termasuk ciphertext `session_data`) hanya untuk mengetahui `existing.id`; isinya tidak dikirim ke klien.
        .select('*')
        .eq('user_id', userId)
        .eq('platform', 'linkedin')
        .single()

      if (!existing) {
        return reply.status(404).send({ error: 'No LinkedIn session found to refresh' })
      }

      // Extend expiry by 30 days
      const newExpiresAt = new Date()
      newExpiresAt.setDate(newExpiresAt.getDate() + 30)

      const { error } = await supabase
        .from('platform_sessions')
        .update({
          expires_at: newExpiresAt.toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id)

      if (error) {
        request.log.error({ err: String(error.message ?? error).slice(0, 200) }, 'linkedin-session: refresh failed')
        return reply.status(500).send({ error: 'Gagal memperbarui sesi LinkedIn' })
      }

      return {
        success: true,
        message: 'Session refreshed',
        newExpiresAt: newExpiresAt.toISOString(),
      }
    } catch (error: any) {
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'linkedin-session: status failed')
      return reply.status(500).send({ error: 'Gagal memeriksa sesi LinkedIn' })
    }
  })
}
