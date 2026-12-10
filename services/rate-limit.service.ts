/**
 * ============================================================================
 * services/rate-limit.service.ts : batas laju lamaran per platform dan kuota lamaran harian
 * ============================================================================
 *
 * PERAN FILE
 * Menghitung dua batas yang melindungi akun pengguna di situs lowongan dan menjaga paket langganan:
 * (1) BATAS PER PLATFORM per jam, mis. LinkedIn 30 per jam, Greenhouse 100 per jam;
 * (2) KUOTA HARIAN lamaran terkirim: paket free 10, pro 20, dihitung sejak 00:00 UTC.
 * Semua hitungan dibaca dari tabel `application_logs` (catatan setiap aksi otomasi) dan tabel `subscriptions`
 * (paket pengguna). File ini TIDAK menyimpan hitungan sendiri; "memakai kuota" = ada baris log baru.
 * Berbeda dari batas laju permintaan AI (services/ai-guard.service.ts): itu hal lain dan tidak berbagi kode.
 *
 * POSISI DI ALUR APPLIFY
 * Pemakai:
 * - api/routes/rate-limit.ts : `GET /api/rate-limits/status` (memanggil `getRateLimitStatus` dan `checkUserQuota`
 *   lewat Promise.all, untuk indikator jatah di antarmuka) dan `GET /api/rate-limits/platform/:name`
 *   (memanggil `checkPlatformLimit`).
 * - services/queue.service.ts : `assertPlatformLimit` memanggil `rateLimitService.checkPlatformLimit` saat sebuah
 *   lamaran yang sudah disetujui dimasukkan ke antrean (jalur `POST /api/approvals/:id/approve`, lewat
 *   `addApprovedApplyJob` / `addApprovedExtensionApplyJob`). Batas penuh -> `PlatformLimitReachedError`.
 * - services/extension-runner.ts : memakai tiga ekspor (`DAILY_APPLY_LIMIT`, `COUNTED_ACTIONS`, `startOfUtcDay`)
 *   di `checkExtensionDailyQuota`, yang dipanggil dari `authorizeExtensionSubmit`
 *   (`POST /api/extension/authorize-submit`) dan `reportExtensionRun` (`POST /api/extension/report-run`).
 * - Pasangan di sisi worker: worker/src/lib/quota.ts (angka dan aturan hitung HARUS sama).
 * File ini hanya membaca/menulis Supabase; klien dimuat dari api/index.ts saat pertama dipakai.
 *
 * ANALOGI LARAVEL / MYSQL
 * Mirip `RateLimiter` Laravel, tetapi hitungannya bukan di cache melainkan `SELECT COUNT(*) FROM application_logs
 * WHERE ...` pada tabel MySQL/Postgres. Karena hanya menghitung baris, hasilnya otomatis sama di semua proses server.
 *
 * DAFTAR ISI
 * - RateLimitDb : tipe klien DB minimal
 * - DAILY_APPLY_LIMIT, COUNTED_ACTIONS : konstanta kuota harian dan aksi yang dihitung
 * - startOfUtcDay(now) : awal hari UTC
 * - RateLimitConfig, UserQuota : tipe (UserQuota tidak dipakai)
 * - RateLimitService : kelas dengan metode checkPlatformLimit, checkUserQuota, recordRequest, getRateLimitStatus
 * - rateLimitService : instance tunggal
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Apa yang dihitung sebagai satu "lamaran" untuk kuota harian?
 * J: Baris application_logs dengan action 'apply' atau 'email_apply' DAN status 'success' sejak 00:00 UTC hari ini.
 *    Status lain (mis. 'ready', 'incomplete') tidak dihitung karena tidak benar-benar terkirim. Komentar lama di
 *    `checkUserQuota` mencatat bahwa dulu yang dihitung action 'submit' yang tidak pernah ditulis siapa pun,
 *    sehingga kuota selalu tampak belum terpakai.
 * T: Bagaimana kalau database galat saat memeriksa batas?
 * J: Gagal tertutup: fungsi melempar Error (`rate_limit_check_failed` atau `quota_check_failed`), bukan
 *    menjawab "boleh". Rute menjawab 503. Artinya "tidak tahu" diperlakukan sebagai "tolak sementara".
 * T: Kenapa reset kuota jam 07:00 WIB?
 * J: Hari dihitung dalam UTC (`Date.UTC(...)`), dan 00:00 UTC = 07:00 WIB. Itu pilihan di kode; alasan memilih
 *    UTC dan bukan WIB tidak tercatat (kemungkinan agar sama dengan worker dan server tidak bergantung zona waktu).
 * T: Apakah angka batas per platform bisa diubah tanpa deploy?
 * J: Tidak. Angka ada di Map `platformLimits` di dalam kelas (hard-coded). Mengubahnya butuh ubah kode dan deploy ulang.
 */

/** Minimal shape of the Supabase client used here (a fake is passed in tests). */
export interface RateLimitDb {
  from(table: string): any  // nama tabel diberikan, hasilnya query builder (tiruan tes boleh)
}

/**
 * Daily submission quota. Must match worker/src/lib/quota.ts, which enforces it before an apply job runs:
 * free 10, pro 20; counted from application_logs rows with action 'apply' or 'email_apply' and status
 * 'success' (what the worker writes for a real submission) since 00:00 UTC.
 */
// `as const` = objek dikunci menjadi literal read-only `{ free: 10; pro: 20 }`, sehingga `DAILY_APPLY_LIMIT[tier]`
// dengan tier 'free' | 'pro' dikenali kompilator sebagai angka. Kalau diubah: harus diubah bersamaan dengan
// worker/src/lib/quota.ts, kalau tidak UI menampilkan batas yang berbeda dari yang ditegakkan worker.
export const DAILY_APPLY_LIMIT = { free: 10, pro: 20 } as const
// Daftar aksi yang dihitung sebagai "lamaran terkirim": lewat browser (apply) atau lewat email (email_apply).
// Dipakai di `.in('action', [...COUNTED_ACTIONS])` (spread `...` menyalin isi array readonly menjadi array biasa).
export const COUNTED_ACTIONS = ['apply', 'email_apply'] as const

/**
 * Awal hari (00:00:00 UTC) untuk waktu `now`.
 *
 * Parameter : `now` bawaan sekarang; tes bisa memberi tanggal tertentu.
 * Kembali   : objek Date pada 00:00 UTC hari itu. `Date.UTC(tahun, bulan, tanggal)` membuat epoch ms pada
 *             tengah malam UTC; bulan mulai dari 0 (Januari = 0) tetapi `getUTCMonth()` juga berbasis 0, jadi cocok.
 * Kalau diubah: mengganti ke `getFullYear/getMonth/getDate` (waktu lokal server) membuat hari reset bergantung
 *             zona waktu mesin; hasilnya tidak lagi sama dengan worker.
 */
export function startOfUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

// Konfigurasi batas satu platform. `maxRequestsPerDay` ada di data tetapi TIDAK dipakai oleh metode mana pun
// (hanya `maxRequestsPerHour` yang dibaca); batas harian per platform praktis belum ditegakkan.
interface RateLimitConfig {
  platform: string  // nama platform
  maxRequestsPerHour: number  // batas permintaan per jam (satu-satunya yang ditegakkan)
  maxRequestsPerDay: number  // batas per hari (tersimpan tetapi belum dipakai)
}

// Tipe ini dideklarasikan tetapi tidak dipakai di file ini (kode mati; metode checkUserQuota mengembalikan
// objek bentuk sendiri tanpa memakai tipe ini).
interface UserQuota {
  userId: string  // id pengguna
  tier: 'free' | 'pro'  // paket langganan
  dailyAppliesUsed: number  // jumlah lamaran terpakai hari ini
  dailyAppliesLimit: number  // batas harian
  resetsAt: Date  // waktu reset
}

export class RateLimitService {
  /**
   * `client` is only passed in tests; otherwise the server's Supabase client is loaded on first use.
   * `private readonly client?: RateLimitDb` = parameter properti: otomatis jadi `this.client`, boleh kosong.
   */
  constructor(private readonly client?: RateLimitDb) {}  // klien database (opsional; bila kosong dipakai klien Supabase aplikasi)

  /**
   * Ambil klien DB. Tanpa klien suntikan, `import()` dinamis memuat api/index.ts (yang membuat klien Supabase)
   * baru saat pertama dipakai, bukan saat file ini di-import, supaya tes bisa mengimpor kelas ini tanpa
   * menyalakan server.
   */
  private async db(): Promise<RateLimitDb> {
    // Pakai klien suntikan; bila tidak ada, muat klien Supabase aplikasi lewat impor dinamis supaya modul ini tidak langsung memuat server.
    return this.client ?? ((await import('../api/index.js')).supabase as unknown as RateLimitDb)
  }

  // Tabel batas per platform: nama platform -> { maksimum per jam, maksimum per hari }. Dibuat dari larik pasangan
  // [kunci, nilai] yang diberikan ke `new Map(...)`. Kelompok angka: LinkedIn paling ketat (30/jam, karena akun
  // pribadi rawan diblokir), portal Indonesia (JobStreet, Kalibrr, Glints) 20/jam, ATS (Greenhouse, Lever, Ashby,
  // dst.) 100/jam. Alasan tiap angka persisnya tidak tercatat di kode; pengelompokan di atas hanya pengamatan dari data.
  // Kalau diubah: mengubah angka langsung mengubah kapan POST /api/approvals/:id/approve ditolak (platform penuh).
  private platformLimits: Map<string, RateLimitConfig> = new Map([
    ['linkedin', { platform: 'linkedin', maxRequestsPerHour: 30, maxRequestsPerDay: 100 }],  // LinkedIn: paling ketat, 30 per jam
    ['greenhouse', { platform: 'greenhouse', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Greenhouse (sistem pelacak pelamar): 100 per jam
    ['lever', { platform: 'lever', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Lever (sistem pelacak pelamar): 100 per jam
    ['ashby', { platform: 'ashby', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Ashby (sistem pelacak pelamar): 100 per jam
    ['workable', { platform: 'workable', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Workable (sistem pelacak pelamar): 100 per jam
    ['breezy', { platform: 'breezy', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Breezy (sistem pelacak pelamar): 100 per jam
    ['jobstreet', { platform: 'jobstreet', maxRequestsPerHour: 20, maxRequestsPerDay: 50 }],  // JobStreet: 20 per jam
    ['kalibrr', { platform: 'kalibrr', maxRequestsPerHour: 20, maxRequestsPerDay: 50 }],  // Kalibrr: 20 per jam
    ['glints', { platform: 'glints', maxRequestsPerHour: 20, maxRequestsPerDay: 50 }],  // Glints: 20 per jam
    ['smartrecruiters', { platform: 'smartrecruiters', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // SmartRecruiters (sistem pelacak pelamar): 100 per jam
    ['teamtailor', { platform: 'teamtailor', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Teamtailor (sistem pelacak pelamar): 100 per jam
    ['manatal', { platform: 'manatal', maxRequestsPerHour: 100, maxRequestsPerDay: 500 }],  // Manatal (sistem pelacak pelamar): 100 per jam
  ])

  /**
   * Platform rate limiting
   *
   * Tujuan    : apakah pengguna ini masih boleh mengirim satu lagi permintaan ke `platform` dalam jam terakhir.
   * Parameter : `platform` nama portal (huruf kecil, mis. 'linkedin'); `userId` id pengguna.
   * Kembali   : `{ allowed, remaining, resetAt }`. Platform yang tidak ada di tabel `platformLimits` dianggap
   *             tanpa batas: `{ allowed: true, remaining: 999, resetAt: +1 jam }`.
   * Langkah   : 1) cari konfigurasi platform; tidak ada -> loloskan;
   *             2) hitung baris application_logs milik pengguna untuk platform itu dalam 60 menit terakhir;
   *             3) galat DB -> lempar `rate_limit_check_failed` (gagal tertutup);
   *             4) `allowed = used < maxRequestsPerHour`; `remaining = max(0, maks - used)`.
   * Padanan SQL: SELECT count(*) FROM application_logs
   *              WHERE user_id = :userId AND platform = :platform AND created_at >= now() - interval '1 hour'
   *              (`select('*', { count: 'exact', head: true })` = ambil hanya jumlah baris, tanpa isi).
   * Catatan   : `resetAt` diisi "sekarang + 1 jam" setiap kali, BUKAN waktu sebenarnya baris tertua keluar dari
   *             jendela. Jendela ini jendela bergulir (sliding), jadi `resetAt` hanya perkiraan kasar.
   *             Semua baris log platform itu dihitung (apa pun action/status-nya), termasuk yang gagal.
   * Efek samping: hanya membaca database.
   * Kalau diubah: mengganti `used < max` menjadi `<=` mengizinkan satu permintaan ekstra per jam.
   */
  async checkPlatformLimit(platform: string, userId: string): Promise<{
    allowed: boolean  // apakah lamaran ke platform ini masih diizinkan
    remaining: number  // sisa jatah dalam jam ini
    resetAt: Date  // kapan jatah dihitung ulang
  }> {
    // Cari batas platform ini.
    const config = this.platformLimits.get(platform)
    // Platform tidak terdaftar: tidak dibatasi.
    if (!config) {
      // Boleh; sisa 999 sebagai penanda "tak terbatas", reset satu jam lagi (3600000 ms).
      return { allowed: true, remaining: 999, resetAt: new Date(Date.now() + 3600000) }
    }

    // Count requests in last hour from application_logs
    const supabase = await this.db()
    // Batas awal jendela: satu jam yang lalu.
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    // Hitung baris log pengguna ini di platform ini dalam satu jam terakhir. SQL padanan: SELECT count(*) FROM application_logs WHERE user_id = :user AND platform = :platform AND created_at >= :satu_jam_lalu.
    const { count, error } = await supabase
      .from('application_logs')  // tabel log lamaran
      .select('*', { count: 'exact', head: true })  // hanya hitung (count exact), tanpa mengambil baris
      .eq('user_id', userId)  // milik pengguna ini
      .eq('platform', platform)  // platform ini
      .gte('created_at', oneHourAgo)  // sejak satu jam lalu

    // Galat database saat menghitung.
    if (error) {
      // Gagal tertutup (47.6 F-09): galat DB tidak boleh meloloskan batas platform tanpa batas.
      console.error('Rate limit check failed:', String((error as any)?.code ?? 'db_error'))
      // Lempar galat: pemanggil menolak lamaran (gagal tertutup).
      throw new Error('rate_limit_check_failed')
    }

    // Jumlah terpakai (0 bila null).
    const used = count || 0
    // Sisa jatah = batas dikurangi terpakai, tidak di bawah 0.
    const remaining = Math.max(0, config.maxRequestsPerHour - used)
    // Jendela satu jam: reset satu jam dari sekarang.
    const resetAt = new Date(Date.now() + 60 * 60 * 1000)

    // Kembalikan hasil.
    return {
      allowed: used < config.maxRequestsPerHour,  // boleh selama terpakai masih di bawah batas per jam
      remaining,  // sisa jatah
      resetAt,  // waktu reset
    }
  }

  /**
   * User daily apply quota
   *
   * Tujuan    : berapa lamaran sudah terkirim hari ini (UTC) dibanding batas paket pengguna.
   * Parameter : `userId`; `now` (bawaan sekarang, bisa disuntik untuk tes).
   * Kembali   : `{ allowed, remaining, used, limit, tier, resetsAt }`. `resetsAt` = 00:00 UTC hari berikutnya.
   * Langkah   : 1) baca paket dari `subscriptions.ai_model_tier` (padanan SQL:
   *                SELECT ai_model_tier FROM subscriptions WHERE user_id = :userId LIMIT 1);
   *                `maybeSingle()` = boleh tidak ada baris; tanpa baris dianggap 'free';
   *             2) `tier = 'pro'` hanya bila nilainya persis 'pro', selain itu 'free' (nilai tak dikenal = free);
   *             3) batas = DAILY_APPLY_LIMIT[tier]; mulai hari = startOfUtcDay(now);
   *             4) hitung lamaran sukses hari ini (padanan SQL: SELECT count(*) FROM application_logs
   *                WHERE user_id = :userId AND action IN ('apply','email_apply') AND status = 'success'
   *                AND created_at >= :awalHariUTC);
   *             5) `allowed = used < limit`.
   * Kasus tepi : galat DB di langkah 1 atau 4 -> lempar `quota_check_failed` (gagal tertutup).
   * Efek samping: hanya membaca database.
   * Kalau diubah: mengganti daftar aksi (COUNTED_ACTIONS) atau status mengubah apa yang dianggap "terkirim";
   *             worker harus diubah sama persis.
   */
  async checkUserQuota(userId: string, now: Date = new Date()): Promise<{
    allowed: boolean  // boleh atau tidak
    remaining: number  // sisa jatah hari ini
    used: number  // jumlah terpakai
    limit: number  // batas harian
    tier: 'free' | 'pro'  // paket langganan
    resetsAt: Date  // waktu reset (awal hari UTC berikutnya)
  }> {
    // Ambil klien database.
    const supabase = await this.db()
    // Tier lives in subscriptions.ai_model_tier (schema.sql); the old code read a non-existent `tier`
    // column, got an error it ignored, and so treated every user as free.
    const { data: subscription, error: subError } = await supabase
      .from('subscriptions')  // tabel langganan
      .select('ai_model_tier')  // kolom paket model AI
      .eq('user_id', userId)  // milik pengguna
      .maybeSingle()  // nol atau satu baris
    // Galat database saat membaca paket.
    if (subError) {
      // Catat hanya kode galat.
      console.error('Quota tier lookup failed:', String((subError as any)?.code ?? 'db_error'))
      // Lempar galat (gagal tertutup).
      throw new Error('quota_check_failed')
    }

    // Paket 'pro' bila ai_model_tier = 'pro'; selain itu free (termasuk pengguna tanpa baris langganan).
    const tier: 'free' | 'pro' = subscription?.ai_model_tier === 'pro' ? 'pro' : 'free'
    // Batas harian menurut paket (free 10, pro 20).
    const dailyLimit = DAILY_APPLY_LIMIT[tier]
    // Awal hari UTC.
    const startOfDay = startOfUtcDay(now)
    // Reset di awal hari UTC berikutnya (tambah 24 jam).
    const resetsAt = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000)

    // Same rows the worker counts: real submissions only (action 'apply'/'email_apply', status 'success').
    // This used to count action 'submit', which nothing writes, so the quota always showed unused.
    const { count, error } = await supabase
      .from('application_logs')  // tabel log lamaran
      .select('*', { count: 'exact', head: true })  // hanya hitung, tanpa baris
      .eq('user_id', userId)  // milik pengguna
      .in('action', [...COUNTED_ACTIONS])  // aksi apply atau email_apply
      .eq('status', 'success')  // hanya yang berhasil
      .gte('created_at', startOfDay.toISOString())  // sejak awal hari UTC

    // Galat database saat menghitung.
    if (error) {
      // Gagal tertutup (47.6 F-09): galat DB tidak boleh melaporkan kuota masih terbuka.
      console.error('Quota check failed:', String((error as any)?.code ?? 'db_error'))
      // Lempar galat (gagal tertutup).
      throw new Error('quota_check_failed')
    }

    // Jumlah terpakai (0 bila null).
    const used = count || 0
    // Kembalikan ringkasan kuota.
    return {
      allowed: used < dailyLimit,  // boleh selama terpakai di bawah batas
      remaining: Math.max(0, dailyLimit - used),  // sisa jatah
      used,  // terpakai
      limit: dailyLimit,  // batas harian
      tier,  // paket
      resetsAt,  // waktu reset
    }
  }

  /**
   * Record platform request
   *
   * Menyisipkan satu baris `application_logs` (user_id, action, platform, status 'success'), padanan SQL:
   * INSERT INTO application_logs (user_id, action, platform, status) VALUES (...).
   * Hasil/galat insert diabaikan (tidak diperiksa). Dalam pencarian di folder backend, metode ini hanya
   * dipanggil dari tes, tidak dari rute atau layanan produksi (kemungkinan sisa rancangan awal).
   */
  async recordRequest(userId: string, platform: string, action: string) {
    // Ambil klien database.
    const supabase = await this.db()
    // INSERT satu baris ke application_logs (pengguna, aksi, platform, status success) sebagai pencatat permintaan.
    await supabase.from('application_logs').insert({
      user_id: userId,  // pemilik
      action,  // jenis aksi
      platform,  // platform
      status: 'success',  // berhasil
    })
  }

  /**
   * Get rate limit status for all platforms
   *
   * Tujuan    : data untuk indikator jatah per platform di antarmuka (GET /api/rate-limits/status).
   * Kembali   : larik `{ platform, limit, used, remaining, resetAt }`, satu entri per platform di `platformLimits`.
   * Langkah   : 1) untuk tiap platform jalankan satu hitungan (jam terakhir) secara paralel dengan `Promise.all`
   *                (`[...this.platformLimits]` menyalin Map menjadi larik pasangan [nama, konfigurasi]);
   *             2) buang platform yang hitungannya galat (`filter(!c.error)`), jadi galat satu platform
   *                TIDAK menggagalkan seluruh jawaban (berbeda dari checkPlatformLimit yang melempar);
   *             3) bentuk objek jawaban.
   * Kasus tepi : bila SEMUA hitungan galat, hasilnya larik kosong tanpa pesan galat.
   * Efek samping: hanya membaca (satu kueri COUNT per platform; saat ini 12 platform).
   */
  async getRateLimitStatus(userId: string): Promise<Array<{
    platform: string  // platform
    limit: number  // batas per jam
    used: number  // terpakai dalam satu jam terakhir
    remaining: number  // sisa jatah
    resetAt: Date  // waktu reset
  }>> {
    // One count per platform, run in parallel. Run one after another, the nine round trips made this the
    // slowest authenticated route in E2E (median 1.55 s, p95 2.35 s).
    const supabase = await this.db()
    // Awal jendela satu jam.
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    // Satu hitungan per platform, dijalankan paralel.
    const counted = await Promise.all(
      [...this.platformLimits].map(async ([platform, config]) => {  // satu entri per platform terdaftar
        // Hitung baris log pengguna di platform ini sejak satu jam lalu.
        const { count, error } = await supabase
          .from('application_logs')  // tabel log lamaran
          .select('*', { count: 'exact', head: true })  // hanya hitung, tanpa baris
          .eq('user_id', userId)  // milik pengguna
          .eq('platform', platform)  // platform ini
          .gte('created_at', oneHourAgo)  // sejak satu jam lalu
        // Kembalikan hasil per platform (galat disaring di bawah).
        return { platform, config, count, error }
      })
    )

    // Susun hasil: buang platform yang hitungannya gagal.
    return counted
      .filter((c) => !c.error)  // buang yang galat
      .map(({ platform, config, count }) => ({  // bentuk tiap entri
        platform,  // nama platform
        limit: config.maxRequestsPerHour,  // batas per jam
        used: count || 0,  // terpakai (0 bila null)
        remaining: Math.max(0, config.maxRequestsPerHour - (count || 0)),  // sisa jatah
        resetAt: new Date(Date.now() + 60 * 60 * 1000),  // reset satu jam lagi
      }))
  }
}

// Instance tunggal yang diimpor rute dan queue.service (`rateLimitService.checkPlatformLimit(...)`).
export const rateLimitService = new RateLimitService()
