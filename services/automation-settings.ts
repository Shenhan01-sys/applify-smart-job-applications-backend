/**
 * services/automation-settings.ts: "daftar putih" kolom pengaturan otomasi yang boleh diubah pengguna, beserta pembersih nilainya.
 *
 * PERAN FILE
 * Rute PUT /api/automation/settings menulis ke tabel `user_automation_settings` memakai kunci service-role (melewati RLS, Row Level Security Postgres). Dulu isi badan permintaan langsung disebar ke insert/update,
 * sehingga `user_id` di badan bisa menimpa milik pemanggil dan kolom tak dikenal ikut tertulis. Sekarang `sanitizeSettingsPatch` hanya meloloskan kolom yang terdaftar, memaksa nilainya ke tipe kolom,
 * dan selalu membuang id, user_id, created_at, updated_at (user_id diisi server dari token).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/automation.ts (prefix /api/automation, PUT /settings): `sanitizeSettingsPatch`, `coerceSettingsNumber`, `coerceNoticePeriod`, `isMissingColumnError`, `OPTIONAL_SETTINGS_COLUMNS`, `EDITABLE_SETTINGS_COLUMNS`.
 * - Dipanggil juga oleh services/extension-consent.ts (api/routes/approval.ts) yang memakai bagian pengaturan yang sama.
 * - Tidak mengimpor modul proyek lain.
 *
 * ANALOGI LARAVEL
 * Padanan langsung `$fillable` pada model Eloquent (mass assignment protection) digabung `$request->only([...])` dan casting tipe (`$casts`). Tanpa daftar ini, kasus klasik "mass assignment vulnerability" terjadi.
 *
 * DAFTAR ISI
 * - TEXT_COLUMNS, NUMERIC_COLUMNS, LIST_COLUMNS, BOOLEAN_COLUMNS: daftar kolom per tipe.
 * - OPTIONAL_SETTINGS_COLUMNS, EDITABLE_SETTINGS_COLUMNS: kolom opsional (belum tentu ada) dan gabungan semua.
 * - MAX_*: batas ukuran.
 * - asTextColumn, coerceSettingsNumber, coerceNoticePeriod, asList: pemaksa tipe.
 * - sanitizeSettingsPatch(body): fungsi utama.
 * - isMissingColumnError(err, column): mengenali galat kolom belum ada.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa perlu daftar kolom? Mencegah mass assignment: pengguna tidak boleh mengubah `user_id` atau kolom lain yang tidak dimaksudkan lewat badan permintaan.
 * 2. Kenapa nilai gaji 0 menjadi null tetapi masa pemberitahuan 0 tetap 0? Kolom kosong dikirim UI sebagai 0, dan gaji 0 tidak pernah dimaksud; sedangkan masa pemberitahuan 0 berarti bisa mulai langsung.
 * 3. Apa yang terjadi bila nilai tidak sesuai tipe kolom? Kunci dibuang dari patch (kolom itu tidak berubah), bukan ditebak.
 */
/**
 * Daftar kolom `user_automation_settings` yang boleh diubah pengguna lewat PUT /api/automation/settings.
 *
 * Rute itu menulis dengan kunci service-role (melewati RLS). Dulu isi badan permintaan disebar langsung ke
 * insert/update, jadi `user_id` di badan bisa menimpa milik pemanggil dan kolom tak dikenal ikut tertulis.
 * Sekarang hanya kolom di bawah yang lolos, nilainya dipaksa ke tipe kolom, dan id, user_id, created_at,
 * updated_at selalu dibuang (user_id diisi server dari token).
 */

// TEXT_COLUMNS: kolom teks biasa (nama, telepon, kota, alamat, negara, demografi, tautan, ringkasan LinkedIn, surat lamaran, dll.). `as const` membuat array read-only bertipe literal sehingga `for (const k of TEXT_COLUMNS)` mengenali nama-nama itu persis.
/** Kolom teks. Angka dan boolean dikonversi ke string, objek dibuang. */
const TEXT_COLUMNS = [
  'first_name', 'last_name', 'phone_number', 'current_city', 'street', 'state', 'zipcode', 'country',
  'ethnicity', 'gender', 'disability_status', 'veteran_status', 'years_of_experience', 'require_visa',
  'website', 'linkedin_url', 'us_citizenship', 'linkedin_headline', 'linkedin_summary', 'cover_letter',
  'recent_employer', 'confidence_level', 'search_location', 'ai_provider', 'ai_model',
] as const

// NUMERIC_COLUMNS: kolom angka (gaji yang diinginkan, CTC saat ini, masa pemberitahuan). Nilai kosong/NaN/0/negatif/terlalu besar menjadi null; pengecualian `notice_period` boleh 0.
/** Kolom numerik. Kosong, NaN, 0, negatif, dan nilai tak masuk akal menjadi null (kolom boleh null). Pengecualian: notice_period menyimpan 0 (coerceNoticePeriod). */
const NUMERIC_COLUMNS = ['desired_salary', 'current_ctc', 'notice_period'] as const

// LIST_COLUMNS: kolom bertipe jsonb yang berisi daftar string (kata kunci pencarian, filter, daftar hitam/putih).
/** Kolom jsonb berisi daftar string. */
const LIST_COLUMNS = [
  'search_keywords', 'experience_level_filter', 'job_type_filter', 'work_type_filter',
  'blacklist_companies', 'blacklist_words', 'whitelist_words',
] as const

// BOOLEAN_COLUMNS: kolom true/false. Hanya boolean asli yang diterima; "true" (teks) atau 1 membuat kunci dibuang.
/** Kolom boolean. Hanya `true` / `false` yang diterima; nilai lain membuat kunci dibuang (bukan ditebak). */
const BOOLEAN_COLUMNS = [
  'easy_apply_only', 'pause_before_submit', 'pause_at_failed_question', 'overwrite_previous_answers',
  'extension_auto_use',
] as const

// OPTIONAL_SETTINGS_COLUMNS: kolom yang baru ada setelah migrasi tertentu; bila database belum punya, rute menyimpan ulang tanpanya (lihat `isMissingColumnError`).
/** Kolom yang baru ada setelah migrasi DRAFT_2026-11-24b. Bila database belum punya, simpan diulang tanpanya. */
export const OPTIONAL_SETTINGS_COLUMNS = ['extension_auto_use'] as const

// EDITABLE_SETTINGS_COLUMNS: gabungan semua kolom yang boleh diubah (spread `...` keempat array). Bertipe `readonly string[]` agar bisa dibandingkan dengan nama kolom string biasa.
export const EDITABLE_SETTINGS_COLUMNS: readonly string[] = [
  ...TEXT_COLUMNS, ...NUMERIC_COLUMNS, ...LIST_COLUMNS, ...BOOLEAN_COLUMNS,
]

// Batas ukuran: teks 20.000 karakter, daftar maksimal 200 butir, tiap butir 300 karakter, angka maksimum 1e12 (satu triliun; notasi ilmiah).
const MAX_TEXT_LENGTH = 20_000
const MAX_LIST_ITEMS = 200
const MAX_LIST_ITEM_LENGTH = 300
const MAX_NUMBER = 1e12

// asTextColumn: memaksa satu nilai ke kolom teks. Hasil `{ keep, value }`: `null` dipertahankan sebagai null; string dipotong 20.000 karakter; angka terbatas atau boolean diubah ke string; selain itu (objek, array) `keep: false` = dibuang.
const asTextColumn = (v: unknown): { keep: boolean; value?: string | null } => {
  if (v === null) return { keep: true, value: null }
  if (typeof v === 'string') return { keep: true, value: v.slice(0, MAX_TEXT_LENGTH) }
  if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') return { keep: true, value: String(v) }
  return { keep: false }
}

// coerceSettingsNumber: memaksa nilai ke angka positif atau null.
//
// Parameter: `v` (apa saja). Nilai kembali: angka > 0 dan <= 1e12, atau null. Langkah: null/undefined = null; string dipangkas, kosong = null, lalu `Number(...)`; bukan angka terbatas (`Number.isFinite`) = null; <= 0 atau terlalu besar = null.
// Alasan: UI mengirim kolom kosong sebagai 0 (`Number('') === 0`), dan gaji 0 tidak pernah dimaksud pengguna. Teks angka ("5000000") ikut dihitung.
/**
 * Angka dari formulir. Kolom kosong dikirim UI sebagai 0 (Number('') === 0), dan 0 gaji atau 0 hari tidak
 * pernah jawaban yang dimaksud pengguna, jadi semuanya menjadi null. Teks angka ("5000000") ikut dihitung.
 */
export function coerceSettingsNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return null
    v = Number(trimmed)
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  if (v <= 0 || v > MAX_NUMBER) return null
  return v
}

// STATUS UAT-051: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * Masa pemberitahuan (hari). Beda dengan gaji: 0 disimpan sebagai 0 karena berarti bisa mulai langsung (petunjuk di
 * Profil: "Isi 0 bila bisa langsung"). Kosong, null, NaN, negatif, teks bukan angka, dan nilai tak masuk akal menjadi null.
 */
// coerceNoticePeriod: seperti `coerceSettingsNumber` tetapi 0 disimpan sebagai 0 (artinya bisa mulai langsung). Langkah: `0` persis atau teks yang berarti nol ("0", " 0 ") mengembalikan 0; selain itu diteruskan ke `coerceSettingsNumber`.
export function coerceNoticePeriod(v: unknown): number | null {
  if (v === 0) return 0
  if (typeof v === 'string' && v.trim() !== '' && Number(v.trim()) === 0) return 0
  return coerceSettingsNumber(v)
}

// asList: memaksa nilai ke daftar string. Sumber: array, atau string dipisah koma; selain itu null (dibuang). Tiap butir harus string, dipangkas dan dipotong 300 karakter, butir kosong dilewati, berhenti di 200 butir.
const asList = (v: unknown): string[] | null => {
  const source = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : null
  if (!source) return null
  const out: string[] = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const text = item.trim().slice(0, MAX_LIST_ITEM_LENGTH)
    if (text) out.push(text)
    if (out.length >= MAX_LIST_ITEMS) break
  }
  return out
}

// sanitizeSettingsPatch: membentuk patch AMAN dari badan permintaan mentah.
//
// Parameter: `body` (apa saja). Nilai kembali: objek `{ kolom: nilai }` yang hanya memuat kolom terdaftar dengan tipe benar. Fungsi murni.
// Langkah: (1) badan bukan objek biasa = patch kosong; (2) `has(k)` memeriksa kunci benar-benar ada di badan memakai `Object.prototype.hasOwnProperty.call` (aman dari kunci warisan prototype); (3) per kelompok kolom: teks lewat `asTextColumn`, angka lewat pemaksa (notice_period khusus), daftar lewat `asList`, boolean hanya bila `typeof === 'boolean'`.
// Kunci yang tidak ada di daftar tidak pernah disalin sehingga `user_id`, `id`, dan lainnya otomatis terbuang.
// Kalau diubah: menambah kolom baru ke tabel TIDAK otomatis bisa diubah pengguna; harus ditambahkan ke salah satu daftar di atas.
/**
 * Bentuk patch aman dari badan permintaan mentah. Kunci yang tidak ada di daftar, atau yang nilainya tidak
 * bisa dipaksa ke tipe kolom, tidak masuk patch (kolom itu tidak berubah).
 */
export function sanitizeSettingsPatch(body: unknown): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) return patch
  const src = body as Record<string, unknown>
  const has = (k: string) => Object.prototype.hasOwnProperty.call(src, k)

  for (const k of TEXT_COLUMNS) {
    if (!has(k)) continue
    const r = asTextColumn(src[k])
    if (r.keep) patch[k] = r.value
  }
  for (const k of NUMERIC_COLUMNS) {
    if (has(k)) patch[k] = k === 'notice_period' ? coerceNoticePeriod(src[k]) : coerceSettingsNumber(src[k])
  }
  for (const k of LIST_COLUMNS) {
    if (!has(k)) continue
    const list = asList(src[k])
    if (list) patch[k] = list
  }
  for (const k of BOOLEAN_COLUMNS) {
    if (has(k) && typeof src[k] === 'boolean') patch[k] = src[k]
  }
  return patch
}

// isMissingColumnError: true bila galat menandakan kolom belum ada di database (migrasi belum dijalankan): kode `42703` (Postgres undefined_column) atau `PGRST204` (PostgREST), atau (bila `column` diberikan) pesan galat menyebut nama kolom (`new RegExp(column, 'i')`).
// `Boolean(column) &&` memastikan regex hanya dibuat bila ada nama kolom.
/** Galat PostgREST/Postgres karena kolom belum ada di database (migrasi belum dijalankan). */
export function isMissingColumnError(err: { code?: string; message?: string } | null | undefined, column?: string): boolean {
  if (!err) return false
  if (err.code === '42703' || err.code === 'PGRST204') return true
  return Boolean(column) && new RegExp(String(column), 'i').test(String(err.message ?? ''))
}
