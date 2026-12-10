/**
 * services/application-status.service.ts: memberi tahu pengguna ketika status sebuah lamaran berubah (Telegram, notifikasi di dalam aplikasi, dan kanal pribadi pengguna).
 *
 * PERAN FILE
 * Worker mengumumkan sendiri perubahan yang ia lakukan. File ini adalah padanannya untuk perubahan yang TIDAK lewat worker: lamaran ditandai terkirim manual, dipindah di papan, atau follow-up ditandai selesai, termasuk laporan ekstensi.
 * Pemanggil hanya menyebut LAMARAN mana yang berubah; status dibaca dari database (tabel `ai_applications` milik pengguna), tidak pernah diambil dari permintaan, dan pengumuman dilewati bila pengumuman terakhir untuk lamaran itu sudah membawa status yang sama (anti dobel).
 * Status resmi: draft, ready, submitted, follow_up, responded, closed ('draft' tidak pernah diumumkan).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil api/routes/approval.ts (rute POST /:id/mark-sent lewat `afterReplyFor`, sesudah balasan HTTP terkirim) dan api/routes/notifications.ts.
 * - Dipanggil services/extension-runner.ts (`notifyApplicationStatus` pada laporan hasil ekstensi; api/routes/extension.ts). services/manual-submit-guard.ts hanya mengimpor konstanta `APPLICATION_STATUSES` dari sini.
 * - Memanggil services/in-app-notifications.service.ts (`createInAppNotification`, `defaultHrefForEvent`). Pengirim Telegram (`Notifier`) dan penyalur kanal pengguna (`UserChannelDispatcher`) disuntikkan pemanggil (services/notifications.service.ts, notification-dispatcher.service.ts).
 *
 * ANALOGI LARAVEL
 * Mirip Listener/Notification Laravel yang dipicu saat status model berubah (`Notification::send($user, new ApplicationStatusChanged($app))`) dengan beberapa channel (telegram, database, mail).
 *
 * DAFTAR ISI
 * - APPLICATION_STATUSES, ApplicationStatus: status resmi.
 * - StatusDb, Notifier, UserChannelDispatcher, NotifyOutcome: antarmuka dan hasil.
 * - HEADLINE, escapeHtml, shouldRedactTelegramMetadata, statusMessage, plainStatusText: perakit pesan.
 * - notifyApplicationStatus: fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa status tidak diambil dari permintaan? Klien bisa memalsukannya dan memicu pengumuman salah; sumber kebenarannya database.
 * 2. Bagaimana mencegah pesan ganda? Log `application_logs` (`action = 'status_notify'`) menyimpan status pengumuman terakhir per lamaran; bila sama, hasilnya `duplicate`.
 * 3. Kenapa judul lowongan disamarkan di Telegram produksi? Satu chat Telegram operator menampung pesan lintas pengguna (audit U5-P1-02); metadata lowongan disamarkan kecuali diizinkan lewat env.
 */
// `createInAppNotification(db, ...)` menulis notifikasi di dalam aplikasi; `defaultHrefForEvent(event)` memberi tautan klik bawaan.
import { createInAppNotification, defaultHrefForEvent } from './in-app-notifications.service.js'

/**
 * Telegram notice for application status changes made from the frontend (marked as sent manually, moved on
 * the board, follow-up marked as done). The worker announces the changes it makes itself
 * (worker/src/lib/applicationStatus.ts); this is the counterpart for changes that never pass the worker.
 *
 * The caller only says WHICH application changed. The status is read from the database (ai_applications,
 * owned by the user), never taken from the request, and an announcement is skipped when the last one for
 * that application already carried the same status.
 *
 * Real status enum: draft, ready, submitted, follow_up, responded, closed ('draft' is never announced).
 */

// APPLICATION_STATUSES: daftar status resmi lamaran (urutan = urutan siklus hidup). `as const` = tuple read-only bertipe literal; `ApplicationStatus` = gabungan 'draft' | 'ready' | ... (`(typeof X)[number]`). Juga dipakai services/extension-runner.ts untuk urutan status.
export const APPLICATION_STATUSES = ['draft', 'ready', 'submitted', 'follow_up', 'responded', 'closed'] as const
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number]

// StatusDb: antarmuka database minimal (`from(tabel)`), cukup untuk query bertingkat; dibuat longgar agar mudah ditiru di tes.
export interface StatusDb {
  from(table: string): any
}

// Notifier: pengirim Telegram yang disuntikkan: `sendTelegram(pesan)` mengembalikan `{ ok, error? }`.
export interface Notifier {
  sendTelegram(message: string): Promise<{ ok: boolean; error?: string }>
}

// HEADLINE: judul pesan per status (Indonesia). `Record<ApplicationStatus, string>` memaksa semua status punya judul.
const HEADLINE: Record<ApplicationStatus, string> = {
  draft: 'Draf',
  ready: 'Siap: formulir terisi, belum dikirim',
  submitted: 'Terkirim',
  follow_up: 'Waktunya follow-up',
  responded: 'Ada respons dari perusahaan',
  closed: 'Ditutup',
}

// escapeHtml: meloloskan karakter HTML (`&`, `<`, `>`) karena Telegram memakai `parse_mode` HTML; mencegah teks lowongan (data luar) merusak atau menyisipkan markup di pesan. Urutan ganti `&` dulu penting agar `&amp;` tidak terganti ulang.
/** Telegram messages use parse_mode HTML (notifications.service.ts). */
export const escapeHtml = (s: unknown): string =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// shouldRedactTelegramMetadata: apakah judul lowongan dan nama perusahaan disamarkan pada pesan Telegram.
//
// Aturan: `TELEGRAM_REDACT_JOB_METADATA` 'true'/'1' = samarkan, 'false'/'0' = jangan; bila kosong, `TELEGRAM_INCLUDE_JOB_METADATA` 'true'/'1' = jangan samarkan; bila keduanya kosong: samarkan hanya di `NODE_ENV=production`.
// Kanal pribadi pengguna (WhatsApp/Email terautentikasi) tetap menerima judul dan perusahaan lengkap.
/**
 * U5-P1-02: Satu `TELEGRAM_CHAT_ID` operator berisiko mengumpulkan judul/perusahaan lamaran lintas pengguna.
 * Di produksi, metadata lamaran pada pesan Telegram disamarkan secara default kecuali `TELEGRAM_INCLUDE_JOB_METADATA=true`,
 * atau bisa dipaksa samarkan di lingkungan mana pun dengan `TELEGRAM_REDACT_JOB_METADATA=true`.
 * Kanal pribadi pengguna (WhatsApp/Email terautentik) tetap menerima judul dan perusahaan lengkap.
 */
export function shouldRedactTelegramMetadata(env: Record<string, string | undefined> = process.env): boolean {
  const forceRedact = (env.TELEGRAM_REDACT_JOB_METADATA ?? '').trim().toLowerCase()
  if (forceRedact === 'true' || forceRedact === '1') return true
  if (forceRedact === 'false' || forceRedact === '0') return false
  const include = (env.TELEGRAM_INCLUDE_JOB_METADATA ?? '').trim().toLowerCase()
  if (include === 'true' || include === '1') return false
  return (env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
}

// statusMessage: menyusun pesan HTML Telegram. Parameter: status, judul, perusahaan, `followUpAt`, `redactMetadata`. Langkah: baris judul dengan emoji dan `<b>` tebal, baris lowongan (atau teks disamarkan), tambahan untuk 'submitted' (tanggal pengingat follow-up, 10 karakter pertama ISO) dan 'follow_up' (instruksi). Digabung dengan `\n`. Semua teks luar melewati `escapeHtml`.
export function statusMessage(p: {
  status: ApplicationStatus
  title?: string | null
  company?: string | null
  followUpAt?: string | null
  /** True menyamarkan judul lowongan & nama perusahaan pada chat Telegram operator bersama (U5-P1-02). */
  redactMetadata?: boolean
}): string {
  const lines = [
    `📌 <b>Applify</b> status lamaran: <b>${escapeHtml(HEADLINE[p.status])}</b>`,
    p.redactMetadata
      ? 'Lowongan: [disamarkan — lihat halaman Lamaran di Applify]'
      : `Lowongan: ${escapeHtml(p.title ?? '?')} @ ${escapeHtml(p.company ?? '?')}`,
  ]
  if (p.status === 'submitted' && p.followUpAt) {
    lines.push(`Pengingat follow-up: ${escapeHtml(p.followUpAt.slice(0, 10))} (follow-up dikirim manual oleh kamu)`)
  }
  if (p.status === 'follow_up') {
    lines.push('Kirim follow-up sendiri ke perusahaan, lalu tandai di halaman Applications.')
  }
  return lines.join('\n')
}

// NotifyOutcome: hasil: `{ sent: true, status }` atau `{ sent: false, reason, detail? }` dengan alasan: not_found, draft, duplicate, send_failed, unknown_status, no_user_channels.
export type NotifyOutcome =
  | { sent: true; status: ApplicationStatus }
  | { sent: false; reason: 'not_found' | 'draft' | 'duplicate' | 'send_failed' | 'unknown_status' | 'no_user_channels'; detail?: string }

// UserChannelDispatcher: penyalur ke kanal pribadi pengguna (WhatsApp, email, ...) yang disuntikkan; mengembalikan daftar kanal yang berhasil. `skipInApp` agar tidak menulis notifikasi dalam-aplikasi dua kali.
export interface UserChannelDispatcher {
  dispatchUserNotification(
    db: StatusDb,
    args: {
      userId: string
      event: 'ready' | 'submitted' | 'follow_up'
      title: string
      plainMessage: string
      skipInApp?: boolean
    }
  ): Promise<{ deliveredChannels: string[] }>
}

// plainStatusText: versi teks polos (tanpa HTML) untuk notifikasi dalam aplikasi dan kanal pribadi: judul, "Lowongan: judul — perusahaan", dan keterangan tambahan sesuai status (tanggal follow-up diformat `toLocaleDateString('id-ID')`). `filter(Boolean)` membuang baris kosong.
function plainStatusText(p: { status: ApplicationStatus; title?: string | null; company?: string | null; followUpAt?: string | null }): string {
  const headline = HEADLINE[p.status]
  const job = [p.title, p.company].filter(Boolean).join(' — ')
  const extra =
    p.status === 'submitted' && p.followUpAt
      ? `Pengingat follow-up dijadwalkan ${new Date(p.followUpAt).toLocaleDateString('id-ID')}.`
      : p.status === 'ready'
        ? 'Cek halaman Persetujuan di Applify untuk meninjau formulir.'
        : p.status === 'follow_up'
          ? 'Saatnya mengirim follow-up atau memeriksa balasan HR.'
          : ''
  return [`Applify: ${headline}`, job ? `Lowongan: ${job}` : '', extra].filter(Boolean).join('\n')
}

// notifyApplicationStatus: fungsi utama.
//
// Parameter: `db`, `notifier` (Telegram), `args` ({ userId, applicationId }), `opts` ({ dispatcher?, skipTelegram? }). Nilai kembali: `NotifyOutcome`.
// Langkah kerja:
// 1. Baca lamaran milik pengguna. Padanan SQL: `SELECT id, user_id, job_id, status, follow_up_scheduled FROM ai_applications WHERE id = ? AND user_id = ?`. Tidak ada = not_found; status tak dikenal = unknown_status; 'draft' = tidak diumumkan.
// 2. Cek duplikat: `SELECT status FROM application_logs WHERE user_id = ? AND action = 'status_notify' AND details @> {application_id} ORDER BY created_at DESC LIMIT 1`; status sama = duplicate.
// 3. Baca judul dan perusahaan lowongan dari `jobs` (bila ada `job_id`).
// 4. Kirim Telegram (kecuali `skipTelegram`), tulis notifikasi dalam-aplikasi, lalu (bila ada dispatcher dan status ready/submitted/follow_up) salurkan ke kanal pribadi; kegagalan dispatcher ditelan (`.catch`).
// 5. Keputusan hasil: jika Telegram dilewati dan tidak ada kanal pengguna = no_user_channels; jika Telegram gagal dan tidak ada kanal pengguna = send_failed; selain itu catat log `status_notify` (INSERT ke `application_logs`) dan kembalikan `sent: true`.
// Efek samping: memanggil Telegram, menulis `user_notifications` dan `application_logs`. Kalau diubah: bila log `status_notify` tidak ditulis, pengguna menerima pengumuman dobel setiap kali endpoint dipanggil ulang.
export async function notifyApplicationStatus(
  db: StatusDb,
  notifier: Notifier,
  args: { userId: string; applicationId: string },
  opts?: { dispatcher?: UserChannelDispatcher; skipTelegram?: boolean }
): Promise<NotifyOutcome> {
  // `.maybeSingle()` = satu baris atau null; syarat `.eq('user_id', ...)` memastikan hanya lamaran milik pengguna ini yang terbaca.
  const { data: app } = await db
    .from('ai_applications')
    .select('id, user_id, job_id, status, follow_up_scheduled')
    .eq('id', args.applicationId)
    .eq('user_id', args.userId)
    .maybeSingle()
  if (!app) return { sent: false, reason: 'not_found' }
  // Cast `as readonly string[]` agar `.includes` menerima status string dari database (tipe luar tidak dijamin).
  if (!(APPLICATION_STATUSES as readonly string[]).includes(app.status)) {
    return { sent: false, reason: 'unknown_status', detail: String(app.status) }
  }
  const status = app.status as ApplicationStatus
  if (status === 'draft') return { sent: false, reason: 'draft' }

  // Same status as the last announcement for this application: nothing new to say.
  const { data: last } = await db
    .from('application_logs')
    .select('status')
    .eq('user_id', args.userId)
    .eq('action', 'status_notify')
    // `.contains` = operator Postgres `@>` (JSONB memuat objek ini): mencari log yang `details`-nya memuat `application_id` lamaran ini.
    .contains('details', { application_id: app.id })
    .order('created_at', { ascending: false })
    .limit(1)
  if (last && last[0]?.status === status) return { sent: false, reason: 'duplicate' }

  const { data: job } = app.job_id
    ? await db.from('jobs').select('title, company').eq('id', app.job_id).maybeSingle()
    : { data: null }

  const htmlMsg = statusMessage({
    status,
    title: job?.title,
    company: job?.company,
    followUpAt: app.follow_up_scheduled,
    redactMetadata: shouldRedactTelegramMetadata(),
  })
  // Bila `skipTelegram`, hasil dipalsukan `{ ok: false, error: 'skipped' }` tanpa memanggil Telegram; `opts?.` aman bila `opts` tidak diberikan.
  const res = opts?.skipTelegram ? { ok: false, error: 'skipped' } : await notifier.sendTelegram(htmlMsg)

  const plainBody = plainStatusText({
    status,
    title: job?.title,
    company: job?.company,
    followUpAt: app.follow_up_scheduled,
  })
  await createInAppNotification(db as any, {
    userId: args.userId,
    event: status,
    title: `Applify: ${HEADLINE[status]}`,
    body: plainBody,
    href: defaultHrefForEvent(status),
    metadata: { application_id: app.id, status },
  })

  let userChannels: string[] = []
  if (opts?.dispatcher && (status === 'ready' || status === 'submitted' || status === 'follow_up')) {
    const out = await opts.dispatcher
      .dispatchUserNotification(db, {
        userId: args.userId,
        event: status,
        title: `Applify: ${HEADLINE[status]}`,
        plainMessage: plainBody,
        skipInApp: true,
      })
      .catch(() => ({ deliveredChannels: [] }))
    userChannels = out.deliveredChannels
  }

  if (opts?.skipTelegram && userChannels.length === 0) {
    return { sent: false, reason: 'no_user_channels' }
  }
  if (!res.ok && userChannels.length === 0) {
    return { sent: false, reason: 'send_failed', detail: res.error }
  }

  await db.from('application_logs').insert({
    user_id: args.userId,
    action: 'status_notify',
    platform: userChannels[0] ?? 'telegram',
    job_id: app.job_id ? String(app.job_id) : null,
    job_title: job?.title ?? null,
    company: job?.company ?? null,
    status,
    details: { application_id: app.id, ...(userChannels.length > 0 ? { channels: userChannels } : {}) },
  })
  return { sent: true, status }
}
