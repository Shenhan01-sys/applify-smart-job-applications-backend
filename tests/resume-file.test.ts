// Tes unit untuk services/resume-file (ownResumePath, resumeUrlForUser) dan satu pembaca teks atas api/routes/approval.ts.
// Jenis: unit dengan FakeDb dan penyimpanan (storage) palsu. Jalankan: npx tsx --test tests/resume-file.test.ts
// Padanan Laravel: tes URL bertanda tangan (Storage::temporaryUrl) dengan disk palsu (Storage::fake) dan validasi path milik pengguna.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca source rute sebagai teks
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { ownResumePath, resumeUrlForUser, RESUME_BUCKET, RESUME_URL_TTL_SECONDS } from '../services/resume-file.service.ts'  // pemeriksa path CV milik pengguna, pembuat URL bertanda tangan, nama bucket, dan masa berlaku

const U = '11111111-2222-3333-4444-555555555555'  // ID pengguna fiktif

// Pembantu: bangun database palsu dengan satu profil dan storage palsu yang mencatat setiap permintaan tanda tangan.
function dbWith(resumeUrl: unknown, sign: (path: string, ttl: number) => any = (p) => ({ data: { signedUrl: `https://x.supabase.co/storage/v1/object/sign/resumes/${p}?token=t` }, error: null })) {
  const db = new FakeDb({ profiles: [{ id: U, resume_url: resumeUrl }] }) as any
  const calls: Array<{ bucket: string; path: string; ttl: number }> = []  // daftar panggilan createSignedUrl yang tercatat
  db.storage = {  // storage palsu menggantikan Supabase Storage
    from: (bucket: string) => ({
      createSignedUrl: async (path: string, ttl: number) => {
        calls.push({ bucket, path, ttl })
        return sign(path, ttl)
      },
    }),
  }
  return { db, calls }
}

// Perilaku: path CV hanya sah bila berbentuk <user_id>/<berkas>.pdf|doc|docx milik pengguna itu.
test('ownResumePath: hanya <user_id>/<berkas>.pdf|doc|docx milik pengguna itu', () => {
  assert.equal(ownResumePath(`${U}/cv-1.pdf`, U), `${U}/cv-1.pdf`)  // pdf sah
  assert.equal(ownResumePath(` ${U}/CV_Hans.DOCX `, U), `${U}/CV_Hans.DOCX`)  // spasi dipangkas dan DOCX huruf besar tetap sah
  assert.equal(ownResumePath(`${U}/cv.doc`, U), `${U}/cv.doc`)  // doc sah
  for (const bad of [  // daftar path yang harus ditolak: pengguna lain, subfolder, path traversal, ekstensi lain, URL luar, nilai bukan teks
    `other-user/cv.pdf`,
    `${U}/sub/cv.pdf`,
    `${U}/../x/cv.pdf`,
    `${U}/..pdf`,
    `${U}/.cv.pdf`,
    `${U}/cv.exe`,
    `${U}/cv`,
    `${U}/`,
    'https://example.com/resume/a.pdf',
    '',
    null,
    5,
  ]) assert.equal(ownResumePath(bad, U), null, String(bad))  // semua harus null
  assert.equal(ownResumePath(`${U}/cv.pdf`, ''), null)  // user id kosong: null
})

// Perilaku: path sah ditandatangani di bucket resumes dengan TTL 7 hari.
test('resumeUrlForUser: path sah ditandatangani di bucket resumes dengan TTL 7 hari', async () => {
  const { db, calls } = dbWith(`${U}/cv-1.pdf`)
  const url = await resumeUrlForUser(db, U)  // minta URL untuk pengguna U
  assert.match(url ?? '', /^https:\/\/.*\/resumes\/.*cv-1\.pdf\?token=t$/)  // URL berisi bucket, nama berkas, dan token
  assert.deepEqual(calls, [{ bucket: RESUME_BUCKET, path: `${U}/cv-1.pdf`, ttl: RESUME_URL_TTL_SECONDS }])  // panggilan ke storage memakai bucket, path, dan TTL yang benar
  assert.equal(RESUME_URL_TTL_SECONDS, 604800)  // TTL 604800 detik = 7 hari
})

// Perilaku: tanpa CV, path orang lain, URL lama, atau galat apa pun: hasilnya null dan tidak meminta tanda tangan.
test('resumeUrlForUser: tanpa CV, path milik orang lain, URL lama, atau galat menghasilkan null tanpa menandatangani', async () => {
  for (const v of [null, '', 'https://example.com/resume/a.pdf', `other/cv.pdf`]) {
    const { db, calls } = dbWith(v)
    assert.equal(await resumeUrlForUser(db, U), null, String(v))  // hasil null
    assert.equal(calls.length, 0)  // storage tidak dipanggil
  }
  // profil tidak ada
  const none = dbWith(`${U}/cv.pdf`)
  assert.equal(await resumeUrlForUser(none.db, 'pengguna-lain'), null)  // minta CV pengguna lain: null
  // baca profil gagal
  const fail = dbWith(`${U}/cv.pdf`)
  fail.db.failOn('profiles', 'select')
  assert.equal(await resumeUrlForUser(fail.db, U), null)  // galat select pada profil: null
  // penandatanganan gagal, melempar, atau bukan https
  assert.equal(await resumeUrlForUser(dbWith(`${U}/cv.pdf`, () => ({ data: null, error: { message: 'Object not found' } })).db, U), null)  // storage membalas galat: null
  assert.equal(await resumeUrlForUser(dbWith(`${U}/cv.pdf`, () => { throw new Error('net') }).db, U), null)  // storage melempar galat jaringan: null
  assert.equal(await resumeUrlForUser(dbWith(`${U}/cv.pdf`, () => ({ data: { signedUrl: 'http://x/cv.pdf' }, error: null })).db, U), null)  // URL bukan https: ditolak
})

// Perilaku (pembaca teks): resume_url diambil dari profil di server, bukan dari body yang dikirim klien.
test('POST /api/approvals: resume_url diambil dari profil di server, bukan dari body klien', () => {
  const src = readFileSync(new URL('../api/routes/approval.ts', import.meta.url), 'utf8')  // baca source rute persetujuan
  const post = src.slice(src.indexOf("app.post('/'"), src.indexOf("app.post('/:id/approve'"))  // ambil blok handler POST utama
  const destructure = post.slice(post.indexOf('const {'), post.indexOf('} = request.body as any'))  // ambil bagian destructuring body
  assert.doesNotMatch(destructure, /resume_url/)  // body tidak boleh memuat resume_url
  assert.match(post, /const resume_url = await resumeUrlForUser\(supabase as any, userId\)/)  // server memanggil resumeUrlForUser
  assert.match(post, /\n\s+resume_url,\n/)  // resume_url ikut dipakai dari variabel server
})
