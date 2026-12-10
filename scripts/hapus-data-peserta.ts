/**
 * Hapus data satu peserta UAT sesudah penelitian.
 *
 *   Lihat dulu (tidak menghapus apa pun):
 *     npx tsx scripts/hapus-data-peserta.ts --user <user_id>
 *   Hapus (tidak bisa dibatalkan):
 *     npx tsx scripts/hapus-data-peserta.ts --user <user_id> --apply --konfirmasi HAPUS-<8 karakter pertama user_id>
 *
 * Butuh SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY di lingkungan. Keluaran hanya berisi jumlah.
 */
import { createClient } from '@supabase/supabase-js'
// Impor fungsi penghapusan dan tipenya dari services/participant-deletion.ts (confirmationPhrase = frasa konfirmasi, deleteParticipantData = proses hapus, DeletionClient = tipe klien).
import { confirmationPhrase, deleteParticipantData, type DeletionClient } from '../services/participant-deletion.js'

// arg: ambil nilai argumen CLI sesudah nama opsi.
function arg(name: string): string | undefined {
  // Cari posisi opsi di process.argv.
  const i = process.argv.indexOf(name)
  // Ada: nilai di sebelahnya; tidak ada: undefined.
  return i >= 0 ? process.argv[i + 1] : undefined
}

// Alamat Supabase dari env.
const url = process.env.SUPABASE_URL
// Kunci service role dari env.
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
// Id pengguna dari opsi --user (kosong bila tidak ada).
const userId = arg('--user') ?? ''
// Mode terapkan hanya bila ada --apply; tanpa itu skrip hanya melaporkan (simulasi).
const apply = process.argv.includes('--apply')
// URL atau kunci kosong:
if (!url || !key) {
  // Cetak galat.
  console.error('SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY wajib diatur.')
  // Keluar dengan kode 2.
  process.exit(2)
}
// Klien Supabase admin tanpa sesi tersimpan.
const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })

// Objek klien yang diberikan ke deleteParticipantData: implementasi nyata untuk storage, tabel, dan Auth.
const client: DeletionClient = {
  // listFiles: daftar semua berkas di bucket dengan awalan folder (rekursif).
  async listFiles(bucket, prefix) {
    // Daftar hasil.
    const out: string[] = []
    // walk: telusuri satu folder.
    const walk = async (dir: string) => {
      // Ambil 100 berkas per putaran sampai habis.
      for (let offset = 0; ; offset += 100) {
        // Panggil API storage list untuk folder itu.
        const { data, error } = await sb.storage.from(bucket).list(dir.replace(/\/$/, ''), { limit: 100, offset })
        // Galat: lempar.
        if (error) throw new Error(`daftar berkas ${bucket} gagal: ${error.message}`)
        // Untuk tiap item:
        for (const item of data ?? []) {
          // Path lengkap item.
          const full = `${dir}${item.name}`
          // Item tanpa id adalah folder: telusuri ke dalam.
          if (item.id === null) await walk(`${full}/`)
          // Berkas biasa: tambahkan ke hasil.
          else out.push(full)
        }
        // Berhenti bila halaman terakhir.
        if (!data || data.length < 100) break
      }
    }
    // Mulai dari awalan folder.
    await walk(prefix)
    // Kembalikan daftar berkas.
    return out
  },
  // removeFiles: hapus berkas dari bucket.
  async removeFiles(bucket, paths) {
    // Panggil API storage remove.
    const { error } = await sb.storage.from(bucket).remove(paths)
    // Galat: lempar.
    if (error) throw new Error(`hapus berkas ${bucket} gagal: ${error.message}`)
  },
  // countRows: hitung baris sebuah tabel untuk satu pengguna.
  async countRows(table, column, value) {
    // Padanan SQL: SELECT COUNT(*) FROM <tabel> WHERE <kolom> = :nilai.
    const { count, error } = await sb.from(table).select('*', { count: 'exact', head: true }).eq(column, value)
    // Galat: lempar.
    if (error) throw new Error(`hitung ${table} gagal: ${error.message}`)
    // Kembalikan jumlah (0 bila null).
    return count ?? 0
  },
  // deleteRows: hapus baris sebuah tabel.
  async deleteRows(table, column, value) {
    // Padanan SQL: DELETE FROM <tabel> WHERE <kolom> = :nilai.
    const { error } = await sb.from(table).delete().eq(column, value)
    // Galat: lempar.
    if (error) throw new Error(`hapus ${table} gagal: ${error.message}`)
  },
  // authEmail: ambil email akun Auth.
  async authEmail(id) {
    // Panggil admin API getUserById.
    const { data, error } = await sb.auth.admin.getUserById(id)
    // Galat atau akun tidak ada: null.
    if (error || !data?.user) return null
    // Kembalikan email.
    return data.user.email ?? ''
  },
  // deleteAuthUser: hapus akun Auth.
  async deleteAuthUser(id) {
    // Panggil admin API deleteUser.
    const { error } = await sb.auth.admin.deleteUser(id)
    // Galat: lempar.
    if (error) throw new Error(`hapus akun auth gagal: ${error.message}`)
  },
}

// try: jalankan penghapusan dan cetak laporan.
try {
  // Panggil deleteParticipantData; tanpa --apply hanya melaporkan. Konfirmasi dari opsi --konfirmasi.
  const report = await deleteParticipantData(client, userId, { apply, confirmation: arg('--konfirmasi') })
  // Tabel yang punya baris.
  const rows = Object.entries(report.rows).filter(([, n]) => n > 0)
  // Cetak id pengguna.
  console.log(`user_id: ${report.userId}`)
  // Cetak mode dan petunjuk frasa konfirmasi.
  console.log(`mode: ${report.applied ? 'HAPUS' : 'lihat saja (tambahkan --apply --konfirmasi ' + confirmationPhrase(report.userId) + ')'}`)
  // Cetak apakah akun Auth ada.
  console.log(`akun auth: ${report.authUserFound ? 'ada' : 'tidak ada'}`)
  // Cetak jumlah berkas per bucket.
  console.log(`berkas: ${Object.entries(report.files).map(([b, n]) => `${b}=${n}`).join(', ')}`)
  // Cetak jumlah baris per tabel.
  console.log(`baris: ${rows.length ? rows.map(([t, n]) => `${t}=${n}`).join(', ') : 'tidak ada'}`)
  // Cetak status waitinglist.
  console.log(`waitinglist: ${report.waitinglist}`)
  // Bila diterapkan: cetak sisa data atau pesan bersih.
  if (report.applied) console.log(report.leftovers.length ? `SISA: ${report.leftovers.join('; ')}` : 'Sisa: tidak ada. Data peserta sudah terhapus.')
  // Keluar dengan kode 0 bila bersih, 1 bila ada sisa.
  process.exit(report.leftovers.length ? 1 : 0)
// Galat tak terduga:
} catch (e: any) {
  // Cetak pesan.
  console.error(String(e?.message ?? e))
  // Keluar dengan kode 1.
  process.exit(1)
}
