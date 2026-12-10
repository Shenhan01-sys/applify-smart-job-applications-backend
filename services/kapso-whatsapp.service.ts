/*
 * =====================================================================================================
 * services/kapso-whatsapp.service.ts  |  KIRIM WHATSAPP LEWAT KAPSO DAN VERIFIKASI WEBHOOK-NYA
 * =====================================================================================================
 *
 * PERAN FILE
 *   Applify mengirim notifikasi dan kode OTP lewat WhatsApp memakai layanan pihak ketiga Kapso (pembungkus WhatsApp Cloud API milik Meta). File ini berisi:
 *   (1) pembaca konfigurasi dari env, (2) normalisasi nomor telepon ke format E.164, (3) aturan jendela 24 jam Meta (di dalam jendela boleh kirim teks bebas,
 *   di luar jendela wajib template), (4) pemeriksaan keamanan webhook masuk (tanda tangan HMAC-SHA256, kesegaran timestamp, id pengiriman untuk anti-replay,
 *   ekstraksi nomor pengirim), dan (5) class KapsoWhatsAppService yang benar-benar memanggil API Kapso.
 *
 * POSISI DI ALUR APPLIFY
 *   Route yang memakai file ini: api/routes/notifications.ts (prefix /api/notifications).
 *     - GET /status memakai isConfigured (apakah Kapso sudah dikonfigurasi).
 *     - POST /whatsapp/test memakai sendMessage (pesan uji ke nomor terverifikasi milik pengguna).
 *     - POST /whatsapp/webhook memakai verifyKapsoWebhookRequest, verifyKapsoWebhookTimestamp, extractKapsoWebhookDeliveryId, dan extractInboundWebhookPhones.
 *   Service lain: services/notification-dispatcher.service.ts memakai normalizeWhatsAppPhone, sendOtp (POST /whatsapp/request-otp), dan sendMessage (notifikasi status lamaran).
 *   File ini memanggil services/notifications-switch.ts (saklar NOTIFICATIONS_ENABLED, batas waktu fetch, kode galat jaringan).
 *   Pengiriman nyata hanya terjadi bila NOTIFICATIONS_ENABLED=true. Tes: tests/kapso-notifications.test.ts, tests/kapso-webhook-otp.test.ts, tests/whatsapp-phone-normalize.test.ts, tests/replay-guard-webhook-oauth.test.ts.
 *
 * ANALOGI LARAVEL
 *   KapsoWhatsAppService mirip Notification channel kustom (class WhatsAppChannel dengan metode send()) dengan konfigurasi di config/services.php.
 *   Verifikasi webhook mirip middleware VerifyWebhookSignature (seperti yang dipakai Cashier atau Stripe webhook) yang memeriksa header tanda tangan.
 *
 * DAFTAR ISI
 *   DEFAULT_KAPSO_BASE_URL, WHATSAPP_WINDOW_MS, KAPSO_WEBHOOK_MAX_SKEW_SEC   konstanta
 *   KapsoConfig, kapsoConfigFromEnv(), isKapsoConfigured()                    konfigurasi
 *   NormalizePhoneOptions, normalizeWhatsAppPhone()                           normalisasi nomor
 *   isWithinWhatsApp24hWindow()                                               aturan jendela 24 jam
 *   verifyHmacSha256RawHex(), verifyKapsoWebhookSignature(), headerLookup(), verifyKapsoWebhookRequest()   tanda tangan webhook
 *   parseWebhookTimestampMs(), verifyKapsoWebhookTimestamp()                  kesegaran timestamp
 *   extractKapsoWebhookDeliveryId(), extractInboundWebhookPhones()            anti-replay dan nomor pengirim
 *   KapsoSendResult, KapsoWhatsAppService (config, isConfigured, postWhatsAppPayload, sendMessage, sendOtp), kapsoWhatsAppService
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa tanda tangan dibandingkan dengan crypto.timingSafeEqual, bukan operator ===?
 *   J: Perbandingan === berhenti pada karakter pertama yang berbeda, jadi lama waktunya bocor dan bisa dipakai menebak tanda tangan sedikit demi sedikit.
 *      timingSafeEqual memakan waktu tetap. Panjang buffer dicek dulu karena fungsi itu melempar galat kalau panjangnya beda.
 *   T: Mengapa webhook diverifikasi terhadap raw body (Buffer), bukan JSON yang sudah di-parse?
 *   J: HMAC dihitung atas byte persis yang dikirim penyedia. Kalau di-parse lalu diserialisasi ulang, spasi atau urutan kunci bisa berubah dan tanda tangan tidak cocok.
 *   T: Mengapa nomor tanpa kode negara ditolak saat pengguna mengetik nomornya?
 *   J: Digit polos 81234567890 bisa nomor Indonesia yang kehilangan angka 0, bisa juga nomor Jepang (+81). Menebak berarti OTP terkirim ke orang lain,
 *      jadi opsi requireCountryPrefix menolaknya.
 *   T: Apa itu jendela 24 jam?
 *   J: Aturan WhatsApp Business: teks bebas hanya boleh dikirim dalam 24 jam sejak pesan masuk terakhir dari pengguna. Di luar itu wajib memakai template yang sudah disetujui Meta.
 */
// Modul crypto bawaan Node.js. Dipakai untuk createHmac (tanda tangan HMAC), createHash (hash SHA-256 raw body), dan timingSafeEqual (perbandingan waktu-tetap).
import crypto from 'crypto'
// notifications-switch.ts: networkErrorCode (kode galat singkat tanpa detail sensitif), notificationsEnabled (saklar NOTIFICATIONS_ENABLED), notifyTimeoutSignal (AbortSignal batas waktu untuk fetch keluar).
import { networkErrorCode, notificationsEnabled, notifyTimeoutSignal } from './notifications-switch.js'

/**
 * Integrasi WhatsApp resmi via Kapso (`https://docs.kapso.ai/docs/introduction`).
 *
 * Referensi dokumentasi resmi Kapso (diakses 2026-11-24):
 *   - Kirim pesan Cloud API v24.0: `https://docs.kapso.ai/api-reference/messages/send-a-message`
 *     Endpoint: `POST https://api.kapso.ai/meta/whatsapp/v24.0/{phone_number_id}/messages` (`X-API-Key`)
 *   - Template `AUTHENTICATION` OTP: `https://docs.kapso.ai/api-reference/templates/create-or-update-message-template`
 *     Di luar jendela 24 jam Meta, OTP memakai template `KAPSO_OTP_TEMPLATE_NAME` kategori `AUTHENTICATION`
 *     (parameter `body` dan opsional tombol `button` `sub_type: "url"`, `index: "0"`).
 *   - Webhook Security: `https://docs.kapso.ai/webhook-security`
 *     Kapso native webhook (`kind: 'kapso'`) menandatangani raw body bytes lewat header `X-Webhook-Signature`
 *     (HMAC-SHA256 hex langsung tanpa prefix).
 *   - Webhooks Overview: `https://docs.kapso.ai/webhooks-overview`
 *     Header `X-Webhook-Event` (`whatsapp.message.received`), payload unbuffered maupun `batch: true`
 *     (`data[].message` & `conversation`), serta mode Meta-forwarded (`kind: 'meta'`) dengan `X-Hub-Signature-256`.
 */

// DEFAULT_KAPSO_BASE_URL = alamat dasar API Kapso (Cloud API v24.0), bisa diganti lewat env KAPSO_API_BASE_URL.
// WHATSAPP_WINDOW_MS = 24 jam dalam milidetik (24 jam x 60 menit x 60 detik x 1000). Kalau diubah: angka ini harus tetap sama dengan aturan Meta.
export const DEFAULT_KAPSO_BASE_URL = 'https://api.kapso.ai/meta/whatsapp/v24.0'
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000

// Semua konfigurasi Kapso yang dibaca dari env. apiKey dan phoneNumberId wajib untuk bisa kirim. webhookSecret dipakai route webhook (bukan class pengirim).
// templateName/templateLang = template notifikasi umum; otpTemplateName/otpTemplateLang/otpTemplateIncludeButton = template OTP kategori AUTHENTICATION.
// sandboxMode = true berarti selalu boleh kirim teks bebas (untuk uji, tanpa aturan jendela 24 jam).
export interface KapsoConfig {
  apiKey: string
  phoneNumberId: string
  baseUrl: string
  webhookSecret: string
  templateName: string
  templateLang: string
  otpTemplateName: string
  otpTemplateLang: string
  otpTemplateIncludeButton: boolean
  sandboxMode: boolean
}

/**
 * Membaca env menjadi objek KapsoConfig.
 * Parameter: env (bawaan process.env; bisa diganti objek tiruan di tes).
 * Nilai kembali: KapsoConfig. Setiap nilai di-trim; nilai kosong menjadi string kosong.
 * Kasus tepi: bahasa template bawaan 'id'; bahasa template OTP ikut bahasa template biasa bila kosong; baseUrl dibersihkan dari garis miring di akhir.
 * Efek samping: tidak ada (hanya membaca env).
 * Kalau diubah: nama env di sini harus sama dengan yang diisi di tiap host worker dan backend, karena env ditempel sendiri di setiap host.
 */
export function kapsoConfigFromEnv(env: Record<string, string | undefined> = process.env): KapsoConfig {
  // `??` = nilai kiri dipakai kecuali null/undefined. `|| 'id'` menangani kasus env terisi spasi saja (setelah trim jadi string kosong).
  const templateLang = (env.KAPSO_TEMPLATE_LANG ?? 'id').trim() || 'id'
  return {
    apiKey: (env.KAPSO_API_KEY ?? '').trim(),
    phoneNumberId: (env.KAPSO_PHONE_NUMBER_ID ?? '').trim(),
    // Regex /\/+$/ = satu atau lebih garis miring di akhir teks, dibuang supaya `${baseUrl}/${id}/messages` tidak menghasilkan dua garis miring berurutan.
    baseUrl: ((env.KAPSO_API_BASE_URL ?? '').trim() || DEFAULT_KAPSO_BASE_URL).replace(/\/+$/, ''),
    webhookSecret: (env.KAPSO_WEBHOOK_SECRET ?? '').trim(),
    templateName: (env.KAPSO_TEMPLATE_NAME ?? '').trim(),
    templateLang,
    otpTemplateName: (env.KAPSO_OTP_TEMPLATE_NAME ?? '').trim(),
    otpTemplateLang: (env.KAPSO_OTP_TEMPLATE_LANG ?? '').trim() || templateLang,
    // Tombol OTP aktif secara bawaan. Hanya nilai persis "false" (huruf besar-kecil diabaikan) yang mematikannya, karena operatornya `!== 'false'`.
    otpTemplateIncludeButton: (env.KAPSO_OTP_TEMPLATE_INCLUDE_BUTTON ?? 'true').trim().toLowerCase() !== 'false',
    // Mode sandbox hanya aktif bila nilai env persis "true" (huruf besar-kecil diabaikan).
    sandboxMode: (env.KAPSO_SANDBOX_MODE ?? '').trim().toLowerCase() === 'true',
  }
}

/**
 * Apakah Kapso siap dipakai: kunci API dan id nomor telepon bisnis sama-sama terisi.
 * Boolean(a && b) bernilai true hanya bila kedua string tidak kosong. Dipakai GET /api/notifications/status dan pemeriksaan awal sendMessage/sendOtp.
 */
export function isKapsoConfigured(cfg: KapsoConfig = kapsoConfigFromEnv()): boolean {
  return Boolean(cfg.apiKey && cfg.phoneNumberId)
}

// Opsi normalisasi nomor. requireCountryPrefix dijelaskan di komentar properti di bawah ini.
export interface NormalizePhoneOptions {
  /**
   * Untuk nomor yang diketik pengguna: tolak digit polos tanpa penanda negara (`+`, `00`, `0`, atau `62`).
   * `81234567890` bisa nomor Indonesia yang kehilangan angka 0, bisa pula nomor Jepang (+81); menebaknya
   * mengirim OTP ke orang lain (BS-05). Tanpa opsi ini digit polos dibaca sebagai E.164 tanpa `+`, sesuai
   * format `from` pada webhook WhatsApp.
   */
  requireCountryPrefix?: boolean
}

/**
 * Normalisasi nomor WhatsApp Indonesia / internasional ke format E.164 (`+628...`) maupun digit polos (`628...`).
 * Mengembalikan null bila tidak valid (bukan 8-15 digit). Angka 0 awal setelah kode negara Indonesia
 * (`+62 0812...`) dibuang karena tidak ada nomor Indonesia yang berawalan `620`.
 */
export function normalizeWhatsAppPhone(raw: unknown, opts: NormalizePhoneOptions = {}): { e164: string; waDigits: string } | null {
  // Langkah normalizeWhatsAppPhone: (1) bukan string -> null; (2) buang semua karakter selain digit dan tanda plus; (3) awalan "00" diganti "+"; (4) awalan "0" diganti "+62" (nomor Indonesia lokal);
  // (5) tanpa "+": diawali "62" -> tambahkan "+"; selain itu bila requireCountryPrefix aktif -> null, bila tidak digit polos dianggap E.164 tanpa "+"; (6) "+620..." jadi "+62..." (angka 0 setelah kode negara dibuang);
  // (7) jumlah digit harus 8 sampai 15 (batas E.164), kalau tidak -> null; (8) hasil berupa e164 ("+628...") dan waDigits ("628..."). Contoh: "0812-3456-7890" menjadi +6281234567890.
  if (typeof raw !== 'string') return null
  // Regex /[^\d+]/g = semua karakter yang BUKAN digit dan BUKAN tanda plus (spasi, strip, kurung, titik), dihapus.
  let digits = raw.replace(/[^\d+]/g, '').trim()
  // Awalan internasional "00" (misalnya 0062...) sama artinya dengan "+".
  if (digits.startsWith('00')) digits = '+' + digits.slice(2)
  // Awalan "0" tunggal = nomor lokal Indonesia (0812...), diubah ke format internasional +62812...
  if (digits.startsWith('0')) digits = '+62' + digits.slice(1)
  // Tidak ada penanda negara. Diawali 62 dianggap nomor Indonesia tanpa plus. Selain itu, untuk input ketikan pengguna (requireCountryPrefix) ditolak karena terlalu ambigu.
  // Untuk nomor dari webhook (tanpa opsi ini), digit polos memang format `from` WhatsApp sehingga dibiarkan.
  if (!digits.startsWith('+')) {
    if (digits.startsWith('62')) digits = '+' + digits
    else if (opts.requireCountryPrefix) return null
  }
  // Kode negara Indonesia diikuti 0 (+620812...) sering salah ketik; tidak ada nomor Indonesia berawalan 620, jadi 0-nya dibuang.
  if (digits.startsWith('+620')) digits = '+62' + digits.slice(4)
  const onlyDigits = digits.replace(/^\+/, '')
  // Regex /^\d{8,15}$/ = seluruh teks hanya digit, panjang 8 sampai 15 (batas panjang nomor E.164 menurut standar ITU).
  if (!/^\d{8,15}$/.test(onlyDigits)) return null
  return { e164: `+${onlyDigits}`, waDigits: onlyDigits }
}

/** True bila pengguna sudah mengirim chat masuk ke bot WA dalam 24 jam terakhir (jendela Meta bebas teks). */
export function isWithinWhatsApp24hWindow(lastInboundAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!lastInboundAt || typeof lastInboundAt !== 'string') return false
  // Date.parse memberi milidetik sejak 1970, atau NaN bila teks bukan tanggal valid (Number.isFinite menolak NaN).
  // Selisih (sekarang dikurangi pesan masuk) harus >= 0 (bukan tanggal masa depan) dan kurang dari 24 jam.
  const ts = Date.parse(lastInboundAt)
  return Number.isFinite(ts) && now.getTime() - ts >= 0 && now.getTime() - ts < WHATSAPP_WINDOW_MS
}

/**
 * Memeriksa satu tanda tangan HMAC-SHA256 berbentuk heksadesimal terhadap raw body.
 * Parameter: rawBody (byte persis dari request), hexDigest (tanda tangan dari header), secret (rahasia webhook).
 * Nilai kembali: true hanya bila tanda tangan cocok.
 * Langkah: (1) tolak bila secret kosong atau hexDigest bukan 64 karakter heksa (panjang SHA-256 dalam heksa); (2) hitung HMAC dari rawBody dengan secret;
 * (3) bandingkan dua Buffer dengan timingSafeEqual setelah memastikan panjangnya sama.
 * Kalau diubah: mengganti dengan === membuka celah timing attack; menghapus cek format membuat input aneh sampai ke perbandingan.
 */
function verifyHmacSha256RawHex(rawBody: string | Buffer, hexDigest: string, secret: string): boolean {
  if (!secret || !/^[a-f0-9]{64}$/i.test(hexDigest)) return false
  // Rantai: createHmac('sha256', secret) membuat penghitung HMAC, update(rawBody) memasukkan data, digest('hex') mengambil hasil sebagai teks heksa huruf kecil.
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  // Dua sisi diubah ke huruf kecil dulu supaya tanda tangan berhuruf besar tetap diterima. `a.length === b.length` dicek lebih dulu karena timingSafeEqual melempar galat bila panjang beda.
  const a = Buffer.from(hexDigest.toLowerCase(), 'utf8')
  const b = Buffer.from(expected.toLowerCase(), 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/**
 * Verifikasi satu nilai header signature webhook Kapso (`X-Webhook-Signature: <hex>` atau
 * `X-Hub-Signature-256: sha256=<hex>`) secara timing-safe (cek panjang buffer lebih dulu).
 */
export function verifyKapsoWebhookSignature(rawBody: string | Buffer, signatureHeader: unknown, secret: string): boolean {
  if (!secret || typeof signatureHeader !== 'string') return false
  // Dua gaya header: Meta memakai awalan "sha256=" lalu heksa, Kapso native memakai heksa murni. Awalan dibuang bila ada, lalu diperiksa oleh verifyHmacSha256RawHex.
  const clean = signatureHeader.trim()
  const hex = clean.startsWith('sha256=') ? clean.slice('sha256='.length) : clean
  return verifyHmacSha256RawHex(rawBody, hex, secret)
}

/**
 * Mencari nilai header tanpa peduli huruf besar-kecil (nama header HTTP tidak peka huruf besar-kecil).
 * Parameter: headers (objek header request), targetLower (nama header dalam huruf kecil). Nilai kembali: nilai header, atau undefined bila tidak ada.
 */
function headerLookup(headers: Record<string, unknown>, targetLower: string): unknown {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === targetLower) return v
  }
  return undefined
}

/**
 * Verifikasi header signature request webhook Kapso/Meta terhadap raw body bytes (`Buffer`):
 *   - `X-Webhook-Signature`: HMAC-SHA256 hex murni tanpa prefix (mode native `kind: 'kapso'`)
 *   - `X-Hub-Signature-256`: `sha256=<hex>` (mode Meta-forwarded `kind: 'meta'`)
 * Sedikitnya satu header wajib hadir; setiap header yang hadir wajib cocok persis format & signature-nya.
 */
export function verifyKapsoWebhookRequest(
  rawBody: Buffer,
  headers: Record<string, unknown>,
  secret: string
): boolean {
  if (!Buffer.isBuffer(rawBody) || !secret) return false
  // Logika: butuh raw body berupa Buffer dan secret. Salah satu atau kedua header tanda tangan boleh ada, minimal satu. Setiap header yang ADA harus valid:
  // X-Webhook-Signature = HMAC heksa murni, X-Hub-Signature-256 = "sha256=<heksa>". Tidak ada header, header bukan string, atau satu saja yang salah -> false.
  const kapsoHeader = headerLookup(headers, 'x-webhook-signature')
  const metaHeader = headerLookup(headers, 'x-hub-signature-256')

  const hasKapso = kapsoHeader !== undefined
  const hasMeta = metaHeader !== undefined
  if (!hasKapso && !hasMeta) return false

  if (hasKapso) {
    if (typeof kapsoHeader !== 'string') return false
    const sig = kapsoHeader.trim()
    if (!verifyHmacSha256RawHex(rawBody, sig, secret)) return false
  }
  if (hasMeta) {
    if (typeof metaHeader !== 'string') return false
    const sig = metaHeader.trim()
    if (!sig.startsWith('sha256=')) return false
    const hex = sig.slice('sha256='.length)
    if (!verifyHmacSha256RawHex(rawBody, hex, secret)) return false
  }
  return true
}

// 300 detik (5 menit). Paket webhook yang lebih tua dari ini ditolak oleh verifyKapsoWebhookTimestamp untuk mencegah pemutaran ulang (replay) paket lama yang pernah disadap.
/** Batas usia maksimum timestamp webhook Kapso (detik) untuk mencegah replay paket lama (BS-05.2). */
export const KAPSO_WEBHOOK_MAX_SKEW_SEC = 300

/**
 * Mengubah nilai timestamp webhook menjadi milidetik sejak 1970.
 * Parameter: raw (angka, string angka, atau string tanggal). Nilai kembali: milidetik, atau null bila tidak terbaca.
 * Aturan: angka di atas 1e12 dianggap sudah milidetik, selain itu dianggap detik (dikali 1000). String 10 sampai 13 digit: 13 digit = milidetik, kurang = detik.
 * String lain diparse dengan Date.parse (format tanggal ISO dan sejenisnya).
 */
function parseWebhookTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Regex /^\d{10,13}$/ = hanya digit, panjang 10 sampai 13. Cap waktu Unix detik berjumlah 10 digit, milidetik 13 digit.
  if (/^\d{10,13}$/.test(trimmed)) {
    const n = Number(trimmed)
    return trimmed.length >= 13 ? n : n * 1000
  }
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) ? null : parsed
}

/**
 * Validasi kesegaran timestamp webhook Kapso bila header timestamp (`X-Webhook-Timestamp` / `X-Kapso-Timestamp`)
 * atau timestamp pesan tersedia (BS-05.2). Header yang rusak atau di luar jendela 5 menit ditolak.
 */
export function verifyKapsoWebhookTimestamp(
  headers: Record<string, unknown>,
  now: Date = new Date(),
  maxSkewSec: number = KAPSO_WEBHOOK_MAX_SKEW_SEC
): { ok: true } | { ok: false; reason: 'invalid_timestamp' | 'timestamp_expired' } {
  // Dua nama header dicoba berurutan (`??` = pakai yang kedua bila yang pertama undefined atau null).
  // Tanpa header timestamp (atau kosong) -> lolos, sebab pemeriksaan hanya berlaku bila header ada. Catatan: walau JSDoc menyebut "timestamp pesan", kode hanya membaca header, bukan isi payload.
  const raw =
    headerLookup(headers, 'x-webhook-timestamp') ??
    headerLookup(headers, 'x-kapso-timestamp')
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true }
  }
  const tsMs = parseWebhookTimestampMs(raw)
  if (tsMs === null) return { ok: false, reason: 'invalid_timestamp' }
  // Selisih dalam detik = sekarang dikurangi timestamp. Positif berarti paket dari masa lalu. Lebih dari maxSkewSec (paket terlalu tua) atau kurang dari -60 (lebih dari 60 detik di masa depan,
  // jam pengirim tidak wajar) ditolak dengan alasan timestamp_expired. Toleransi 60 detik ke depan menampung selisih jam antar-server.
  const diffSec = (now.getTime() - tsMs) / 1000
  // Tolak paket yang lebih tua dari maxSkewSec atau lebih dari 60 detik di masa depan.
  if (diffSec > maxSkewSec || diffSec < -60) {
    return { ok: false, reason: 'timestamp_expired' }
  }
  return { ok: true }
}

/**
 * Identitas pengiriman unik untuk deduplikasi anti-replay webhook Kapso (BS-05.2):
 * utamakan `X-Webhook-Id` / `X-Delivery-Id` / `message.id` dari payload, atau hash SHA-256 rawBody.
 */
export function extractKapsoWebhookDeliveryId(
  rawBody: Buffer,
  headers: Record<string, unknown>,
  payload: unknown
): string {
  // Urutan kunci dedup: (1) header id pengiriman (X-Webhook-Id, X-Delivery-Id, atau X-Kapso-Delivery-Id) -> awalan "hdr:"; (2) id pesan di payload -> "msg:";
  // (3) id pesan format Meta (entry[0].changes[0].value.messages[0].id) -> "meta:"; (4) hash SHA-256 dari raw body -> "sha256:". Id dipotong 180 karakter.
  // Hasilnya dipakai route untuk menolak webhook yang sama dua kali (consumeReplayToken).
  const hdr =
    headerLookup(headers, 'x-webhook-id') ??
    headerLookup(headers, 'x-delivery-id') ??
    headerLookup(headers, 'x-kapso-delivery-id')
  if (typeof hdr === 'string' && hdr.trim()) {
    return `hdr:${hdr.trim().slice(0, 180)}`
  }
  if (payload && typeof payload === 'object') {
    const root = payload as Record<string, any>
    const directId = typeof root?.message?.id === 'string' ? root.message.id.trim() : ''
    if (directId) return `msg:${directId.slice(0, 180)}`
    const metaMsgId = root?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.id
    if (typeof metaMsgId === 'string' && metaMsgId.trim()) return `meta:${metaMsgId.trim().slice(0, 180)}`
  }
  return `sha256:${crypto.createHash('sha256').update(rawBody).digest('hex')}`
}

/**
 * Ekstrak daftar nomor pengirim pesan inbound (`whatsapp.message.received` Kapso native batch/unbuffered
 * maupun webhook Meta Cloud API `entry[].changes[].value.messages[]`). Event outbound/status dilewati.
 */
export function extractInboundWebhookPhones(payload: unknown, eventHeader?: unknown): string[] {
  // Langkah: header event (bila ada) harus whatsapp.message.received, kalau tidak daftar kosong. Payload harus objek. Field `type` di payload (bila ada) juga harus message.received.
  // Lalu nomor pengirim dikumpulkan ke Set (struktur data tanpa duplikat) dari dua format: Kapso (data[] batch, atau message dan conversation tunggal; pesan keluar "outbound" dilewati)
  // dan Meta-forwarded (entry[].changes[].value.messages[].from; struktur statuses[] sengaja diabaikan). Nomor dikembalikan apa adanya; yang memakainya menormalkannya lagi.
  if (typeof eventHeader === 'string' && eventHeader.trim()) {
    if (eventHeader.trim().toLowerCase() !== 'whatsapp.message.received') return []
  }
  if (!payload || typeof payload !== 'object') return []

  const root = payload as Record<string, any>
  if (typeof root.type === 'string' && root.type.trim() && root.type.trim().toLowerCase() !== 'whatsapp.message.received') {
    return []
  }

  // Set menjamin satu nomor yang muncul beberapa kali (misalnya di message dan conversation) hanya tercatat sekali.
  const phones = new Set<string>()
  // Mengumpulkan nomor dari satu item format Kapso: message.from, message.kapso.phone_number, dan conversation.phone_number. Item arah "outbound" (pesan keluar dari bot) dilewati.
  const collectKapsoItem = (item: any) => {
    if (!item || typeof item !== 'object') return
    const msg = item.message
    const conv = item.conversation
    const direction = typeof msg?.kapso?.direction === 'string' ? msg.kapso.direction.toLowerCase() : null
    if (direction === 'outbound') return
    if (typeof msg?.from === 'string') phones.add(msg.from)
    if (typeof msg?.kapso?.phone_number === 'string') phones.add(msg.kapso.phone_number)
    if (direction !== 'outbound' && typeof conv?.phone_number === 'string') phones.add(conv.phone_number)
  }

  // 1. Format Kapso buffered batch (`data[]`) & unbuffered single event (`message` / `conversation`)
  if (Array.isArray(root.data)) {
    for (const item of root.data) collectKapsoItem(item)
  }
  if (root.message || root.conversation) {
    collectKapsoItem(root)
  }

  // 2. Format Meta-forwarded (`entry[].changes[].value.messages[]`; `statuses[]` sengaja diabaikan)
  // Penelusuran rekursif format Meta: node.from, node.messages[].from, dan turun ke node.entry[].changes[].value. Bagian statuses (laporan pengiriman) tidak dibaca.
  const collectMetaNode = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (typeof node.from === 'string') phones.add(node.from)
    if (Array.isArray(node.messages)) {
      for (const m of node.messages) if (typeof m?.from === 'string') phones.add(m.from)
    }
    if (Array.isArray(node.entry)) {
      for (const e of node.entry) {
        for (const ch of Array.isArray(e?.changes) ? e.changes : []) collectMetaNode(ch?.value)
      }
    }
  }
  collectMetaNode(root)

  // Spread `[...set]` mengubah Set menjadi array biasa.
  return [...phones]
}

// Hasil pengiriman: ok (berhasil atau tidak), mode ('text' = teks bebas, 'template' = template Meta), messageId (id pesan dari penyedia bila ada), error (kode singkat tanpa rahasia).
export interface KapsoSendResult {
  ok: boolean
  mode?: 'text' | 'template'
  messageId?: string
  error?: string
}

// Kelas pengirim WhatsApp. Konstruktor memakai dependency injection (fetchImpl dan env bisa diganti tiruan di tes). `private readonly` pada parameter = otomatis jadi properti kelas
// (mirip constructor property promotion PHP 8). Nilai bawaannya fetch global dan process.env.
export class KapsoWhatsAppService {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly env: Record<string, string | undefined> = process.env
  ) {}

  // Membaca konfigurasi dari env setiap dipanggil (tidak di-cache), jadi perubahan env pada instance tiruan langsung berlaku.
  config(): KapsoConfig {
    return kapsoConfigFromEnv(this.env)
  }

  // Pembungkus isKapsoConfigured atas konfigurasi saat ini.
  isConfigured(): boolean {
    return isKapsoConfigured(this.config())
  }

  /**
   * Mengirim satu payload ke API Kapso (satu-satunya tempat di file ini yang memanggil jaringan).
   * Parameter: cfg (konfigurasi), mode ('text' atau 'template', hanya untuk dicatat di hasil), payload (badan JSON pesan).
   * Nilai kembali: KapsoSendResult. Status bukan 2xx menghasilkan error `kapso_http_<status>`; galat jaringan menghasilkan kode dari networkErrorCode.
   * Efek samping: POST ke `${baseUrl}/${phoneNumberId}/messages` dengan header X-API-Key dan batas waktu. Yang dicatat di log hanya status HTTP dan kode galat penyedia (dipotong 32 karakter);
   * kunci API, nomor, dan isi pesan tidak masuk log.
   */
  private async postWhatsAppPayload(
    cfg: KapsoConfig,
    mode: 'text' | 'template',
    payload: Record<string, unknown>
  ): Promise<KapsoSendResult> {
    try {
      const resp = await this.fetchImpl(`${cfg.baseUrl}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': cfg.apiKey,
        },
        body: JSON.stringify(payload),
        signal: notifyTimeoutSignal(),
      })
      // Badan jawaban dibaca sebagai teks lebih dulu lalu di-parse JSON sendiri: jawaban kosong atau bukan JSON tidak boleh membuat fungsi melempar galat (jatuh ke objek kosong).
      const text = await resp.text()
      let data: any = {}
      try {
        data = text ? JSON.parse(text) : {}
      } catch {
        data = {}
      }
      if (!resp.ok) {
        const providerCode =
          typeof data?.error?.code === 'number' || typeof data?.error?.code === 'string'
            ? String(data.error.code).slice(0, 32)
            : ''
        console.warn(`[kapso] kirim gagal: HTTP ${resp.status}${providerCode ? ` kode ${providerCode}` : ''}`)
        return { ok: false, error: `kapso_http_${resp.status}` }
      }
      // Id pesan ada di data.messages[0].id (format Meta) atau data.id (format lain). Ditambahkan ke hasil hanya bila berupa string (spread bersyarat).
      const messageId = Array.isArray(data?.messages) ? data.messages[0]?.id : data?.id
      return { ok: true, mode, ...(typeof messageId === 'string' ? { messageId } : {}) }
    } catch (err: unknown) {
      const code = networkErrorCode('kapso', err)
      console.warn(`[kapso] kirim gagal: ${code}`)
      return { ok: false, error: code }
    }
  }

  /**
   * Mengirim pesan WhatsApp biasa (notifikasi).
   * Parameter: to (nomor tujuan), body (isi), lastInboundAt (waktu pesan masuk terakhir pengguna), forceText (paksa teks bebas), now (jam, untuk tes).
   * Nilai kembali: KapsoSendResult.
   * Langkah: (1) saklar NOTIFICATIONS_ENABLED mati -> 'notifications_disabled'; (2) Kapso belum dikonfigurasi -> 'kapso_not_configured'; (3) nomor tidak valid -> 'invalid_whatsapp_phone';
   * (4) bersihkan isi (karakter kontrol jadi spasi, trim, potong 1024), kosong -> 'empty_message'; (5) kirim teks bebas bila forceText, mode sandbox, atau masih dalam jendela 24 jam;
   * (6) selain itu pakai template notifikasi bila templateName ada (isi dipotong 300 karakter), kalau tidak -> 'outside_24h_window_no_template'.
   * Kalau diubah: menghapus cabang template membuat semua pesan di luar jendela 24 jam gagal, karena Meta menolak teks bebas di luar jendela.
   */
  async sendMessage(args: {
    to: string
    body: string
    lastInboundAt?: string | null
    forceText?: boolean
    now?: Date
  }): Promise<KapsoSendResult> {
    if (!notificationsEnabled(this.env)) {
      return { ok: false, error: 'notifications_disabled' }
    }
    const cfg = this.config()
    if (!isKapsoConfigured(cfg)) {
      return { ok: false, error: 'kapso_not_configured' }
    }
    const norm = normalizeWhatsAppPhone(args.to)
    if (!norm) return { ok: false, error: 'invalid_whatsapp_phone' }

    // Regex membuang karakter kontrol: kode 0 sampai 8, 11, 12, 14 sampai 31, dan 127, diganti spasi. Tab (9), baris baru (10), dan carriage return (13) sengaja dipertahankan.
    const cleanBody = String(args.body ?? '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 1024)
    if (!cleanBody) return { ok: false, error: 'empty_message' }

    const withinWindow = isWithinWhatsApp24hWindow(args.lastInboundAt, args.now ?? new Date())
    // Boolean(a || b || c) = true bila salah satu benar: dipaksa teks, mode sandbox, atau masih dalam jendela 24 jam.
    const canSendText = Boolean(args.forceText || cfg.sandboxMode || withinWindow)

    if (canSendText) {
      return this.postWhatsAppPayload(cfg, 'text', {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: norm.waDigits,
        type: 'text',
        text: { body: cleanBody },
      })
    }
    // Di luar jendela 24 jam: kirim template yang sudah disetujui Meta. Isi pesan masuk sebagai parameter body template (maksimal 300 karakter).
    if (cfg.templateName) {
      return this.postWhatsAppPayload(cfg, 'template', {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: norm.waDigits,
        type: 'template',
        template: {
          name: cfg.templateName,
          language: { code: cfg.templateLang },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: cleanBody.slice(0, 300) }],
            },
          ],
        },
      })
    }
    return { ok: false, error: 'outside_24h_window_no_template' }
  }

  /**
   * Kirim kode OTP verifikasi WhatsApp:
   *   - Di dalam jendela 24 jam (atau `KAPSO_SANDBOX_MODE=true`): pesan teks langsung.
   *   - Di luar jendela 24 jam: wajib memakai template kategori `AUTHENTICATION` (`KAPSO_OTP_TEMPLATE_NAME`)
   *     dengan parameter `body` dan tombol `sub_type: "url"` (`index: "0"`), bukan template notifikasi umum.
   */
  async sendOtp(args: {
    to: string
    code: string
    lastInboundAt?: string | null
    now?: Date
  }): Promise<KapsoSendResult> {
    if (!notificationsEnabled(this.env)) {
      return { ok: false, error: 'notifications_disabled' }
    }
    const cfg = this.config()
    if (!isKapsoConfigured(cfg)) {
      return { ok: false, error: 'kapso_not_configured' }
    }
    const norm = normalizeWhatsAppPhone(args.to)
    if (!norm) return { ok: false, error: 'invalid_whatsapp_phone' }
    // Aturan sendOtp: kode wajib 4 sampai 10 digit angka (regex /^\d{4,10}$/). Dalam jendela 24 jam atau sandbox: teks langsung (kode berlaku 10 menit).
    // Di luar jendela: wajib template OTP (otpTemplateName); badan = kode, dan bila otpTemplateIncludeButton aktif ditambah komponen tombol URL (sub_type 'url', index '0') berisi kode yang sama.
    // Tanpa template OTP -> 'outside_24h_window_no_otp_template'. Template OTP berbeda dari template notifikasi umum karena Meta mewajibkan kategori AUTHENTICATION untuk OTP.
    const cleanCode = String(args.code ?? '').trim()
    if (!/^\d{4,10}$/.test(cleanCode)) return { ok: false, error: 'invalid_otp_code' }

    const withinWindow = isWithinWhatsApp24hWindow(args.lastInboundAt, args.now ?? new Date())
    // Dalam jendela atau sandbox: teks biasa. Kode OTP tidak dicatat ke log.
    if (cfg.sandboxMode || withinWindow) {
      return this.postWhatsAppPayload(cfg, 'text', {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: norm.waDigits,
        type: 'text',
        text: { body: `Kode verifikasi Applify Anda: ${cleanCode} (berlaku 10 menit). Jangan bagikan kode ini kepada siapa pun.` },
      })
    }
    if (!cfg.otpTemplateName) {
      return { ok: false, error: 'outside_24h_window_no_otp_template' }
    }

    // Komponen template: satu body berisi kode, ditambah (opsional) satu tombol URL berisi kode yang sama (template AUTHENTICATION Meta dengan tombol salin kode).
    const components: Array<Record<string, unknown>> = [
      {
        type: 'body',
        parameters: [{ type: 'text', text: cleanCode }],
      },
    ]
    if (cfg.otpTemplateIncludeButton) {
      components.push({
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: cleanCode }],
      })
    }

    return this.postWhatsAppPayload(cfg, 'template', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: norm.waDigits,
      type: 'template',
      template: {
        name: cfg.otpTemplateName,
        language: { code: cfg.otpTemplateLang },
        components,
      },
    })
  }
}

// Instance tunggal dengan fetch dan env bawaan, dipakai route notifikasi dan dispatcher.
export const kapsoWhatsAppService = new KapsoWhatsAppService()
