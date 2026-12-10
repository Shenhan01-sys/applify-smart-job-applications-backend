// Tes unit untuk services/participant-deletion: penghapusan data peserta (berkas storage, tabel, waitinglist, akun auth) dengan pagar keamanan.
// Jenis: unit dengan klien database palsu buatan sendiri di file ini (DeletionClient). Jalankan: npx tsx --test tests/participant-deletion.test.ts
// Padanan Laravel: tes perintah artisan hapus-pengguna (dry-run lalu --force) dengan Storage::fake dan database sqlite memori.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { USER_TABLES, confirmationPhrase, deleteParticipantData, type DeletionClient } from '../services/participant-deletion.js'  // daftar tabel pengguna, pembuat frasa konfirmasi, fungsi penghapus, dan tipe klien

const U = '11111111-2222-4333-8444-555555555555'  // ID peserta yang dihapus
const OTHER = '99999999-2222-4333-8444-555555555555'  // ID peserta lain yang harus tetap utuh

// Mock: tabel CASCADE ikut hilang bila akun auth dihapus, waitinglist tidak (SET NULL). Dengan database asli urutan hapus ini diatur oleh foreign key.
/** Basis data tiruan: tabel CASCADE ikut hilang saat akun auth dihapus, waitinglist tidak (SET NULL). */
function fakeDb() {
  const rows: Array<{ table: string; user_id?: string | null; id?: string; email?: string }> = []  // penampung baris semua tabel
  for (const owner of [U, OTHER]) {  // dua peserta: U dan OTHER
    rows.push({ table: 'profiles', id: owner })  // satu profil per peserta
    for (const t of ['applications', 'approval_requests', 'user_skills']) rows.push({ table: t, user_id: owner })
  }
  rows.push({ table: 'waitinglist', user_id: U, email: 'peserta@contoh.test' })  // waitinglist peserta U (terhubung user_id dan email)
  rows.push({ table: 'waitinglist', user_id: null, email: 'peserta@contoh.test' })  // waitinglist dengan user_id kosong tetapi email sama
  rows.push({ table: 'waitinglist', user_id: OTHER, email: 'lain@contoh.test' })  // waitinglist peserta lain
  const files: Record<string, string[]> = {  // berkas di dua bucket storage
    resumes: [`${U}/cv.pdf`, `${OTHER}/cv.pdf`],
    'agent-screenshots': [`${U}/job1/a.png`, `${U}/ext-x/b.png`, `${OTHER}/job2/c.png`],
  }
  const auth = new Map([[U, 'peserta@contoh.test'], [OTHER, 'lain@contoh.test']])  // email akun auth
  const calls: string[] = []  // urutan panggilan, dipakai untuk membuktikan urutan hapus
  const match = (r: any, column: string, value: string) => r[column] === value
  const client: DeletionClient = {
    async listFiles(bucket, prefix) { return files[bucket].filter((p) => p.startsWith(prefix)) },  // klien palsu: daftar berkas per awalan
    async removeFiles(bucket, paths) { calls.push(`rm:${bucket}`); files[bucket] = files[bucket].filter((p) => !paths.includes(p)) },  // hapus berkas, catat panggilan
    async countRows(table, column, value) { return rows.filter((r) => r.table === table && match(r, column, value)).length },  // hitung baris per kolom
    async deleteRows(table, column, value) {  // hapus baris, catat panggilan
      calls.push(`del:${table}`)
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].table === table && match(rows[i], column, value)) rows.splice(i, 1)
    },
    async authEmail(id) { return auth.get(id) ?? null },  // email akun auth
    async deleteAuthUser(id) {  // hapus akun auth meniru perilaku CASCADE dan SET NULL
      calls.push('auth')
      auth.delete(id)
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]
        if (r.table === 'waitinglist') { if (r.user_id === id) r.user_id = null; continue }
        if (r.user_id === id || (r.table === 'profiles' && r.id === id)) rows.splice(i, 1)
      }
    },
  }
  return { rows, files, calls, client }
}

// Perilaku: secara bawaan hanya menghitung (dry-run): tidak ada yang dihapus dan laporan tanpa email.
test('bawaan hanya menghitung: tidak ada yang dihapus, laporan tanpa email', async () => {
  const db = fakeDb()
  const r = await deleteParticipantData(db.client, U)  // jalankan tanpa opsi apply
  assert.equal(r.applied, false)  // apply false
  assert.deepEqual(r.files, { resumes: 1, 'agent-screenshots': 2 })  // jumlah berkas yang akan dihapus
  assert.equal(r.rows.applications, 1)  // jumlah baris applications
  assert.equal(r.rows.profiles, 1)
  assert.equal(r.waitinglist, 3, 'baris user_id dan email dihitung (satu baris terhitung dua kali)')  // waitinglist dihitung dua kali karena cocok lewat user_id dan email
  assert.deepEqual(db.calls, [])  // tidak ada panggilan penghapusan
  assert.doesNotMatch(JSON.stringify(r), /@/)  // laporan tidak memuat email
})

// Perilaku: hapus sungguhan menghapus berkas, waitinglist, dan akun; peserta lain utuh; tidak ada sisa.
test('hapus: berkas, waitinglist, akun auth; peserta lain utuh; tanpa sisa', async () => {
  const db = fakeDb()
  const r = await deleteParticipantData(db.client, U, { apply: true, confirmation: confirmationPhrase(U) })  // apply dengan frasa konfirmasi yang benar
  assert.deepEqual(r.leftovers, [])  // tidak ada sisa data
  assert.ok(db.calls.indexOf('rm:resumes') < db.calls.indexOf('auth'), 'berkas dihapus sebelum akun')  // berkas dihapus sebelum akun auth
  assert.ok(db.calls.indexOf('del:waitinglist') < db.calls.indexOf('auth'), 'waitinglist dihapus sebelum email hilang')  // waitinglist dihapus sebelum email hilang
  assert.ok(!db.rows.some((x) => x.user_id === U || x.id === U || x.email === 'peserta@contoh.test'))  // tidak ada baris milik U tersisa
  assert.deepEqual(db.files.resumes, [`${OTHER}/cv.pdf`])  // berkas peserta lain tetap ada
  assert.deepEqual(db.files['agent-screenshots'], [`${OTHER}/job2/c.png`])  // screenshot peserta lain tetap ada
  assert.equal(db.rows.filter((x) => x.user_id === OTHER || x.id === OTHER).length, 5)  // lima baris peserta lain tetap ada
})

// Perilaku: tanpa frasa konfirmasi yang benar penghapusan ditolak sebelum menyentuh apa pun.
test('hapus tanpa frasa konfirmasi yang benar ditolak sebelum menyentuh apa pun', async () => {
  const db = fakeDb()
  await assert.rejects(deleteParticipantData(db.client, U, { apply: true }), /HAPUS-11111111/)  // tanpa frasa: ditolak
  await assert.rejects(deleteParticipantData(db.client, U, { apply: true, confirmation: confirmationPhrase(OTHER) }), /konfirmasi/)  // frasa salah: ditolak
  assert.deepEqual(db.calls, [])  // tidak ada panggilan
})

// Perilaku: user_id bukan UUID ditolak (tidak ada hapus massal lewat string kosong atau pola).
test('user_id bukan UUID ditolak (tidak ada hapus massal lewat string kosong atau pola)', async () => {
  const db = fakeDb()
  for (const bad of ['', '%', `${U}/..`, 'u1']) await assert.rejects(deleteParticipantData(db.client, bad), /UUID/)  // string kosong, wildcard, path traversal, atau id pendek: semua ditolak
})

// Perilaku: daftar tabel mencakup tabel produksi yang memuat data pribadi.
test('daftar tabel mencakup tabel produksi yang memuat data pribadi', () => {
  for (const t of ['approval_requests', 'application_logs', 'user_form_answers', 'user_llm_keys', 'work_experiences', 'education']) {
    assert.ok((USER_TABLES as readonly string[]).includes(t), t)  // tabel penting harus ada di daftar
  }
})
