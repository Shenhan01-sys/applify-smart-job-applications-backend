// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE FITUR AI (api/routes/ai.ts)
 *
 * PERAN FILE
 * Pintu HTTP untuk semua fitur yang memanggil model AI di bawah /api/ai: membuat surat lamaran (cover letter), menjawab pertanyaan
 * formulir, mengekstrak skill dari deskripsi lowongan, menganalisis kecocokan lowongan dengan skill pengguna, mengisi kolom
 * formulir, membuat CV yang disesuaikan, dan menilai CV. File ini tidak berbicara ke model AI sendiri; ia memvalidasi masukan,
 * memasang penjaga akses (login, batas laju, kuota), lalu memanggil `aiPipelineService` / `formAutofillService`.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (src/services/automationApi.ts dan sejenisnya). Edge Function Supabase punya jalur pembuatan draf sendiri;
 *   satuan kuotanya disamakan dengan rute ini (lihat komentar di dekat pemanggilan recordDraft).
 * - Didaftarkan di api/index.ts dengan prefix `/api/ai` di dalam blok ber-auth.
 * - Memanggil: services/ai-pipeline.service.ts (rantai model AI + penjaga mutu keluaran), services/form-autofill.service.ts,
 *   services/ai-guard.service.ts (login/batas laju/kuota draf), services/claim-guards.ts (menolak klaim yang tidak ada di profil),
 *   services/personal-fact-extras.ts (mengenali pertanyaan fakta pribadi yang tidak boleh dijawab AI), dan Supabase (tabel
 *   work_experiences dan education untuk memeriksa fakta surat lamaran).
 * - Prinsip yang terlihat di file ini: AI tidak boleh mengarang. Fakta pribadi dijawab pengguna, bukan model; surat lamaran diperiksa
 *   terhadap data profil sebelum dikembalikan.
 *
 * ANALOGI LARAVEL
 * Satu controller (`AiController`) dengan banyak method, dengan middleware khusus kelompok (`throttle` + pemeriksaan kuota langganan)
 * yang di sini ditulis sebagai hook `preHandler`. `validateFillFormBody` setara FormRequest `rules()` yang ditulis tangan.
 * `mapWithConcurrency` setara `Http::pool()` yang membatasi jumlah panggilan paralel.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest (CORS) -> parsing JSON -> preHandler global `authMiddleware` (isi request.user)
 * -> preHandler PLUGIN INI (penjaga AI: cek user, batas laju, kuota; boleh menahan satu kuota) -> handler (validasi, panggil
 * service) -> JSON -> onSend (header keamanan) -> respons -> onResponse milik plugin ini (melepas kuota yang ditahan).
 * Hook milik plugin ini berjalan SESUDAH hook induk (authMiddleware) karena didaftarkan di lingkup anak.
 *
 * DAFTAR ISI
 * - `MAX_FILL_FORM_FIELDS`, `MAX_FIELD_LABEL_LENGTH`, `MAX_FIELD_OPTIONS`, `FILL_FORM_CONCURRENCY` : batas pengaman /fill-form.
 * - `ALLOWED_FIELD_TYPES` : jenis kolom formulir yang diterima.
 * - `validateFillFormBody` : validasi dan pembersihan badan /fill-form.
 * - `mapWithConcurrency` : menjalankan fungsi async pada banyak item dengan batas paralel.
 * - `sendAiError` : memetakan galat pipeline AI ke jawaban HTTP.
 * - `AiRoutesOptions` : opsi plugin untuk tes (`guard`, `db` tiruan).
 * - `coverLetterClaimFacts` : mengumpulkan fakta profil (pengalaman, pendidikan) untuk memeriksa surat lamaran.
 * - `aiRoutes` : plugin; hook penjaga, POST /cover-letter, /answer, /extract-skills, /analyze-match, /fill-form, /cv, /cv/evaluate.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Bagaimana mencegah AI mengarang di surat lamaran?" `coverLetterClaimFacts` membaca pengalaman kerja dan pendidikan pengguna dari
 *   database, lalu `applyClaimGuards` memeriksa teks hasil model terhadap fakta itu. Bila ada klaim tak didukung, jawaban 502
 *   `unsupported_claims` dan surat tidak dikembalikan. Pernyataan gelar tanpa data pendidikan juga ditolak.
 * - "Kenapa /answer tidak selalu memanggil AI?" Pertanyaan fakta pribadi (kewarganegaraan, izin kerja, dst.) dikenali
 *   `classifyPersonalFact` dan dijawab kosong dengan `needsReview: true`, supaya pengguna yang mengisi. Model tidak dipanggil.
 * - "Kenapa jumlah kolom /fill-form dibatasi 40?" Tiap kolom bisa memicu satu panggilan model; tanpa batas, satu permintaan bisa
 *   menimbulkan ratusan panggilan (amplifikasi biaya). Paralelnya juga dibatasi 5.
 * - "Apa gunanya `reserve` dan `release` pada kuota?" Menahan satu jatah draf selama handler berjalan, supaya dua permintaan paralel
 *   pada sisa kuota 1 tidak lolos dua-duanya. Dilepas di `finally`, dan sebagai jaring pengaman di hook `onResponse`.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Objek tunggal yang memanggil model AI dan memeriksa mutu keluarannya: `generateCoverLetter`, `generateAnswer`, `extractSkills`, `analyzeJobMatch`, `generateCV`, `evaluateCV`.
import { aiPipelineService } from '../../services/ai-pipeline.service.js'
// `formAutofillService.fillField` = mengisi satu kolom formulir (dari profil bila bisa, AI bila perlu). `FormField` = tipe satu kolom formulir (hanya tipe).
import { formAutofillService, type FormField } from '../../services/form-autofill.service.js'
// `aiGuardService` = penjaga akses AI (batas laju + kuota draf). `AiAccessError` = galat yang membawa status HTTP (429/503), kode, dan data tambahan (`retryAfterSec`, `quota`).
import { AiAccessError, aiGuardService, type AiGuardService } from '../../services/ai-guard.service.js'
// Fungsi yang mengenali pertanyaan fakta pribadi yang tidak boleh dijawab AI; mengembalikan jenis faktanya atau null.
import { classifyPersonalFact } from '../../services/personal-fact-extras.js'
// Penjaga klaim untuk surat lamaran: `buildClaimFacts` (menyusun fakta dari profil), `applyClaimGuards` (memeriksa teks terhadap fakta; mengembalikan teks dan daftar pelanggaran),
// `educationPromptLines` (baris pendidikan untuk prompt), `ClaimFacts` (tipe fakta).
import { applyClaimGuards, buildClaimFacts, educationPromptLines, type ClaimFacts } from '../../services/claim-guards.js'

// Konstanta batas untuk POST /api/ai/fill-form. `export` agar tes bisa memakainya. Rinciannya:
// MAX_FILL_FORM_FIELDS = jumlah kolom maksimum per permintaan; MAX_FIELD_LABEL_LENGTH = panjang label maksimum; MAX_FIELD_OPTIONS = jumlah pilihan per kolom
// select/radio; FILL_FORM_CONCURRENCY = berapa kolom diproses bersamaan.
/** Batas pengamanan POST /api/ai/fill-form (BS-02): cegah amplifikasi ratusan panggilan LLM per permintaan. */
export const MAX_FILL_FORM_FIELDS = 40
export const MAX_FIELD_LABEL_LENGTH = 500
export const MAX_FIELD_OPTIONS = 100
export const FILL_FORM_CONCURRENCY = 5
// Daftar izin jenis kolom formulir. `Set` = kumpulan nilai unik; `.has()` untuk mengecek cepat.
const ALLOWED_FIELD_TYPES = new Set(['text', 'textarea', 'select', 'radio', 'checkbox', 'file'])

/**
 * Memvalidasi dan membersihkan badan permintaan POST /fill-form (validasi manual, padanan FormRequest di Laravel).
 * Parameter: `body` bertipe `unknown` (apa pun dari klien; tidak boleh dipercaya).
 * Nilai kembali: `{ ok: true, fields, context }` bila sah; `{ ok: false, code, error }` bila tidak (tipe gabungan; rute mengecek lewat `'error' in check`).
 * Langkah kerja:
 * 1. Badan harus objek (bukan null, bukan array); `fields` harus array dan tidak lebih dari batas; `context` harus objek.
 * 2. Tiap kolom: harus objek; `type` bawaan 'text' dan harus ada di daftar izin; `label` wajib teks tidak kosong dan tidak terlalu panjang;
 *    `options` (bila ada) harus array teks dengan jumlah terbatas.
 * 3. Bangun kolom bersih: hanya properti yang dikenal (`id`, `name`, `options`, `required`, `placeholder`) yang disalin, dengan tipe yang dicek.
 * 4. Normalkan `context`: `jobTitle`, `company`, `jobDescription` dipaksa teks (kosong bila bukan), `userSettings` dan `userProfile` dipaksa objek.
 * Efek samping: tidak ada (fungsi murni). Kalau diubah: menaikkan batas membuka amplifikasi biaya LLM; melonggarkan cek tipe membuat data aneh sampai ke prompt model.
 */
function validateFillFormBody(body: unknown):
  | { ok: true; fields: FormField[]; context: any }
  | { ok: false; code: string; error: string } {
  // `typeof null === 'object'` di JavaScript, jadi `!body` dicek lebih dulu; `Array.isArray` menolak array, karena array juga bertipe 'object'.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'invalid_body', error: 'Body permintaan harus berupa objek JSON.' }
  }
  // Destructuring dengan pernyataan tipe: `body` dianggap objek yang mungkin punya `fields` dan `context` bertipe `unknown` (harus dicek sebelum dipakai).
  const { fields, context } = body as { fields?: unknown; context?: unknown }
  if (!Array.isArray(fields)) {
    return { ok: false, code: 'invalid_fields', error: 'fields harus berupa larik (array).' }
  }
  if (fields.length > MAX_FILL_FORM_FIELDS) {
    return {
      ok: false,
      code: 'too_many_fields',
      error: `Jumlah kolom melebihi batas maksimal ${MAX_FILL_FORM_FIELDS} per permintaan.`,
    }
  }
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    return { ok: false, code: 'invalid_context', error: 'context harus berupa objek.' }
  }

  const sanitized: FormField[] = []
  for (let i = 0; i < fields.length; i++) {
    const raw = fields[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'invalid_field', error: `fields[${i}] harus berupa objek.` }
    }
    const f = raw as Record<string, unknown>
    // Jenis kolom bawaan 'text' bila tidak dikirim. Baris berikut memastikan nilainya benar-benar string sebelum dicek ke daftar izin.
    const rawType = f.type === undefined ? 'text' : f.type
    const type = typeof rawType === 'string' ? rawType : ''
    if (!ALLOWED_FIELD_TYPES.has(type)) {
      return { ok: false, code: 'invalid_field', error: `fields[${i}].type tidak valid.` }
    }
    const label = typeof f.label === 'string' ? f.label.trim() : ''
    if (!label || label.length > MAX_FIELD_LABEL_LENGTH) {
      return {
        ok: false,
        code: 'invalid_field',
        error: `fields[${i}].label wajib diisi dan maksimal ${MAX_FIELD_LABEL_LENGTH} karakter.`,
      }
    }
    let options: string[] | undefined
    if (f.options !== undefined) {
      // `.every(...)` = benar bila SEMUA elemen memenuhi syarat (di sini: semuanya string).
      if (!Array.isArray(f.options) || f.options.length > MAX_FIELD_OPTIONS || !f.options.every((o) => typeof o === 'string')) {
        return {
          ok: false,
          code: 'invalid_field',
          error: `fields[${i}].options harus berupa larik teks maksimal ${MAX_FIELD_OPTIONS} butir.`,
        }
      }
      options = f.options
    }
    sanitized.push({
      type: type as FormField['type'],
      label,
      // Spread kondisional: bila `id` bertipe string, properti `id` ditambahkan ke objek; bila tidak, yang disebar adalah objek kosong (tidak menambah apa pun). Pola yang sama dipakai untuk kolom berikutnya.
      ...(typeof f.id === 'string' ? { id: f.id } : {}),
      ...(typeof f.name === 'string' ? { name: f.name } : {}),
      ...(options ? { options } : {}),
      ...(typeof f.required === 'boolean' ? { required: f.required } : {}),
      ...(typeof f.placeholder === 'string' ? { placeholder: f.placeholder } : {}),
    })
  }

  // `Record<string, unknown>` = objek dengan kunci string dan nilai bebas. Objek baru menyalin semua properti `context` (`...rawCtx`) lalu menimpa lima properti dengan versi yang sudah dipaksa tipenya.
  const rawCtx = context as Record<string, unknown>
  const normalizedContext = {
    ...rawCtx,
    jobTitle: typeof rawCtx.jobTitle === 'string' ? rawCtx.jobTitle : '',
    company: typeof rawCtx.company === 'string' ? rawCtx.company : '',
    jobDescription: typeof rawCtx.jobDescription === 'string' ? rawCtx.jobDescription : '',
    userSettings: rawCtx.userSettings && typeof rawCtx.userSettings === 'object' ? rawCtx.userSettings : {},
    userProfile: rawCtx.userProfile && typeof rawCtx.userProfile === 'object' ? rawCtx.userProfile : {},
  }

  return { ok: true, fields: sanitized, context: normalizedContext }
}

/**
 * Menjalankan `fn` pada setiap item dengan paling banyak `limit` pekerjaan berjalan bersamaan, dan mempertahankan urutan hasil.
 * Generics: `T` = tipe item masukan, `R` = tipe hasil; keduanya ditentukan otomatis dari argumen pemanggil.
 * Parameter: `items` (daftar), `limit` (batas paralel), `fn` (fungsi async untuk satu item). Nilai kembali: array hasil dengan urutan sama seperti `items`.
 * Langkah kerja:
 * 1. Siapkan array hasil dengan panjang yang sama dan penunjuk `next` (indeks item yang belum diambil).
 * 2. Buat sebanyak `min(limit, jumlah item)` "pekerja" (fungsi async). Tiap pekerja mengulang: ambil indeks berikutnya (`next++`), jalankan `fn`, simpan hasil di posisi itu.
 * 3. `Promise.all(workers)` menunggu semua pekerja selesai. Bila salah satu `fn` melempar galat, `Promise.all` ikut melempar (pemanggil menangkapnya).
 * Mengapa aman tanpa lock: JavaScript berjalan satu utas; `next++` terjadi sinkron sehingga dua pekerja tidak pernah mengambil indeks yang sama.
 * Kalau diubah: `limit` lebih besar berarti lebih banyak panggilan model sekaligus (lebih cepat, lebih mahal dan rawan batas laju penyedia).
 */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

// (Dokumentasi tambahan `sendAiError`.)
// Parameter: `reply` (objek jawaban Fastify), `error` (galat dari pipeline AI; mungkin membawa `statusCode`, `code`, `reasons`).
// Nilai kembali: jawaban yang sudah dikirim. Status HTTP diambil dari `error.statusCode` bila angka, selain itu 500.
// Properti `code` dan `reasons` ditambahkan ke badan hanya bila ada (spread kondisional) supaya antarmuka dapat menampilkan sebabnya.
/**
 * Pemetaan galat generasi: 422 CV tidak valid (tidak dinilai), 502 semua model menjawab tetapi ditolak penjaga
 * mutu (tidak ada yang disimpan), 500 lainnya. `code` dan `reasons` membantu antarmuka menampilkan sebabnya.
 */
function sendAiError(reply: any, error: any) {
  const status = typeof error?.statusCode === 'number' ? error.statusCode : 500
  return reply.status(status).send({
    success: false,
    error: error?.message ?? 'AI request failed',
    ...(error?.code ? { code: error.code } : {}),
    ...(Array.isArray(error?.reasons) ? { reasons: error.reasons } : {}),
  })
}

// Opsi plugin untuk tes: `guard` (hanya method `check` dan `recordDraft` dari penjaga, lewat `Pick<...>`) dan `db` (database tiruan).
export interface AiRoutesOptions extends FastifyPluginOptions {
  /** Hanya tes yang mengisi ini (penjaga dengan database tiruan). */
  guard?: Pick<AiGuardService, 'check' | 'recordDraft'>
  db?: { from(table: string): any }
}

// (Dokumentasi tambahan `coverLetterClaimFacts`; fungsi ini berstatus BEKU, komentar saja yang ditambahkan.)
// Tujuan: menyusun "fakta yang boleh diklaim" untuk surat lamaran dari data pengguna, lalu dipakai `applyClaimGuards` untuk menolak klaim palsu.
// Parameter: `db` (klien database atau undefined di tes lama), `userId`, `profile` (profil yang dikirim klien, dipakai sebagai cadangan bila `db` tidak ada).
// Nilai kembali: `{ facts, education }`; `facts` berisi masa kerja total/relevan, IPK, dst. (bentuk `ClaimFacts`); `education` = baris pendidikan atau null bila tidak diketahui.
// Langkah kerja:
// 1. Bila `db` ada, baca `work_experiences` (maks 100 baris) dan `education` (maks 20 baris) milik `userId` secara paralel (`Promise.all`).
//    Padanan SQL: SELECT ... FROM work_experiences WHERE user_id = :u LIMIT 100; SELECT ... FROM education WHERE user_id = :u LIMIT 20.
// 2. Bila `db` tidak ada, pakai data dari `profile` kiriman klien.
// 3. `buildClaimFacts` menghitung fakta. Bahasa dan pencapaian diset null (tidak boleh diklaim); IPK null bila data pendidikan tidak tersedia.
// 4. Bila tidak ada peran berdurasi yang dapat dipakai, masa kerja total diambil dari `profile.yearsOfExperience` (atau 0) dan masa relevan 0.
// Galat: kegagalan database ditelan oleh `catch`; data yang tak diketahui diperlakukan secara konservatif (tidak ada klaim yang didukung).
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/integration/uat064-cover-letter-route.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
async function coverLetterClaimFacts(db: { from(table: string): any } | undefined, userId: string, profile: any): Promise<{ facts: ClaimFacts; education: unknown[] | null }> {
  let work: unknown = db ? undefined : (profile?.workExperiences ?? profile?.work_experiences)
  let education: unknown = db ? undefined : profile?.education
  if (db) {
    try {
      const [w, e] = await Promise.all([
        db.from('work_experiences').select('role_title, description, start_date, end_date, is_current').eq('user_id', userId).limit(100),
        db.from('education').select('degree, field_of_study, institution, start_year, end_year, is_current, gpa, max_gpa').eq('user_id', userId).limit(20),
      ])
      if (!w.error && Array.isArray(w.data)) work = w.data
      if (!e.error && Array.isArray(e.data)) education = e.data
    } catch { /* Unknown data is handled conservatively when the database cannot be reached. */ }
  }
  const rows = Array.isArray(education) ? education : null
  const facts = buildClaimFacts({ workExperiences: work, education: rows })
  facts.languages = null
  facts.achievements = null
  if (!rows) facts.gpa = null
  // No usable dated roles means a technical duration cannot be established.
  if (!facts.experience) {
    const total = Number(profile?.yearsOfExperience)
    facts.experience = { totalYears: Number.isFinite(total) && total >= 0 ? total : 0, relevantYears: 0 }
  }
  return { facts, education: rows }
}

/**
 * Plugin Fastify untuk kelompok /api/ai (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; `guard`, `db` hanya diisi tes).
 * Nilai kembali: Promise kosong. Efek samping: memasang hook `preHandler` dan `onResponse` untuk semua rute di plugin ini, lalu mendaftarkan tujuh rute POST.
 */
export async function aiRoutes(
  app: FastifyInstance,
  opts: AiRoutesOptions
) {
  // Pakai penjaga tiruan dari tes bila ada, kalau tidak penjaga asli. (dependency injection sederhana)
  const guard = opts.guard ?? aiGuardService

  // Setiap rute /api/ai/* memanggil model AI, jadi semuanya lewat penjaga yang sama SEBELUM pipeline dipanggil:
  // login wajib, lalu batas laju per pengguna, lalu kuota draf bulanan (get_quota_status).
  // 429 = batas tercapai (code rate_limited atau quota_exhausted), 503 = batas tidak dapat diperiksa.
  // Hook penjaga akses AI (berlaku untuk semua rute di plugin ini). Langkah:
  // 1. `userId` dari `request.user`; kosong -> 401.
  // 2. `guard.check` memeriksa batas laju per pengguna dan kuota draf bulanan. Rute yang bertanda `config.consumesDraft` menahan (`reserve`) satu jatah draf.
  // 3. Hasilnya, `quota` dan fungsi `release`, ditempel ke objek `request` agar handler dan hook `onResponse` bisa memakainya.
  // 4. Bila ditolak (`AiAccessError`): jawab dengan statusnya (429 batas laju atau kuota habis, 503 pemeriksaan gagal) dan header `Retry-After` bila ada.
  // `request.routeOptions?.config` = opsi yang dipasang pada rute (di sini penanda `consumesDraft`). `;(request as any).x = ...` = menempel properti kustom (titik koma di depan menghindari kerancuan baris sebelumnya).
  app.addHook('preHandler', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ success: false, error: 'Unauthorized' })
    }
    try {
      // Rute yang mencatat draf (`config.consumesDraft`) menahan satu kuota sampai handler selesai (release di
      // finally, sesudah recordDraft), supaya permintaan paralel pada sisa kuota 1 tidak lolos semuanya.
      const reserve = (request.routeOptions?.config as any)?.consumesDraft === true
      const { quota, release } = await guard.check(userId, request.routeOptions?.url ?? request.url, { reserve })
      ;(request as any).aiQuota = quota
      ;(request as any).aiRelease = release
    } catch (error: any) {
      if (error instanceof AiAccessError) {
        if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))
        return reply.status(error.statusCode).send({
          success: false,
          error: error.message,
          code: error.code,
          ...(error.extra.retryAfterSec ? { retryAfterSec: error.extra.retryAfterSec } : {}),
          ...(error.extra.quota ? { quota: error.extra.quota } : {}),
        })
      }
      request.log.error(error)
      return reply.status(503).send({ success: false, error: 'Pemeriksaan kuota AI gagal. Coba lagi nanti.', code: 'quota_check_failed' })
    }
    return undefined
  })

  // Jaring pengaman: bila handler tidak sempat jalan (hook lain menjawab lebih dulu), reservasi tetap dilepas
  // saat respons selesai. Pelepas idempoten, jadi aman bila handler sudah melepasnya di finally.
  // Hook `onResponse` berjalan SETELAH jawaban terkirim. Di sini dipakai sebagai jaring pengaman untuk melepas kuota yang ditahan. `?.()` = panggil fungsi hanya bila ada.
  app.addHook('onResponse', async (request) => {
    ;(request as any).aiRelease?.()
  })

  // POST /api/ai/cover-letter
  // Badan: `{ jobTitle, company, jobDescription, userProfile, tone, language }`. Jawaban: `{ success, coverLetter, model, language, warnings }`.
  // Langkah kerja di handler:
  // 1. Ambil fakta klaim dari database (`coverLetterClaimFacts`).
  // 2. `aiPipelineService.generateCoverLetter` membuat surat (rantai model dengan penjaga mutu).
  // 3. `applyClaimGuards` memeriksa surat terhadap fakta; ada pelanggaran -> 502 `unsupported_claims`.
  // 4. Pemeriksaan tambahan: bila tidak ada data pendidikan namun teks menyatakan memiliki gelar (regex Inggris dan Indonesia), tolak 502.
  // 5. `guard.recordDraft` mencatat satu draf pada kuota bulanan; hasil dikembalikan.
  // Efek samping: memanggil model AI (berbiaya), menulis penghitung draf. Kuota dilepas di `finally`.
  // Opsi `{ config: { consumesDraft: true } }` memberi tahu hook penjaga bahwa rute ini memakai kuota draf.
  // Generate cover letter
  // STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/integration/uat064-cover-letter-route.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
  app.post('/cover-letter', { config: { consumesDraft: true } }, async (request, reply) => {
    const { jobTitle, company, jobDescription, userProfile, tone, language } = request.body as any

    try {
      // A supplied test guard keeps legacy unit tests isolated; the production route uses the server DB.
      // Pemilihan sumber data: `opts.db` bila ada; bila tes memberi `guard` tiruan tanpa `db`, tidak ada database (undefined); selain itu klien Supabase asli dimuat dengan dynamic import.
      const db = opts.db ?? (!opts.guard ? (await import('../index.js')).supabase : undefined)
      const { facts, education } = await coverLetterClaimFacts(db, (request as any).user.id, userProfile)
      const doc = await aiPipelineService.generateCoverLetter({
        jobTitle,
        company,
        jobDescription,
        userProfile: { ...userProfile, claimFacts: facts, educationLines: educationPromptLines(education) },
        tone,
        language,
        userId: (request as any).user?.id,
      })

      const guarded = applyClaimGuards(doc.text, facts)
      if (guarded.violations.length) return reply.status(502).send({ success: false, error: 'Generated letter contains unsupported claims', code: 'unsupported_claims' })
      // Regex: `\b` batas kata; `(?:...)` kelompok tanpa penangkapan; `\s+` satu atau lebih spasi. Cabang Inggris mencocokkan kalimat seperti "I hold a Bachelor", "I earned a degree", "I graduated with a diploma";
      // cabang Indonesia mencocokkan "saya memiliki/meraih/telah meraih/lulus dengan gelar". Flag `i` = tidak membedakan huruf besar-kecil. Dipakai bila pengguna tidak punya data pendidikan: jangan biarkan surat mengklaim gelar.
      if ((!education || education.length === 0) && /\b(?:I\s+(?:hold|have\s+earned|earned|graduated\s+with)\s+(?:a|an|my)\s+(?:b\.?sc\.?|b\.?a\.?|m\.?sc\.?|m\.?a\.?|bachelor(?:'s)?|master(?:'s)?|doctoral|degree|diploma)|saya\s+(?:memiliki|meraih|telah\s+meraih|lulus\s+dengan)\s+gelar)\b/i.test(guarded.text)) {
        return reply.status(502).send({ success: false, error: 'Education status is unavailable', code: 'unsupported_claims' })
      }
      // Satu surat lamaran yang berhasil = satu draf pada kuota bulanan (sama dengan satuan Edge Function).
      await guard.recordDraft((request as any).user.id, '/cover-letter')

      // `language`: bahasa yang dipakai (bawaan Indonesia; Inggris bila lowongan berbahasa Inggris atau diminta).
      // `warnings`: angka atau klaim yang tidak ada di profil; tampilkan sebelum pengguna menyetujui.
      return { success: true, coverLetter: guarded.text, model: doc.model, language: doc.language, warnings: doc.warnings }
    } catch (error: any) {
      return sendAiError(reply, error)
    } finally {
      // Sukses atau galat: lepas kuota yang ditahan. Sesudah recordDraft, jadi draf yang berhasil sudah terlihat
      // di get_quota_status sebelum reservasinya hilang.
      ;(request as any).aiRelease?.()
    }
  })

  // POST /api/ai/answer
  // Badan: `{ question, questionType, options, jobDescription, userProfile }`. Jawaban: `{ success, answer }`, atau `{ success, answer: '', needsReview: true, personalFact }` untuk fakta pribadi.
  // Galat model dijawab 500 (pesan galat diteruskan).
  // Generate answer for application question
  app.post('/answer', async (request, reply) => {
    const { question, questionType, options, jobDescription, userProfile } = request.body as any

    // Fakta pribadi (kewarganegaraan, izin kerja, kerabat pejabat, dari mana lowongan ditemukan, ...) tidak dijawab AI:
    // jawaban kosong, ditandai "Perlu dicek" supaya pengguna yang menjawab. Model tidak dipanggil.
    const personal = classifyPersonalFact(question, options)
    if (personal) {
      return { success: true, answer: '', needsReview: true, personalFact: personal }
    }

    try {
      const answer = await aiPipelineService.generateAnswer({
        question,
        questionType,
        options,
        jobDescription,
        userProfile,
        userId: (request as any).user?.id,
      })

      return { success: true, answer }
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message })
    }
  })

  // POST /api/ai/extract-skills : mengekstrak daftar skill dari teks deskripsi lowongan.
  // Validasi: `jobDescription` wajib string tidak kosong (400 `invalid_job_description`). `(request.body ?? {})` mencegah galat bila badan kosong.
  // Extract skills from job description
  app.post('/extract-skills', async (request, reply) => {
    const { jobDescription } = (request.body ?? {}) as any
    if (typeof jobDescription !== 'string' || !jobDescription.trim()) {
      return reply.status(400).send({ success: false, error: 'jobDescription wajib berupa teks tidak kosong.', code: 'invalid_job_description' })
    }

    try {
      const skills = await aiPipelineService.extractSkills(jobDescription, (request as any).user?.id)
      return { success: true, skills }
    } catch (error: any) {
      return sendAiError(reply, error)
    }
  })

  // POST /api/ai/analyze-match : menilai kecocokan deskripsi lowongan dengan daftar skill pengguna.
  // `userSkills` disaring hanya elemen bertipe string; `(s: unknown): s is string` adalah type guard TypeScript (fungsi yang mempersempit tipe elemen menjadi string).
  // Pekerjaan sinkron lewat pipeline; tidak memasukkan apa pun ke antrean.
  // Analyze job match
  app.post('/analyze-match', async (request, reply) => {
    const { jobDescription, userSkills } = (request.body ?? {}) as any
    if (typeof jobDescription !== 'string' || !jobDescription.trim()) {
      return reply.status(400).send({ success: false, error: 'jobDescription wajib berupa teks tidak kosong.', code: 'invalid_job_description' })
    }
    const skills = Array.isArray(userSkills) ? userSkills.filter((s: unknown): s is string => typeof s === 'string') : []

    try {
      const analysis = await aiPipelineService.analyzeJobMatch(jobDescription, skills, (request as any).user?.id)
      return { success: true, analysis }
    } catch (error: any) {
      return sendAiError(reply, error)
    }
  })

  // POST /api/ai/fill-form : mengisi banyak kolom formulir sekaligus.
  // Langkah: validasi dengan `validateFillFormBody` (400 bila tidak sah); daftar kosong langsung dijawab `results: []`; selain itu `mapWithConcurrency` memanggil
  // `formAutofillService.fillField` per kolom dengan paralel terbatas.
  // Fill form fields
  app.post('/fill-form', async (request, reply) => {
    const check = validateFillFormBody(request.body)
    if ('error' in check) {
      return reply.status(400).send({ success: false, error: check.error, code: check.code })
    }
    if (check.fields.length === 0) {
      return { success: true, results: [] }
    }

    try {
      const results = await mapWithConcurrency(
        check.fields,
        FILL_FORM_CONCURRENCY,
        (field) => formAutofillService.fillField(field, check.context),
      )

      return { success: true, results }
    } catch (error: any) {
      return sendAiError(reply, error)
    }
  })

  // POST /api/ai/cv : membuat CV yang disesuaikan dengan lowongan (ATS = Applicant Tracking System, sistem penyaring lamaran). Jawaban membawa `warnings` untuk klaim yang tak ada di profil.
  // Generate CV / Resume (ATS-optimized, tailored to job)
  app.post('/cv', async (request, reply) => {
    const { jobTitle, company, jobDescription, userProfile, language } = request.body as any

    try {
      const doc = await aiPipelineService.generateCV({
        jobTitle,
        company,
        jobDescription,
        userProfile,
        language,
        userId: (request as any).user?.id,
      })

      // Peringatan dasar fakta (angka, proyek, sertifikasi, perusahaan yang tidak ada di profil) ikut dikirim,
      // tidak disimpan diam-diam sebagai fakta. (Hanya /cover-letter yang dicatat sebagai `ai_draft`.)
      return { success: true, cv: doc.text, model: doc.model, language: doc.language, warnings: doc.warnings }
    } catch (error: any) {
      return sendAiError(reply, error)
    }
  })

  // POST /api/ai/cv/evaluate : menilai CV terhadap lowongan (skor dan rekomendasi). `requireEducation === false ? false : undefined` berarti hanya nilai persis `false` yang dikirim ke pipeline; nilai lain dianggap bawaan.
  // Evaluate CV / Resume against a job (scoring + recommendations)
  app.post('/cv/evaluate', async (request, reply) => {
    const { cvText, jobTitle, company, jobDescription, requireEducation } = request.body as any

    try {
      const evaluation = await aiPipelineService.evaluateCV({
        cvText,
        jobTitle,
        company,
        jobDescription,
        requireEducation: requireEducation === false ? false : undefined,
        userId: (request as any).user?.id,
      })

      return { success: true, evaluation, model: aiPipelineService.lastModelUsed }
    } catch (error: any) {
      // CV rantai pikir atau terpotong: 422 invalid_cv, tidak ada skor.
      return sendAiError(reply, error)
    }
  })
}
