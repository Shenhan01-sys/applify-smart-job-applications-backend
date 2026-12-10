/*
 * =====================================================================================================
 * services/notification-dispatcher.service.ts  |  PENGATURAN NOTIFIKASI, OTP WHATSAPP, DAN PENGIRIM MULTI-KANAL
 * =====================================================================================================
 *
 * PERAN FILE
 *   Mengurus tiga hal untuk notifikasi per pengguna:
 *   (1) preferensi (WhatsApp/email aktif atau tidak, peristiwa mana yang diberi tahu) di tabel user_notification_settings;
 *   (2) verifikasi nomor WhatsApp lewat OTP (kode 6 digit, disimpan sebagai hash HMAC di tabel notification_verification_codes, dibatasi cooldown, batas harian, dan jumlah percobaan);
 *   (3) pengiriman notifikasi status lamaran ke pengguna: pesan dalam aplikasi (lonceng), WhatsApp (Kapso), dan email transaksional (Resend).
 *   Email hanya dikirim ke alamat akun Supabase Auth yang sudah terkonfirmasi.
 *
 * POSISI DI ALUR APPLIFY
 *   Route yang memakai file ini: api/routes/notifications.ts (prefix /api/notifications).
 *     - GET /preferences memakai getUserNotificationSettings; PUT /preferences memakai updateUserNotificationSettings.
 *     - POST /whatsapp/request-otp memakai requestWhatsappVerificationOtp; POST /whatsapp/verify-otp memakai verifyWhatsappVerificationOtp.
 *     - POST /whatsapp/webhook memakai recordWhatsappInbound; POST /whatsapp/test memakai getUserNotificationSettings.
 *     - POST /application-status dan rute internal /api/internal/notifications/application-status meneruskan notificationDispatcher ke services/application-status.service.ts (notifyApplicationStatus),
 *       yang memanggil dispatchUserNotification. services/extension-runner.ts melakukan hal yang sama saat ekstensi Chrome melaporkan hasil lamaran.
 *   File ini memanggil services/kapso-whatsapp.service.ts, services/notifications-switch.ts, dan services/in-app-notifications.service.ts.
 *   Skema tabel dan fungsi SQL: database/migrations/DRAFT_2026-11-23_user_notification_channels.sql (fungsi register_notification_otp_attempt diulang di DRAFT_2026-11-26_db_hardening_and_rls_sync.sql).
 *   Tes: tests/notification-hardening.test.ts, tests/kapso-webhook-otp.test.ts, tests/notification-resend-log.test.ts, tests/internal-status-notify.test.ts, tests/status-notify.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip gabungan Notification::send() multi-channel (mail, WhatsApp, database) dengan model UserNotificationSetting, ditambah alur verifikasi OTP seperti paket 2FA (hash kode dan percobaan terbatas).
 *
 * DAFTAR ISI
 *   NOTIFICATION_SETTINGS_TABLE, NOTIFICATION_OTP_TABLE, OTP_TTL_MS, OTP_COOLDOWN_MS, MAX_OTP_ATTEMPTS, OTP_DAILY_*, OTP_ATTEMPT_RPC   konstanta
 *   NotifyEventKey, DEFAULT_NOTIFY_EVENTS, NotificationPreferenceError, UserNotificationSettings   tipe
 *   isMissingTable(), tablesUnavailable(), otpPepper(), hashVerificationOtp()   pembantu
 *   sanitizeNotifyEvents(), toSettingsView(), getAccountEmail(), getUserNotificationSettings(), upsertNotificationRow(), updateUserNotificationSettings()   preferensi
 *   countOtpRequests(), requestWhatsappVerificationOtp(), registerOtpAttempt(), verifyWhatsappVerificationOtp()   alur OTP
 *   recordWhatsappInbound(), sendTransactionalEmailNotification(), NotificationDispatcherService, notificationDispatcher   pengiriman
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana kode OTP disimpan?
 *   J: Tidak sebagai teks. Yang disimpan hash HMAC-SHA256 dari "userId:nomor:kode" dengan rahasia tambahan (pepper) dari env NOTIFY_OTP_PEPPER. Tanpa pepper, operasi OTP gagal tertutup dengan status 503.
 *   T: Bagaimana menahan tebak-tebakan kode?
 *   J: Percobaan dihitung SEBELUM kode dibandingkan, lewat fungsi SQL atomik (RPC register_notification_otp_attempt), maksimal 5 percobaan per kode. Permintaan paralel tidak bisa melewati batas itu, dan kode hanya bisa dipakai sekali (kolom consumed_at).
 *   T: Mengapa email notifikasi tidak boleh ke alamat yang diketik pengguna?
 *   J: Supaya sistem tidak bisa disalahgunakan untuk mengirim email ke pihak lain. Penerima selalu email akun Auth yang sudah terkonfirmasi, dibaca server (getAccountEmail).
 *   T: Apa arti "gagal tertutup" di file ini?
 *   J: Bila ada yang tidak tersedia (tabel, fungsi RPC, pepper, email akun), operasi ditolak atau tidak mengirim apa pun, bukan jalan terus dengan nilai tebakan.
 */
// Modul crypto bawaan Node.js: createHmac (hash OTP), randomInt (bilangan acak aman secara kriptografi), timingSafeEqual (perbandingan waktu-tetap).
import crypto from 'crypto'
// GuardDb = tipe klien database minimal dari queue-guard.ts, sehingga tes bisa memberi database tiruan. `import type` = hanya tipe, hilang saat kompilasi.
import type { GuardDb } from './queue-guard.js'
// kapso-whatsapp.service.ts: KapsoWhatsAppService (tipe class pengirim), kapsoWhatsAppService (instance tunggal), normalizeWhatsAppPhone (nomor ke format E.164).
import { KapsoWhatsAppService, kapsoWhatsAppService, normalizeWhatsAppPhone } from './kapso-whatsapp.service.js'
// notifications-switch.ts: networkErrorCode (kode galat jaringan), notificationsEnabled (saklar NOTIFICATIONS_ENABLED), notifyTimeoutSignal (batas waktu fetch).
import { networkErrorCode, notificationsEnabled, notifyTimeoutSignal } from './notifications-switch.js'
// createInAppNotification = menulis satu notifikasi ke pusat notifikasi dalam aplikasi (in-app-notifications.service.ts).
import { createInAppNotification } from './in-app-notifications.service.js'

/**
 * Dispatcher notifikasi multi-kanal per-user (WhatsApp via Kapso, Email transaksional).
 *
 * Prasyarat skema:
 *   - Tabel `user_notification_settings` & `notification_verification_codes` serta fungsi
 *     `register_notification_otp_attempt` (lihat database/migrations/DRAFT_2026-11-23_user_notification_channels.sql).
 *   - Jika migrasi belum dijalankan (`42P01` / `PGRST205`), getter mengembalikan status default
 *     `migrationPending: true`, sedangkan mutasi mengembalikan 503 `notification_tables_unavailable`.
 *
 * Keamanan:
 *   - Email notifikasi HANYA ke email akun Supabase Auth milik pengguna (sudah terkonfirmasi), dibaca server
 *     lewat `auth.admin.getUserById`. Alamat email dari klien tidak pernah disimpan atau dipakai.
 *   - Tidak ada chat Telegram per pengguna: chat Telegram hanya milik operator (env `TELEGRAM_CHAT_ID`).
 *   - OTP WhatsApp: batas harian per pengguna dan per nomor, penghitung percobaan atomik lewat RPC (tanpa RPC
 *     verifikasi ditolak), dan kode hanya bisa dipakai sekali. Pepper hash dari `NOTIFY_OTP_PEPPER`, tanpa fallback.
 *   - Semua pengiriman hanya jalan bila `NOTIFICATIONS_ENABLED=true` (lihat notifications-switch.ts).
 */

// Nama dua tabel notifikasi. user_notification_settings = satu baris per pengguna (nomor, status verifikasi, saklar kanal, pilihan peristiwa).
// notification_verification_codes = satu baris per OTP yang pernah diminta (hash kode, jumlah percobaan, kedaluwarsa, waktu dipakai).
export const NOTIFICATION_SETTINGS_TABLE = 'user_notification_settings'
export const NOTIFICATION_OTP_TABLE = 'notification_verification_codes'  // Tabel OTP: satu baris per kode yang pernah diminta
// OTP_TTL_MS = 10 menit: masa berlaku kode. OTP_COOLDOWN_MS = 1 menit: jeda minimum antar-permintaan kode oleh satu pengguna.
// MAX_OTP_ATTEMPTS = 5: percobaan per kode. Kalau diubah: batas yang lebih besar memperlonggar perlindungan dari tebakan kode 6 digit (sejuta kemungkinan).
export const OTP_TTL_MS = 10 * 60 * 1000
export const OTP_COOLDOWN_MS = 60 * 1000  // Jeda minimum 1 menit antar permintaan OTP
export const MAX_OTP_ATTEMPTS = 5  // Maksimum 5 tebakan per kode
/** Permintaan OTP per pengguna dalam jendela 24 jam (jendela bergulir). */
export const OTP_DAILY_LIMIT_PER_USER = 5
/** Permintaan OTP ke satu nomor telepon dalam jendela 24 jam, dari semua pengguna. */
export const OTP_DAILY_LIMIT_PER_PHONE = 5
// Jendela bergulir 24 jam untuk batas harian OTP (5 per pengguna dan 5 per nomor, lihat dua konstanta batas di atas).
export const OTP_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000
/** Fungsi SQL atomik: `update ... set attempts = attempts + 1 where id = p_id and attempts < p_max returning attempts`. */
export const OTP_ATTEMPT_RPC = 'register_notification_otp_attempt'

// Lima peristiwa yang bisa diaktifkan atau dimatikan pengguna: siap diperiksa (ready), terkirim (submitted), menunggu kode (awaiting_code), tindak lanjut (follow_up), klaim terkunci (locked_claim).
export type NotifyEventKey = 'ready' | 'submitted' | 'awaiting_code' | 'follow_up' | 'locked_claim'

// Nilai bawaan: semua peristiwa aktif. Dipakai bila pengguna belum pernah mengubah atau datanya tidak lengkap.
export const DEFAULT_NOTIFY_EVENTS: Record<NotifyEventKey, boolean> = {
  ready: true,  // Peristiwa: siap diperiksa
  submitted: true,  // Peristiwa: lamaran terkirim
  awaiting_code: true,  // Peristiwa: menunggu kode verifikasi
  follow_up: true,  // Peristiwa: perlu tindak lanjut
  locked_claim: true,  // Peristiwa: klaim pengiriman terkunci
}

// Galat bisnis modul ini. `constructor(readonly statusCode: number, readonly code: string, message: string)` memakai parameter properties TypeScript:
// statusCode dan code otomatis menjadi properti kelas (mirip constructor property promotion PHP 8). Route menangkapnya dengan instanceof lalu menjawab dengan status itu.
export class NotificationPreferenceError extends Error {
  constructor(
    readonly statusCode: number,  // Kode status HTTP (mis. 400, 429, 503)
    readonly code: string,  // Kode galat singkat untuk klien (mis. otp_expired)
    message: string  // Pesan yang boleh ditampilkan ke pengguna
  ) {
    // Teruskan pesan ke class Error bawaan JavaScript.
    super(message)
  }
}

// Bentuk pengaturan yang dikirim ke frontend (camelCase, berbeda dari kolom database yang snake_case). migrationPending = true bila tabel belum dimigrasi.
export interface UserNotificationSettings {
  userId: string  // Id pengguna pemilik pengaturan
  whatsappPhone: string | null  // Nomor WhatsApp format E.164, atau null
  whatsappVerified: boolean  // true bila nomor sudah lolos verifikasi OTP
  whatsappEnabled: boolean  // Saklar kirim notifikasi lewat WhatsApp
  whatsappLastInboundAt: string | null  // Waktu pesan masuk terakhir dari pengguna (menentukan jendela 24 jam)
  /** Email akun (read-only, dari Supabase Auth). `null` bila tidak tersedia atau belum dikonfirmasi. */
  emailAddress: string | null
  emailEnabled: boolean  // Saklar kirim notifikasi lewat email
  notifyEvents: Record<NotifyEventKey, boolean>  // Saklar per peristiwa
  migrationPending?: boolean  // true bila tabel belum dimigrasi (mode degradasi)
}

// Mengenali galat "tabel tidak ada": kode Postgres '42P01' (undefined_table) atau PostgREST 'PGRST205' (tabel tidak ada di schema cache). `?.` = akses aman bila galatnya null.
const isMissingTable = (err: { code?: string } | null | undefined): boolean =>
  // Dua kode galat tabel hilang: 42P01 dari Postgres dan PGRST205 dari PostgREST.
  err?.code === '42P01' || err?.code === 'PGRST205'

// Pembuat galat 503 'notification_tables_unavailable' untuk dilempar saat migrasi tabel OTP belum dijalankan.
const tablesUnavailable = (): NotificationPreferenceError =>
  // Galat 503 berkode tetap supaya klien tahu migrasi belum dijalankan.
  new NotificationPreferenceError(503, 'notification_tables_unavailable', 'Tabel verifikasi OTP WhatsApp belum dimigrasi.')

// Alias tipe objek env (nama -> teks atau undefined); dipakai agar fungsi bisa menerima env tiruan di tes.
type Env = Record<string, string | undefined>

/** Pepper hash OTP. Wajib `NOTIFY_OTP_PEPPER`; tanpa itu verifikasi gagal tertutup (503). */
function otpPepper(env: Env = process.env): string {
  // Tidak ada nilai cadangan: bila kosong, lempar 503 'otp_not_configured'. Pepper cadangan yang tertanam di kode akan bisa ditebak siapa pun yang membaca repositori (gagal tertutup).
  const pepper = (env.NOTIFY_OTP_PEPPER ?? '').trim()
  // Pepper kosong: gagal tertutup (tidak ada pepper cadangan yang tertanam di kode).
  if (!pepper) {
    // Lempar 503 'otp_not_configured'.
    throw new NotificationPreferenceError(503, 'otp_not_configured', 'Verifikasi WhatsApp belum dikonfigurasi di server.')
  }
  // Kembalikan pepper dari env.
  return pepper
}

/**
 * Hash OTP untuk disimpan di database (kode asli tidak pernah disimpan).
 * Parameter: userId, targetE164 (nomor tujuan), code (kode 6 digit), env (untuk membaca pepper). Nilai kembali: teks heksa 64 karakter.
 * Cara kerja: HMAC-SHA256 dengan kunci pepper atas teks "userId:nomor:kode". Memasukkan userId dan nomor ke dalam teks mengikat kode ke pengguna dan nomor itu,
 * jadi hash dari pengguna lain tidak bisa dipakai ulang. Satu arah: hash tidak bisa dikembalikan menjadi kode.
 * Kalau diubah: hash di baris lama tidak lagi cocok, sehingga OTP yang sedang berlaku gagal diverifikasi.
 */
export function hashVerificationOtp(userId: string, targetE164: string, code: string, env?: Env): string {
  // Rantai HMAC: createHmac membuat penghitung, update memasukkan data, digest mengeluarkan hasil heksa.
  return crypto
    .createHmac('sha256', otpPepper(env))  // Kunci HMAC = pepper rahasia dari env
    .update(`${userId}:${targetE164}:${code.trim()}`)  // Data yang di-hash: id pengguna, nomor tujuan, dan kode
    .digest('hex')  // Hasil heksa inilah yang disimpan di database (kode asli tidak disimpan)
}

/**
 * Membuat objek peristiwa yang lengkap dan bersih dari masukan apa pun.
 * Nilai boolean dari masukan dipakai, selain itu diisi nilai bawaan (true). Mencegah kunci aneh atau nilai bukan boolean tersimpan di kolom notify_events.
 */
function sanitizeNotifyEvents(raw: unknown): Record<NotifyEventKey, boolean> {
  // Anggap raw sebagai objek bila bertipe object dan tidak null; selain itu objek kosong.
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  // Susun kelima peristiwa: nilai boolean dipakai apa adanya, selain itu pakai nilai bawaan (aktif).
  return {
    ready: typeof rec.ready === 'boolean' ? rec.ready : DEFAULT_NOTIFY_EVENTS.ready,  // Peristiwa ready
    submitted: typeof rec.submitted === 'boolean' ? rec.submitted : DEFAULT_NOTIFY_EVENTS.submitted,  // Peristiwa submitted
    awaiting_code: typeof rec.awaiting_code === 'boolean' ? rec.awaiting_code : DEFAULT_NOTIFY_EVENTS.awaiting_code,  // Peristiwa awaiting_code
    follow_up: typeof rec.follow_up === 'boolean' ? rec.follow_up : DEFAULT_NOTIFY_EVENTS.follow_up,  // Peristiwa follow_up
    locked_claim: typeof rec.locked_claim === 'boolean' ? rec.locked_claim : DEFAULT_NOTIFY_EVENTS.locked_claim,  // Peristiwa locked_claim
  }
}

/**
 * Mengubah baris database (snake_case, bisa null) menjadi objek tampilan camelCase yang aman.
 * Boolean(x) mengubah null/undefined menjadi false. Properti migrationPending hanya ditambahkan bila true, lewat spread bersyarat `...(kondisi ? { ... } : {})`.
 */
function toSettingsView(
  userId: string,  // Id pengguna
  row: Record<string, any> | null,  // Baris tabel (kolom snake_case) atau null bila belum ada
  accountEmail: string | null,  // Email akun dari Supabase Auth (bukan dari tabel)
  migrationPending = false  // true bila tabel belum dimigrasi
// Hasil: bentuk camelCase untuk frontend.
): UserNotificationSettings {
  // Ubah nama kolom snake_case menjadi camelCase.
  return {
    userId,  // Id pengguna
    whatsappPhone: typeof row?.whatsapp_phone === 'string' ? row.whatsapp_phone : null,  // Nomor hanya bila berupa teks
    whatsappVerified: Boolean(row?.whatsapp_verified),  // Boolean() mengubah nilai kosong atau null menjadi false
    whatsappEnabled: Boolean(row?.whatsapp_enabled),  // Saklar WhatsApp
    whatsappLastInboundAt: typeof row?.whatsapp_last_inbound_at === 'string' ? row.whatsapp_last_inbound_at : null,  // Waktu pesan masuk terakhir bila berupa teks
    emailAddress: accountEmail,  // Email akun dari parameter
    emailEnabled: Boolean(row?.email_enabled),  // Saklar email
    notifyEvents: sanitizeNotifyEvents(row?.notify_events),  // Dibersihkan sanitizeNotifyEvents agar selalu lengkap
    ...(migrationPending ? { migrationPending: true } : {}),  // Sisipkan migrationPending hanya bila true (spread kondisional)
  }
}

// Pemeriksaan bentuk email sederhana: bagian lokal dan domain tanpa spasi, @, <, >, kurung, koma, titik koma, atau tanda kutip (kelas karakter [^\s@<>(),;"']+), lalu satu titik, lalu TLD 2 sampai 63 huruf.
// Tujuannya menolak karakter yang bisa dipakai untuk header injection (menyisipkan baris header tambahan), bukan memvalidasi seluruh standar email.
const SIMPLE_EMAIL_RE = /^[^\s@<>(),;"']+@[^\s@<>(),;"']+\.[A-Za-z]{2,63}$/

/**
 * Email akun pengguna dari Supabase Auth (service role). Hanya email yang sudah terkonfirmasi yang dipakai.
 * Mengembalikan null bila klien DB tidak punya `auth.admin` atau pencarian gagal: gagal tertutup, tidak ada email.
 */
export async function getAccountEmail(db: GuardDb, userId: string): Promise<string | null> {
  // try: galat apa pun dari admin API dianggap "email tidak tersedia".
  try {
    // Langkah: klien harus punya auth.admin.getUserById (klien service role Supabase; database tiruan di tes tidak punya, hasilnya null). Pengguna harus ditemukan dan id-nya sama,
    // emailnya ada, sudah terkonfirmasi (email_confirmed_at atau confirmed_at terisi), dan lolos SIMPLE_EMAIL_RE. Galat atau kondisi mana pun yang gagal -> null (gagal tertutup, tidak ada email).
    const admin = (db as any)?.auth?.admin
    // Klien tanpa auth.admin (mis. database tiruan di tes): tidak ada email.
    if (!admin || typeof admin.getUserById !== 'function') return null
    // Minta data pengguna ke Supabase Auth (admin API, butuh service role).
    const res = await admin.getUserById(userId)
    // Ambil objek user dari jawaban.
    const user = res?.data?.user
    // Galat, user kosong, atau id tidak cocok: null.
    if (res?.error || !user || user.id !== userId) return null
    // Email dirapikan bila berupa teks.
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    // Terkonfirmasi bila email_confirmed_at atau confirmed_at terisi.
    const confirmed = Boolean(user.email_confirmed_at || user.confirmed_at)
    // Email kosong, belum terkonfirmasi, atau bentuk tidak valid: null.
    if (!email || !confirmed || !SIMPLE_EMAIL_RE.test(email)) return null
    // Email aman untuk dipakai.
    return email
  } catch {
    // Galat apa pun menjadi null supaya pemanggil tidak ikut gagal.
    return null
  }
}

/**
 * Membaca pengaturan notifikasi satu pengguna.
 * Padanan SQL: SELECT * FROM user_notification_settings WHERE user_id = :user LIMIT 1 (maybeSingle = nol atau satu baris, bukan galat bila kosong).
 * Parameter: db, userId, opts.withAccountEmail (baca email akun dari Supabase Auth; lebih mahal, hanya dipakai bila perlu ditampilkan).
 * Nilai kembali: UserNotificationSettings. Tabel belum dimigrasi -> tampilan bawaan dengan migrationPending: true. Galat lain -> lempar 500 'settings_lookup_failed'. Tidak ada baris -> tampilan kosong bawaan.
 */
export async function getUserNotificationSettings(
  db: GuardDb,  // Klien database
  userId: string,  // Id pengguna
  opts: { withAccountEmail?: boolean } = {}  // withAccountEmail: ikut baca email akun bila true
// Hasil: pengaturan siap kirim ke frontend.
): Promise<UserNotificationSettings> {
  // Padanan SQL: SELECT * FROM user_notification_settings WHERE user_id = :userId LIMIT 1. maybeSingle = satu baris atau null (tidak melempar bila kosong).
  const { data, error } = await db
    .from(NOTIFICATION_SETTINGS_TABLE)  // Tabel pengaturan notifikasi
    .select('*')  // Semua kolom
    .eq('user_id', userId)  // Filter milik pengguna ini
    .maybeSingle()  // Satu baris atau null

  // Galat database.
  if (error) {
    // Tabel belum dimigrasi: kembalikan nilai bawaan dengan penanda migrationPending.
    if (isMissingTable(error)) return toSettingsView(userId, null, null, true)
    // Galat lain: lempar 500.
    throw new NotificationPreferenceError(500, 'settings_lookup_failed', 'Gagal membaca pengaturan notifikasi')
  }
  // Email akun dibaca hanya bila diminta (satu panggilan ke Supabase Auth).
  const accountEmail = opts.withAccountEmail ? await getAccountEmail(db, userId) : null
  // Ubah baris database menjadi bentuk tampilan (data bisa null bila pengguna belum punya baris).
  return toSettingsView(userId, data ?? null, accountEmail, false)
}

/**
 * Menyimpan satu baris pengaturan (insert atau update).
 * Bila klien punya upsert (Supabase asli): upsert(payload, { onConflict: 'user_id' }) setara INSERT ... ON CONFLICT (user_id) DO UPDATE.
 * Bila tidak (database tiruan di tes): cek ada dulu (SELECT user_id ... maybeSingle), lalu UPDATE atau INSERT.
 */
async function upsertNotificationRow(db: GuardDb, payload: Record<string, unknown>) {
  // Ambil query builder tabel pengaturan.
  const tableApi = db.from(NOTIFICATION_SETTINGS_TABLE)
  // Klien nyata punya upsert; klien tiruan di tes mungkin tidak.
  if (typeof tableApi.upsert === 'function') {
    // Upsert = INSERT, atau UPDATE bila user_id sudah ada (ON CONFLICT (user_id) DO UPDATE).
    return tableApi.upsert(payload, { onConflict: 'user_id' })
  }
  // Cadangan tanpa upsert: cek dulu apakah barisnya sudah ada.
  const { data: existing } = await db.from(NOTIFICATION_SETTINGS_TABLE).select('user_id').eq('user_id', payload.user_id).maybeSingle()
  // Hasil cek menentukan cabang berikut.
  return existing
    ? db.from(NOTIFICATION_SETTINGS_TABLE).update(payload).eq('user_id', payload.user_id)  // Sudah ada: UPDATE ... WHERE user_id = :id
    : db.from(NOTIFICATION_SETTINGS_TABLE).insert(payload)  // Belum ada: INSERT
}

/**
 * Pembaruan preferensi. Alamat email dan chat Telegram dari klien sengaja tidak ada di sini: email selalu email akun
 * Auth, dan tidak ada chat Telegram per pengguna.
 */
export async function updateUserNotificationSettings(
  db: GuardDb,  // Klien database
  userId: string,  // Id pengguna
  // Perubahan yang diminta; semua field opsional.
  patch: {
    whatsappEnabled?: boolean  // Saklar WhatsApp baru
    emailEnabled?: boolean  // Saklar email baru
    notifyEvents?: Partial<Record<NotifyEventKey, boolean>>  // Saklar per peristiwa (boleh sebagian)
  },
  now: Date = new Date()  // Waktu sekarang (untuk tes)
// Hasil: pengaturan terbaru.
): Promise<UserNotificationSettings> {
  // Langkah updateUserNotificationSettings: (1) baca pengaturan sekarang; tabel belum ada -> 503; (2) WhatsApp hanya bisa diaktifkan bila nomor sudah terverifikasi (kalau tidak 400 'whatsapp_not_verified');
  // (3) email hanya bisa diaktifkan bila email akun terkonfirmasi tersedia (kalau tidak 400 'account_email_unavailable'); (4) gabungkan peristiwa (spread: nilai lama ditimpa patch) lalu bersihkan;
  // (5) upsert baris; (6) baca ulang hasil beserta email akun. Kalau diubah: menghapus pemeriksaan (2) membiarkan nomor yang belum terverifikasi menerima pesan.
  const current = await getUserNotificationSettings(db, userId)
  // Tabel belum dimigrasi: perubahan ditolak.
  if (current.migrationPending) {
    // Lempar 503.
    throw new NotificationPreferenceError(503, 'notification_tables_unavailable', 'Tabel notifikasi multi-kanal belum dimigrasi di database')
  }

  // Nilai akhir saklar WhatsApp: bila patch menyebut boolean, hasilnya hanya true bila nomor sudah terverifikasi dan tersimpan; bila patch tidak menyebutnya, nilai lama dipertahankan.
  const nextWaEnabled =
    // Bila patch menyebut boolean:
    typeof patch.whatsappEnabled === 'boolean'
      ? patch.whatsappEnabled && current.whatsappVerified && Boolean(current.whatsappPhone)  // aktif hanya bila nomor sudah terverifikasi dan terisi
      : current.whatsappEnabled  // bila tidak disebut: pertahankan nilai lama
  // Pengguna ingin mengaktifkan WhatsApp tetapi nomor belum terverifikasi: tolak.
  if (patch.whatsappEnabled === true && (!current.whatsappVerified || !current.whatsappPhone)) {
    // Lempar 400 'whatsapp_not_verified'.
    throw new NotificationPreferenceError(400, 'whatsapp_not_verified', 'Verifikasi nomor WhatsApp lewat OTP terlebih dahulu sebelum mengaktifkannya.')
  }

  // Mengaktifkan email butuh email akun terkonfirmasi; cek ke Supabase Auth.
  if (patch.emailEnabled === true && !(await getAccountEmail(db, userId))) {
    // Lempar 400 'account_email_unavailable'.
    throw new NotificationPreferenceError(
      400,  // Status HTTP
      'account_email_unavailable',  // Kode galat
      'Email akun belum terkonfirmasi atau tidak tersedia, sehingga notifikasi email belum bisa diaktifkan.'  // Pesan untuk pengguna
    )
  }
  // Saklar email akhir: pakai patch bila boolean, kalau tidak nilai lama.
  const nextEmailEnabled = typeof patch.emailEnabled === 'boolean' ? patch.emailEnabled : current.emailEnabled

  // Spread `{ ...lama, ...patch }`: kunci dari patch menimpa kunci lama, kunci yang tidak disebut patch tetap. `?? {}` menangani patch tanpa notifyEvents.
  const mergedEvents = sanitizeNotifyEvents({ ...current.notifyEvents, ...(patch.notifyEvents ?? {}) })

  // Simpan lewat upsert (satu baris per pengguna).
  const { error } = await upsertNotificationRow(db, {
    user_id: userId,  // Kunci baris
    whatsapp_phone: current.whatsappPhone,  // Nomor tidak diubah
    whatsapp_verified: current.whatsappVerified,  // Status verifikasi tidak diubah
    whatsapp_enabled: nextWaEnabled,  // Saklar WhatsApp baru
    whatsapp_last_inbound_at: current.whatsappLastInboundAt,  // Waktu pesan masuk tidak diubah
    email_enabled: nextEmailEnabled,  // Saklar email baru
    notify_events: mergedEvents,  // Peristiwa hasil gabungan
    updated_at: now.toISOString(),  // Waktu perubahan
  })
  // Gagal menyimpan.
  if (error) {
    // Tabel belum ada: 503.
    if (isMissingTable(error)) {
      // Lempar 503.
      throw new NotificationPreferenceError(503, 'notification_tables_unavailable', 'Tabel notifikasi multi-kanal belum dimigrasi di database')
    }
    // Galat lain: 500.
    throw new NotificationPreferenceError(500, 'settings_save_failed', 'Gagal menyimpan preferensi notifikasi')
  }

  // Baca ulang (termasuk email akun) sebagai hasil ke klien.
  return getUserNotificationSettings(db, userId, { withAccountEmail: true })
}

/** Jumlah baris OTP untuk satu pengguna atau satu nomor sejak `sinceIso`. Galat atau hitungan hilang: gagal tertutup. */
async function countOtpRequests(db: GuardDb, column: 'user_id' | 'target', value: string, sinceIso: string): Promise<number> {
  // Padanan SQL: SELECT count(*) FROM notification_verification_codes WHERE <user_id atau target> = :nilai AND created_at >= :sejak.
  // `{ count: 'exact', head: true }` = minta hitungan saja tanpa mengambil baris. Galat atau hitungan bukan angka -> lempar 500 'otp_lookup_failed' (gagal tertutup, tidak dianggap 0).
  const { count, error } = await db
    .from(NOTIFICATION_OTP_TABLE)  // Tabel kode OTP
    .select('id', { count: 'exact', head: true })  // Hanya hitung baris (head: true = tanpa isi baris)
    .eq(column, value)  // Filter kolom user_id atau target sama dengan nilai
    .gte('created_at', sinceIso)  // Hanya baris yang dibuat sejak sinceIso
  // Galat database.
  if (error) {
    // Tabel belum ada: 503.
    if (isMissingTable(error)) throw tablesUnavailable()
    // Galat lain: 500 (gagal tertutup).
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa riwayat OTP')
  }
  // Hitungan hilang (bukan angka): juga gagal tertutup.
  if (typeof count !== 'number') {
    // Lempar 500.
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa riwayat OTP')
  }
  // Kembalikan jumlah permintaan OTP dalam jendela.
  return count
}

/**
 * Meminta kode OTP verifikasi nomor WhatsApp.
 * Parameter: db, whatsapp (pengirim), userId, rawPhone (nomor ketikan pengguna), now (jam), env. Nilai kembali: { sent: true, phone, mode }.
 * Langkah kerja:
 *   1. Normalisasi nomor (wajib berpenanda negara); tidak valid -> 400. Saklar notifikasi mati -> 503. Kapso belum dikonfigurasi -> 503. Pepper kosong -> 503 (dicek sebelum menyimpan atau mengirim apa pun).
 *   2. Cooldown: ambil OTP terbaru pengguna ini; bila usianya kurang dari 60 detik -> 429 'otp_cooldown'.
 *   3. Batas harian: hitung permintaan 24 jam terakhir per pengguna dan per nomor (paralel lewat Promise.all); salah satunya sudah 5 atau lebih -> 429 'otp_daily_limit'.
 *   4. Bangkitkan kode 6 digit dengan crypto.randomInt, hitung hash, simpan baris baru (attempts 0, kedaluwarsa 10 menit).
 *   5. Kirim lewat whatsapp.sendOtp (teks bila dalam jendela 24 jam, template bila di luar). Gagal -> 502 'whatsapp_send_failed'; kode galat penyedia hanya masuk log server.
 * Efek samping: menulis tabel OTP dan memanggil API Kapso. Catatan perilaku: baris OTP sudah tersimpan sebelum pengiriman, jadi pengiriman yang gagal tetap menghitung ke cooldown dan batas harian.
 * Kalau diubah: mengganti randomInt dengan Math.random membuat kode bisa diprediksi; membuang batas per nomor memungkinkan banyak akun membanjiri satu korban.
 */
export async function requestWhatsappVerificationOtp(
  db: GuardDb,  // Klien database
  whatsapp: KapsoWhatsAppService,  // Pengirim WhatsApp (bisa tiruan di tes)
  userId: string,  // Id pengguna
  rawPhone: string,  // Nomor yang diketik pengguna
  now: Date = new Date(),  // Waktu sekarang
  env: Env = process.env  // Env (untuk saklar dan pepper)
// Hasil bila sukses: nomor dan mode kirim.
): Promise<{ sent: true; phone: string; mode?: string }> {
  // Nomor ketikan pengguna wajib berpenanda negara: digit polos seperti 81234567890 tidak ditebak (BS-05).
  const norm = normalizeWhatsAppPhone(rawPhone, { requireCountryPrefix: true })
  // Nomor tidak valid atau tanpa kode negara: tolak.
  if (!norm) {
    // Lempar 400 'invalid_whatsapp_phone'.
    throw new NotificationPreferenceError(400, 'invalid_whatsapp_phone', 'Nomor WhatsApp tidak valid. Gunakan format +628... atau 08...')
  }
  // Notifikasi dimatikan di server: tolak.
  if (!notificationsEnabled(env)) {
    // Lempar 503 'notifications_disabled'.
    throw new NotificationPreferenceError(503, 'notifications_disabled', 'Notifikasi sedang dinonaktifkan di server.')
  }
  // Kapso belum dikonfigurasi: tolak.
  if (!whatsapp.isConfigured()) {
    // Lempar 503 'kapso_not_configured'.
    throw new NotificationPreferenceError(503, 'kapso_not_configured', 'Integrasi WhatsApp Kapso belum dikonfigurasi di server.')
  }
  otpPepper(env) // gagal tertutup sebelum menyimpan atau mengirim apa pun

  // Padanan SQL: SELECT created_at FROM notification_verification_codes WHERE user_id = :user ORDER BY created_at DESC LIMIT 1 (OTP terbaru, untuk cek cooldown).
  const { data: recent, error: recentErr } = await db
    .from(NOTIFICATION_OTP_TABLE)  // Tabel kode OTP
    .select('created_at')  // Hanya kolom waktu dibuat
    .eq('user_id', userId)  // Milik pengguna ini
    .order('created_at', { ascending: false })  // Terbaru dulu
    .limit(1)  // Satu baris: permintaan OTP terakhir

  // Galat membaca riwayat OTP.
  if (recentErr) {
    // Tabel belum ada: 503.
    if (isMissingTable(recentErr)) throw tablesUnavailable()
    // Galat lain: 500.
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa riwayat OTP')
  }

  // Date.parse memberi milidetik atau NaN (bila belum ada OTP sebelumnya). Number.isFinite menolak NaN, jadi pengguna yang belum pernah minta kode tidak kena cooldown.
  const lastCreated = recent?.[0]?.created_at ? Date.parse(recent[0].created_at) : NaN
  // Cooldown: OTP terakhir kurang dari 1 menit lalu.
  if (Number.isFinite(lastCreated) && now.getTime() - lastCreated < OTP_COOLDOWN_MS) {
    // Lempar 429 'otp_cooldown'.
    throw new NotificationPreferenceError(429, 'otp_cooldown', 'Tunggu sebentar sebelum meminta kode OTP WhatsApp lagi.')
  }

  // Batas harian: per pengguna (menahan penyalahgunaan satu akun) dan per nomor (menahan banyak akun ke satu korban).
  const sinceIso = new Date(now.getTime() - OTP_DAILY_WINDOW_MS).toISOString()
  // Hitung permintaan per pengguna dan per nomor secara paralel (Promise.all menunggu keduanya).
  const [byUser, byPhone] = await Promise.all([
    countOtpRequests(db, 'user_id', userId, sinceIso),  // Jumlah per pengguna
    countOtpRequests(db, 'target', norm.e164, sinceIso),  // Jumlah per nomor
  ])
  // Salah satu batas harian tercapai: tolak.
  if (byUser >= OTP_DAILY_LIMIT_PER_USER || byPhone >= OTP_DAILY_LIMIT_PER_PHONE) {
    // Lempar 429 'otp_daily_limit'.
    throw new NotificationPreferenceError(429, 'otp_daily_limit', 'Batas permintaan kode OTP hari ini sudah tercapai. Coba lagi besok.')
  }

  // randomInt(100000, 1000000) = bilangan bulat acak aman secara kriptografi dari 100000 sampai 999999 (batas atas tidak termasuk), selalu 6 digit tanpa angka 0 di depan.
  const code = String(crypto.randomInt(100000, 1000000))
  // Hash kode dengan pepper (kode asli tidak disimpan).
  const codeHash = hashVerificationOtp(userId, norm.e164, code, env)
  // Waktu kedaluwarsa = sekarang + 10 menit.
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS).toISOString()

  // Padanan SQL: INSERT INTO notification_verification_codes (user_id, channel, target, code_hash, attempts, expires_at, created_at) VALUES (:user, 'whatsapp', :e164, :hash, 0, :exp, :now).
  // Yang disimpan hash-nya, bukan kodenya. Kolom consumed_at dibiarkan kosong (belum dipakai).
  const { error: insErr } = await db.from(NOTIFICATION_OTP_TABLE).insert({
    user_id: userId,  // Pemilik OTP
    channel: 'whatsapp',  // Kanal verifikasi
    target: norm.e164,  // Nomor tujuan
    code_hash: codeHash,  // Hash kode (bukan kode)
    attempts: 0,  // Percobaan salah baru 0
    expires_at: expiresAt,  // Waktu kedaluwarsa
    created_at: now.toISOString(),  // Waktu dibuat
  })
  // Gagal menyimpan OTP.
  if (insErr) {
    // Tabel belum ada: 503.
    if (isMissingTable(insErr)) throw tablesUnavailable()
    // Galat lain: 500. Kode belum terkirim karena belum tersimpan.
    throw new NotificationPreferenceError(500, 'otp_store_failed', 'Gagal membuat kode OTP')
  }

  // Waktu pesan masuk terakhir dibutuhkan sendOtp untuk memilih teks bebas (dalam jendela 24 jam) atau template (di luar jendela).
  const currentSettings = await getUserNotificationSettings(db, userId)
  // Kirim OTP lewat Kapso (sendOtp di kapso-whatsapp.service.ts).
  const sendRes = await whatsapp.sendOtp({
    to: norm.e164,  // Nomor tujuan
    code,  // Kode asli (hanya dikirim, tidak disimpan)
    lastInboundAt: currentSettings.whatsappLastInboundAt,  // Waktu pesan masuk terakhir (memilih teks bebas atau template)
    now,  // Waktu sekarang
  })
  // Pengiriman gagal. Baris OTP sudah tersimpan sebelum kirim, jadi percobaan gagal tetap dihitung di batas harian.
  if (!sendRes.ok) {
    // `sendRes.error` hanya kode generik dan masuk log server; klien menerima pesan tetap.
    console.warn(`[notifications] OTP WhatsApp gagal terkirim: ${sendRes.error ?? 'unknown'}`)
    // Lempar 502 'whatsapp_send_failed'.
    throw new NotificationPreferenceError(
      502,  // Status HTTP
      'whatsapp_send_failed',  // Kode galat
      'Gagal mengirim OTP ke WhatsApp. Pastikan nomor aktif dan sudah pernah chat ke nomor bot Applify, lalu coba lagi nanti.'  // Pesan untuk pengguna
    )
  }

  // Sukses: kembalikan nomor dan mode kirim (kode tidak ikut dikembalikan).
  return { sent: true, phone: norm.e164, mode: sendRes.mode }
}

/**
 * Naikkan penghitung percobaan secara atomik lewat RPC. Mengembalikan false bila batas percobaan sudah tercapai atau
 * kode sudah dipakai. Tanpa klien `rpc` atau fungsinya belum dimigrasi: lempar 503 (gagal tertutup, tidak ada fallback
 * baca-lalu-tulis yang bisa dibalap beberapa permintaan paralel).
 */
async function registerOtpAttempt(db: GuardDb, otpId: string): Promise<boolean> {
  // Alasan desain: membaca attempts, menambah di aplikasi, lalu menulis balik bisa dibalap permintaan paralel sehingga batas 5 percobaan bisa dilewati; satu pernyataan SQL atomik tidak bisa.
  // Karena itu tidak ada jalur cadangan: tanpa RPC, verifikasi ditolak.
  // RPC = panggilan fungsi database Postgres lewat Supabase. rpc('register_notification_otp_attempt', { p_id, p_max }) menjalankan fungsi SQL berisi
  // UPDATE notification_verification_codes SET attempts = attempts + 1 WHERE id = p_id AND consumed_at IS NULL AND attempts < p_max RETURNING attempts.
  // `(db as any)` melepas pengecekan tipe karena GuardDb tidak mendeklarasikan rpc; `rpc.call(db, ...)` menjaga konteks `this` tetap klien.
  const rpc = (db as any)?.rpc
  // Pembuat galat 503 (fungsi panah) supaya dipakai di beberapa tempat.
  const unavailable = () =>
    new NotificationPreferenceError(503, 'otp_attempts_unavailable', 'Verifikasi OTP belum tersedia di server. Coba lagi nanti.')  // Pesan tetap untuk klien
  // Klien tanpa rpc: gagal tertutup.
  if (typeof rpc !== 'function') throw unavailable()
  // Wadah hasil panggilan RPC.
  let res: any
  // try menangkap galat jaringan atau database.
  try {
    // Panggil fungsi SQL atomik dengan id OTP dan batas percobaan.
    res = await rpc.call(db, OTP_ATTEMPT_RPC, { p_id: otpId, p_max: MAX_OTP_ATTEMPTS })
  // catch: galat apa pun.
  } catch {
    // Gagal tertutup (503).
    throw unavailable()
  }
  // Jawaban berisi error: gagal tertutup.
  if (res?.error) throw unavailable()
  // Hasil fungsi SQL: baris berisi nomor percobaan baru bila UPDATE mengenai baris; kosong bila batas tercapai atau kode sudah dipakai. Jadi `typeof value === 'number'` = percobaan diizinkan.
  const value = Array.isArray(res?.data) ? res.data[0] : res?.data
  // Sukses hanya bila hasil berupa angka (nomor percobaan baru). Kosong berarti batas tercapai atau kode sudah dipakai: false.
  return typeof value === 'number'
}

/**
 * Memverifikasi kode OTP yang dimasukkan pengguna.
 * Parameter: db, userId, rawPhone, rawCode, now, env. Nilai kembali: pengaturan terbaru (UserNotificationSettings) dengan nomor sudah terverifikasi dan WhatsApp aktif.
 * Langkah kerja:
 *   1. Nomor harus valid (berpenanda negara); kode dibersihkan dari spasi dan tanda hubung dan harus 6 digit; pepper wajib ada.
 *   2. Ambil OTP terbaru pengguna untuk nomor itu. Tidak ada atau sudah dipakai -> 400 'otp_not_found'; sudah kedaluwarsa -> 400 'otp_expired'.
 *   3. registerOtpAttempt (atomik) SEBELUM membandingkan; batas tercapai atau kode sudah dipakai -> 429 'otp_too_many_attempts'.
 *   4. Bandingkan hash kode dengan hash tersimpan secara timing-safe; beda -> 400 'otp_mismatch'.
 *   5. Tandai terpakai: UPDATE ... SET consumed_at = now WHERE id AND consumed_at IS NULL, sehingga hanya satu permintaan yang menang. Tidak mengenai baris -> 400 'otp_not_found'.
 *   6. Simpan pengaturan: nomor tersimpan, terverifikasi, WhatsApp diaktifkan. Kembalikan pengaturan terbaru.
 * Kalau diubah: menukar urutan 3 dan 4 (menghitung percobaan sesudah membandingkan) memungkinkan tebakan paralel melewati batas 5 percobaan.
 */
export async function verifyWhatsappVerificationOtp(
  db: GuardDb,  // Klien database
  userId: string,  // Id pengguna
  rawPhone: string,  // Nomor yang diketik pengguna
  rawCode: string,  // Kode 6 digit dari pengguna
  now: Date = new Date(),  // Waktu sekarang
  env: Env = process.env  // Env (untuk pepper)
// Hasil: pengaturan terbaru dengan WhatsApp terverifikasi.
): Promise<UserNotificationSettings> {
  // Normalisasi nomor; kode negara wajib.
  const norm = normalizeWhatsAppPhone(rawPhone, { requireCountryPrefix: true })
  // Nomor tidak valid: tolak 400.
  if (!norm) throw new NotificationPreferenceError(400, 'invalid_whatsapp_phone', 'Nomor WhatsApp tidak valid')
  // Regex /[\s-]/g = spasi (termasuk tab dan baris baru) atau tanda hubung, dihapus supaya "123 456" atau "123-456" tetap diterima. Regex /^\d{6}$/ = tepat 6 digit angka.
  const code = String(rawCode ?? '').replace(/[\s-]/g, '')
  // Kode harus tepat 6 digit angka; kalau tidak, tolak sebelum menyentuh database.
  if (!/^\d{6}$/.test(code)) throw new NotificationPreferenceError(400, 'invalid_otp', 'Kode OTP harus 6 digit angka')
  otpPepper(env) // gagal tertutup bila pepper kosong

  // Padanan SQL: SELECT id, target, code_hash, attempts, expires_at, consumed_at FROM notification_verification_codes
  //   WHERE user_id = :user AND channel = 'whatsapp' AND target = :e164 ORDER BY created_at DESC LIMIT 1 (hanya OTP terbaru yang berlaku).
  const { data: rows, error } = await db
    .from(NOTIFICATION_OTP_TABLE)  // Tabel kode OTP
    .select('id, target, code_hash, attempts, expires_at, consumed_at')  // Kolom yang dibutuhkan
    .eq('user_id', userId)  // Milik pengguna ini
    .eq('channel', 'whatsapp')  // Kanal WhatsApp
    .eq('target', norm.e164)  // Untuk nomor ini
    .order('created_at', { ascending: false })  // Terbaru dulu
    .limit(1)  // Satu baris: OTP terakhir

  // Galat membaca OTP.
  if (error) {
    // Tabel belum ada: 503.
    if (isMissingTable(error)) throw tablesUnavailable()
    // Galat lain: 500.
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa OTP')
  }

  // Ambil OTP terakhir (undefined bila tidak ada).
  const row = rows?.[0]
  // Tidak ada OTP atau sudah dipakai: tolak.
  if (!row || row.consumed_at) {
    // Lempar 400 'otp_not_found'.
    throw new NotificationPreferenceError(400, 'otp_not_found', 'Belum ada kode OTP aktif untuk nomor ini. Minta kode baru.')
  }
  // Kedaluwarsa dihitung dari kolom expires_at. Nilai yang tidak terbaca (NaN) dianggap kedaluwarsa (gagal tertutup).
  const expMs = Date.parse(String(row.expires_at ?? ''))
  // Waktu tidak terbaca atau sudah lewat: kedaluwarsa.
  if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
    // Lempar 400 'otp_expired'.
    throw new NotificationPreferenceError(400, 'otp_expired', 'Kode OTP sudah kedaluwarsa. Minta kode baru.')
  }

  // Percobaan dihitung SEBELUM kode dibandingkan, dalam satu pernyataan SQL atomik. Banyak tebakan paralel tidak
  // bisa lolos dari batas karena hanya yang mendapat nomor percobaan <= MAX_OTP_ATTEMPTS yang dibandingkan.
  const allowed = await registerOtpAttempt(db, String(row.id))
  // Percobaan habis atau kode sudah dipakai: tolak.
  if (!allowed) {
    // Lempar 429 'otp_too_many_attempts'.
    throw new NotificationPreferenceError(429, 'otp_too_many_attempts', 'Batas percobaan OTP tercapai atau kode sudah dipakai. Minta kode baru.')
  }

  // Hash dari kode yang dimasukkan dibandingkan dengan hash di database. Dua Buffer dibandingkan dengan timingSafeEqual (waktu tetap) setelah panjangnya dipastikan sama, agar waktu respons tidak membocorkan kecocokan.
  const expectedHash = hashVerificationOtp(userId, norm.e164, code, env)
  // Hash tersimpan di database menjadi Buffer.
  const a = Buffer.from(String(row.code_hash ?? ''), 'utf8')
  // Hash hasil hitung dari kode yang diketik menjadi Buffer.
  const b = Buffer.from(expectedHash, 'utf8')
  // Panjang sama dulu, lalu timingSafeEqual (waktu tetap, mencegah tebakan lewat selisih waktu respons).
  const matched = a.length === b.length && crypto.timingSafeEqual(a, b)
  // Tidak cocok: tolak (percobaan sudah terhitung di atas).
  if (!matched) {
    // Lempar 400 'otp_mismatch'.
    throw new NotificationPreferenceError(400, 'otp_mismatch', 'Kode OTP salah')
  }

  // Tandai terpakai (bukan hapus) agar tetap dihitung di batas harian. Hanya satu permintaan yang bisa menandai.
  // Padanan SQL: UPDATE notification_verification_codes SET consumed_at = :now WHERE id = :id AND consumed_at IS NULL RETURNING id.
  // `.is('consumed_at', null)` = kondisi IS NULL; jika dua permintaan datang bersamaan, hanya satu yang mengenai baris (array kembalian tidak kosong).
  const { data: consumed, error: consumeErr } = await db
    .from(NOTIFICATION_OTP_TABLE)  // Tabel kode OTP
    .update({ consumed_at: now.toISOString() })  // Isi consumed_at = sekarang
    .eq('id', row.id)  // Untuk OTP ini
    .is('consumed_at', null)  // Hanya bila belum terpakai (IS NULL)
    .select('id')  // Minta baris yang berubah dikembalikan
  // Galat saat menandai terpakai.
  if (consumeErr) {
    // Lempar 500.
    throw new NotificationPreferenceError(500, 'otp_consume_failed', 'Gagal memverifikasi OTP')
  }
  // Tidak ada baris berubah: OTP sudah dipakai permintaan lain.
  if (!Array.isArray(consumed) || consumed.length === 0) {
    // Lempar 400 'otp_not_found'.
    throw new NotificationPreferenceError(400, 'otp_not_found', 'Belum ada kode OTP aktif untuk nomor ini. Minta kode baru.')
  }

  // Pengaturan lama dibaca agar nilai yang tidak diubah (waktu pesan masuk terakhir, saklar email, pilihan peristiwa) tidak hilang saat baris disimpan ulang.
  const current = await getUserNotificationSettings(db, userId)
  // Simpan nomor terverifikasi (upsert).
  const { error: upErr } = await upsertNotificationRow(db, {
    user_id: userId,  // Kunci baris
    whatsapp_phone: norm.e164,  // Nomor hasil normalisasi
    whatsapp_verified: true,  // Ditandai terverifikasi
    whatsapp_enabled: true,  // Langsung diaktifkan
    whatsapp_last_inbound_at: current.whatsappLastInboundAt,  // Waktu pesan masuk dipertahankan
    email_enabled: current.emailEnabled,  // Saklar email dipertahankan
    notify_events: current.notifyEvents,  // Peristiwa dipertahankan
    updated_at: now.toISOString(),  // Waktu perubahan
  })
  // Gagal menyimpan.
  if (upErr) {
    // Lempar 500.
    throw new NotificationPreferenceError(500, 'settings_save_failed', 'Gagal mengaktifkan nomor WhatsApp terverifikasi')
  }

  // Baca ulang hasil (termasuk email akun) untuk klien.
  return getUserNotificationSettings(db, userId, { withAccountEmail: true })
}

/** Perbarui timestamp pesan masuk terakhir dari webhook Kapso agar pengiriman teks 24 jam selalu akurat. */
export async function recordWhatsappInbound(
  db: GuardDb,  // Klien database
  rawFromPhone: string,  // Nomor pengirim dari webhook
  now: Date = new Date()  // Waktu sekarang
// Hasil: jumlah baris yang diperbarui.
): Promise<{ updated: number }> {
  // Dipanggil route webhook Kapso (POST /whatsapp/webhook) untuk tiap nomor pengirim yang lolos verifikasi. Padanan SQL:
  // UPDATE user_notification_settings SET whatsapp_last_inbound_at = :now, updated_at = :now WHERE whatsapp_phone = :e164 RETURNING user_id.
  // Mengembalikan jumlah baris yang cocok. Galat atau nomor tidak valid -> { updated: 0 } tanpa melempar, karena kegagalan mencatat tidak boleh membuat webhook gagal.
  const norm = normalizeWhatsAppPhone(rawFromPhone)
  // Nomor tidak valid: tidak ada yang diubah.
  if (!norm) return { updated: 0 }
  // Padanan SQL: UPDATE user_notification_settings SET whatsapp_last_inbound_at = :now, updated_at = :now WHERE whatsapp_phone = :e164 RETURNING user_id.
  const { data, error } = await db
    .from(NOTIFICATION_SETTINGS_TABLE)  // Tabel pengaturan
    .update({ whatsapp_last_inbound_at: now.toISOString(), updated_at: now.toISOString() })  // Isi waktu pesan masuk dan waktu ubah
    .eq('whatsapp_phone', norm.e164)  // Pada baris dengan nomor itu
    .select('user_id')  // Kembalikan user_id baris yang berubah

  // Galat database: 0 baris (tidak melempar).
  if (error) return { updated: 0 }
  // Jumlah baris yang berubah.
  return { updated: Array.isArray(data) ? data.length : 0 }
}

/**
 * Pengirim email transaksional terpisah (Resend API bila RESEND_API_KEY disetel) — sengaja TIDAK meminjam
 * token OAuth Gmail `email_apply` milik pelamar. Penerima ditentukan pemanggil (dispatcher memakai email akun Auth).
 */
export async function sendTransactionalEmailNotification(
  // Argumen: penerima, subjek, dan isi teks.
  args: { to: string; subject: string; text: string },
  fetchImpl: typeof fetch = fetch,  // Pengganti fetch (bisa tiruan di tes)
  env: Env = process.env  // Env (saklar, kunci, pengirim)
// Hasil: ok atau kode galat.
): Promise<{ ok: boolean; error?: string }> {
  // Saklar notifikasi mati: tidak kirim.
  if (!notificationsEnabled(env)) return { ok: false, error: 'notifications_disabled' }
  // Langkah: saklar notifikasi harus hidup; RESEND_API_KEY dan NOTIFY_FROM_EMAIL harus terisi; alamat tujuan harus lolos SIMPLE_EMAIL_RE. Lalu POST ke API Resend dengan header
  // Authorization: Bearer <kunci>, subjek dipotong 180 dan isi 4000 karakter, dengan batas waktu. Respons bukan 2xx -> hanya status HTTP yang dicatat.
  const apiKey = (env.RESEND_API_KEY ?? '').trim()
  // Alamat pengirim dari env NOTIFY_FROM_EMAIL.
  const from = (env.NOTIFY_FROM_EMAIL ?? '').trim()
  // Kunci atau pengirim belum diisi: tidak kirim.
  if (!apiKey || !from) return { ok: false, error: 'email_notifier_not_configured' }
  // Alamat tujuan tidak lolos pola email: tolak (cegah header injection).
  if (!SIMPLE_EMAIL_RE.test(args.to)) return { ok: false, error: 'invalid_email' }

  // try menangkap galat jaringan.
  try {
    // POST ke API Resend (layanan pengirim email pihak ketiga).
    const resp = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',  // Metode POST
      // Header permintaan.
      headers: {
        Authorization: `Bearer ${apiKey}`,  // Autentikasi memakai kunci API (tidak dicatat ke log)
        'Content-Type': 'application/json',  // Badan berupa JSON
      },
      // Badan permintaan sebagai teks JSON.
      body: JSON.stringify({
        from,  // Pengirim
        to: [args.to],  // Daftar penerima (satu alamat)
        subject: args.subject.slice(0, 180),  // Subjek dipotong 180 karakter
        text: args.text.slice(0, 4000),  // Isi teks dipotong 4000 karakter
      }),
      signal: notifyTimeoutSignal(),  // Batas waktu permintaan
    })
    // Status bukan 2xx: ditolak penyedia.
    if (!resp.ok) {
      // Hanya status HTTP yang dicatat: tidak ada kunci API, alamat penerima, isi pesan, atau badan jawaban Resend.
      console.warn(`[notify] email Resend ditolak: status=${resp.status}`)
      // Kembalikan 'resend_http_<status>'.
      return { ok: false, error: `resend_http_${resp.status}` }
    }
    // Sukses.
    return { ok: true }
  } catch (err: unknown) {
    // Catat hanya nama jenis galat (tanpa pesan lengkap).
    console.warn(`[notify] email Resend gagal dikirim: ${(err as { name?: string } | null)?.name ?? 'Error'}`)
    // Kembalikan kode galat singkat.
    return { ok: false, error: networkErrorCode('resend', err) }
  }
}

// Pengirim notifikasi status lamaran multi-kanal. Konstruktor memakai dependency injection (pengirim WhatsApp, fungsi email, env), dengan nilai bawaan produksi, supaya tes bisa memasang tiruan.
export class NotificationDispatcherService {
  constructor(
    private readonly whatsapp: KapsoWhatsAppService = kapsoWhatsAppService,  // Pengirim WhatsApp (bawaan: instance tunggal Kapso)
    private readonly sendEmail: typeof sendTransactionalEmailNotification = sendTransactionalEmailNotification,  // Fungsi kirim email (bawaan: Resend)
    private readonly env: Env = process.env  // Env
  ) {}

  /**
   * Mengirim satu notifikasi ke satu pengguna lewat semua kanal yang diaktifkannya.
   * Parameter: db, args { userId, event (jenis peristiwa), title, plainMessage, href (tautan di lonceng), skipInApp, now }.
   * Nilai kembali: { deliveredChannels } = daftar kanal luar yang benar-benar berhasil mengirim ('whatsapp', 'email'); kanal dalam aplikasi tidak ikut dihitung.
   * Langkah: (1) kecuali skipInApp, tulis notifikasi dalam aplikasi (tidak bergantung saklar kanal luar); (2) saklar NOTIFICATIONS_ENABLED mati -> selesai; (3) baca preferensi;
   * migrasi belum jalan atau peristiwa ini dimatikan pengguna -> selesai; (4) WhatsApp bila diaktifkan, terverifikasi, dan ada nomor -> sendMessage; (5) email bila diaktifkan dan
   * email akun terkonfirmasi tersedia -> sendEmail. Hasil sendMessage dan sendEmail berupa objek ok/error (tidak melempar), sehingga kegagalan satu kanal tidak membatalkan kanal lain.
   * Catatan: pembacaan preferensi (langkah 3) bisa melempar NotificationPreferenceError bila database galat selain tabel hilang; fungsi ini tidak menangkapnya, jadi pemanggil yang menangani.
   */
  async dispatchUserNotification(
    db: GuardDb,  // Klien database
    // Argumen pengiriman.
    args: {
      userId: string  // Id pengguna tujuan
      event: NotifyEventKey  // Jenis peristiwa (untuk filter preferensi)
      title: string  // Judul pesan
      plainMessage: string  // Isi pesan teks polos
      href?: string  // Tautan opsional ke halaman Applify
      skipInApp?: boolean  // true: lewati notifikasi dalam aplikasi
      now?: Date  // Waktu sekarang (untuk tes)
    }
  // Hasil: daftar kanal yang berhasil.
  ): Promise<{ deliveredChannels: string[] }> {
    // Notifikasi dalam aplikasi dibuat dulu, kecuali dilewati.
    if (!args.skipInApp) {
      // Tulis ke pusat notifikasi (in-app-notifications.service.ts).
      await createInAppNotification(db, {
        userId: args.userId,  // Pemilik
        event: args.event,  // Jenis peristiwa
        title: args.title,  // Judul
        body: args.plainMessage,  // Isi
        href: args.href,  // Tautan
        now: args.now,  // Waktu
      })
    }
    // Saklar global mati: berhenti, tidak ada kanal eksternal.
    if (!notificationsEnabled(this.env)) return { deliveredChannels: [] }

    // Baca preferensi pengguna.
    const settings = await getUserNotificationSettings(db, args.userId)
    // Tabel belum ada atau pengguna mematikan peristiwa ini: berhenti.
    if (settings.migrationPending || settings.notifyEvents[args.event] === false) {
      // Tidak ada kanal yang dipakai.
      return { deliveredChannels: [] }
    }

    // Daftar kanal yang berhasil.
    const delivered: string[] = []
    // WhatsApp hanya bila diaktifkan, terverifikasi, dan nomor ada.
    if (settings.whatsappEnabled && settings.whatsappVerified && settings.whatsappPhone) {
      // Kirim lewat Kapso (sendMessage di kapso-whatsapp.service.ts).
      const wa = await this.whatsapp.sendMessage({
        to: settings.whatsappPhone,  // Nomor tujuan
        body: args.plainMessage,  // Isi pesan
        lastInboundAt: settings.whatsappLastInboundAt,  // Waktu pesan masuk (penentu teks bebas atau template)
        now: args.now,  // Waktu sekarang
      })
      // Berhasil: catat kanal whatsapp.
      if (wa.ok) delivered.push('whatsapp')
    }

    // Email hanya bila pengguna mengaktifkannya.
    if (settings.emailEnabled) {
      // Penerima selalu email akun Auth yang terkonfirmasi, dibaca server; tidak ada alamat dari tabel atau klien.
      const to = await getAccountEmail(db, args.userId)
      // Kirim hanya bila email akun terkonfirmasi tersedia.
      if (to) {
        // Kirim email: subjek memakai judul, isi memakai pesan teks polos.
        const em = await this.sendEmail({ to, subject: args.title, text: args.plainMessage }, undefined, this.env)
        // Berhasil: catat kanal email.
        if (em.ok) delivered.push('email')
      }
    }

    // Kembalikan kanal yang berhasil.
    return { deliveredChannels: delivered }
  }
}

// Instance tunggal dengan dependensi bawaan, dipakai api/routes/notifications.ts dan services/extension-runner.ts.
export const notificationDispatcher = new NotificationDispatcherService()
