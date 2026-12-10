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
export const MAX_FIELD_LABEL_LENGTH = 500  // batas panjang label kolom (karakter)
export const MAX_FIELD_OPTIONS = 100  // batas jumlah pilihan per kolom
export const FILL_FORM_CONCURRENCY = 5  // jumlah kolom yang diisi bersamaan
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
  | { ok: true; fields: FormField[]; context: any }  // hasil sah: kolom yang sudah dibersihkan dan konteks yang sudah dinormalkan
  | { ok: false; code: string; error: string } {  // hasil tidak sah: kode dan pesan galat untuk klien
  // `typeof null === 'object'` di JavaScript, jadi `!body` dicek lebih dulu; `Array.isArray` menolak array, karena array juga bertipe 'object'.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'invalid_body', error: 'Body permintaan harus berupa objek JSON.' }  // badan bukan objek JSON: tolak (invalid_body)
  }
  // Destructuring dengan pernyataan tipe: `body` dianggap objek yang mungkin punya `fields` dan `context` bertipe `unknown` (harus dicek sebelum dipakai).
  const { fields, context } = body as { fields?: unknown; context?: unknown }
  // `fields` bukan array: tolak (invalid_fields).
  if (!Array.isArray(fields)) {
    return { ok: false, code: 'invalid_fields', error: 'fields harus berupa larik (array).' }  // kode invalid_fields
  }
  // Terlalu banyak kolom: tolak (too_many_fields).
  if (fields.length > MAX_FILL_FORM_FIELDS) {
    // Kembalikan hasil tidak sah dengan objek berikut.
    return {
      ok: false,  // tidak sah
      code: 'too_many_fields',  // kode galat
      error: `Jumlah kolom melebihi batas maksimal ${MAX_FILL_FORM_FIELDS} per permintaan.`,  // pesan galat
    }  // akhir: return
  }  // akhir: if (fields.length > MAX_FILL_FORM_FIELDS)
  // `context` bukan objek: tolak (invalid_context).
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    return { ok: false, code: 'invalid_context', error: 'context harus berupa objek.' }  // kode invalid_context
  }

  // Daftar kolom yang sudah dibersihkan.
  const sanitized: FormField[] = []
  // Periksa tiap kolom satu per satu.
  for (let i = 0; i < fields.length; i++) {
    const raw = fields[i]  // kolom ke-i dari klien
    // Kolom bukan objek: tolak (invalid_field).
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'invalid_field', error: `fields[${i}] harus berupa objek.` }  // kode invalid_field
    }
    // Perlakukan kolom sebagai objek berkunci teks.
    const f = raw as Record<string, unknown>
    // Jenis kolom bawaan 'text' bila tidak dikirim. Baris berikut memastikan nilainya benar-benar string sebelum dicek ke daftar izin.
    const rawType = f.type === undefined ? 'text' : f.type
    // Pastikan jenis kolom berupa string (selain itu teks kosong).
    const type = typeof rawType === 'string' ? rawType : ''
    // Jenis di luar daftar izin: tolak.
    if (!ALLOWED_FIELD_TYPES.has(type)) {
      return { ok: false, code: 'invalid_field', error: `fields[${i}].type tidak valid.` }  // kode invalid_field
    }
    // Label kolom: teks yang dirapikan; selain string jadi kosong.
    const label = typeof f.label === 'string' ? f.label.trim() : ''
    // Label kosong atau terlalu panjang: tolak.
    if (!label || label.length > MAX_FIELD_LABEL_LENGTH) {
      // Kembalikan hasil tidak sah.
      return {
        ok: false,  // tidak sah
        code: 'invalid_field',  // kode galat
        error: `fields[${i}].label wajib diisi dan maksimal ${MAX_FIELD_LABEL_LENGTH} karakter.`,  // pesan galat
      }  // akhir: return
    }  // akhir: if (!label || label.length > MAX_FIELD_LABEL_LENGTH)
    // Pilihan kolom (untuk select atau radio); awalnya kosong.
    let options: string[] | undefined
    // Hanya bila klien mengirim `options`.
    if (f.options !== undefined) {
      // `.every(...)` = benar bila SEMUA elemen memenuhi syarat (di sini: semuanya string).
      if (!Array.isArray(f.options) || f.options.length > MAX_FIELD_OPTIONS || !f.options.every((o) => typeof o === 'string')) {
        // Pilihan tidak sah (bukan array, terlalu banyak, atau ada yang bukan teks): tolak.
        return {
          ok: false,  // tidak sah
          code: 'invalid_field',  // kode galat
          error: `fields[${i}].options harus berupa larik teks maksimal ${MAX_FIELD_OPTIONS} butir.`,  // pesan galat
        }  // akhir: return
      }  // akhir: if (!Array.isArray(f.options) || f.options.length > MAX...
      // Simpan pilihan yang sudah lolos pemeriksaan.
      options = f.options
    }  // akhir: if (f.options !== undefined)
    // Tambahkan kolom yang sudah bersih ke daftar hasil.
    sanitized.push({
      type: type as FormField['type'],  // jenis kolom (sudah lolos daftar izin)
      label,  // label yang sudah dirapikan
      // Spread kondisional: bila `id` bertipe string, properti `id` ditambahkan ke objek; bila tidak, yang disebar adalah objek kosong (tidak menambah apa pun). Pola yang sama dipakai untuk kolom berikutnya.
      ...(typeof f.id === 'string' ? { id: f.id } : {}),
      ...(typeof f.name === 'string' ? { name: f.name } : {}),  // nama kolom bila ada
      ...(options ? { options } : {}),  // pilihan bila ada
      ...(typeof f.required === 'boolean' ? { required: f.required } : {}),  // penanda wajib diisi, bila bertipe boolean
      ...(typeof f.placeholder === 'string' ? { placeholder: f.placeholder } : {}),  // placeholder bila ada
    })  // akhir: sanitized.push(
  }  // akhir: for (let i = 0; i < fields.length; i++)

  // `Record<string, unknown>` = objek dengan kunci string dan nilai bebas. Objek baru menyalin semua properti `context` (`...rawCtx`) lalu menimpa lima properti dengan versi yang sudah dipaksa tipenya.
  const rawCtx = context as Record<string, unknown>
  // Konteks yang sudah dinormalkan.
  const normalizedContext = {
    ...rawCtx,  // salin semua properti konteks asli
    jobTitle: typeof rawCtx.jobTitle === 'string' ? rawCtx.jobTitle : '',  // judul lowongan: string atau teks kosong
    company: typeof rawCtx.company === 'string' ? rawCtx.company : '',  // perusahaan: string atau teks kosong
    jobDescription: typeof rawCtx.jobDescription === 'string' ? rawCtx.jobDescription : '',  // deskripsi lowongan: string atau teks kosong
    userSettings: rawCtx.userSettings && typeof rawCtx.userSettings === 'object' ? rawCtx.userSettings : {},  // pengaturan pengguna: objek atau objek kosong
    userProfile: rawCtx.userProfile && typeof rawCtx.userProfile === 'object' ? rawCtx.userProfile : {},  // profil pengguna: objek atau objek kosong
  }  // akhir: const normalizedContext =

  // Kembalikan hasil sah: kolom bersih dan konteks yang sudah dinormalkan.
  return { ok: true, fields: sanitized, context: normalizedContext }
}  // akhir: function validateFillFormBody(body: unknown):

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
  // Hasil disimpan menurut indeks item sehingga urutan input terjaga; `new Array<R>(n)` membuat array kosong berukuran
  // n.
  const results = new Array<R>(items.length)
  // Penunjuk item berikut yang belum diambil pekerja mana pun.
  let next = 0
  // Buat sebanyak `limit` pekerja (tidak lebih dari jumlah item); tiap pekerja berjalan async.
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    // Selama masih ada item yang belum diambil:
    while (next < items.length) {
      // Ambil indeks lalu geser penunjuk (`next++` mengembalikan nilai lama).
      const idx = next++
      // Jalankan `fn` pada item itu dan simpan hasilnya di indeks yang sama.
      results[idx] = await fn(items[idx])
    }  // akhir: while (next < items.length)
  })  // akhir: const workers = Array.from({ length: Math.min(limit, it...
  // Tunggu semua pekerja selesai.
  await Promise.all(workers)
  // Kembalikan hasil menurut urutan awal.
  return results
}  // akhir: async function mapWithConcurrency<T, R>(items: T[], lim...

// (Dokumentasi tambahan `sendAiError`.)
// Parameter: `reply` (objek jawaban Fastify), `error` (galat dari pipeline AI; mungkin membawa `statusCode`, `code`, `reasons`).
// Nilai kembali: jawaban yang sudah dikirim. Status HTTP diambil dari `error.statusCode` bila angka, selain itu 500.
// Properti `code` dan `reasons` ditambahkan ke badan hanya bila ada (spread kondisional) supaya antarmuka dapat menampilkan sebabnya.
/**
 * Pemetaan galat generasi: 422 CV tidak valid (tidak dinilai), 502 semua model menjawab tetapi ditolak penjaga
 * mutu (tidak ada yang disimpan), 500 lainnya. `code` dan `reasons` membantu antarmuka menampilkan sebabnya.
 */
function sendAiError(reply: any, error: any) {
  // Status HTTP dari galat bila berupa angka, kalau tidak 500.
  const status = typeof error?.statusCode === 'number' ? error.statusCode : 500
  // Balas dengan status itu dan badan galat.
  return reply.status(status).send({
    success: false,  // penanda gagal
    error: error?.message ?? 'AI request failed',  // pesan galat (teks bawaan bila kosong)
    ...(error?.code ? { code: error.code } : {}),  // kode galat bila ada
    ...(Array.isArray(error?.reasons) ? { reasons: error.reasons } : {}),  // daftar alasan bila ada
  })  // akhir: return reply.status(status).send(
}  // akhir: function sendAiError(reply: any, error: any)

// Opsi plugin untuk tes: `guard` (hanya method `check` dan `recordDraft` dari penjaga, lewat `Pick<...>`) dan `db` (database tiruan).
export interface AiRoutesOptions extends FastifyPluginOptions {
  /** Hanya tes yang mengisi ini (penjaga dengan database tiruan). */
  guard?: Pick<AiGuardService, 'check' | 'recordDraft'>
  db?: { from(table: string): any }  // klien database tiruan (tes) yang punya method `from`
}  // akhir: export interface AiRoutesOptions extends FastifyPluginO...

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
  // Riwayat kerja: dari profil klien bila tidak ada db (mode tes lama), selain itu diisi dari database di bawah.
  let work: unknown = db ? undefined : (profile?.workExperiences ?? profile?.work_experiences)
  // Pendidikan: dari profil klien bila tidak ada db, selain itu dari database.
  let education: unknown = db ? undefined : profile?.education
  // Ada db: baca data kerja dan pendidikan pengguna dari database.
  if (db) {
    // Pembacaan dibungkus try; bila gagal, data dianggap tidak diketahui.
    try {
      // Jalankan dua query bersamaan (Promise.all) dan tunggu keduanya.
      const [w, e] = await Promise.all([
        db.from('work_experiences').select('role_title, description, start_date, end_date, is_current').eq('user_id', userId).limit(100),  // SELECT kolom pekerjaan FROM work_experiences WHERE user_id = :u LIMIT 100
        db.from('education').select('degree, field_of_study, institution, start_year, end_year, is_current, gpa, max_gpa').eq('user_id', userId).limit(20),  // SELECT kolom pendidikan FROM education WHERE user_id = :u LIMIT 20
      ])
      // Data pekerjaan sah: pakai data database.
      if (!w.error && Array.isArray(w.data)) work = w.data
      // Data pendidikan sah: pakai data database.
      if (!e.error && Array.isArray(e.data)) education = e.data
    } catch { /* Unknown data is handled conservatively when the database cannot be reached. */ }
  }  // akhir: if (db)
  // Daftar pendidikan sebagai array; bila bukan array, null (tidak diketahui).
  const rows = Array.isArray(education) ? education : null
  // Susun fakta yang boleh diklaim dari riwayat kerja dan pendidikan (buildClaimFacts di services/claim-guards.ts).
  const facts = buildClaimFacts({ workExperiences: work, education: rows })
  // Bahasa tidak diketahui: kosongkan, jadi klaim bahasa ditolak.
  facts.languages = null
  // Prestasi tidak diketahui: kosongkan.
  facts.achievements = null
  // Pendidikan tidak diketahui: IPK juga dikosongkan.
  if (!rows) facts.gpa = null
  // No usable dated roles means a technical duration cannot be established.
  if (!facts.experience) {
    // Tidak ada riwayat kerja bertanggal: pakai tahun pengalaman dari profil.
    const total = Number(profile?.yearsOfExperience)
    facts.experience = { totalYears: Number.isFinite(total) && total >= 0 ? total : 0, relevantYears: 0 }  // total tahun dari profil bila angka sah (>= 0), kalau tidak 0; tahun relevan 0
  }  // akhir: if (!facts.experience)
  // Kembalikan fakta dan daftar pendidikan.
  return { facts, education: rows }
}  // akhir: async function coverLetterClaimFacts(db: { from(table:...

/**
 * Plugin Fastify untuk kelompok /api/ai (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; `guard`, `db` hanya diisi tes).
 * Nilai kembali: Promise kosong. Efek samping: memasang hook `preHandler` dan `onResponse` untuk semua rute di plugin ini, lalu mendaftarkan tujuh rute POST.
 */
export async function aiRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute dipasang
  opts: AiRoutesOptions  // opsi untuk tes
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
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ success: false, error: 'Unauthorized' })  // 401 Unauthorized
    }
    // Pemeriksaan penjaga dibungkus try.
    try {
      // Rute yang mencatat draf (`config.consumesDraft`) menahan satu kuota sampai handler selesai (release di
      // finally, sesudah recordDraft), supaya permintaan paralel pada sisa kuota 1 tidak lolos semuanya.
      const reserve = (request.routeOptions?.config as any)?.consumesDraft === true
      // Periksa batas laju dan kuota; `reserve` menahan satu kuota bila rute mencatat draf. Hasilnya `quota` dan fungsi
      // `release`.
      const { quota, release } = await guard.check(userId, request.routeOptions?.url ?? request.url, { reserve })
      // Simpan status kuota di request untuk handler.
      ;(request as any).aiQuota = quota
      // Simpan fungsi pelepas kuota di request.
      ;(request as any).aiRelease = release
    // Tangkap galat dari penjaga.
    } catch (error: any) {
      // Galat akses AI (batas laju atau kuota): status dan kode sudah siap dikirim.
      if (error instanceof AiAccessError) {
        if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))  // beri tahu klien berapa detik harus menunggu
        // Balas dengan status dari galat.
        return reply.status(error.statusCode).send({
          success: false,  // penanda gagal
          error: error.message,  // pesan galat
          code: error.code,  // kode galat
          ...(error.extra.retryAfterSec ? { retryAfterSec: error.extra.retryAfterSec } : {}),  // detik menunggu bila ada
          ...(error.extra.quota ? { quota: error.extra.quota } : {}),  // info kuota bila ada
        })  // akhir: return reply.status(error.statusCode).send(
      }  // akhir: if (error instanceof AiAccessError)
      // Galat lain: catat lalu balas 503 (gagal tertutup).
      request.log.error(error)
      return reply.status(503).send({ success: false, error: 'Pemeriksaan kuota AI gagal. Coba lagi nanti.', code: 'quota_check_failed' })  // 503 quota_check_failed
    }  // akhir: catch (error: any)
    // Lolos pemeriksaan: lanjut ke handler.
    return undefined
  })  // akhir: app.addHook('preHandler', async (request, reply) =>

  // Jaring pengaman: bila handler tidak sempat jalan (hook lain menjawab lebih dulu), reservasi tetap dilepas
  // saat respons selesai. Pelepas idempoten, jadi aman bila handler sudah melepasnya di finally.
  // Hook `onResponse` berjalan SETELAH jawaban terkirim. Di sini dipakai sebagai jaring pengaman untuk melepas kuota yang ditahan. `?.()` = panggil fungsi hanya bila ada.
  app.addHook('onResponse', async (request) => {
    // Lepas kuota yang masih ditahan (bila ada) setelah jawaban terkirim.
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
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/cover-letter', { config: { consumesDraft: true } }, async (request, reply) => {
    // Ambil data surat dari badan permintaan.
    const { jobTitle, company, jobDescription, userProfile, tone, language } = request.body as any

    // Pembuatan surat dibungkus try.
    try {
      // A supplied test guard keeps legacy unit tests isolated; the production route uses the server DB.
      // Pemilihan sumber data: `opts.db` bila ada; bila tes memberi `guard` tiruan tanpa `db`, tidak ada database (undefined); selain itu klien Supabase asli dimuat dengan dynamic import.
      const db = opts.db ?? (!opts.guard ? (await import('../index.js')).supabase : undefined)
      // Susun fakta yang boleh diklaim dari profil dan database pengguna.
      const { facts, education } = await coverLetterClaimFacts(db, (request as any).user.id, userProfile)
      // Panggil model AI untuk menulis surat (generateCoverLetter di services/ai-pipeline.service.ts).
      const doc = await aiPipelineService.generateCoverLetter({
        jobTitle,  // judul lowongan
        company,  // perusahaan
        jobDescription,  // deskripsi lowongan
        userProfile: { ...userProfile, claimFacts: facts, educationLines: educationPromptLines(education) },  // profil ditambah fakta klaim dan baris pendidikan untuk prompt
        tone,  // gaya bahasa
        language,  // bahasa surat
        userId: (request as any).user?.id,  // pengguna (untuk batas dan pencatatan)
      })  // akhir: const doc = await aiPipelineService.generateCoverLetter(

      // Periksa teks hasil terhadap fakta: klaim yang tidak didukung terdeteksi.
      const guarded = applyClaimGuards(doc.text, facts)
      if (guarded.violations.length) return reply.status(502).send({ success: false, error: 'Generated letter contains unsupported claims', code: 'unsupported_claims' })
      // Regex: `\b` batas kata; `(?:...)` kelompok tanpa penangkapan; `\s+` satu atau lebih spasi. Cabang Inggris mencocokkan kalimat seperti "I hold a Bachelor", "I earned a degree", "I graduated with a diploma";
      // cabang Indonesia mencocokkan "saya memiliki/meraih/telah meraih/lulus dengan gelar". Flag `i` = tidak membedakan huruf besar-kecil. Dipakai bila pengguna tidak punya data pendidikan: jangan biarkan surat mengklaim gelar.
      if ((!education || education.length === 0) && /\b(?:I\s+(?:hold|have\s+earned|earned|graduated\s+with)\s+(?:a|an|my)\s+(?:b\.?sc\.?|b\.?a\.?|m\.?sc\.?|m\.?a\.?|bachelor(?:'s)?|master(?:'s)?|doctoral|degree|diploma)|saya\s+(?:memiliki|meraih|telah\s+meraih|lulus\s+dengan)\s+gelar)\b/i.test(guarded.text)) {
        return reply.status(502).send({ success: false, error: 'Education status is unavailable', code: 'unsupported_claims' })  // 502 unsupported_claims
      }
      // Satu surat lamaran yang berhasil = satu draf pada kuota bulanan (sama dengan satuan Edge Function).
      await guard.recordDraft((request as any).user.id, '/cover-letter')

      // `language`: bahasa yang dipakai (bawaan Indonesia; Inggris bila lowongan berbahasa Inggris atau diminta).
      // `warnings`: angka atau klaim yang tidak ada di profil; tampilkan sebelum pengguna menyetujui.
      return { success: true, coverLetter: guarded.text, model: doc.model, language: doc.language, warnings: doc.warnings }
    // Tangkap galat dari proses di atas.
    } catch (error: any) {
      return sendAiError(reply, error)  // terjemahkan ke status HTTP lewat sendAiError
    } finally {
      // Sukses atau galat: lepas kuota yang ditahan. Sesudah recordDraft, jadi draf yang berhasil sudah terlihat
      // di get_quota_status sebelum reservasinya hilang.
      ;(request as any).aiRelease?.()
    }  // akhir: finally
  })  // akhir: app.post('/cover-letter', { config: { consumesDraft: tr...

  // POST /api/ai/answer
  // Badan: `{ question, questionType, options, jobDescription, userProfile }`. Jawaban: `{ success, answer }`, atau `{ success, answer: '', needsReview: true, personalFact }` untuk fakta pribadi.
  // Galat model dijawab 500 (pesan galat diteruskan).
  // Generate answer for application question
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/answer', async (request, reply) => {
    // Ambil data pertanyaan dari badan permintaan.
    const { question, questionType, options, jobDescription, userProfile } = request.body as any

    // Fakta pribadi (kewarganegaraan, izin kerja, kerabat pejabat, dari mana lowongan ditemukan, ...) tidak dijawab AI:
    // jawaban kosong, ditandai "Perlu dicek" supaya pengguna yang menjawab. Model tidak dipanggil.
    const personal = classifyPersonalFact(question, options)
    // Pertanyaan fakta pribadi: kembalikan jawaban kosong tanpa memanggil model.
    if (personal) {
      return { success: true, answer: '', needsReview: true, personalFact: personal }  // jawaban kosong, ditandai perlu dicek pengguna
    }

    // Pemanggilan model dibungkus try.
    try {
      // Minta model menjawab (generateAnswer di services/ai-pipeline.service.ts).
      const answer = await aiPipelineService.generateAnswer({
        question,  // teks pertanyaan
        questionType,  // jenis pertanyaan
        options,  // pilihan jawaban
        jobDescription,  // deskripsi lowongan
        userProfile,  // profil pengguna
        userId: (request as any).user?.id,  // pengguna
      })  // akhir: const answer = await aiPipelineService.generateAnswer(

      // Kembalikan jawaban.
      return { success: true, answer }
    // Tangkap galat dari model.
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message })  // 500 dengan pesan galat
    }
  })  // akhir: app.post('/answer', async (request, reply) =>

  // POST /api/ai/extract-skills : mengekstrak daftar skill dari teks deskripsi lowongan.
  // Validasi: `jobDescription` wajib string tidak kosong (400 `invalid_job_description`). `(request.body ?? {})` mencegah galat bila badan kosong.
  // Extract skills from job description
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/extract-skills', async (request, reply) => {
    // Ambil teks deskripsi (`?? {}` bila badan kosong).
    const { jobDescription } = (request.body ?? {}) as any
    // Tidak ada teks deskripsi: tolak 400.
    if (typeof jobDescription !== 'string' || !jobDescription.trim()) {
      return reply.status(400).send({ success: false, error: 'jobDescription wajib berupa teks tidak kosong.', code: 'invalid_job_description' })  // 400 invalid_job_description
    }

    // Ekstraksi dibungkus try.
    try {
      // Ekstrak daftar skill dari deskripsi (extractSkills di services/ai-pipeline.service.ts).
      const skills = await aiPipelineService.extractSkills(jobDescription, (request as any).user?.id)
      // Kembalikan daftar skill.
      return { success: true, skills }
    // Tangkap galat.
    } catch (error: any) {
      return sendAiError(reply, error)  // terjemahkan lewat sendAiError
    }
  })  // akhir: app.post('/extract-skills', async (request, reply) =>

  // POST /api/ai/analyze-match : menilai kecocokan deskripsi lowongan dengan daftar skill pengguna.
  // `userSkills` disaring hanya elemen bertipe string; `(s: unknown): s is string` adalah type guard TypeScript (fungsi yang mempersempit tipe elemen menjadi string).
  // Pekerjaan sinkron lewat pipeline; tidak memasukkan apa pun ke antrean.
  // Analyze job match
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/analyze-match', async (request, reply) => {
    // Ambil deskripsi lowongan dan daftar skill pengguna.
    const { jobDescription, userSkills } = (request.body ?? {}) as any
    // Tidak ada teks deskripsi: tolak 400.
    if (typeof jobDescription !== 'string' || !jobDescription.trim()) {
      return reply.status(400).send({ success: false, error: 'jobDescription wajib berupa teks tidak kosong.', code: 'invalid_job_description' })  // 400 invalid_job_description
    }
    // Saring skill pengguna: hanya elemen bertipe string.
    const skills = Array.isArray(userSkills) ? userSkills.filter((s: unknown): s is string => typeof s === 'string') : []

    // Analisis dibungkus try.
    try {
      // Nilai kecocokan lowongan dengan skill (analyzeJobMatch di services/ai-pipeline.service.ts).
      const analysis = await aiPipelineService.analyzeJobMatch(jobDescription, skills, (request as any).user?.id)
      // Kembalikan hasil analisis.
      return { success: true, analysis }
    // Tangkap galat.
    } catch (error: any) {
      return sendAiError(reply, error)  // terjemahkan lewat sendAiError
    }
  })  // akhir: app.post('/analyze-match', async (request, reply) =>

  // POST /api/ai/fill-form : mengisi banyak kolom formulir sekaligus.
  // Langkah: validasi dengan `validateFillFormBody` (400 bila tidak sah); daftar kosong langsung dijawab `results: []`; selain itu `mapWithConcurrency` memanggil
  // `formAutofillService.fillField` per kolom dengan paralel terbatas.
  // Fill form fields
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/fill-form', async (request, reply) => {
    // Validasi dan bersihkan badan permintaan.
    const check = validateFillFormBody(request.body)
    // Badan tidak sah: tolak 400.
    if ('error' in check) {
      return reply.status(400).send({ success: false, error: check.error, code: check.code })  // 400 dengan kode dari validator
    }
    // Tidak ada kolom yang perlu diisi: kembalikan hasil kosong.
    if (check.fields.length === 0) {
      return { success: true, results: [] }  // hasil kosong
    }

    // Pengisian dibungkus try.
    try {
      // Isi tiap kolom dengan pembatasan jumlah yang berjalan bersamaan.
      const results = await mapWithConcurrency(
        check.fields,  // daftar kolom yang sudah dibersihkan
        FILL_FORM_CONCURRENCY,  // jumlah pekerjaan paralel
        (field) => formAutofillService.fillField(field, check.context),  // isi satu kolom (dari profil bila bisa, AI bila perlu)
      )  // akhir: const results = await mapWithConcurrency

      // Kembalikan hasil per kolom.
      return { success: true, results }
    // Tangkap galat.
    } catch (error: any) {
      return sendAiError(reply, error)  // terjemahkan lewat sendAiError
    }
  })  // akhir: app.post('/fill-form', async (request, reply) =>

  // POST /api/ai/cv : membuat CV yang disesuaikan dengan lowongan (ATS = Applicant Tracking System, sistem penyaring lamaran). Jawaban membawa `warnings` untuk klaim yang tak ada di profil.
  // Generate CV / Resume (ATS-optimized, tailored to job)
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/cv', async (request, reply) => {
    // Ambil data dari badan permintaan.
    const { jobTitle, company, jobDescription, userProfile, language } = request.body as any

    // Pembuatan CV dibungkus try.
    try {
      // Panggil model AI untuk membuat CV (generateCV di services/ai-pipeline.service.ts).
      const doc = await aiPipelineService.generateCV({
        jobTitle,  // judul lowongan
        company,  // perusahaan
        jobDescription,  // deskripsi lowongan
        userProfile,  // profil pengguna
        language,  // bahasa CV
        userId: (request as any).user?.id,  // pengguna
      })  // akhir: const doc = await aiPipelineService.generateCV(

      // Peringatan dasar fakta (angka, proyek, sertifikasi, perusahaan yang tidak ada di profil) ikut dikirim,
      // tidak disimpan diam-diam sebagai fakta. (Hanya /cover-letter yang dicatat sebagai `ai_draft`.)
      return { success: true, cv: doc.text, model: doc.model, language: doc.language, warnings: doc.warnings }
    // Tangkap galat.
    } catch (error: any) {
      return sendAiError(reply, error)  // terjemahkan lewat sendAiError
    }
  })  // akhir: app.post('/cv', async (request, reply) =>

  // POST /api/ai/cv/evaluate : menilai CV terhadap lowongan (skor dan rekomendasi). `requireEducation === false ? false : undefined` berarti hanya nilai persis `false` yang dikirim ke pipeline; nilai lain dianggap bawaan.
  // Evaluate CV / Resume against a job (scoring + recommendations)
  // Auth: authMiddleware (api/index.ts) sudah mengisi request.user; hook preHandler plugin ini lalu memeriksa login,
  // batas laju, dan kuota AI sebelum handler jalan. Validasi: tanpa skema JSON Fastify, pemeriksaan dilakukan manual di
  // handler.
  app.post('/cv/evaluate', async (request, reply) => {
    // Ambil teks CV dan data lowongan dari badan.
    const { cvText, jobTitle, company, jobDescription, requireEducation } = request.body as any

    // Penilaian dibungkus try.
    try {
      // Nilai CV terhadap lowongan (evaluateCV di services/ai-pipeline.service.ts).
      const evaluation = await aiPipelineService.evaluateCV({
        cvText,  // teks CV
        jobTitle,  // judul lowongan
        company,  // perusahaan
        jobDescription,  // deskripsi lowongan
        requireEducation: requireEducation === false ? false : undefined,  // hanya nilai false yang mematikan syarat pendidikan
        userId: (request as any).user?.id,  // pengguna
      })  // akhir: const evaluation = await aiPipelineService.evaluateCV(

      // Kembalikan penilaian dan model terakhir yang dipakai.
      return { success: true, evaluation, model: aiPipelineService.lastModelUsed }
    // Tangkap galat.
    } catch (error: any) {
      // CV rantai pikir atau terpotong: 422 invalid_cv, tidak ada skor.
      return sendAiError(reply, error)
    }
  })  // akhir: app.post('/cv/evaluate', async (request, reply) =>
}  // akhir: 
