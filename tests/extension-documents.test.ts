// Tes integrasi untuk route GET /api/extension/documents (api/routes/extension): ekstensi mengambil berkas lamaran (CV, surat, transkrip, portofolio) milik pengguna lewat persetujuan yang sudah disetujui.
// Aturan: hanya milik pengguna itu, hanya persetujuan approved dan belum kedaluwarsa atau terpakai, nama berkas aman, batas 5 MB, dan galat storage atau database tidak bocor ke klien. Storage Supabase dan database dipalsukan (STORAGE di bawah). Padanan Laravel: feature test dengan Storage::fake. Jalankan: npx tsx --test tests/extension-documents.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { attachmentFileName, parseProfileDocumentPath } from '../services/extension-documents.js'  // Impor attachmentFileName, parseProfileDocumentPath dari ../services/extension-documents.js
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID, type FakeDbOptions } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID,... dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const OTHER_APPROVAL = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'  // Konstanta data uji OTHER_APPROVAL
const DRAFT_APPROVAL = 'cccccccc-cccc-cccc-cccc-ccccccccccc3'  // Konstanta data uji DRAFT_APPROVAL
const PDF_BYTES = Buffer.from('%PDF-1.4\nCV-BUDI-ASLI\n%%EOF')  // Isi PDF CV palsu
const TRANSCRIPT_BYTES = Buffer.from('%PDF-1.4\nTRANSKRIP\n%%EOF')  // Isi PDF transkrip palsu
const PORTFOLIO_BYTES = Buffer.from('%PDF-1.4\nPORTOFOLIO\n%%EOF')  // Isi PDF portofolio palsu
const COVER_TEXT = 'Dengan hormat,\n\nSaya tertarik pada posisi Backend Engineer di Acme.\n\nHormat saya,\nBudi'  // Konstanta data uji COVER_TEXT

const RESUME_PATH = `${USER_ID}/cv-budi.pdf`  // Konstanta data uji RESUME_PATH
const TRANSCRIPT_PATH = `${USER_ID}/transcript-1732400000000.pdf`  // Konstanta data uji TRANSCRIPT_PATH
const PORTFOLIO_PATH = `${USER_ID}/portfolio-1732400000001.docx`  // Konstanta data uji PORTFOLIO_PATH

// Mengisi database palsu: persetujuan, profil dengan path berkas, dan tabel lain
function seed(extra: Partial<Record<string, any[]>> = {}) {
  return {
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, cover_letter: COVER_TEXT },
      { id: OTHER_APPROVAL, user_id: OTHER_USER_ID, job_id: 'job-1', application_id: 'app-2', status: 'approved', expires_at: FUTURE, cover_letter: 'RAHASIA PENGGUNA LAIN' },
      { id: DRAFT_APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-3', status: 'pending', expires_at: FUTURE, cover_letter: COVER_TEXT },
    ],
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],
    profiles: [
      { id: USER_ID, full_name: 'Budi Santoso', resume_url: RESUME_PATH, transcript_url: TRANSCRIPT_PATH, portfolio_file_url: PORTFOLIO_PATH },
      { id: OTHER_USER_ID, full_name: 'Siti Aminah', resume_url: `${OTHER_USER_ID}/cv-siti.pdf` },
    ],
    ...extra,
  }
}

const STORAGE = {  // Storage palsu: nama objek ke byte berkas
  [`resumes/${RESUME_PATH}`]: PDF_BYTES,
  [`resumes/${TRANSCRIPT_PATH}`]: TRANSCRIPT_BYTES,
  [`resumes/${PORTFOLIO_PATH}`]: PORTFOLIO_BYTES,
  [`resumes/${OTHER_USER_ID}/cv-siti.pdf`]: Buffer.from('%PDF-1.4\nCV-SITI-RAHASIA\n%%EOF'),
}

// Menyiapkan database, aplikasi ekstensi, token, dan pemanggil GET dokumen
async function setup(extra: Partial<Record<string, any[]>> = {}, options: FakeDbOptions = {}) {
  const store = makeExtensionTestDb(seed(extra), { storageObjects: STORAGE, ...options })  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const get = (approvalId: string, kind: string, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>  // Pembantu: GET dokumen dengan token
    app.inject({ method: 'GET', url: `/api/extension/documents/${approvalId}/${kind}`, headers })
  return { store, app, token, get }
}

// -------------------------------------------------------------------------------------------------------------
// Isi dan header
// -------------------------------------------------------------------------------------------------------------

// Tes: resume mengembalikan byte CV, Content-Type PDF, attachment dengan nama aman, no-store
test('documents resume: byte CV pengguna, Content-Type PDF, attachment dengan nama aman, no-store', async () => {
  const { get, store } = await setup()  // Siapkan
  const res = await get(APPROVAL, 'resume')  // Ambil resume
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.rawPayload, PDF_BYTES)  // Cek: res.rawPayload berisi sama persis dengan PDF_BYTES
  assert.equal(res.headers['content-type'], 'application/pdf')  // Cek: res.headers['content-type'] sama dengan 'application/pdf'
  assert.equal(res.headers['content-disposition'], 'attachment; filename="Budi-Santoso-Resume.pdf"')
  assert.equal(res.headers['cache-control'], 'no-store')  // Cek: res.headers['cache-control'] sama dengan 'no-store'
  assert.equal(res.headers['x-content-type-options'], 'nosniff')  // Cek: res.headers['x-content-type-options'] sama dengan 'nosniff'
  assert.deepEqual(store.downloads, [`resumes/${RESUME_PATH}`])  // Cek: store.downloads berisi sama persis dengan [`resumes/${RESUME_PATH}`]
})

// Tes: cover_letter dibuat sebagai PDF dari teks yang disetujui, tanpa membaca storage
test('documents cover_letter: PDF dibuat dari teks yang disetujui, tanpa membaca storage', async () => {
  const { get, store } = await setup()  // Siapkan
  const res = await get(APPROVAL, 'cover_letter')  // Ambil surat
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.headers['content-type'], 'application/pdf')  // Cek: res.headers['content-type'] sama dengan 'application/pdf'
  assert.equal(res.headers['content-disposition'], 'attachment; filename="Budi-Santoso-Cover-Letter.pdf"')
  assert.equal(res.headers['cache-control'], 'no-store')  // Cek: res.headers['cache-control'] sama dengan 'no-store'
  const pdf = res.rawPayload  // Byte PDF respons
  assert.equal(pdf.subarray(0, 8).toString('latin1'), '%PDF-1.4')  // Cek: pdf.subarray(0, 8).toString('latin1') sama dengan '%PDF-1.4'
  assert.ok(pdf.toString('latin1').includes('(Saya tertarik pada posisi Backend Engineer di Acme.) Tj'))
  assert.ok(pdf.toString('latin1').includes('/Title (Cover Letter - Budi Santoso)'))  // Cek: pdf.toString('latin1').includes('/Title (Cover Letter - Budi Santoso)') bernilai benar
  assert.deepEqual(store.downloads, [])  // Cek: store.downloads berisi sama persis dengan []
})

// Tes: transkrip dan portofolio dari kolom profil, tipe MIME mengikuti ekstensi
test('documents transcript dan portfolio: dari kolom profil, tipe MIME mengikuti ekstensi', async () => {
  const { get } = await setup()  // Siapkan
  const t = await get(APPROVAL, 'transcript')  // Ambil transkrip
  assert.equal(t.statusCode, 200)  // Cek: t.statusCode sama dengan 200
  assert.deepEqual(t.rawPayload, TRANSCRIPT_BYTES)  // Cek: t.rawPayload berisi sama persis dengan TRANSCRIPT_BYTES
  assert.equal(t.headers['content-type'], 'application/pdf')  // Cek: t.headers['content-type'] sama dengan 'application/pdf'
  assert.equal(t.headers['content-disposition'], 'attachment; filename="Budi-Santoso-Transcript.pdf"')

  const p = await get(APPROVAL, 'portfolio')  // Ambil portofolio
  assert.equal(p.statusCode, 200)  // Cek: p.statusCode sama dengan 200
  assert.deepEqual(p.rawPayload, PORTFOLIO_BYTES)  // Cek: p.rawPayload berisi sama persis dengan PORTFOLIO_BYTES
  assert.equal(p.headers['content-type'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(p.headers['content-disposition'], 'attachment; filename="Budi-Santoso-Portfolio.docx"')
})

// Tes: nama berkas selalu ASCII aman walau nama pelamar berisi karakter jalur atau tanda petik
test('documents: nama berkas selalu ASCII aman walau nama pelamar berisi karakter jalur, tanda petik, atau non-Latin', async () => {
  const { get } = await setup({  // Siapkan dengan nama aneh
    profiles: [{ id: USER_ID, full_name: 'José "Ñandú" O\'Brien/../x\r\nSet-Cookie: a=b', resume_url: RESUME_PATH }],
  })
  const res = await get(APPROVAL, 'resume')  // Ambil resume
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.match(String(res.headers['content-disposition']), /^attachment; filename="[A-Za-z0-9._-]+"$/)
  assert.equal(res.headers['set-cookie'], undefined)  // Cek: res.headers['set-cookie'] sama dengan undefined
  assert.equal(attachmentFileName('日本語', 'Resume', 'pdf'), 'Resume.pdf')  // Cek: attachmentFileName('日本語', 'Resume', 'pdf') sama dengan 'Resume.pdf'
  assert.equal(attachmentFileName(null, 'Resume', 'pdf'), 'Resume.pdf')  // Cek: attachmentFileName(null, 'Resume', 'pdf') sama dengan 'Resume.pdf'
})

// Tes: parseProfileDocumentPath hanya menerima pola user_id/jenis-angka.pdf atau doc atau docx milik pengguna itu
test('parseProfileDocumentPath: hanya <user_id>/<kind>-<angka>.<pdf|doc|docx> milik pengguna itu', () => {
  assert.deepEqual(parseProfileDocumentPath('transcript', TRANSCRIPT_PATH, USER_ID), { path: TRANSCRIPT_PATH, ext: 'pdf' })
  for (const bad of [  // Daftar path tidak sah
    `${OTHER_USER_ID}/transcript-1.pdf`,
    `${USER_ID}/../${OTHER_USER_ID}/transcript-1.pdf`,
    `${USER_ID}/sub/transcript-1.pdf`,
    `${USER_ID}/portfolio-1.pdf`,
    `${USER_ID}/transcript-1.exe`,
    `${USER_ID}/transcript-abc.pdf`,
    `https://evil.example/${USER_ID}/transcript-1.pdf`,
    `transcript-1.pdf`,
    '',
    null,
    42,
  ]) {
    assert.equal(parseProfileDocumentPath('transcript', bad, USER_ID), null, String(bad))  // Cek: parseProfileDocumentPath('transcript', bad, USER_ID) sama dengan null
  }
})

// -------------------------------------------------------------------------------------------------------------
// Pemilik dan keamanan
// -------------------------------------------------------------------------------------------------------------

// Tes: persetujuan dan berkas pengguna lain tidak bisa diambil (404 document_not_found)
test('documents: persetujuan dan berkas pengguna lain tidak bisa diambil (404 document_not_found), storage tidak disentuh', async () => {
  const { get, store } = await setup()  // Siapkan
  for (const kind of ['resume', 'cover_letter', 'transcript', 'portfolio']) {  // Untuk tiap jenis berkas
    const res = await get(OTHER_APPROVAL, kind)  // Ambil dari persetujuan orang lain
    assert.equal(res.statusCode, 404, kind)  // Cek: res.statusCode sama dengan 404
    assert.equal(res.json().code, 'document_not_found', kind)  // Cek: res.json().code sama dengan 'document_not_found'
    assert.ok(!res.body.includes('RAHASIA'), kind)  // Cek: res.body.includes('RAHASIA') bernilai salah
  }
  assert.deepEqual(store.downloads, [])  // Cek: store.downloads berisi sama persis dengan []
})

// Tes: path profil yang menunjuk folder pengguna lain tidak pernah diunduh (404)
test('documents: path profil yang menunjuk folder pengguna lain tidak pernah diunduh (404)', async () => {
  const { get, store } = await setup({  // Siapkan dengan path ke folder orang lain
    profiles: [
      {
        id: USER_ID,
        full_name: 'Budi',
        resume_url: `${OTHER_USER_ID}/cv-siti.pdf`,
        transcript_url: `${OTHER_USER_ID}/transcript-1.pdf`,
        portfolio_file_url: `${USER_ID}/../${OTHER_USER_ID}/portfolio-1.pdf`,
      },
    ],
  })
  for (const kind of ['resume', 'transcript', 'portfolio']) {  // Untuk tiap jenis berkas
    const res = await get(APPROVAL, kind)  // Ambil
    assert.equal(res.statusCode, 404, kind)  // Cek: res.statusCode sama dengan 404
    assert.equal(res.json().code, 'document_not_found', kind)  // Cek: res.json().code sama dengan 'document_not_found'
  }
  assert.deepEqual(store.downloads, [], 'tidak ada unduhan sama sekali')  // Cek: store.downloads berisi sama persis dengan [] (tidak ada unduhan sama sekali)
})

// Tes: token dicabut ditolak 401 token_revoked, tanpa token 401, token rusak 401
test('documents: token dicabut ditolak (401 token_revoked), tanpa token 401, token rusak 401', async () => {
  const { get, app, token, store } = await setup()  // Siapkan
  assert.equal((await get(APPROVAL, 'resume')).statusCode, 200)  // Cek: (await get(APPROVAL, 'resume')).statusCode sama dengan 200

  const rev = await app.inject({ method: 'POST', url: '/api/extension/revoke-all' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(rev.statusCode, 200)  // Cek: rev.statusCode sama dengan 200
  const blocked = await get(APPROVAL, 'resume')  // Ambil dengan token dicabut
  assert.equal(blocked.statusCode, 401)  // Cek: blocked.statusCode sama dengan 401
  assert.equal(blocked.json().code, 'token_revoked')  // Cek: blocked.json().code sama dengan 'token_revoked'
  assert.ok(!blocked.rawPayload.equals(PDF_BYTES))  // Cek: blocked.rawPayload.equals(PDF_BYTES) bernilai salah
  const downloadsBefore = store.downloads.length  // Jumlah unduhan sebelum
  await get(APPROVAL, 'cover_letter')  // Ambil surat
  assert.equal(store.downloads.length, downloadsBefore)  // Cek: store.downloads.length sama dengan downloadsBefore

  assert.equal((await get(APPROVAL, 'resume', {})).statusCode, 401)  // Cek: (await get(APPROVAL, 'resume', {})).statusCode sama dengan 401
  assert.equal((await get(APPROVAL, 'resume', { authorization: `Bearer ${token}x` })).statusCode, 401)
  assert.equal((await get(APPROVAL, 'resume', { authorization: 'Bearer ext_tok_v1.bukan.token' })).statusCode, 401)
})

// Tes: id persetujuan wajib UUID (400 invalid_id) dan jenis tak dikenal 400 invalid_kind
test('documents: id persetujuan wajib UUID (400 invalid_id) dan jenis tak dikenal 400 invalid_kind', async () => {
  const { get } = await setup()  // Siapkan
  for (const bad of ['123', 'not-a-uuid', '..%2F..%2Fetc', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaZ']) {  // Id tidak sah
    const res = await get(bad, 'resume')  // Ambil
    assert.equal(res.statusCode, 400, bad)  // Cek: res.statusCode sama dengan 400
    assert.equal(res.json().code, 'invalid_id', bad)  // Cek: res.json().code sama dengan 'invalid_id'
  }
  for (const kind of ['passport', 'RESUME', 'cv', 'resume.pdf', '..%2Fresume']) {  // Jenis tidak dikenal
    const res = await get(APPROVAL, kind)  // Ambil
    assert.equal(res.statusCode, 400, kind)  // Cek: res.statusCode sama dengan 400
    assert.equal(res.json().code, 'invalid_kind', kind)  // Cek: res.json().code sama dengan 'invalid_kind'
  }
})

// Tes: belum disetujui 409 not_approved, kedaluwarsa 410, sudah dipakai kirim ditolak
test('documents: persetujuan belum disetujui 409 not_approved, kedaluwarsa 410, sudah dipakai kirim 409 approval_already_used', async () => {
  const { get } = await setup({  // Siapkan
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', status: 'approved', expires_at: FUTURE, cover_letter: COVER_TEXT },
      { id: DRAFT_APPROVAL, user_id: USER_ID, job_id: 'job-1', status: 'pending', expires_at: FUTURE, cover_letter: COVER_TEXT },
      { id: 'dddddddd-dddd-dddd-dddd-ddddddddddd4', user_id: USER_ID, job_id: 'job-1', status: 'approved', expires_at: '2026-11-23T00:00:00Z' },
      { id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee5', user_id: USER_ID, job_id: 'job-1', status: 'approved', expires_at: FUTURE },
    ],
    application_logs: [
      { user_id: USER_ID, job_id: 'job-1', action: 'apply', status: 'success', details: { approval_request_id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee5' } },
    ],
  })
  const pending = await get(DRAFT_APPROVAL, 'resume')  // Persetujuan draf
  assert.equal(pending.statusCode, 409)  // Cek: pending.statusCode sama dengan 409
  assert.equal(pending.json().code, 'not_approved')  // Cek: pending.json().code sama dengan 'not_approved'
  const expired = await get('dddddddd-dddd-dddd-dddd-ddddddddddd4', 'resume')  // Persetujuan kedaluwarsa
  assert.equal(expired.statusCode, 410)  // Cek: expired.statusCode sama dengan 410
  assert.equal(expired.json().code, 'approval_expired')  // Cek: expired.json().code sama dengan 'approval_expired'
  const used = await get('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee5', 'resume')  // Persetujuan sudah dipakai
  assert.equal(used.statusCode, 409)  // Cek: used.statusCode sama dengan 409
  assert.equal(used.json().code, 'approval_already_used')  // Cek: used.json().code sama dengan 'approval_already_used'
})

// -------------------------------------------------------------------------------------------------------------
// Tidak ada berkas, terlalu besar, galat
// -------------------------------------------------------------------------------------------------------------

// Tes: tidak ada berkas menghasilkan 404 document_not_found
test('documents: tidak ada berkas -> 404 document_not_found (CV belum diunggah, surat kosong, objek hilang, kolom belum ada)', async () => {
  const noCv = await setup({ profiles: [{ id: USER_ID, full_name: 'Budi' }] })  // CV belum diunggah
  for (const kind of ['resume', 'transcript', 'portfolio']) {  // Untuk tiap jenis berkas
    const res = await noCv.get(APPROVAL, kind)  // Ambil
    assert.equal(res.statusCode, 404, kind)  // Cek: res.statusCode sama dengan 404
    assert.equal(res.json().code, 'document_not_found', kind)  // Cek: res.json().code sama dengan 'document_not_found'
  }

  const noLetter = await setup({  // Surat kosong
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', status: 'approved', expires_at: FUTURE, cover_letter: '   ' }],
  })
  assert.equal((await noLetter.get(APPROVAL, 'cover_letter')).statusCode, 404)  // Cek: (await noLetter.get(APPROVAL, 'cover_letter')).statusCode sama dengan 404

  const missingObject = await setup({}, { storageObjects: {} })  // Objek storage tidak ada
  const res = await missingObject.get(APPROVAL, 'resume')  // Ambil
  assert.equal(res.statusCode, 404)  // Cek: res.statusCode sama dengan 404
  assert.equal(res.json().code, 'document_not_found')  // Cek: res.json().code sama dengan 'document_not_found'

  const noProfile = await setup({ profiles: [] })  // Profil tidak ada
  assert.equal((await noProfile.get(APPROVAL, 'resume')).statusCode, 404)  // Cek: (await noProfile.get(APPROVAL, 'resume')).statusCode sama dengan 404
  assert.equal((await noProfile.get(APPROVAL, 'cover_letter')).statusCode, 200, 'surat lamaran tidak butuh profil')  // Cek: (await noProfile.get(APPROVAL, 'cover_letter')).statusCode sama dengan 200 (surat lamaran tidak butuh profil)
})

// Tes: lebih dari 5 MB menghasilkan 413 too_large; tepat 5 MB lolos; berkas kosong dianggap tidak ada
test('documents: lebih dari 5 MB -> 413 too_large; tepat 5 MB lolos; berkas kosong dianggap tidak ada', async () => {
  const MB5 = 5 * 1024 * 1024  // Konstanta data uji MB5
  const big = await setup({}, { storageObjects: { [`resumes/${RESUME_PATH}`]: Buffer.alloc(MB5 + 1, 0x41) } })  // Berkas 5 MB lebih satu byte
  const tooBig = await big.get(APPROVAL, 'resume')  // Ambil
  assert.equal(tooBig.statusCode, 413)  // Cek: tooBig.statusCode sama dengan 413
  assert.equal(tooBig.json().code, 'too_large')  // Cek: tooBig.json().code sama dengan 'too_large'

  const exact = await setup({}, { storageObjects: { [`resumes/${RESUME_PATH}`]: Buffer.alloc(MB5, 0x41) } })  // Berkas tepat 5 MB
  const ok = await exact.get(APPROVAL, 'resume')  // Ambil
  assert.equal(ok.statusCode, 200)  // Cek: ok.statusCode sama dengan 200
  assert.equal(ok.rawPayload.length, MB5)  // Cek: ok.rawPayload.length sama dengan MB5

  const empty = await setup({}, { storageObjects: { [`resumes/${RESUME_PATH}`]: Buffer.alloc(0) } })  // Berkas kosong
  assert.equal((await empty.get(APPROVAL, 'resume')).statusCode, 404)  // Cek: (await empty.get(APPROVAL, 'resume')).statusCode sama dengan 404
})

// Tes: gangguan storage menghasilkan 502 generik; teks galat storage dan database tidak pernah sampai ke klien
test('documents: gangguan storage -> 502 generik; teks galat storage dan database tidak pernah sampai ke klien', async () => {
  const storage = await setup({}, { storageDownloadErrors: { [`resumes/${RESUME_PATH}`]: { message: 'connect ECONNRESET 10.0.0.5:5432 secret-token-xyz', statusCode: '500' } } })  // Storage gagal mengunduh
  const res = await storage.get(APPROVAL, 'resume')  // Ambil
  assert.equal(res.statusCode, 502)  // Cek: res.statusCode sama dengan 502
  assert.equal(res.json().code, 'storage_failed')  // Cek: res.json().code sama dengan 'storage_failed'
  assert.ok(!res.body.includes('ECONNRESET') && !res.body.includes('secret-token-xyz') && !res.body.includes('10.0.0.5'))

  const db = await setup({}, { failTables: { profiles: { code: 'XX000', message: 'relation "profiles" kaput: password=hunter2 host=db.internal' } } })  // Database gagal membaca profil
  const dbRes = await db.get(APPROVAL, 'resume')  // Ambil
  assert.equal(dbRes.statusCode, 500)  // Cek: dbRes.statusCode sama dengan 500
  assert.equal(dbRes.json().code, 'profile_lookup_failed')  // Cek: dbRes.json().code sama dengan 'profile_lookup_failed'
  assert.ok(!dbRes.body.includes('hunter2') && !dbRes.body.includes('db.internal') && !dbRes.body.includes('kaput'))
  // Surat lamaran tidak bergantung pada profil: tetap terkirim tanpa nama pelamar.
  const letter = await db.get(APPROVAL, 'cover_letter')
  assert.equal(letter.statusCode, 200)  // Cek: letter.statusCode sama dengan 200
  assert.equal(letter.headers['content-disposition'], 'attachment; filename="Cover-Letter.pdf"')

  const approvals = await setup({}, { failTables: { approval_requests: { code: 'XX000', message: 'boom internal-host' } } })  // Database gagal membaca persetujuan
  const apRes = await approvals.get(APPROVAL, 'resume')  // Ambil
  assert.equal(apRes.statusCode, 500)  // Cek: apRes.statusCode sama dengan 500
  assert.ok(!apRes.body.includes('internal-host') && !apRes.body.includes('boom'))  // Cek: apRes.body.includes('internal-host') && !apRes.body.includes('boom') bernilai salah
})
