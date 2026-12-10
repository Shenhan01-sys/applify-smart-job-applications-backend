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
import type { GuardDb } from './queue-guard.js'  // tipe `GuardDb`: bentuk minimal klien database (hanya tipe, hilang saat kompilasi); di tes diganti database tiruan
// `isUuid(nilai)` dari uuid.ts: memeriksa UUID.
import { isUuid } from './uuid.js'  // `isUuid`: true bila teks berformat UUID; dipakai agar id yang bukan UUID tidak sampai ke Postgres

/**
 * Pusat notifikasi in-app (`public.user_notifications`, audit 47.5 U5-P1-01).
 *
 * Penulisan dan penandaan dibaca hanya dilakukan dari backend (`service_role`), sehingga RLS tetap
 * SELECT-only untuk pemilik. Bila tabel `user_notifications` belum ada di DB (migrasi DRAFT belum
 * dijalankan), seluruh fungsi turun dengan bersih (`migrationPending: true`) tanpa mengganggu alur utama.
 */

// Nama tabel notifikasi. Batas: judul 160 karakter, isi 500 karakter, daftar maksimal 50 item.
export const USER_NOTIFICATIONS_TABLE = 'user_notifications'
const MAX_TITLE_CHARS = 160  // judul notifikasi dipotong maksimal 160 karakter
const MAX_BODY_CHARS = 500  // isi notifikasi dipotong maksimal 500 karakter
const MAX_LIST_LIMIT = 50  // daftar maksimal 50 notifikasi sekali baca (juga batas jumlah id saat menandai dibaca)

// InAppNotificationItem: satu notifikasi: id, event (jenis, mis. 'ready', 'submitted'), judul, isi, tautan internal, `read_at` (null = belum dibaca), `created_at`.
export interface InAppNotificationItem {
  id: string  // id notifikasi (UUID)
  event: string  // jenis kejadian, mis. 'ready' atau 'submitted'
  title: string  // judul singkat
  body: string  // isi pesan
  href: string | null  // tautan internal saat diklik; null bila tak ada
  read_at: string | null  // waktu dibaca; null berarti belum dibaca
  created_at: string  // waktu dibuat (ISO)
}

// InAppNotificationListResult: hasil daftar: `items`, `unreadCount` (jumlah belum dibaca), `migrationPending` (true bila tabel belum ada).
export interface InAppNotificationListResult {
  items: InAppNotificationItem[]  // daftar notifikasi terbaru
  unreadCount: number  // jumlah yang belum dibaca
  migrationPending: boolean  // true bila tabel belum ada (migrasi database belum dijalankan)
}

// isNotificationsTableMissing: true bila galat berarti tabel `user_notifications` belum ada: kode `42P01` (Postgres undefined_table) atau `PGRST205` (PostgREST: tabel tidak ada di schema cache), atau pesan menyebut nama tabel DAN salah satu frasa "does not exist/could not find/schema cache/not found".
// Parameter `error` bertipe `unknown` lalu di-cast agar boleh diakses aman.
export function isNotificationsTableMissing(error: unknown): boolean {
  const err = error as { code?: string; message?: string } | null | undefined  // ubah `error` yang bertipe unknown menjadi bentuk yang boleh diakses
  if (!err) return false  // tidak ada galat: bukan masalah tabel
  const code = String(err.code ?? '')  // kode galat Postgres atau PostgREST (teks kosong bila tak ada)
  if (code === '42P01' || code === 'PGRST205') return true  // `42P01` = undefined_table (Postgres); `PGRST205` = tabel tak ada di schema cache (PostgREST)
  const msg = String(err.message ?? '')  // pesan galat (teks kosong bila tak ada)
  return /user_notifications/i.test(msg) && /(does not exist|could not find|schema cache|not found)/i.test(msg)  // cadangan: pesan menyebut `user_notifications` dan frasa "tidak ada / tidak ditemukan"
}

// sanitizeInternalHref: membersihkan tautan klik. Hanya string yang diawali `/` dan bukan `//` yang diterima (path internal aplikasi seperti `/approvals`); dipotong 120 karakter; selain itu null.
/** Hanya mengizinkan path internal aplikasi (mis. `/approvals`, `/applications`) untuk tautan klik. */
export function sanitizeInternalHref(href: unknown): string | null {
  if (typeof href !== 'string') return null  // bukan teks: tidak ada tautan
  const trimmed = href.trim()  // buang spasi di tepi
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null  // tolak yang tidak diawali `/` (bukan path internal) dan yang diawali `//` (bisa berarti situs lain)
  return trimmed.slice(0, 120)  // terima path internal, maksimal 120 karakter
}

// defaultHrefForEvent: tautan bawaan menurut jenis event: 'ready', 'extension_questions', 'security_code' ke `/approvals`; 'submitted', 'follow_up', 'responded', 'closed' ke `/applications`; selain itu `/dashboard`.
export function defaultHrefForEvent(event: string): string {
  if (event === 'ready' || event === 'extension_questions' || event === 'security_code') return '/approvals'  // notifikasi yang butuh tindakan di halaman persetujuan
  if (event === 'submitted' || event === 'follow_up' || event === 'responded' || event === 'closed') return '/applications'  // notifikasi status lamaran: ke halaman lamaran
  return '/dashboard'  // selain itu ke dasbor
}

// createInAppNotification: menulis satu notifikasi.
//
// Parameter: `db`, `args` ({ userId, event, title, body, href?, metadata?, now? }). Nilai kembali: `{ ok, migrationPending? }`. TIDAK PERNAH melempar galat.
// Langkah: rapikan judul (spasi dirapatkan, `trim`, maks 160) dan isi (`trim`, maks 500); userId/judul/isi kosong = `{ ok: false }`; INSERT ke `user_notifications` dengan `event` (maks 64 karakter, bawaan 'info'), `href` yang sudah disanitasi (atau bawaan menurut event),
// `metadata` (objek atau {}), dan `created_at`. Tabel belum ada = `migrationPending: true`; galat lain = `{ ok: false }`.
// Padanan SQL: `INSERT INTO user_notifications (user_id, event, title, body, href, metadata, created_at) VALUES (...)`.
// Efek samping: menulis database. Kalau diubah: bila `catch` dihapus, kegagalan notifikasi bisa menjatuhkan alur utama (mis. penandaan lamaran terkirim).
export async function createInAppNotification(
  db: GuardDb,  // klien database
  args: {  // data notifikasi:
    userId: string  // pemilik notifikasi
    event: string  // jenis kejadian
    title: string  // judul
    body: string  // isi
    href?: string | null  // tautan internal (opsional)
    metadata?: Record<string, unknown>  // data tambahan bebas (opsional)
    now?: Date  // waktu pembuatan (hanya untuk tes; bawaan sekarang)
  }
): Promise<{ ok: boolean; migrationPending?: boolean }> {  // hasil: `ok`, dan `migrationPending` bila tabel belum ada
  const title = String(args.title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)  // rapikan judul: rapatkan spasi ganda, pangkas, potong 160 karakter
  const body = String(args.body ?? '').trim().slice(0, MAX_BODY_CHARS)  // rapikan isi: pangkas, potong 500 karakter
  if (!args.userId || !title || !body) return { ok: false }  // tanpa pemilik, judul, atau isi: tidak ditulis

  try {  // galat jaringan atau lainnya ditangkap di `catch`
    const { error } = await db.from(USER_NOTIFICATIONS_TABLE).insert({  // padanan SQL: INSERT INTO user_notifications (user_id, event, title, body, href, metadata, created_at) VALUES (...)
      user_id: args.userId,  // pemilik notifikasi
      event: String(args.event || 'info').slice(0, 64),  // jenis kejadian, bawaan 'info', maksimal 64 karakter
      title,  // judul yang sudah dirapikan
      body,  // isi yang sudah dirapikan
      href: sanitizeInternalHref(args.href) ?? defaultHrefForEvent(args.event),  // tautan: pakai tautan klien bila sah (`??` = cadangan bila null), selain itu tautan bawaan menurut jenis kejadian
      metadata: args.metadata && typeof args.metadata === 'object' ? args.metadata : {},  // metadata hanya bila objek, selain itu objek kosong
      created_at: (args.now ?? new Date()).toISOString(),  // waktu pembuatan sebagai teks ISO 8601
    })
    if (error) {  // penulisan gagal
      if (isNotificationsTableMissing(error)) return { ok: false, migrationPending: true }  // tabel belum ada: tandai migrasi tertunda
      return { ok: false }  // galat lain: gagal tanpa melempar galat
    }
    return { ok: true }  // sukses
  } catch (err) {  // galat tak terduga
    if (isNotificationsTableMissing(err)) return { ok: false, migrationPending: true }  // tabel belum ada: tandai migrasi tertunda
    return { ok: false }  // galat lain: gagal tanpa melempar galat
  }
}

// listInAppNotifications: membaca daftar notifikasi terbaru dan jumlah yang belum dibaca.
//
// Parameter: `userId`, `rawLimit` (bawaan 20; dibatasi 1 sampai 50 lewat `Math.max(1, Math.min(50, Math.floor(...)))`; bukan angka terhingga = 20). Nilai kembali: `InAppNotificationListResult`.
// Langkah: dua query PARALEL (`Promise.all`): (1) padanan SQL `SELECT id, event, title, body, href, read_at, created_at FROM user_notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`;
// (2) `SELECT count(*) FROM user_notifications WHERE user_id = ? AND read_at IS NULL` (query kedua dengan `head: true` tidak mengirim baris). Tabel belum ada = daftar kosong dengan `migrationPending`; galat lain dilempar.
// Jumlah belum dibaca diambil dari hitungan database; bila tidak tersedia dihitung dari item yang dimuat.
export async function listInAppNotifications(
  db: GuardDb,  // klien database
  userId: string,  // id pemilik notifikasi
  rawLimit = 20  // jumlah yang diminta, bawaan 20
): Promise<InAppNotificationListResult> {
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit))) : 20  // jepit ke 1..50; bila bukan angka terhingga pakai 20 (`Math.floor` membuang pecahan)
  try {  // galat ditangkap di `catch`
    const [listRes, countRes] = await Promise.all([  // jalankan dua query sekaligus (paralel) dengan `Promise.all`; hasilnya larik dua elemen
      db  // query 1: daftar. Padanan SQL: SELECT id, event, title, body, href, read_at, created_at FROM user_notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?
        .from(USER_NOTIFICATIONS_TABLE)  // tabel notifikasi
        .select('id, event, title, body, href, read_at, created_at')  // kolom yang diambil
        .eq('user_id', userId)  // hanya milik pengguna ini (pagar antar-pengguna)
        .order('created_at', { ascending: false })  // terbaru dulu
        .limit(limit),  // batasi jumlah
      db  // query 2: hitung belum dibaca. Padanan SQL: SELECT COUNT(*) FROM user_notifications WHERE user_id = ? AND read_at IS NULL
        .from(USER_NOTIFICATIONS_TABLE)  // tabel notifikasi
        .select('id', { count: 'exact', head: true })  // `count: 'exact', head: true` = hanya minta jumlah baris, tanpa isi
        .eq('user_id', userId)  // hanya milik pengguna ini
        .is('read_at', null),  // `read_at IS NULL` = belum dibaca
    ])

    if (listRes.error) {  // query daftar gagal
      if (isNotificationsTableMissing(listRes.error)) {  // tabel belum ada: kembalikan daftar kosong dan tandai migrasi tertunda
        return { items: [], unreadCount: 0, migrationPending: true }  // daftar kosong
      }
      throw new Error(listRes.error.message ?? 'failed to list notifications')  // galat lain dilempar ke pemanggil
    }
    if (countRes.error && !isNotificationsTableMissing(countRes.error)) {  // query hitung gagal dan bukan karena tabel hilang: lempar galat
      throw new Error(countRes.error.message ?? 'failed to count unread notifications')  // lempar galat dengan pesan dari database
    }

    const items = (Array.isArray(listRes.data) ? listRes.data : []) as InAppNotificationItem[]  // larik notifikasi (kosong bila bentuk data salah)
    const unreadCount = typeof countRes.count === 'number'  // jumlah belum dibaca dari query hitung bila berupa angka
      ? countRes.count  // jumlah dari server
      : items.filter((item) => !item.read_at).length  // cadangan: hitung sendiri dari daftar yang diambil

    return { items, unreadCount, migrationPending: false }  // kembalikan daftar dan jumlah belum dibaca
  } catch (err) {  // galat tak terduga
    if (isNotificationsTableMissing(err)) {  // tabel belum ada
      return { items: [], unreadCount: 0, migrationPending: true }  // daftar kosong, migrasi tertunda
    }
    throw err  // lempar ulang galat lain
  }
}

// markInAppNotificationsRead: menandai notifikasi dibaca.
//
// Parameter: `userId`, `opts` ({ ids?, all? }), `now`. Nilai kembali: `{ updated, migrationPending }`. Langkah: saring `ids` menjadi UUID string sah (type guard `(id): id is string`) maksimal 50; tanpa `all` dan tanpa id = tidak ada yang dilakukan (updated 0);
// UPDATE `read_at = sekarang` untuk baris pengguna ini yang `read_at` masih null; bila bukan `all`, tambah `.in('id', ids)`. Padanan SQL: `UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL [AND id IN (...)] RETURNING id`.
// Syarat `user_id` memastikan pengguna hanya menandai notifikasinya sendiri. Kalau diubah: bila `.eq('user_id', userId)` dihapus, pengguna bisa menandai notifikasi orang lain (service_role melewati RLS).
export async function markInAppNotificationsRead(
  db: GuardDb,  // klien database
  userId: string,  // id pemilik notifikasi
  opts: { ids?: unknown[]; all?: boolean },  // pilihan: daftar id tertentu, atau `all` untuk semuanya
  now: Date = new Date()  // waktu dibaca (bawaan sekarang)
): Promise<{ updated: number; migrationPending: boolean }> {  // hasil: jumlah baris yang berubah dan penanda migrasi tertunda
  const readAt = now.toISOString()  // waktu dibaca sebagai teks ISO
  const ids = Array.isArray(opts.ids)  // ambil id yang berupa UUID, maksimal 50
    ? opts.ids.filter((id): id is string => typeof id === 'string' && isUuid(id)).slice(0, MAX_LIST_LIMIT)  // buang yang bukan teks UUID
    : []  // bukan larik: daftar kosong

  if (!opts.all && ids.length === 0) {  // bukan "semua" dan tak ada id sah: tidak ada yang diubah
    return { updated: 0, migrationPending: false }  // tidak query ke database
  }

  try {  // galat ditangkap di `catch`
    let query = db  // padanan SQL: UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL [AND id IN (...)]
      .from(USER_NOTIFICATIONS_TABLE)  // tabel notifikasi
      .update({ read_at: readAt })  // isi `read_at` dengan waktu sekarang
      .eq('user_id', userId)  // hanya milik pengguna ini
      .is('read_at', null)  // hanya yang belum dibaca

    if (!opts.all) {  // bila bukan "semua", batasi ke id yang diminta
      query = query.in('id', ids)  // tambah syarat `id IN (...)`
    }

    const { data, error } = await query.select('id')  // jalankan update dan minta id baris yang berubah
    if (error) {  // update gagal
      if (isNotificationsTableMissing(error)) {  // tabel belum ada
        return { updated: 0, migrationPending: true }  // tidak ada yang diubah, migrasi tertunda
      }
      throw new Error(error.message ?? 'failed to mark notifications read')  // galat lain dilempar
    }
    return { updated: Array.isArray(data) ? data.length : 0, migrationPending: false }  // jumlah baris yang berubah
  } catch (err) {  // galat tak terduga
    if (isNotificationsTableMissing(err)) {  // tabel belum ada
      return { updated: 0, migrationPending: true }  // tidak ada yang diubah, migrasi tertunda
    }
    throw err  // lempar ulang galat lain
  }
}
