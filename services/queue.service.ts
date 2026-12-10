/*
 * =====================================================================================================
 * services/queue.service.ts  |  ANTREAN TUGAS BERBASIS DATABASE (tabel automation_queue)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Satu-satunya pintu backend untuk memasukkan tugas ke antrean yang dikerjakan worker atau ekstensi. "Antrean" di sini adalah tabel
 *   `automation_queue` di Supabase (bukan Redis/BullMQ): backend menulis baris berstatus 'pending', worker mengklaimnya lewat fungsi database
 *   `claim_automation_jobs`. Setiap jalur masuk memanggil guard (queue-guard.ts) agar persetujuan tidak bisa dipalsukan, dan setelah baris
 *   untuk worker masuk, host worker tambahan dibangunkan (worker-wake.ts).
 *
 * POSISI DI ALUR APPLIFY
 *   Rute yang memakai: api/routes/queue.ts (POST /api/queue/scan -> addScanJob, POST /api/queue/apply -> addApplyJob, POST /api/queue/analyze ->
 *   addAnalyzeJob (selalu 501), GET /api/queue/status -> getQueueStatus); api/routes/automation.ts (POST /api/automation/queue -> addUserJob);
 *   api/routes/approval.ts (POST /api/approvals/:id/approve dan /rerun -> addApprovedApplyJob atau addApprovedExtensionApplyJob). File ini memanggil
 *   services/queue-guard.ts, services/rate-limit.service.ts (batas per platform), dan services/worker-wake.ts. Tes: tests/queue-user-job.test.ts,
 *   tests/queue-platform-limit.test.ts, tests/worker-wake.test.ts.
 *
 * ANALOGI LARAVEL
 *   Seperti `Queue::push()` dengan driver `database` (tabel `jobs`): backend hanya menaruh baris, proses terpisah (`queue:work`, di sini worker
 *   Playwright) yang mengerjakannya. Method addUserJob mirip dispatch() dengan daftar job yang boleh dipicu pengguna.
 *
 * DAFTAR ISI
 *   PlatformLimiter                 antarmuka pembatas laju per platform (bisa diganti tiruan di tes)
 *   JOB, USER_JOB_PRIORITY, UserJobType, userJobPriority()   jenis tugas dan prioritas bawaan server
 *   UnsupportedJobTypeError         galat untuk analyze (tidak ada handler)
 *   WORKER_WAKE_JOB_TYPES           jenis tugas yang membangunkan host worker tambahan
 *   QueueService                    class: addScanJob, addApplyJob, addApprovedApplyJob, addApprovedExtensionApplyJob, addUserJob, addGenericJob, addAnalyzeJob, getQueueStatus
 *   initializeWorkers(), queueService   kompatibilitas dan instance tunggal
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa pakai tabel Postgres sebagai antrean, bukan Redis?
 *   J: Menurut komentar di file ini (Phase 2, 3 Agustus 2026), implementasi lama memuat BullMQ+Redis saat modul di-import sehingga backend tak bisa start tanpa
 *      Redis lokal, sementara pipeline aktif sudah memakai tabel lewat worker. Memakai tabel menghilangkan satu layanan tambahan.
 *   T: Mengapa prioritas tidak diambil dari klien?
 *   J: Worker mengklaim tugas berdasarkan `priority desc`; prioritas dari klien bisa dipakai menyerobot antrean. USER_JOB_PRIORITY menetapkan nilainya di server.
 *   T: Bagaimana mencegah satu persetujuan dikerjakan dua kanal (worker dan ekstensi) sekaligus?
 *   J: ensureMutualExclusion memeriksa kanal persetujuan, klaim kirim (approval_submit_claims), dan tugas aktif; indeks unik di database (galat 23505) menjadi
 *      lapis terakhir bila dua permintaan datang bersamaan.
 */
// queue-guard.ts: guardQueuePayload (memvalidasi payload klien), requireApprovedRow (memastikan persetujuan sah), kelas galat bisnis (409/400/429), GuardDb (tipe klien database minimal).
import {
  ApprovalChannelConflictError,  // galat konflik kanal
  guardQueuePayload,  // penjaga payload
  InvalidPayloadError,  // galat payload ditolak
  PlatformLimitReachedError,  // galat batas platform
  requireApprovedRow,  // baca persetujuan yang sudah disetujui
  type GuardDb,  // tipe klien database
} from './queue-guard.js'
// rateLimitService = objek tunggal pembatas laju (checkPlatformLimit: batas lamaran per jam per platform).
import { rateLimitService } from './rate-limit.service.js'
// triggerWorkerWake = membangunkan host worker tambahan (InstaBox, Simular) lewat panggilan jaringan "tembak dan lupakan"; WorkerWakeTrigger = tipe fungsinya.
import { triggerWorkerWake, type WorkerWakeTrigger } from './worker-wake.js'

// Antarmuka kecil yang cukup untuk memeriksa batas platform: memudahkan tes memberi pembatas tiruan (dependency injection lewat konstruktor).
/** Bagian RateLimitService yang dipakai antrean apply (diganti di tes). */
export interface PlatformLimiter {
  checkPlatformLimit(platform: string, userId: string): Promise<{ allowed: boolean; remaining: number; resetAt: Date }>  // cek batas lamaran per jam untuk satu platform
}

/**
 * Queue Service — DATABASE-AS-QUEUE (tanpa Redis / BullMQ).
 *
 * ALASAN (Phase 2, 2026-08-03):
 *  - Sebelumnya file ini menginstansiasi BullMQ + ioredis SAAT MODULE DIMUAT
 *    (`new Redis('redis://localhost:6379')`), sehingga backend tidak bisa start
 *    tanpa Redis lokal dan ioredis hanya numpang transitif lewat bullmq (rapuh).
 *  - Pipeline otomasi yang AKTIF memakai database-as-queue via worker
 *    (`claim_automation_jobs`, lihat `worker/src/worker.ts`). Jalur BullMQ ini
 *    mubazir dan memaksa Redis.
 *  - Solusi: enqueue job langsung ke tabel `automation_queue` (Supabase).
 *    API yang dipakai `api/routes/queue.ts` TETAP SAMA (addScanJob/addApplyJob/
 *    addAnalyzeJob/getQueueStatus) sehingga tidak ada kode lain yang berubah.
 *
 * 2026-10-03: job_type diselaraskan dengan dispatcher worker (`worker/src/worker.ts`):
 * search | apply | email_apply | company_insight. Sebelumnya `scan_jobs` dan `analyze`
 * ditolak worker sebagai "unknown job_type".
 */

// Daftar nama job_type yang dipahami worker. `as const` membuat objek ini read-only dengan tipe literal ('search', 'apply', ...), bukan sekadar string,
// sehingga `typeof JOB.apply` bisa dipakai sebagai tipe. Titik koma di akhir adalah gaya penulisan file ini (tidak mempengaruhi perilaku).
const JOB = {
  search: 'search',  // tugas pencarian lowongan
  apply: 'apply',  // tugas lamar lewat worker
  extensionApply: 'extension_apply',  // tugas lamar lewat ekstensi
  emailApply: 'email_apply',  // tugas lamar lewat email
  companyInsight: 'company_insight',  // tugas analisis perusahaan
} as const;

/**
 * Job type yang boleh dimasukkan pengguna lewat POST /api/automation/queue, beserta prioritas bawaan dari server.
 * Prioritas tidak pernah diambil dari klien: worker mengklaim job berdasarkan `priority desc`, jadi prioritas
 * dari klien bisa dipakai menyerobot antrean. Nilai 0 sama dengan bawaan lama rute ini.
 *
 * Bukti pemakaian sah (dicek 2026-11-25):
 *  - email_apply: satu-satunya job_type yang dikirim frontend lewat rute ini
 *    (applify-smart-job-applications/src/services/emailApplyService.ts:257, `enqueueEmailApply`).
 *  - apply: kembaran POST /api/queue/apply (api/routes/queue.ts), payload lewat guard persetujuan yang sama.
 *  - search: kembaran POST /api/queue/scan (api/routes/queue.ts), isinya hanya keywords/location/platforms
 *    dan worker memprosesnya untuk `job.user_id` pemilik baris saja.
 *
 * Sengaja tidak masuk daftar: `company_insight` (payload `{all: true}` menilai semua lowongan aktif: biaya LLM
 * global, hanya untuk sistem) dan `extension_apply` (hanya dibuat oleh addApprovedExtensionApplyJob setelah
 * persetujuan dan kanal diperiksa).
 */
// Kunci bertanda kurung siku `[JOB.apply]` = "computed property name": kuncinya dihitung dari nilai JOB.apply ('apply'). Hanya tiga jenis ini yang boleh dipicu
// pengguna; prioritas semuanya 0 (nilai ditetapkan server).
// Kalau diubah: menambah 'company_insight' di sini membuka biaya LLM global ke pengguna; menambah 'extension_apply' melewati pemeriksaan persetujuan dan kanal.
export const USER_JOB_PRIORITY = {
  [JOB.apply]: 0,  // lamar: prioritas 0
  [JOB.emailApply]: 0,  // lamar email: prioritas 0
  [JOB.search]: 0,  // pencarian: prioritas 0
} as const

// `keyof typeof USER_JOB_PRIORITY` = gabungan kunci objek itu: 'apply' | 'email_apply' | 'search'. Dipakai untuk menandai job type yang sah.
export type UserJobType = keyof typeof USER_JOB_PRIORITY

/** Prioritas bawaan server untuk job type milik pengguna; undefined bila job type tidak diizinkan. */
function userJobPriority(jobType: unknown): number | undefined {
  // `Object.hasOwn(obj, kunci)` = apakah kunci itu milik objek sendiri (bukan warisan prototype seperti "toString"). Mencegah jenis tugas semacam "__proto__" lolos.
  // Jenis tidak diizinkan -> undefined, dan addUserJob menolak dengan InvalidPayloadError (400).
  if (typeof jobType !== 'string' || !Object.hasOwn(USER_JOB_PRIORITY, jobType)) return undefined
  // Ambil prioritas dari tabel.
  return USER_JOB_PRIORITY[jobType as UserJobType]
}

/** Job type yang tidak punya handler di worker. */
export class UnsupportedJobTypeError extends Error {}

/** Job type yang dikerjakan worker (bukan ekstensi): baris baru bertipe ini membangunkan host worker tambahan. */
// ReadonlySet = himpunan tak berubah. Tugas 'extension_apply' sengaja tidak ada: ia diklaim ekstensi di browser pengguna, bukan host worker.
const WORKER_WAKE_JOB_TYPES: ReadonlySet<string> = new Set([JOB.apply, JOB.emailApply, JOB.search])

/**
 * Kelas inti antrean. Semua method `add...` melakukan: (1) guard/verifikasi, (2) INSERT ke automation_queue, (3) bangunkan worker (bila jenisnya worker).
 *
 * Parameter konstruktor memakai "parameter properties" TypeScript: `private readonly client?` otomatis menjadi properti kelas (mirip constructor property
 * promotion di PHP 8). Di produksi tidak ada argumen: klien Supabase dimuat malas saat pertama dipakai (lihat db()).
 * Kalau diubah: menghapus guard dari salah satu method membuka jalur memasukkan tugas tanpa verifikasi.
 */
export class QueueService {
  /**
   * `client` hanya diisi di tes. Tanpa itu, klien Supabase milik server dimuat saat pertama dipakai
   * (bukan saat modul di-import, supaya modul ini bisa di-import tanpa menyalakan server).
   */
  constructor(
    // (1) client = klien database; hanya diisi di tes. (2) limiter = pembatas laju; bila `client` tiruan ada tanpa limiter, batas platform dilewati. (3) wake = fungsi pembangun worker.
    private readonly client?: GuardDb,
    /** Tanpa `client` (produksi) dipakai rateLimitService. Dengan `client` tiruan tanpa limiter, batas platform dilewati. */
    private readonly limiter: PlatformLimiter | null = client ? null : rateLimitService,
    /** Dipanggil sesudah baris untuk worker masuk antrean (REQ-054). Bawaan tidak melakukan apa-apa tanpa env host tambahan. */
    private readonly wake: WorkerWakeTrigger = triggerWorkerWake
  ) {}

  // wakeWorkers = bantuan "bangunkan host worker lain" sesudah INSERT berhasil. Tidak memengaruhi hasil: gagal pun ditelan, pemanggil tidak menunggu.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
  /**
   * Bangunkan host worker tambahan (InstaBox, Simular) tanpa menunggu. Dipanggil hanya setelah insert berhasil dan hanya
   * untuk job type worker. Tidak pernah melempar dan tidak pernah memperlambat pemanggil: galat apa pun ditelan.
   */
  private wakeWorkers(jobType: string): void {
    // Hanya jenis tugas yang perlu worker yang membangunkan host.
    if (!WORKER_WAKE_JOB_TYPES.has(jobType)) return
    // try: pembangunan worker tidak boleh menggagalkan antrean.
    try {
      // Bangunkan host worker (tanpa menunggu).
      this.wake()
    } catch {  // galat ditelan
      // Host tambahan hanyalah bantuan; worker Railway tetap mengerjakan tugasnya.
    }
  }

  // Klien database dimuat MALAS: `await import('../api/index.js')` baru dijalankan saat pertama dipakai. Bila di-import di atas file, modul ini menyalakan
  // server saat di-import (dan tes tak bisa memuatnya). `as unknown as GuardDb` = pernyataan tipe bertahap karena tipe klien asli lebih lebar dari GuardDb.
  private async db(): Promise<GuardDb> {
    // Pakai klien suntikan; bila tidak ada, muat klien Supabase aplikasi.
    return this.client ?? ((await import('../api/index.js')).supabase as unknown as GuardDb)
  }

  /**
   * @returns {Promise<{ id: string }>} id dari baris automation_queue yang dibuat.
   */
  // addScanJob: menyimpan tugas 'search' (cari lowongan di latar). INSERT INTO automation_queue (user_id, job_type, payload, status) VALUES (:user, 'search', :params, 'pending')
  // lalu `.select('id').single()` mengembalikan id baris baru (RETURNING id). Galat -> Error('addScanJob failed'). Efek samping: menulis tabel + membangunkan worker.
  async addScanJob(
    userId: string,  // pemilik
    params: { keywords?: string; location?: string; platforms?: string[] }  // kata kunci, lokasi, dan platform yang dipindai
  ) {
    // Ambil klien database.
    const supabase = await this.db()
    // INSERT tugas pencarian ke antrean. SQL padanan: INSERT INTO automation_queue (user_id, job_type, payload, status) VALUES (:user, 'search', :payload, 'pending') RETURNING id.
    const { data, error } = await supabase
      .from('automation_queue')  // tabel antrean tugas
      .insert({  // sisipkan
        user_id: userId,  // pemilik
        job_type: JOB.search,  // jenis tugas search
        payload: params ?? {},  // parameter pencarian (kosong bila tidak ada)
        status: 'pending',  // menunggu diproses
      })
      .select('id')  // minta id baris
      .single();  // tepat satu baris

    // Galat database: lempar.
    if (error) throw new Error(`addScanJob failed: ${error.message}`);
    // Sesudah INSERT berhasil: bangunkan host worker tambahan (hanya untuk jenis tugas worker).
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
    this.wakeWorkers(JOB.search);
    // Kembalikan id tugas.
    return { id: data.id };
  }

  /**
   * Job apply dari klien (POST /api/queue/apply). Payload klien tidak dipercaya: `approved` dibuang,
   * dan `approval_request_id` hanya diterima bila baris persetujuannya sah (lihat queue-guard.ts).
   * Tanpa persetujuan, job tetap bisa masuk, tetapi hanya mengisi formulir dan tidak pernah mengirim.
   */
  // addApplyJob: payload klien dibersihkan guardQueuePayload ('apply': tanpa persetujuan berarti isi-saja; dengan persetujuan diverifikasi dan server menetapkan approved:true),
  // lalu INSERT job_type 'apply' status 'pending'. Kalau diubah: melewati guardQueuePayload membiarkan klien menentukan approved:true sendiri.
  async addApplyJob(userId: string, jobData: any) {
    // Ambil klien database.
    const supabase = await this.db()
    // Verifikasi payload klien (persetujuan, lowongan, dan seterusnya).
    const payload = await guardQueuePayload(supabase, userId, JOB.apply, jobData)
    // INSERT tugas lamar ke antrean.
    const { data, error } = await supabase
      .from('automation_queue')  // tabel antrean tugas
      .insert({  // sisipkan
        user_id: userId,  // pemilik
        job_type: JOB.apply,  // jenis tugas apply
        payload,  // payload terverifikasi
        status: 'pending',  // menunggu diproses
      })
      .select('id')  // minta id baris
      .single();  // tepat satu baris

    // Galat database: lempar.
    if (error) throw new Error(`addApplyJob failed: ${error.message}`);
    // Sesudah INSERT berhasil: bangunkan host worker tambahan.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
    this.wakeWorkers(JOB.apply);
    // Kembalikan id tugas.
    return { id: data.id };
  }

  /**
   * Eksklusi mutual sebelum memasukkan persetujuan ke antrean: satu persetujuan tidak boleh diklaim atau aktif
   * di worker (`apply`) dan ekstensi (`extension_apply`) sekaligus.
   */
  private async ensureMutualExclusion(
    supabase: GuardDb,  // klien database
    userId: string,  // pemilik
    approvalId: string,  // id persetujuan
    targetChannel: 'worker' | 'extension',  // kanal tujuan
    rowChannel?: string | null  // kanal yang tercatat di persetujuan
  ): Promise<void> {
    // Persetujuan sudah terikat ke kanal lain: tolak.
    if (rowChannel && rowChannel !== targetChannel) {
      // Lempar konflik kanal.
      throw new ApprovalChannelConflictError(
        `Approval belongs to channel '${rowChannel}', cannot queue to '${targetChannel}'`
      )
    }
    // Kanal persetujuan berbeda dari tujuan -> konflik. Lalu DUA query dijalankan paralel (`Promise.all` = tunggu keduanya, lebih cepat dari berurutan):
    //   (1) SELECT approval_request_id FROM approval_submit_claims WHERE approval_request_id = :id LIMIT 1   (sudah ada klaim kirim?)
    //   (2) SELECT id, job_type FROM automation_queue WHERE user_id = :user AND job_type IN ('apply','extension_apply') AND status IN ('pending','processing')
    //         AND payload->>'approval_request_id' = :id LIMIT 1   (sudah ada tugas aktif? `->>` = ambil bidang JSON sebagai teks)
    // Tabel klaim yang belum ada (kode 42P01 / PGRST205) diabaikan. Ada klaim atau tugas aktif -> ApprovalChannelConflictError (409).
    const [claimRes, activeRes] = await Promise.all([
      // Cek klaim kirim persetujuan ini.
      supabase.from('approval_submit_claims').select('approval_request_id').eq('approval_request_id', approvalId).limit(1),
      // Cek tugas aktif untuk persetujuan ini.
      supabase
        .from('automation_queue')  // tabel antrean tugas
        .select('id, job_type')  // kolom yang diminta
        .eq('user_id', userId)  // milik pengguna ini
        .in('job_type', [JOB.apply, JOB.extensionApply])  // jenis apply atau extension_apply
        .in('status', ['pending', 'processing'])  // pending atau processing
        .eq('payload->>approval_request_id', approvalId)  // payload->>approval_request_id = id persetujuan
        .limit(1),  // satu baris cukup
    ])
    // Galat tabel klaim selain "tabel belum ada": lempar.
    if (claimRes.error && claimRes.error.code !== '42P01' && claimRes.error.code !== 'PGRST205') {
      // Lempar galat.
      throw new Error(`claim lookup failed: ${claimRes.error.message}`)
    }
    // Klaim sudah ada: konflik.
    if (Array.isArray(claimRes.data) && claimRes.data.length > 0) {
      // Lempar konflik.
      throw new ApprovalChannelConflictError('Approval submit claim is already active or consumed')
    }
    // Galat saat cek tugas aktif: lempar.
    if (activeRes.error) {
      // Lempar galat.
      throw new Error(`active queue check failed: ${activeRes.error.message}`)
    }
    // Sudah ada tugas aktif: konflik.
    if (Array.isArray(activeRes.data) && activeRes.data.length > 0) {
      // Lempar konflik.
      throw new ApprovalChannelConflictError('Approval already has an active queue job')
    }
  }

  /**
   * Batas per jam per pengguna per platform (rateLimitService.checkPlatformLimit) sebelum lamaran yang sudah disetujui
   * masuk antrean. Platform tanpa batas terdaftar, atau platform yang tidak tercatat di persetujuan, tidak dibatasi.
   * Jalur non-apply (search, analisis) tidak lewat sini.
   */
  private async assertPlatformLimit(supabase: GuardDb, userId: string, approvalId: string): Promise<void> {
    // Langkah: tanpa pembatas (tes) -> lewati. Baca platform dari baris persetujuan; kosong -> tidak dibatasi. checkPlatformLimit(platform, user): bila tidak
    // diizinkan -> PlatformLimitReachedError (429) berisi waktu reset.
    if (!this.limiter) return
    // Ambil platform persetujuan. SQL padanan: SELECT platform FROM approval_requests WHERE id = :id AND user_id = :user.
    const { data } = await supabase
      .from('approval_requests')  // tabel persetujuan
      .select('platform')  // kolom platform
      .eq('id', approvalId)  // id persetujuan
      .eq('user_id', userId)  // pemilik
      .maybeSingle()  // satu baris
    // Platform huruf kecil.
    const platform = typeof data?.platform === 'string' ? data.platform.trim().toLowerCase() : ''
    // Tanpa platform: tidak ada batas.
    if (!platform) return
    // Cek batas per jam platform itu.
    const limit = await this.limiter.checkPlatformLimit(platform, userId)
    // Batas tercapai: lempar galat batas platform.
    if (!limit.allowed) throw new PlatformLimitReachedError(platform, limit.resetAt ?? null)
  }

  /**
   * Memasukkan tugas lamaran yang SUDAH disetujui (kanal worker 'apply' atau kanal ekstensi 'extension_apply').
   * Langkah: (1) requireApprovedRow memastikan persetujuan sah milik pengguna; (2) ensureMutualExclusion; (3) assertPlatformLimit; (4) INSERT dengan payload
   * disusun SERVER dari baris persetujuan (job_id, application_id, approval_request_id, approved: true), bukan dari klien; (5) galat 23505 (indeks unik terlanggar)
   * dipetakan ke ApprovalChannelConflictError; (6) kanal worker membangunkan host worker. Mengembalikan { id }.
   * Kalau diubah: payload dari klien di sini akan mengembalikan celah pemalsuan persetujuan.
   */
  private async addApprovedChannelJob(
    userId: string,  // pemilik
    approvalId: string,  // id persetujuan
    jobType: typeof JOB.apply | typeof JOB.extensionApply  // jenis tugas
  ): Promise<{ id: string }> {
    // Ambil klien database.
    const supabase = await this.db()
    // Persetujuan harus sah.
    const row = await requireApprovedRow(supabase, userId, approvalId)
    // Kanal tujuan: ekstensi atau worker.
    const targetChannel = jobType === JOB.extensionApply ? 'extension' : 'worker'
    // Cek eksklusi: kanal tidak bentrok dan tidak ada klaim atau tugas aktif.
    await this.ensureMutualExclusion(supabase, userId, row.id, targetChannel, row.apply_channel ?? null)
    // Cek batas lamaran per jam platform.
    await this.assertPlatformLimit(supabase, userId, row.id)

    // INSERT tugas lamar yang terikat persetujuan.
    const { data, error } = await supabase
      .from('automation_queue')  // tabel antrean tugas
      .insert({  // sisipkan
        user_id: userId,  // pemilik
        job_type: jobType,  // jenis tugas
        payload: {  // payload
          job_id: row.job_id,  // id lowongan
          application_id: row.application_id ?? null,  // id kartu lamaran
          approval_request_id: row.id,  // id persetujuan
          approved: true,  // ditandai disetujui
        },
        status: 'pending',  // menunggu diproses
      })
      .select('id')  // minta id baris
      .single();  // tepat satu baris

    // Galat insert.
    if (error) {
      // Kode 23505 (unique violation): indeks unik mencegah dua tugas aktif untuk persetujuan yang sama.
      if (error.code === '23505') {
        // Lempar konflik.
        throw new ApprovalChannelConflictError('Approval already has an active queue job')
      }
      // Lempar galat lain.
      throw new Error(`${jobType === JOB.extensionApply ? 'addApprovedExtensionApplyJob' : 'addApprovedApplyJob'} failed: ${error.message}`)
    }
    // Sesudah INSERT berhasil dan bukan galat duplikat.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
    // Hanya kanal worker: tugas `extension_apply` diklaim ekstensi di browser pengguna, bukan host worker.
    this.wakeWorkers(jobType)
    // Kembalikan id tugas.
    return { id: data.id };
  }

  /**
   * Dipanggil hanya oleh POST /api/approvals/:id/approve (atau rerun) setelah pengguna menyetujui untuk kanal worker (`apply`).
   */
  async addApprovedApplyJob(userId: string, approvalId: string) {
    // Antrekan lewat jalur worker.
    return this.addApprovedChannelJob(userId, approvalId, JOB.apply);
  }

  /**
   * Dipanggil untuk lowongan kanal ekstensi (`auth_portal` / `external_web`): memasukkan antrean `extension_apply`
   * yang diabaikan worker dan diklaim ekstensi browser.
   */
  async addApprovedExtensionApplyJob(userId: string, approvalId: string) {
    // Antrekan lewat jalur ekstensi.
    return this.addApprovedChannelJob(userId, approvalId, JOB.extensionApply);
  }

  /**
   * Batas antara klien dan antrean untuk POST /api/automation/queue. Hanya job type di USER_JOB_PRIORITY yang
   * diterima (selain itu InvalidPayloadError, jadi 400), dan `priority` kiriman klien diabaikan: yang dipakai
   * prioritas bawaan server per job type. Payload lalu lewat addGenericJob (guard persetujuan yang sama).
   */
  // addUserJob: pintu untuk POST /api/automation/queue. Prioritas dicari lewat userJobPriority (server); jenis di luar daftar -> InvalidPayloadError 400 job_type_not_allowed.
  // Parameter `_clientPriority` (awalan "_" = sengaja tidak dipakai) menerima kiriman klien tetapi mengabaikannya. Lalu addGenericJob menjalankan guard dan INSERT.
  async addUserJob(userId: string, jobType: unknown, payload: unknown, _clientPriority?: unknown) {
    // Prioritas jenis tugas (undefined bila tidak diizinkan).
    const priority = userJobPriority(jobType)
    // Tidak diizinkan: tolak.
    if (priority === undefined) {
      // Lempar InvalidPayloadError.
      throw new InvalidPayloadError(
        'Jenis pekerjaan tidak diizinkan. Jenis yang boleh dimasukkan ke antrean: ' +  // pesan memuat daftar jenis yang diizinkan
          `${Object.keys(USER_JOB_PRIORITY).join(', ')}.`,
        'job_type_not_allowed'  // kode galat job_type_not_allowed
      )
    }
    // Teruskan ke antrean umum.
    return this.addGenericJob(userId, jobType as UserJobType, payload, priority)
  }

  /**
   * Antrean generik, untuk pemanggil internal/sistem (penjadwal, skrip) yang boleh memilih job type dan
   * prioritas. JANGAN dipanggil dengan job_type atau priority yang berasal dari klien: rute HTTP harus lewat
   * addUserJob. Payload tetap lewat guard yang sama, jadi jalur ini tidak bisa dipakai untuk menyelundupkan
   * `approved: true` atau email_apply tanpa persetujuan.
   */
  async addGenericJob(userId: string, jobType: string, payload: unknown, priority = 0) {
    // Ambil klien database.
    const supabase = await this.db()
    // Padanan SQL: INSERT INTO automation_queue (user_id, job_type, payload, priority, status) VALUES (:user, :type, :safe, :priority, 'pending') RETURNING *.
    // `.select()` tanpa argumen mengembalikan seluruh baris; `data?.[0]` = baris pertama (aman bila data null).
    const safe = await guardQueuePayload(supabase, userId, jobType, payload)
    // INSERT tugas umum.
    const { data, error } = await supabase
      .from('automation_queue')  // tabel antrean tugas
      .insert({ user_id: userId, job_type: jobType, payload: safe, priority, status: 'pending' })  // sisipkan dengan payload yang sudah diverifikasi
      .select()  // minta baris hasil

    // Galat database: lempar.
    if (error) throw new Error(`addGenericJob failed: ${error.message}`);
    // Sesudah INSERT berhasil.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
    this.wakeWorkers(jobType)
    // Kembalikan baris pertama.
    return data?.[0]
  }

  /**
   * Worker tidak punya handler `analyze`; analisis kecocokan dijalankan sinkron lewat
   * POST /api/ai/analyze-match. Menolak di sini lebih jujur daripada membuat baris antrean
   * yang pasti gagal.
   */
  // Selalu melempar UnsupportedJobTypeError; rute POST /api/queue/analyze menjawab 501. Parameter berawalan "_" sengaja tidak dipakai (hanya menjaga bentuk lama).
  async addAnalyzeJob(_userId: string, _jobDescription: string, _userSkills: string[]): Promise<{ id: string }> {
    // Tidak didukung: analisis tidak dijalankan worker.
    throw new UnsupportedJobTypeError('analyze jobs are not processed by the worker; use POST /api/ai/analyze-match');
  }

  /**
   * Ringkasan status antrian per job-type worker. `scan` dipertahankan sebagai alias `search`.
   */
  async getQueueStatus(userId: string) {
    // Ambil klien database.
    const supabase = await this.db()
    // Ambil jenis dan status semua tugas pengguna.
    const { data, error } = await supabase
      .from('automation_queue')  // tabel antrean tugas
      .select('job_type, status')  // kolom yang diminta
      .eq('user_id', userId);  // milik pengguna ini

    // Galat database: lempar.
    if (error) throw new Error(`getQueueStatus failed: ${error.message}`);

    // Dua fungsi pembantu: count = jumlah baris berjenis dan berstatus tertentu (`filter(...).length`); group = ringkasan 4 status (waiting=pending, active=processing,
    // completed, failed). `scan` adalah alias `search` (nama lama yang masih dipakai frontend). Padanan SQL: SELECT job_type, status FROM automation_queue WHERE user_id = :user.
    const count = (rows: any[], type: string, status: string) =>
      rows.filter((r) => r.job_type === type && r.status === status).length;  // hitung baris dengan jenis dan status tertentu

    // Ringkasan satu jenis tugas.
    const group = (type: string) => ({
      waiting: count(data, type, 'pending'),  // menunggu
      active: count(data, type, 'processing'),  // sedang diproses
      completed: count(data, type, 'completed'),  // selesai
      failed: count(data, type, 'failed'),  // gagal
    });

    // Ringkasan pencarian.
    const search = group(JOB.search);
    // Kembalikan ringkasan per jenis tugas.
    return {
      search,  // pencarian
      scan: search,  // alias pemindaian
      apply: group(JOB.apply),  // lamar
      email_apply: group(JOB.emailApply),  // lamar email
      company_insight: group(JOB.companyInsight),  // analisis perusahaan
    };
  }
}

/**
 * Dipanggil bila ada pemanggil lama. Proses pekerjaan queue ditangani oleh
 * Worker TERPISAH (`worker/src/worker.ts`) via claim_automation_jobs, jadi
 * tidak perlu in-process worker di sini.
 */
export function initializeWorkers(): void {
  // Worker berjalan sebagai proses terpisah; fungsi ini hanya mencatat pesan.
  console.log('[queue.service] Workers dijalankan oleh proses Worker eksternal (DB-as-queue).');
}

// Instance tunggal (singleton) yang dipakai rute. Dibuat tanpa argumen: memakai rateLimitService, klien Supabase dimuat malas, dan triggerWorkerWake bawaan.
export const queueService = new QueueService();
