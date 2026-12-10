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
export const NOTIFICATION_OTP_TABLE = 'notification_verification_codes'
// OTP_TTL_MS = 10 menit: masa berlaku kode. OTP_COOLDOWN_MS = 1 menit: jeda minimum antar-permintaan kode oleh satu pengguna.
// MAX_OTP_ATTEMPTS = 5: percobaan per kode. Kalau diubah: batas yang lebih besar memperlonggar perlindungan dari tebakan kode 6 digit (sejuta kemungkinan).
export const OTP_TTL_MS = 10 * 60 * 1000
export const OTP_COOLDOWN_MS = 60 * 1000
export const MAX_OTP_ATTEMPTS = 5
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
  ready: true,
  submitted: true,
  awaiting_code: true,
  follow_up: true,
  locked_claim: true,
}

// Galat bisnis modul ini. `constructor(readonly statusCode: number, readonly code: string, message: string)` memakai parameter properties TypeScript:
// statusCode dan code otomatis menjadi properti kelas (mirip constructor property promotion PHP 8). Route menangkapnya dengan instanceof lalu menjawab dengan status itu.
export class NotificationPreferenceError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

// Bentuk pengaturan yang dikirim ke frontend (camelCase, berbeda dari kolom database yang snake_case). migrationPending = true bila tabel belum dimigrasi.
export interface UserNotificationSettings {
  userId: string
  whatsappPhone: string | null
  whatsappVerified: boolean
  whatsappEnabled: boolean
  whatsappLastInboundAt: string | null
  /** Email akun (read-only, dari Supabase Auth). `null` bila tidak tersedia atau belum dikonfirmasi. */
  emailAddress: string | null
  emailEnabled: boolean
  notifyEvents: Record<NotifyEventKey, boolean>
  migrationPending?: boolean
}

// Mengenali galat "tabel tidak ada": kode Postgres '42P01' (undefined_table) atau PostgREST 'PGRST205' (tabel tidak ada di schema cache). `?.` = akses aman bila galatnya null.
const isMissingTable = (err: { code?: string } | null | undefined): boolean =>
  err?.code === '42P01' || err?.code === 'PGRST205'

// Pembuat galat 503 'notification_tables_unavailable' untuk dilempar saat migrasi tabel OTP belum dijalankan.
const tablesUnavailable = (): NotificationPreferenceError =>
  new NotificationPreferenceError(503, 'notification_tables_unavailable', 'Tabel verifikasi OTP WhatsApp belum dimigrasi.')

// Alias tipe objek env (nama -> teks atau undefined); dipakai agar fungsi bisa menerima env tiruan di tes.
type Env = Record<string, string | undefined>

/** Pepper hash OTP. Wajib `NOTIFY_OTP_PEPPER`; tanpa itu verifikasi gagal tertutup (503). */
function otpPepper(env: Env = process.env): string {
  // Tidak ada nilai cadangan: bila kosong, lempar 503 'otp_not_configured'. Pepper cadangan yang tertanam di kode akan bisa ditebak siapa pun yang membaca repositori (gagal tertutup).
  const pepper = (env.NOTIFY_OTP_PEPPER ?? '').trim()
  if (!pepper) {
    throw new NotificationPreferenceError(503, 'otp_not_configured', 'Verifikasi WhatsApp belum dikonfigurasi di server.')
  }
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
  return crypto
    .createHmac('sha256', otpPepper(env))
    .update(`${userId}:${targetE164}:${code.trim()}`)
    .digest('hex')
}

/**
 * Membuat objek peristiwa yang lengkap dan bersih dari masukan apa pun.
 * Nilai boolean dari masukan dipakai, selain itu diisi nilai bawaan (true). Mencegah kunci aneh atau nilai bukan boolean tersimpan di kolom notify_events.
 */
function sanitizeNotifyEvents(raw: unknown): Record<NotifyEventKey, boolean> {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    ready: typeof rec.ready === 'boolean' ? rec.ready : DEFAULT_NOTIFY_EVENTS.ready,
    submitted: typeof rec.submitted === 'boolean' ? rec.submitted : DEFAULT_NOTIFY_EVENTS.submitted,
    awaiting_code: typeof rec.awaiting_code === 'boolean' ? rec.awaiting_code : DEFAULT_NOTIFY_EVENTS.awaiting_code,
    follow_up: typeof rec.follow_up === 'boolean' ? rec.follow_up : DEFAULT_NOTIFY_EVENTS.follow_up,
    locked_claim: typeof rec.locked_claim === 'boolean' ? rec.locked_claim : DEFAULT_NOTIFY_EVENTS.locked_claim,
  }
}

/**
 * Mengubah baris database (snake_case, bisa null) menjadi objek tampilan camelCase yang aman.
 * Boolean(x) mengubah null/undefined menjadi false. Properti migrationPending hanya ditambahkan bila true, lewat spread bersyarat `...(kondisi ? { ... } : {})`.
 */
function toSettingsView(
  userId: string,
  row: Record<string, any> | null,
  accountEmail: string | null,
  migrationPending = false
): UserNotificationSettings {
  return {
    userId,
    whatsappPhone: typeof row?.whatsapp_phone === 'string' ? row.whatsapp_phone : null,
    whatsappVerified: Boolean(row?.whatsapp_verified),
    whatsappEnabled: Boolean(row?.whatsapp_enabled),
    whatsappLastInboundAt: typeof row?.whatsapp_last_inbound_at === 'string' ? row.whatsapp_last_inbound_at : null,
    emailAddress: accountEmail,
    emailEnabled: Boolean(row?.email_enabled),
    notifyEvents: sanitizeNotifyEvents(row?.notify_events),
    ...(migrationPending ? { migrationPending: true } : {}),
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
  try {
    // Langkah: klien harus punya auth.admin.getUserById (klien service role Supabase; database tiruan di tes tidak punya, hasilnya null). Pengguna harus ditemukan dan id-nya sama,
    // emailnya ada, sudah terkonfirmasi (email_confirmed_at atau confirmed_at terisi), dan lolos SIMPLE_EMAIL_RE. Galat atau kondisi mana pun yang gagal -> null (gagal tertutup, tidak ada email).
    const admin = (db as any)?.auth?.admin
    if (!admin || typeof admin.getUserById !== 'function') return null
    const res = await admin.getUserById(userId)
    const user = res?.data?.user
    if (res?.error || !user || user.id !== userId) return null
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    const confirmed = Boolean(user.email_confirmed_at || user.confirmed_at)
    if (!email || !confirmed || !SIMPLE_EMAIL_RE.test(email)) return null
    return email
  } catch {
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
  db: GuardDb,
  userId: string,
  opts: { withAccountEmail?: boolean } = {}
): Promise<UserNotificationSettings> {
  const { data, error } = await db
    .from(NOTIFICATION_SETTINGS_TABLE)
    .select('*')
    .eq('user_id', userId)
    .maybeSingle()

  if (error) {
    if (isMissingTable(error)) return toSettingsView(userId, null, null, true)
    throw new NotificationPreferenceError(500, 'settings_lookup_failed', 'Gagal membaca pengaturan notifikasi')
  }
  const accountEmail = opts.withAccountEmail ? await getAccountEmail(db, userId) : null
  return toSettingsView(userId, data ?? null, accountEmail, false)
}

/**
 * Menyimpan satu baris pengaturan (insert atau update).
 * Bila klien punya upsert (Supabase asli): upsert(payload, { onConflict: 'user_id' }) setara INSERT ... ON CONFLICT (user_id) DO UPDATE.
 * Bila tidak (database tiruan di tes): cek ada dulu (SELECT user_id ... maybeSingle), lalu UPDATE atau INSERT.
 */
async function upsertNotificationRow(db: GuardDb, payload: Record<string, unknown>) {
  const tableApi = db.from(NOTIFICATION_SETTINGS_TABLE)
  if (typeof tableApi.upsert === 'function') {
    return tableApi.upsert(payload, { onConflict: 'user_id' })
  }
  const { data: existing } = await db.from(NOTIFICATION_SETTINGS_TABLE).select('user_id').eq('user_id', payload.user_id).maybeSingle()
  return existing
    ? db.from(NOTIFICATION_SETTINGS_TABLE).update(payload).eq('user_id', payload.user_id)
    : db.from(NOTIFICATION_SETTINGS_TABLE).insert(payload)
}

/**
 * Pembaruan preferensi. Alamat email dan chat Telegram dari klien sengaja tidak ada di sini: email selalu email akun
 * Auth, dan tidak ada chat Telegram per pengguna.
 */
export async function updateUserNotificationSettings(
  db: GuardDb,
  userId: string,
  patch: {
    whatsappEnabled?: boolean
    emailEnabled?: boolean
    notifyEvents?: Partial<Record<NotifyEventKey, boolean>>
  },
  now: Date = new Date()
): Promise<UserNotificationSettings> {
  // Langkah updateUserNotificationSettings: (1) baca pengaturan sekarang; tabel belum ada -> 503; (2) WhatsApp hanya bisa diaktifkan bila nomor sudah terverifikasi (kalau tidak 400 'whatsapp_not_verified');
  // (3) email hanya bisa diaktifkan bila email akun terkonfirmasi tersedia (kalau tidak 400 'account_email_unavailable'); (4) gabungkan peristiwa (spread: nilai lama ditimpa patch) lalu bersihkan;
  // (5) upsert baris; (6) baca ulang hasil beserta email akun. Kalau diubah: menghapus pemeriksaan (2) membiarkan nomor yang belum terverifikasi menerima pesan.
  const current = await getUserNotificationSettings(db, userId)
  if (current.migrationPending) {
    throw new NotificationPreferenceError(503, 'notification_tables_unavailable', 'Tabel notifikasi multi-kanal belum dimigrasi di database')
  }

  // Nilai akhir saklar WhatsApp: bila patch menyebut boolean, hasilnya hanya true bila nomor sudah terverifikasi dan tersimpan; bila patch tidak menyebutnya, nilai lama dipertahankan.
  const nextWaEnabled =
    typeof patch.whatsappEnabled === 'boolean'
      ? patch.whatsappEnabled && current.whatsappVerified && Boolean(current.whatsappPhone)
      : current.whatsappEnabled
  if (patch.whatsappEnabled === true && (!current.whatsappVerified || !current.whatsappPhone)) {
    throw new NotificationPreferenceError(400, 'whatsapp_not_verified', 'Verifikasi nomor WhatsApp lewat OTP terlebih dahulu sebelum mengaktifkannya.')
  }

  if (patch.emailEnabled === true && !(await getAccountEmail(db, userId))) {
    throw new NotificationPreferenceError(
      400,
      'account_email_unavailable',
      'Email akun belum terkonfirmasi atau tidak tersedia, sehingga notifikasi email belum bisa diaktifkan.'
    )
  }
  const nextEmailEnabled = typeof patch.emailEnabled === 'boolean' ? patch.emailEnabled : current.emailEnabled

  // Spread `{ ...lama, ...patch }`: kunci dari patch menimpa kunci lama, kunci yang tidak disebut patch tetap. `?? {}` menangani patch tanpa notifyEvents.
  const mergedEvents = sanitizeNotifyEvents({ ...current.notifyEvents, ...(patch.notifyEvents ?? {}) })

  const { error } = await upsertNotificationRow(db, {
    user_id: userId,
    whatsapp_phone: current.whatsappPhone,
    whatsapp_verified: current.whatsappVerified,
    whatsapp_enabled: nextWaEnabled,
    whatsapp_last_inbound_at: current.whatsappLastInboundAt,
    email_enabled: nextEmailEnabled,
    notify_events: mergedEvents,
    updated_at: now.toISOString(),
  })
  if (error) {
    if (isMissingTable(error)) {
      throw new NotificationPreferenceError(503, 'notification_tables_unavailable', 'Tabel notifikasi multi-kanal belum dimigrasi di database')
    }
    throw new NotificationPreferenceError(500, 'settings_save_failed', 'Gagal menyimpan preferensi notifikasi')
  }

  return getUserNotificationSettings(db, userId, { withAccountEmail: true })
}

/** Jumlah baris OTP untuk satu pengguna atau satu nomor sejak `sinceIso`. Galat atau hitungan hilang: gagal tertutup. */
async function countOtpRequests(db: GuardDb, column: 'user_id' | 'target', value: string, sinceIso: string): Promise<number> {
  // Padanan SQL: SELECT count(*) FROM notification_verification_codes WHERE <user_id atau target> = :nilai AND created_at >= :sejak.
  // `{ count: 'exact', head: true }` = minta hitungan saja tanpa mengambil baris. Galat atau hitungan bukan angka -> lempar 500 'otp_lookup_failed' (gagal tertutup, tidak dianggap 0).
  const { count, error } = await db
    .from(NOTIFICATION_OTP_TABLE)
    .select('id', { count: 'exact', head: true })
    .eq(column, value)
    .gte('created_at', sinceIso)
  if (error) {
    if (isMissingTable(error)) throw tablesUnavailable()
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa riwayat OTP')
  }
  if (typeof count !== 'number') {
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa riwayat OTP')
  }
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
  db: GuardDb,
  whatsapp: KapsoWhatsAppService,
  userId: string,
  rawPhone: string,
  now: Date = new Date(),
  env: Env = process.env
): Promise<{ sent: true; phone: string; mode?: string }> {
  // Nomor ketikan pengguna wajib berpenanda negara: digit polos seperti 81234567890 tidak ditebak (BS-05).
  const norm = normalizeWhatsAppPhone(rawPhone, { requireCountryPrefix: true })
  if (!norm) {
    throw new NotificationPreferenceError(400, 'invalid_whatsapp_phone', 'Nomor WhatsApp tidak valid. Gunakan format +628... atau 08...')
  }
  if (!notificationsEnabled(env)) {
    throw new NotificationPreferenceError(503, 'notifications_disabled', 'Notifikasi sedang dinonaktifkan di server.')
  }
  if (!whatsapp.isConfigured()) {
    throw new NotificationPreferenceError(503, 'kapso_not_configured', 'Integrasi WhatsApp Kapso belum dikonfigurasi di server.')
  }
  otpPepper(env) // gagal tertutup sebelum menyimpan atau mengirim apa pun

  // Padanan SQL: SELECT created_at FROM notification_verification_codes WHERE user_id = :user ORDER BY created_at DESC LIMIT 1 (OTP terbaru, untuk cek cooldown).
  const { data: recent, error: recentErr } = await db
    .from(NOTIFICATION_OTP_TABLE)
    .select('created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)

  if (recentErr) {
    if (isMissingTable(recentErr)) throw tablesUnavailable()
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa riwayat OTP')
  }

  // Date.parse memberi milidetik atau NaN (bila belum ada OTP sebelumnya). Number.isFinite menolak NaN, jadi pengguna yang belum pernah minta kode tidak kena cooldown.
  const lastCreated = recent?.[0]?.created_at ? Date.parse(recent[0].created_at) : NaN
  if (Number.isFinite(lastCreated) && now.getTime() - lastCreated < OTP_COOLDOWN_MS) {
    throw new NotificationPreferenceError(429, 'otp_cooldown', 'Tunggu sebentar sebelum meminta kode OTP WhatsApp lagi.')
  }

  // Batas harian: per pengguna (menahan penyalahgunaan satu akun) dan per nomor (menahan banyak akun ke satu korban).
  const sinceIso = new Date(now.getTime() - OTP_DAILY_WINDOW_MS).toISOString()
  const [byUser, byPhone] = await Promise.all([
    countOtpRequests(db, 'user_id', userId, sinceIso),
    countOtpRequests(db, 'target', norm.e164, sinceIso),
  ])
  if (byUser >= OTP_DAILY_LIMIT_PER_USER || byPhone >= OTP_DAILY_LIMIT_PER_PHONE) {
    throw new NotificationPreferenceError(429, 'otp_daily_limit', 'Batas permintaan kode OTP hari ini sudah tercapai. Coba lagi besok.')
  }

  // randomInt(100000, 1000000) = bilangan bulat acak aman secara kriptografi dari 100000 sampai 999999 (batas atas tidak termasuk), selalu 6 digit tanpa angka 0 di depan.
  const code = String(crypto.randomInt(100000, 1000000))
  const codeHash = hashVerificationOtp(userId, norm.e164, code, env)
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS).toISOString()

  // Padanan SQL: INSERT INTO notification_verification_codes (user_id, channel, target, code_hash, attempts, expires_at, created_at) VALUES (:user, 'whatsapp', :e164, :hash, 0, :exp, :now).
  // Yang disimpan hash-nya, bukan kodenya. Kolom consumed_at dibiarkan kosong (belum dipakai).
  const { error: insErr } = await db.from(NOTIFICATION_OTP_TABLE).insert({
    user_id: userId,
    channel: 'whatsapp',
    target: norm.e164,
    code_hash: codeHash,
    attempts: 0,
    expires_at: expiresAt,
    created_at: now.toISOString(),
  })
  if (insErr) {
    if (isMissingTable(insErr)) throw tablesUnavailable()
    throw new NotificationPreferenceError(500, 'otp_store_failed', 'Gagal membuat kode OTP')
  }

  // Waktu pesan masuk terakhir dibutuhkan sendOtp untuk memilih teks bebas (dalam jendela 24 jam) atau template (di luar jendela).
  const currentSettings = await getUserNotificationSettings(db, userId)
  const sendRes = await whatsapp.sendOtp({
    to: norm.e164,
    code,
    lastInboundAt: currentSettings.whatsappLastInboundAt,
    now,
  })
  if (!sendRes.ok) {
    // `sendRes.error` hanya kode generik dan masuk log server; klien menerima pesan tetap.
    console.warn(`[notifications] OTP WhatsApp gagal terkirim: ${sendRes.error ?? 'unknown'}`)
    throw new NotificationPreferenceError(
      502,
      'whatsapp_send_failed',
      'Gagal mengirim OTP ke WhatsApp. Pastikan nomor aktif dan sudah pernah chat ke nomor bot Applify, lalu coba lagi nanti.'
    )
  }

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
  const unavailable = () =>
    new NotificationPreferenceError(503, 'otp_attempts_unavailable', 'Verifikasi OTP belum tersedia di server. Coba lagi nanti.')
  if (typeof rpc !== 'function') throw unavailable()
  let res: any
  try {
    res = await rpc.call(db, OTP_ATTEMPT_RPC, { p_id: otpId, p_max: MAX_OTP_ATTEMPTS })
  } catch {
    throw unavailable()
  }
  if (res?.error) throw unavailable()
  // Hasil fungsi SQL: baris berisi nomor percobaan baru bila UPDATE mengenai baris; kosong bila batas tercapai atau kode sudah dipakai. Jadi `typeof value === 'number'` = percobaan diizinkan.
  const value = Array.isArray(res?.data) ? res.data[0] : res?.data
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
  db: GuardDb,
  userId: string,
  rawPhone: string,
  rawCode: string,
  now: Date = new Date(),
  env: Env = process.env
): Promise<UserNotificationSettings> {
  const norm = normalizeWhatsAppPhone(rawPhone, { requireCountryPrefix: true })
  if (!norm) throw new NotificationPreferenceError(400, 'invalid_whatsapp_phone', 'Nomor WhatsApp tidak valid')
  // Regex /[\s-]/g = spasi (termasuk tab dan baris baru) atau tanda hubung, dihapus supaya "123 456" atau "123-456" tetap diterima. Regex /^\d{6}$/ = tepat 6 digit angka.
  const code = String(rawCode ?? '').replace(/[\s-]/g, '')
  if (!/^\d{6}$/.test(code)) throw new NotificationPreferenceError(400, 'invalid_otp', 'Kode OTP harus 6 digit angka')
  otpPepper(env) // gagal tertutup bila pepper kosong

  // Padanan SQL: SELECT id, target, code_hash, attempts, expires_at, consumed_at FROM notification_verification_codes
  //   WHERE user_id = :user AND channel = 'whatsapp' AND target = :e164 ORDER BY created_at DESC LIMIT 1 (hanya OTP terbaru yang berlaku).
  const { data: rows, error } = await db
    .from(NOTIFICATION_OTP_TABLE)
    .select('id, target, code_hash, attempts, expires_at, consumed_at')
    .eq('user_id', userId)
    .eq('channel', 'whatsapp')
    .eq('target', norm.e164)
    .order('created_at', { ascending: false })
    .limit(1)

  if (error) {
    if (isMissingTable(error)) throw tablesUnavailable()
    throw new NotificationPreferenceError(500, 'otp_lookup_failed', 'Gagal memeriksa OTP')
  }

  const row = rows?.[0]
  if (!row || row.consumed_at) {
    throw new NotificationPreferenceError(400, 'otp_not_found', 'Belum ada kode OTP aktif untuk nomor ini. Minta kode baru.')
  }
  // Kedaluwarsa dihitung dari kolom expires_at. Nilai yang tidak terbaca (NaN) dianggap kedaluwarsa (gagal tertutup).
  const expMs = Date.parse(String(row.expires_at ?? ''))
  if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
    throw new NotificationPreferenceError(400, 'otp_expired', 'Kode OTP sudah kedaluwarsa. Minta kode baru.')
  }

  // Percobaan dihitung SEBELUM kode dibandingkan, dalam satu pernyataan SQL atomik. Banyak tebakan paralel tidak
  // bisa lolos dari batas karena hanya yang mendapat nomor percobaan <= MAX_OTP_ATTEMPTS yang dibandingkan.
  const allowed = await registerOtpAttempt(db, String(row.id))
  if (!allowed) {
    throw new NotificationPreferenceError(429, 'otp_too_many_attempts', 'Batas percobaan OTP tercapai atau kode sudah dipakai. Minta kode baru.')
  }

  // Hash dari kode yang dimasukkan dibandingkan dengan hash di database. Dua Buffer dibandingkan dengan timingSafeEqual (waktu tetap) setelah panjangnya dipastikan sama, agar waktu respons tidak membocorkan kecocokan.
  const expectedHash = hashVerificationOtp(userId, norm.e164, code, env)
  const a = Buffer.from(String(row.code_hash ?? ''), 'utf8')
  const b = Buffer.from(expectedHash, 'utf8')
  const matched = a.length === b.length && crypto.timingSafeEqual(a, b)
  if (!matched) {
    throw new NotificationPreferenceError(400, 'otp_mismatch', 'Kode OTP salah')
  }

  // Tandai terpakai (bukan hapus) agar tetap dihitung di batas harian. Hanya satu permintaan yang bisa menandai.
  // Padanan SQL: UPDATE notification_verification_codes SET consumed_at = :now WHERE id = :id AND consumed_at IS NULL RETURNING id.
  // `.is('consumed_at', null)` = kondisi IS NULL; jika dua permintaan datang bersamaan, hanya satu yang mengenai baris (array kembalian tidak kosong).
  const { data: consumed, error: consumeErr } = await db
    .from(NOTIFICATION_OTP_TABLE)
    .update({ consumed_at: now.toISOString() })
    .eq('id', row.id)
    .is('consumed_at', null)
    .select('id')
  if (consumeErr) {
    throw new NotificationPreferenceError(500, 'otp_consume_failed', 'Gagal memverifikasi OTP')
  }
  if (!Array.isArray(consumed) || consumed.length === 0) {
    throw new NotificationPreferenceError(400, 'otp_not_found', 'Belum ada kode OTP aktif untuk nomor ini. Minta kode baru.')
  }

  // Pengaturan lama dibaca agar nilai yang tidak diubah (waktu pesan masuk terakhir, saklar email, pilihan peristiwa) tidak hilang saat baris disimpan ulang.
  const current = await getUserNotificationSettings(db, userId)
  const { error: upErr } = await upsertNotificationRow(db, {
    user_id: userId,
    whatsapp_phone: norm.e164,
    whatsapp_verified: true,
    whatsapp_enabled: true,
    whatsapp_last_inbound_at: current.whatsappLastInboundAt,
    email_enabled: current.emailEnabled,
    notify_events: current.notifyEvents,
    updated_at: now.toISOString(),
  })
  if (upErr) {
    throw new NotificationPreferenceError(500, 'settings_save_failed', 'Gagal mengaktifkan nomor WhatsApp terverifikasi')
  }

  return getUserNotificationSettings(db, userId, { withAccountEmail: true })
}

/** Perbarui timestamp pesan masuk terakhir dari webhook Kapso agar pengiriman teks 24 jam selalu akurat. */
export async function recordWhatsappInbound(
  db: GuardDb,
  rawFromPhone: string,
  now: Date = new Date()
): Promise<{ updated: number }> {
  // Dipanggil route webhook Kapso (POST /whatsapp/webhook) untuk tiap nomor pengirim yang lolos verifikasi. Padanan SQL:
  // UPDATE user_notification_settings SET whatsapp_last_inbound_at = :now, updated_at = :now WHERE whatsapp_phone = :e164 RETURNING user_id.
  // Mengembalikan jumlah baris yang cocok. Galat atau nomor tidak valid -> { updated: 0 } tanpa melempar, karena kegagalan mencatat tidak boleh membuat webhook gagal.
  const norm = normalizeWhatsAppPhone(rawFromPhone)
  if (!norm) return { updated: 0 }
  const { data, error } = await db
    .from(NOTIFICATION_SETTINGS_TABLE)
    .update({ whatsapp_last_inbound_at: now.toISOString(), updated_at: now.toISOString() })
    .eq('whatsapp_phone', norm.e164)
    .select('user_id')

  if (error) return { updated: 0 }
  return { updated: Array.isArray(data) ? data.length : 0 }
}

/**
 * Pengirim email transaksional terpisah (Resend API bila RESEND_API_KEY disetel) — sengaja TIDAK meminjam
 * token OAuth Gmail `email_apply` milik pelamar. Penerima ditentukan pemanggil (dispatcher memakai email akun Auth).
 */
export async function sendTransactionalEmailNotification(
  args: { to: string; subject: string; text: string },
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env
): Promise<{ ok: boolean; error?: string }> {
  if (!notificationsEnabled(env)) return { ok: false, error: 'notifications_disabled' }
  // Langkah: saklar notifikasi harus hidup; RESEND_API_KEY dan NOTIFY_FROM_EMAIL harus terisi; alamat tujuan harus lolos SIMPLE_EMAIL_RE. Lalu POST ke API Resend dengan header
  // Authorization: Bearer <kunci>, subjek dipotong 180 dan isi 4000 karakter, dengan batas waktu. Respons bukan 2xx -> hanya status HTTP yang dicatat.
  const apiKey = (env.RESEND_API_KEY ?? '').trim()
  const from = (env.NOTIFY_FROM_EMAIL ?? '').trim()
  if (!apiKey || !from) return { ok: false, error: 'email_notifier_not_configured' }
  if (!SIMPLE_EMAIL_RE.test(args.to)) return { ok: false, error: 'invalid_email' }

  try {
    const resp = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [args.to],
        subject: args.subject.slice(0, 180),
        text: args.text.slice(0, 4000),
      }),
      signal: notifyTimeoutSignal(),
    })
    if (!resp.ok) {
      // Hanya status HTTP yang dicatat: tidak ada kunci API, alamat penerima, isi pesan, atau badan jawaban Resend.
      console.warn(`[notify] email Resend ditolak: status=${resp.status}`)
      return { ok: false, error: `resend_http_${resp.status}` }
    }
    return { ok: true }
  } catch (err: unknown) {
    console.warn(`[notify] email Resend gagal dikirim: ${(err as { name?: string } | null)?.name ?? 'Error'}`)
    return { ok: false, error: networkErrorCode('resend', err) }
  }
}

// Pengirim notifikasi status lamaran multi-kanal. Konstruktor memakai dependency injection (pengirim WhatsApp, fungsi email, env), dengan nilai bawaan produksi, supaya tes bisa memasang tiruan.
export class NotificationDispatcherService {
  constructor(
    private readonly whatsapp: KapsoWhatsAppService = kapsoWhatsAppService,
    private readonly sendEmail: typeof sendTransactionalEmailNotification = sendTransactionalEmailNotification,
    private readonly env: Env = process.env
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
    db: GuardDb,
    args: {
      userId: string
      event: NotifyEventKey
      title: string
      plainMessage: string
      href?: string
      skipInApp?: boolean
      now?: Date
    }
  ): Promise<{ deliveredChannels: string[] }> {
    if (!args.skipInApp) {
      await createInAppNotification(db, {
        userId: args.userId,
        event: args.event,
        title: args.title,
        body: args.plainMessage,
        href: args.href,
        now: args.now,
      })
    }
    if (!notificationsEnabled(this.env)) return { deliveredChannels: [] }

    const settings = await getUserNotificationSettings(db, args.userId)
    if (settings.migrationPending || settings.notifyEvents[args.event] === false) {
      return { deliveredChannels: [] }
    }

    const delivered: string[] = []
    if (settings.whatsappEnabled && settings.whatsappVerified && settings.whatsappPhone) {
      const wa = await this.whatsapp.sendMessage({
        to: settings.whatsappPhone,
        body: args.plainMessage,
        lastInboundAt: settings.whatsappLastInboundAt,
        now: args.now,
      })
      if (wa.ok) delivered.push('whatsapp')
    }

    if (settings.emailEnabled) {
      // Penerima selalu email akun Auth yang terkonfirmasi, dibaca server; tidak ada alamat dari tabel atau klien.
      const to = await getAccountEmail(db, args.userId)
      if (to) {
        const em = await this.sendEmail({ to, subject: args.title, text: args.plainMessage }, undefined, this.env)
        if (em.ok) delivered.push('email')
      }
    }

    return { deliveredChannels: delivered }
  }
}

// Instance tunggal dengan dependensi bawaan, dipakai api/routes/notifications.ts dan services/extension-runner.ts.
export const notificationDispatcher = new NotificationDispatcherService()
