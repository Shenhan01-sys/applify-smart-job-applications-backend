// STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
/**
 * Sinyal kehadiran Ekstensi Browser (REQ-056): kapan ekstensi pengguna terakhir terlihat. `POST /api/extension/jobs/claim` (polling
 * ekstensi tiap menit) dan heartbeat menulis `user_automation_settings.extension_last_seen_at`. Worker membacanya
 * (`worker/src/lib/extensionFallback.ts`) untuk memutuskan apakah tugas yang gagal boleh dialihkan ke ekstensi tanpa bertanya.
 *
 * Aman sebelum migrasi (`migrations/DRAFT_2026-12-05_extension_last_seen_at.sql`): kolom belum ada (42703 / PGRST204) tidak pernah
 * menggagalkan klaim atau heartbeat; penulisan dilewati sampai jeda panjang berikutnya lalu dicoba lagi. Penulisan dibatasi satu kali
 * per pengguna per 30 detik supaya polling tidak membanjiri database.
 */

export const EXTENSION_LAST_SEEN_COLUMN = 'extension_last_seen_at'
const SETTINGS_TABLE = 'user_automation_settings'

/** Jeda minimum antara dua penulisan untuk pengguna yang sama. */
export const EXTENSION_PRESENCE_MIN_WRITE_MS = 30_000
/** Ekstensi dianggap tersambung bila terlihat dalam jendela ini (sama dengan worker/src/lib/extensionFallback.ts). */
export const EXTENSION_PRESENCE_WINDOW_MS = 180_000
/** Sesudah kolom ternyata belum ada, jangan coba menulis lagi selama ini (migrasi bisa diterapkan kapan saja). */
export const EXTENSION_PRESENCE_MISSING_COLUMN_BACKOFF_MS = 10 * 60_000

export interface PresenceDb {
  from(table: string): any
}

const lastAttempt = new Map<string, number>()
const MAX_TRACKED_USERS = 5000

function isMissingColumn(err: any): boolean {
  if (!err) return false
  return err.code === '42703' || err.code === 'PGRST204' || new RegExp(EXTENSION_LAST_SEEN_COLUMN, 'i').test(String(err.message ?? ''))
}

/** Hanya untuk tes: kosongkan batas frekuensi. */
export function resetExtensionPresenceThrottle(): void {
  lastAttempt.clear()
}

/**
 * Catat bahwa ekstensi pengguna terlihat sekarang. Mengembalikan true bila sebuah penulisan benar-benar berhasil.
 * Tidak pernah melempar: kegagalan hanya menjadi peringatan atau diam (kolom belum ada).
 */
export async function recordExtensionSeen(db: PresenceDb, userId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const nowMs = now.getTime()
    const prev = lastAttempt.get(userId)
    if (prev !== undefined && nowMs - prev < EXTENSION_PRESENCE_MIN_WRITE_MS) return false
    if (lastAttempt.size >= MAX_TRACKED_USERS) {
      for (const [id, at] of lastAttempt) if (nowMs - at >= EXTENSION_PRESENCE_MIN_WRITE_MS) lastAttempt.delete(id)
    }
    lastAttempt.set(userId, nowMs)
    const iso = now.toISOString()

    const upd = await db.from(SETTINGS_TABLE).update({ [EXTENSION_LAST_SEEN_COLUMN]: iso }).eq('user_id', userId).select('id')
    if (upd?.error) {
      if (isMissingColumn(upd.error)) {
        // Tahan percobaan berikutnya lebih lama: tanggal tulis ditaruh di masa depan sehingga jeda efektifnya BACKOFF.
        lastAttempt.set(userId, nowMs + EXTENSION_PRESENCE_MISSING_COLUMN_BACKOFF_MS - EXTENSION_PRESENCE_MIN_WRITE_MS)
        return false
      }
      console.warn(`[extension-presence] update gagal: ${upd.error.message}`)
      return false
    }
    if (Array.isArray(upd?.data) && upd.data.length > 0) return true

    // Pengguna belum punya baris pengaturan otomasi: dibuat dengan default tabel (pola yang sama dengan saveExtensionAutoUse).
    const ins = await db.from(SETTINGS_TABLE).insert({ user_id: userId, [EXTENSION_LAST_SEEN_COLUMN]: iso }).select('id')
    if (ins?.error) {
      if (!isMissingColumn(ins.error) && ins.error.code !== '23505') console.warn(`[extension-presence] insert gagal: ${ins.error.message}`)
      return false
    }
    return true
  } catch (err: any) {
    console.warn(`[extension-presence] dilewati: ${String(err?.message ?? err)}`)
    return false
  }
}
