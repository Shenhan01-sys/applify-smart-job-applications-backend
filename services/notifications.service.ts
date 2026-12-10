/**
 * ============================================================================
 * services/notifications.service.ts : pengirim notifikasi Telegram (kanal operator)
 * ============================================================================
 *
 * PERAN FILE
 * Membungkus pemanggilan Bot API Telegram (`https://api.telegram.org/bot<token>/sendMessage`) menjadi satu
 * singleton `notificationsService` dengan tiga metode: `isTelegramConfigured`, `status`, dan `sendTelegram`.
 * Telegram di Applify adalah kanal PEMBERITAHUAN OPERATOR (satu chat bersama untuk seluruh deployment,
 * diatur lewat env TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID), BUKAN kanal per pengguna. Kanal pengguna
 * (WhatsApp dan email) ada di services/notification-dispatcher.service.ts dan services/kapso-whatsapp.service.ts.
 *
 * POSISI DI ALUR APPLIFY
 * Pemakai langsung:
 * - api/routes/notifications.ts : `GET /api/notifications/status` (memakai `status()` untuk menampilkan apakah
 *   Telegram terkonfigurasi), `POST /api/notifications/telegram/test` (kirim pesan uji tetap dengan cooldown 60
 *   detik), `POST /api/notifications/application-status` (lewat services/application-status.service.ts), dan
 *   `POST /api/internal/notifications/application-status` (dipanggil worker, dengan opsi skip_telegram).
 * - api/routes/approval.ts : `POST /api/approvals/:id/mark-sent` (setelah balasan terkirim, memanggil
 *   `notifyApplicationStatus(..., notificationsService, ...)` yang mengumumkan status "Terkirim").
 * - api/routes/oauth.ts : `GET /api/oauth/google/callback` mengirim pesan "Gmail connected" ke Telegram sesudah
 *   penyambungan Gmail berhasil.
 * - services/extension-runner.ts : mengumumkan status lamaran lewat `notifyApplicationStatus` saat sebuah
 *   lamaran jalur ekstensi naik ke status "submitted" (terkirim).
 * File ini memanggil services/notifications-switch.ts (isTestRuntime, notifyTimeoutSignal, networkErrorCode).
 *
 * ANALOGI LARAVEL
 * Mirip `Notification::route('telegram', $chatId)->notify(...)` dengan kanal Telegram di Laravel, tetapi ditulis
 * langsung dengan `fetch` ke API Telegram, tanpa paket notifikasi.
 *
 * DAFTAR ISI
 * - BOT_TOKEN, CHAT_ID : nilai env dibaca sekali saat modul dimuat
 * - NotificationChannelStatus : tipe jawaban `status()`
 * - NotificationsService : kelas (tidak diekspor)
 * - notificationsService : instance tunggal (singleton) yang diekspor
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kalau token Telegram belum diisi, apakah aplikasi crash?
 * J: Tidak. `sendTelegram` memberi peringatan di log dan mengembalikan `{ ok: false, error: 'telegram not
 *    configured' }`. Pemanggil harus memeriksa `ok`.
 * T: Kenapa nilai env dibaca di level modul, bukan di dalam metode?
 * J: Dibaca sekali saat modul dimuat, jadi mengubah env sesudah server jalan tidak berpengaruh sampai restart.
 *    Dampaknya tes tidak bisa mengganti token per tes; tes memakai penggantian objek `notificationsService`.
 * T: Apa isi galat Telegram yang dikirim ke klien?
 * J: Hanya kode generik seperti `telegram_http_400` atau `telegram_timeout`. Isi balasan Telegram hanya ditulis
 *    ke log server.
 */

// Saklar dan pembantu notifikasi: isTestRuntime (hentikan pengiriman saat tes), notifyTimeoutSignal (batas waktu
// 5 detik untuk fetch), networkErrorCode (ubah galat jaringan jadi kode generik). Lihat notifications-switch.ts.
import { isTestRuntime, networkErrorCode, notifyTimeoutSignal } from './notifications-switch.js'

// Token bot dan id chat Telegram dari env (kosong bila belum diatur). Nilainya tidak boleh ditulis ke log.
// Dibaca sekali saat modul pertama kali dimuat.
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || ''
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || ''  // id chat tujuan Telegram (kosong bila belum diatur)

/** Bentuk jawaban `status()`; dikirim ke frontend lewat GET /api/notifications/status. */
export interface NotificationChannelStatus {
  telegram: boolean  // true bila token dan id chat terisi
}

class NotificationsService {
  /**
   * True bila token bot DAN id chat sama-sama terisi.
   * `Boolean(a && b)` = true hanya bila kedua string tidak kosong.
   */
  isTelegramConfigured(): boolean {
    // Siap bila token bot dan id chat keduanya terisi.
    return Boolean(BOT_TOKEN && CHAT_ID)
  }

  /** Ringkasan kanal untuk antarmuka; saat ini hanya satu kanal, `telegram`. */
  status(): NotificationChannelStatus {
    // Satu kanal saja: telegram.
    return { telegram: this.isTelegramConfigured() }
  }

  /**
   * Send a plain-text message to the configured Telegram chat. Config-driven: skips silently if unset.
   *
   * Parameter : `message` teks pesan (diperlakukan sebagai HTML karena `parse_mode: 'HTML'`, jadi pemanggil
   *             yang menyusun pesan dari data pengguna harus meng-escape; lihat `escapeHtml` di
   *             services/application-status.service.ts).
   * Kembali   : `{ ok: true }` bila Telegram menjawab sukses, atau `{ ok: false, error: <kode> }`.
   * Langkah   : 1) bila proses sedang tes -> `telegram_disabled_in_test` tanpa menyentuh jaringan;
   *             2) bila token/chat belum diisi -> peringatan di log dan `telegram not configured`;
   *             3) `fetch` POST JSON ke API Telegram dengan batas waktu 5 detik; pesan dipotong 4096 karakter
   *                (batas panjang pesan Telegram), `disable_web_page_preview: true` mematikan pratinjau tautan;
   *             4) bila HTTP bukan 2xx -> `telegram_http_<status>`;
   *             5) galat jaringan/timeout ditangkap -> `telegram_timeout` atau `telegram_network_error`.
   * Efek samping: panggilan jaringan keluar ke Telegram; menulis log server.
   * Kalau diubah: menghapus `isTestRuntime` membuat tes ikut mengirim pesan nyata; menghapus `slice(0, 4096)`
   *             membuat pesan panjang ditolak Telegram (HTTP 400).
   */
  async sendTelegram(message: string): Promise<{ ok: boolean; error?: string }> {
    // Saat tes: dimatikan, tidak ada pesan nyata yang dikirim.
    if (isTestRuntime()) return { ok: false, error: 'telegram_disabled_in_test' }
    // Belum dikonfigurasi: lewati dengan peringatan.
    if (!this.isTelegramConfigured()) {
      // Peringatan tanpa nilai rahasia.
      console.warn('[notifications] TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set — skipping Telegram send')
      // Kembalikan gagal.
      return { ok: false, error: 'telegram not configured' }
    }
    // try: galat jaringan ditangkap di catch.
    try {
      // `fetch` = pemanggil HTTP bawaan Node (padanan `Http::post()` di Laravel). `await` menunggu balasan.
      // Token bot ada di URL (cara kerja Bot API Telegram), jadi URL ini jangan pernah ditulis ke log.
      // Body JSON: chat_id = tujuan, text = isi (dipotong 4096), parse_mode HTML = tag <b>/<i> berlaku,
      // disable_web_page_preview = tautan tidak diberi kartu pratinjau.
      const resp = await fetch(
        `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,  // URL Bot API Telegram (memuat token, jangan dicatat)
        {
          method: 'POST',  // metode POST
          headers: { 'Content-Type': 'application/json' },  // isi berformat JSON
          body: JSON.stringify({  // isi permintaan
            chat_id: CHAT_ID,  // tujuan pesan
            text: message.slice(0, 4096),  // isi pesan dipotong 4096 karakter (batas Telegram)
            parse_mode: 'HTML',  // tag HTML dasar berlaku
            disable_web_page_preview: true,  // tanpa pratinjau tautan
          }),
          signal: notifyTimeoutSignal(),  // batas waktu 5 detik
        }
      )
      // Telegram menjawab selain 2xx.
      if (!resp.ok) {
        // Isi balasan Telegram hanya untuk log server; pemanggil (dan klien) menerima kode generik.
        console.error('[notifications] Telegram error: HTTP', resp.status)
        // Kembalikan kode generik berisi status HTTP.
        return { ok: false, error: `telegram_http_${resp.status}` }
      }
      // Sukses.
      return { ok: true }
    } catch (e: unknown) {  // galat jaringan atau melewati batas waktu
      // Ubah galat menjadi kode generik (tanpa membocorkan detail).
      const code = networkErrorCode('telegram', e)
      // Catat hanya kodenya.
      console.error('[notifications] Telegram send failed:', code)
      // Kembalikan gagal.
      return { ok: false, error: code }
    }
  }
}

// Instance tunggal (singleton) yang dipakai semua pemanggil: `notificationsService.sendTelegram(...)`.
// Kelas NotificationsService sengaja tidak diekspor; pemanggil di tes mengganti objek ini dengan tiruan
// berbentuk `{ sendTelegram }` (lihat tipe `Notifier` di services/application-status.service.ts).
export const notificationsService = new NotificationsService()
