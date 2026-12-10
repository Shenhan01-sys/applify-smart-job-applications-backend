/**
 * services/extension-wait-reason.ts: menyimpulkan MENGAPA tugas `extension_apply` di antrean sedang menunggu, dan membersihkan teks galat saat tugas dilepas.
 *
 * PERAN FILE
 * Tabel `automation_queue` tidak punya kolom khusus untuk alasan menunggu. Maka alasan dikodekan sebagai awalan di kolom `error_message` ("permission_required:<host>") ketika ekstensi melepas tugas.
 * File ini membaca kode itu kembali (`parsePermissionRequired`), membersihkannya sebelum disimpan (`sanitizeReleaseError`, agar kode tidak bisa dipalsukan), dan menurunkan alasan akhir untuk UI
 * (`describeExtensionWait`): "izin situs belum diberikan" (`permission_required`) atau "tidak ada ekstensi aktif yang mengambil tugas" (`no_extension_seen`).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-queue.ts (`sanitizeReleaseError` saat melepas tugas, `describeExtensionWait` saat membaca antrean) yang dipanggil api/routes/extension.ts.
 * - Dipakai juga oleh services/extension-sweep.ts (pembersih antrean macet), yang sendiri dipanggil dari services/extension-queue.ts dan services/stale-queue-jobs.ts.
 * - Frontend memuat parser yang sama di `src/lib/extensionWaitReason.ts` karena membaca baris antrean langsung dari Supabase. Jaga keduanya tetap sama.
 * - Tidak mengimpor modul proyek lain.
 *
 * ANALOGI LARAVEL
 * Mirip helper yang menerjemahkan kolom status/kode di tabel `jobs` Laravel menjadi pesan yang dipahami UI (accessor `getWaitReasonAttribute`), plus sanitasi sebelum menyimpan (mutator).
 *
 * DAFTAR ISI
 * - PERMISSION_REQUIRED_CODE, LEGACY_PERMISSION_TEXT, NO_EXTENSION_SEEN_AFTER_MS: konstanta.
 * - ExtensionWaitReason, ExtensionWait, WaitRow: tipe.
 * - HOST_RE, PREFIX, cleanHost: validasi nama host.
 * - cleanReleaseText, parsePermissionRequired, sanitizeReleaseError: pembersihan dan pembacaan kode.
 * - describeExtensionWait: alasan akhir untuk satu baris antrean.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa alasan dikodekan di `error_message`, bukan kolom baru? Komentar kode: tidak ada kolom alasan dan tidak ada migrasi untuk itu; awalan yang stabil dipakai sebagai gantinya.
 * 2. Bagaimana mencegah kode alasan dipalsukan? `sanitizeReleaseError` hanya mempertahankan awalan bila hostnya sah menurut `HOST_RE`; selain itu diganti pesan lama.
 * 3. Apa arti `no_extension_seen`? Tugas masih pending dan jatuh temponya terlewat 1 menit; ekstensi polling tiap menit sehingga tidak ada ekstensi aktif yang menyentuhnya.
 */
/**
 * Alasan tugas `extension_apply` menunggu, dalam kode mesin.
 *
 * `automation_queue` tidak punya kolom alasan (dan tidak ada migrasi untuk itu), jadi alasannya dikodekan sebagai
 * awalan stabil di `error_message` saat ekstensi melepas tugas:
 *
 *   permission_required:<host> — Izin situs ATS belum diberikan di ekstensi.
 *
 * Web app membaca baris antrean langsung dari Supabase (RLS pemilik), jadi `src/lib/extensionWaitReason.ts` di
 * frontend memuat parser yang sama. Jaga keduanya tetap sama. Baris lama (sebelum awalan ini ada) tetap terbaca:
 * pesan lama persis dianggap `permission_required` tanpa host.
 */

// Awalan kode alasan "izin situs belum diberikan". Format lengkap di `error_message`: `permission_required:<host>`.
export const PERMISSION_REQUIRED_CODE = 'permission_required'
// Pesan lama (sebelum ada awalan kode). Baris lama yang berisi teks persis ini tetap dianggap `permission_required` tanpa host.
export const LEGACY_PERMISSION_TEXT = 'Izin situs ATS belum diberikan di ekstensi.'

// Catatan untuk konstanta `NO_EXTENSION_SEEN_AFTER_MS` di bawah penanda ini: nilainya 60 * 1000 ms = 1 menit; tugas pending yang jatuh temponya terlewat sejauh itu dianggap tidak disentuh ekstensi mana pun. Diekspor dan dipakai `describeExtensionWait`.
// STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-wait-reason.test.ts) | E2E BELUM
/**
 * Tugas pending yang jatuh temponya terlewat sejauh ini belum pernah disentuh ekstensi mana pun (ekstensi poll tiap menit).
 * Dulu 5 menit di backend dan 1 menit di frontend; disamakan ke 1 menit (UAT-048, REQ-056) sesuai
 * `applify-smart-job-applications/src/lib/extensionWaitReason.ts`. Jaga keduanya tetap sama.
 */
export const NO_EXTENSION_SEEN_AFTER_MS = 60 * 1000

// Dua alasan yang dikenal UI: 'permission_required' | 'no_extension_seen'.
export type ExtensionWaitReason = 'permission_required' | 'no_extension_seen'

// ExtensionWait: hasil akhir untuk UI: `extension_wait_reason` (salah satu alasan atau null) dan `extension_wait_host` (host yang butuh izin; hanya bila alasannya `permission_required` membawa host).
export interface ExtensionWait {
  extension_wait_reason: ExtensionWaitReason | null  // alasan menunggu atau null
  /** Host yang butuh izin; hanya terisi untuk `permission_required` yang membawa host. */
  extension_wait_host: string | null
}

// Regex nama host sah: `^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?` satu label: diawali dan diakhiri huruf kecil/angka, tanda hubung hanya di tengah; `(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+` satu atau lebih label berikutnya diawali titik (jadi minimal dua label, mis. `jobs.lever.co`); `$` akhir. Tanpa port, tanpa jalur.
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
// Awalan lengkap `permission_required:` (template literal menyisipkan konstanta).
const PREFIX = `${PERMISSION_REQUIRED_CODE}:`

// cleanHost: membersihkan satu nama host: bukan string = null; `trim` + huruf kecil; panjang <= 253 dan lolos `HOST_RE` = host, selain itu null.
/** Host valid (huruf kecil, label dipisah titik, tanpa port atau jalur) atau null. */
function cleanHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null  // bukan string: null
  const host = raw.trim().toLowerCase()  // buang spasi tepi, huruf kecil
  return host.length <= 253 && HOST_RE.test(host) ? host : null  // panjang paling banyak 253 dan lolos pola host: host; selain itu null
}

// cleanReleaseText: membersihkan teks galat: bukan string = null; ganti rangkaian CR/LF/tab dengan satu spasi (`/[\r\n\t]+/g`), `trim`, potong 240 karakter; hasil kosong = null (operator `text || null`).
/** Bersihkan teks error pelepasan: satu baris, paling banyak 240 karakter. */
export function cleanReleaseText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null  // bukan string: null
  const text = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240)  // satu baris, paling banyak 240 karakter
  return text || null  // kosong: null
}

// parsePermissionRequired: membaca kode `permission_required` dari `error_message`.
//
// Parameter: `errorMessage` (apa saja). Nilai kembali: `{ host }` bila kode itu ada (`host` null untuk baris lama atau host tidak sah), atau `null` bila bukan alasan itu.
// Langkah: bersihkan teks; teks sama persis dengan pesan lama atau dengan kode polos = `{ host: null }`; bila tidak berawalan `permission_required:` = null; selain itu ambil token pertama sesudah awalan (`split(/\s/, 1)[0]`: pecah di spasi, ambil satu bagian) lalu `cleanHost`.
/**
 * Baca kode `permission_required` dari `error_message`. Null bila bukan alasan itu. `host` null bila baris lama
 * (pesan lama tanpa awalan) atau hostnya tidak sah.
 */
export function parsePermissionRequired(errorMessage: unknown): { host: string | null } | null {
  const text = cleanReleaseText(errorMessage)  // teks bersih
  if (!text) return null  // kosong: bukan izin
  if (text === LEGACY_PERMISSION_TEXT) return { host: null }  // pesan lama: izin tanpa host
  if (text === PERMISSION_REQUIRED_CODE) return { host: null }  // hanya kode: izin tanpa host
  if (!text.startsWith(PREFIX)) return null  // tidak berawalan kode: bukan izin
  const token = text.slice(PREFIX.length).split(/\s/, 1)[0]  // ambil token host (kata pertama setelah awalan)
  return { host: cleanHost(token) }  // izin dengan host (null bila host tidak sah)
}

// sanitizeReleaseError: menentukan teks galat yang BOLEH disimpan saat ekstensi melepas tugas.
//
// Parameter: `raw`. Nilai kembali: teks bersih atau null.
// Langkah: bersihkan; bila berupa kode `permission_required` (polos atau berawalan): host harus sah (diparse ulang) dan dinormalkan huruf kecil, bila tidak sah seluruhnya diganti pesan lama (`LEGACY_PERMISSION_TEXT`) supaya kode tidak bisa dipalsukan dengan isi bebas;
// sisa teks sesudah host dipertahankan (`replace(/^\S+/, '')` membuang token host lama). Teks lain dikembalikan apa adanya (sudah dibersihkan).
// Kalau diubah: bila validasi host dilepas, ekstensi (atau penyerang dengan token ekstensi) bisa menulis host sembarang yang lalu ditampilkan di UI.
/**
 * Teks `error` yang boleh disimpan saat melepas tugas. Awalan `permission_required:` dengan host sah dipertahankan
 * (host dinormalkan huruf kecil); awalan dengan host rusak diganti pesan lama supaya kode tidak bisa dipalsukan
 * dengan isi bebas.
 */
export function sanitizeReleaseError(raw: unknown): string | null {
  const text = cleanReleaseText(raw)  // teks bersih
  if (!text) return null  // kosong: null
  if (text === PERMISSION_REQUIRED_CODE || text.startsWith(PREFIX)) {  // kode izin: bentuk dinormalkan
    const parsed = parsePermissionRequired(text)  // urai kode
    if (!parsed?.host) return LEGACY_PERMISSION_TEXT  // tanpa host sah: pakai teks lama yang tetap dikenali
    const rest = text.slice(PREFIX.length).replace(/^\S+/, '')  // sisa teks setelah host
    return cleanReleaseText(`${PREFIX}${parsed.host}${rest}`)  // rakit ulang dengan host bersih
  }
  return text  // teks biasa: simpan apa adanya
}

// WaitRow: bagian baris `automation_queue` yang dibaca (`job_type`, `status`, `error_message`, `scheduled_at`); semua opsional dan bisa null.
export interface WaitRow {
  job_type?: string | null  // jenis tugas
  status?: string | null  // status tugas
  error_message?: string | null  // pesan galat tugas
  scheduled_at?: string | null  // waktu dijadwalkan
}

// describeExtensionWait: menurunkan alasan menunggu untuk satu baris antrean.
//
// Parameter: `row` (boleh null), `now` (bawaan `Date.now()`; disuntikkan untuk tes). Nilai kembali: `ExtensionWait`.
// Langkah: (1) hanya baris `job_type = 'extension_apply'` dan `status = 'pending'` yang dianalisis, selain itu kedua nilai null; (2) bila `scheduled_at` terurai menjadi tanggal dan sudah lewat >= 1 menit: `no_extension_seen` (MENANG atas alasan lain karena pesan izin lama sudah tidak benar bila ekstensi berhenti);
// (3) bila `error_message` memuat `permission_required`: alasan itu beserta host; (4) selain itu null.
// `Date.parse` bila tidak valid menghasilkan `NaN`; `Number.isFinite` menolaknya. Efek samping: tidak ada.
/**
 * Alasan satu baris antrean ekstensi menunggu.
 *  - `no_extension_seen`: pending dan jatuh temponya terlewat >= 1 menit (NO_EXTENSION_SEEN_AFTER_MS). Tidak ada ekstensi aktif yang mengambilnya
 *    (belum terpasang, belum terhubung, token habis, peramban tertutup, atau saklar "Isi otomatis di latar" mati).
 *    Ini menang atas alasan lama: pesan "butuh izin" dari sebelum ekstensi berhenti tidak lagi benar.
 *  - `permission_required`: pending dan pelepasan terakhir membawa kode itu (ekstensi aktif tetapi izin situs belum ada).
 */
export function describeExtensionWait(row: WaitRow | null | undefined, now: number = Date.now()): ExtensionWait {
  const none: ExtensionWait = { extension_wait_reason: null, extension_wait_host: null }  // hasil kosong: tidak ada alasan menunggu
  if (!row || row.job_type !== 'extension_apply' || row.status !== 'pending') return none  // bukan tugas ekstensi yang pending: tidak ada alasan
  const scheduled = typeof row.scheduled_at === 'string' ? Date.parse(row.scheduled_at) : NaN  // waktu terjadwal (NaN bila tidak ada)
  if (Number.isFinite(scheduled) && now - scheduled >= NO_EXTENSION_SEEN_AFTER_MS) {  // sudah terlewat lebih dari batas
    return { extension_wait_reason: 'no_extension_seen', extension_wait_host: null }  // alasan: tidak ada ekstensi yang mengambil tugas
  }
  const permission = parsePermissionRequired(row.error_message)  // izin dari pesan galat
  if (permission) return { extension_wait_reason: 'permission_required', extension_wait_host: permission.host }  // butuh izin situs, dengan host bila ada
  return none  // tidak ada alasan menunggu
}
