/**
 * services/in-app-notifications.service.ts: pusat notifikasi di dalam aplikasi (lonceng notifikasi): menulis, membaca, dan menandai dibaca baris tabel `user_notifications`.
 *
 * PERAN FILE
 * Selain pesan Telegram/WhatsApp/email, Applify menampilkan notifikasi di dalam aplikasi. Penulisan dan penandaan dibaca dilakukan hanya dari backend (kunci service_role), sehingga RLS (Row Level Security Postgres)
 * tetap SELECT-only bagi pemilik. Bila tabel belum ada (migrasi belum dijalankan), semua fungsi turun dengan bersih (`migrationPending: true`) tanpa mengganggu alur utama.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/notifications.ts (prefix /api/notifications): `listInAppNotifications` (daftar + jumlah belum dibaca) dan `markInAppNotificationsRead` (tandai dibaca).
 * - Penulisan: services/application-status.service.ts (`createInAppNotification`, `defaultHrefForEvent`) dan services/notification-dispatcher.service.ts, dipicu saat status lamaran berubah (mis. api/routes/approval.ts rute mark-sent, api/routes/extension.ts report-run).
 * - Memakai `isUuid` dari services/uuid.ts dan tipe `GuardDb` dari services/queue-guard.ts.
 *
 * ANALOGI LARAVEL
 * Mirip database notifications Laravel (`$user->notify(...)`, tabel `notifications`, `$user->unreadNotifications`, `markAsRead()`), dibuat sederhana dengan tabel sendiri.
 *
 * DAFTAR ISI
 * - USER_NOTIFICATIONS_TABLE, MAX_*: konstanta batas.
 * - InAppNotificationItem, InAppNotificationListResult: tipe.
 * - isNotificationsTableMissing, sanitizeInternalHref, defaultHrefForEvent: pembantu.
 * - createInAppNotification, listInAppNotifications, markInAppNotificationsRead: operasi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tautan notifikasi dibatasi path internal? `sanitizeInternalHref` hanya menerima yang berawalan `/` dan bukan `//`; tautan ke situs luar atau skema `//evil.com` ditolak (cegah open redirect/phishing lewat notifikasi).
 * 2. Apa yang terjadi bila tabel belum dimigrasi? Fungsi mengembalikan `migrationPending: true` dan daftar kosong; alur utama (mengirim lamaran) tidak terganggu.
 * 3. Kenapa jumlah belum dibaca memakai query terpisah? `select('id', { count: 'exact', head: true })` meminta hanya hitungan tanpa mengirim baris, sehingga murah walau daftar dibatasi 50.
 */
// Tipe klien database sempit (hanya tipe; hilang saat kompilasi).
import type { GuardDb } from './queue-guard.js'
// `isUuid(nilai)` dari uuid.ts: memeriksa UUID.
import { isUuid } from './uuid.js'

/**
 * Pusat notifikasi in-app (`public.user_notifications`, audit 47.5 U5-P1-01).
 *
 * Penulisan dan penandaan dibaca hanya dilakukan dari backend (`service_role`), sehingga RLS tetap
 * SELECT-only untuk pemilik. Bila tabel `user_notifications` belum ada di DB (migrasi DRAFT belum
 * dijalankan), seluruh fungsi turun dengan bersih (`migrationPending: true`) tanpa mengganggu alur utama.
 */

// Nama tabel notifikasi. Batas: judul 160 karakter, isi 500 karakter, daftar maksimal 50 item.
export const USER_NOTIFICATIONS_TABLE = 'user_notifications'
const MAX_TITLE_CHARS = 160
const MAX_BODY_CHARS = 500
const MAX_LIST_LIMIT = 50

// InAppNotificationItem: satu notifikasi: id, event (jenis, mis. 'ready', 'submitted'), judul, isi, tautan internal, `read_at` (null = belum dibaca), `created_at`.
export interface InAppNotificationItem {
  id: string
  event: string
  title: string
  body: string
  href: string | null
  read_at: string | null
  created_at: string
}

// InAppNotificationListResult: hasil daftar: `items`, `unreadCount` (jumlah belum dibaca), `migrationPending` (true bila tabel belum ada).
export interface InAppNotificationListResult {
  items: InAppNotificationItem[]
  unreadCount: number
  migrationPending: boolean
}

// isNotificationsTableMissing: true bila galat berarti tabel `user_notifications` belum ada: kode `42P01` (Postgres undefined_table) atau `PGRST205` (PostgREST: tabel tidak ada di schema cache), atau pesan menyebut nama tabel DAN salah satu frasa "does not exist/could not find/schema cache/not found".
// Parameter `error` bertipe `unknown` lalu di-cast agar boleh diakses aman.
export function isNotificationsTableMissing(error: unknown): boolean {
  const err = error as { code?: string; message?: string } | null | undefined
  if (!err) return false
  const code = String(err.code ?? '')
  if (code === '42P01' || code === 'PGRST205') return true
  const msg = String(err.message ?? '')
  return /user_notifications/i.test(msg) && /(does not exist|could not find|schema cache|not found)/i.test(msg)
}

// sanitizeInternalHref: membersihkan tautan klik. Hanya string yang diawali `/` dan bukan `//` yang diterima (path internal aplikasi seperti `/approvals`); dipotong 120 karakter; selain itu null.
/** Hanya mengizinkan path internal aplikasi (mis. `/approvals`, `/applications`) untuk tautan klik. */
export function sanitizeInternalHref(href: unknown): string | null {
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null
  return trimmed.slice(0, 120)
}

// defaultHrefForEvent: tautan bawaan menurut jenis event: 'ready', 'extension_questions', 'security_code' ke `/approvals`; 'submitted', 'follow_up', 'responded', 'closed' ke `/applications`; selain itu `/dashboard`.
export function defaultHrefForEvent(event: string): string {
  if (event === 'ready' || event === 'extension_questions' || event === 'security_code') return '/approvals'
  if (event === 'submitted' || event === 'follow_up' || event === 'responded' || event === 'closed') return '/applications'
  return '/dashboard'
}

// createInAppNotification: menulis satu notifikasi.
//
// Parameter: `db`, `args` ({ userId, event, title, body, href?, metadata?, now? }). Nilai kembali: `{ ok, migrationPending? }`. TIDAK PERNAH melempar galat.
// Langkah: rapikan judul (spasi dirapatkan, `trim`, maks 160) dan isi (`trim`, maks 500); userId/judul/isi kosong = `{ ok: false }`; INSERT ke `user_notifications` dengan `event` (maks 64 karakter, bawaan 'info'), `href` yang sudah disanitasi (atau bawaan menurut event),
// `metadata` (objek atau {}), dan `created_at`. Tabel belum ada = `migrationPending: true`; galat lain = `{ ok: false }`.
// Padanan SQL: `INSERT INTO user_notifications (user_id, event, title, body, href, metadata, created_at) VALUES (...)`.
// Efek samping: menulis database. Kalau diubah: bila `catch` dihapus, kegagalan notifikasi bisa menjatuhkan alur utama (mis. penandaan lamaran terkirim).
export async function createInAppNotification(
  db: GuardDb,
  args: {
    userId: string
    event: string
    title: string
    body: string
    href?: string | null
    metadata?: Record<string, unknown>
    now?: Date
  }
): Promise<{ ok: boolean; migrationPending?: boolean }> {
  const title = String(args.title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
  const body = String(args.body ?? '').trim().slice(0, MAX_BODY_CHARS)
  if (!args.userId || !title || !body) return { ok: false }

  try {
    const { error } = await db.from(USER_NOTIFICATIONS_TABLE).insert({
      user_id: args.userId,
      event: String(args.event || 'info').slice(0, 64),
      title,
      body,
      href: sanitizeInternalHref(args.href) ?? defaultHrefForEvent(args.event),
      metadata: args.metadata && typeof args.metadata === 'object' ? args.metadata : {},
      created_at: (args.now ?? new Date()).toISOString(),
    })
    if (error) {
      if (isNotificationsTableMissing(error)) return { ok: false, migrationPending: true }
      return { ok: false }
    }
    return { ok: true }
  } catch (err) {
    if (isNotificationsTableMissing(err)) return { ok: false, migrationPending: true }
    return { ok: false }
  }
}

// listInAppNotifications: membaca daftar notifikasi terbaru dan jumlah yang belum dibaca.
//
// Parameter: `userId`, `rawLimit` (bawaan 20; dibatasi 1 sampai 50 lewat `Math.max(1, Math.min(50, Math.floor(...)))`; bukan angka terhingga = 20). Nilai kembali: `InAppNotificationListResult`.
// Langkah: dua query PARALEL (`Promise.all`): (1) padanan SQL `SELECT id, event, title, body, href, read_at, created_at FROM user_notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`;
// (2) `SELECT count(*) FROM user_notifications WHERE user_id = ? AND read_at IS NULL` (query kedua dengan `head: true` tidak mengirim baris). Tabel belum ada = daftar kosong dengan `migrationPending`; galat lain dilempar.
// Jumlah belum dibaca diambil dari hitungan database; bila tidak tersedia dihitung dari item yang dimuat.
export async function listInAppNotifications(
  db: GuardDb,
  userId: string,
  rawLimit = 20
): Promise<InAppNotificationListResult> {
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit))) : 20
  try {
    const [listRes, countRes] = await Promise.all([
      db
        .from(USER_NOTIFICATIONS_TABLE)
        .select('id, event, title, body, href, read_at, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit),
      db
        .from(USER_NOTIFICATIONS_TABLE)
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .is('read_at', null),
    ])

    if (listRes.error) {
      if (isNotificationsTableMissing(listRes.error)) {
        return { items: [], unreadCount: 0, migrationPending: true }
      }
      throw new Error(listRes.error.message ?? 'failed to list notifications')
    }
    if (countRes.error && !isNotificationsTableMissing(countRes.error)) {
      throw new Error(countRes.error.message ?? 'failed to count unread notifications')
    }

    const items = (Array.isArray(listRes.data) ? listRes.data : []) as InAppNotificationItem[]
    const unreadCount = typeof countRes.count === 'number'
      ? countRes.count
      : items.filter((item) => !item.read_at).length

    return { items, unreadCount, migrationPending: false }
  } catch (err) {
    if (isNotificationsTableMissing(err)) {
      return { items: [], unreadCount: 0, migrationPending: true }
    }
    throw err
  }
}

// markInAppNotificationsRead: menandai notifikasi dibaca.
//
// Parameter: `userId`, `opts` ({ ids?, all? }), `now`. Nilai kembali: `{ updated, migrationPending }`. Langkah: saring `ids` menjadi UUID string sah (type guard `(id): id is string`) maksimal 50; tanpa `all` dan tanpa id = tidak ada yang dilakukan (updated 0);
// UPDATE `read_at = sekarang` untuk baris pengguna ini yang `read_at` masih null; bila bukan `all`, tambah `.in('id', ids)`. Padanan SQL: `UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL [AND id IN (...)] RETURNING id`.
// Syarat `user_id` memastikan pengguna hanya menandai notifikasinya sendiri. Kalau diubah: bila `.eq('user_id', userId)` dihapus, pengguna bisa menandai notifikasi orang lain (service_role melewati RLS).
export async function markInAppNotificationsRead(
  db: GuardDb,
  userId: string,
  opts: { ids?: unknown[]; all?: boolean },
  now: Date = new Date()
): Promise<{ updated: number; migrationPending: boolean }> {
  const readAt = now.toISOString()
  const ids = Array.isArray(opts.ids)
    ? opts.ids.filter((id): id is string => typeof id === 'string' && isUuid(id)).slice(0, MAX_LIST_LIMIT)
    : []

  if (!opts.all && ids.length === 0) {
    return { updated: 0, migrationPending: false }
  }

  try {
    let query = db
      .from(USER_NOTIFICATIONS_TABLE)
      .update({ read_at: readAt })
      .eq('user_id', userId)
      .is('read_at', null)

    if (!opts.all) {
      query = query.in('id', ids)
    }

    const { data, error } = await query.select('id')
    if (error) {
      if (isNotificationsTableMissing(error)) {
        return { updated: 0, migrationPending: true }
      }
      throw new Error(error.message ?? 'failed to mark notifications read')
    }
    return { updated: Array.isArray(data) ? data.length : 0, migrationPending: false }
  } catch (err) {
    if (isNotificationsTableMissing(err)) {
      return { updated: 0, migrationPending: true }
    }
    throw err
  }
}
