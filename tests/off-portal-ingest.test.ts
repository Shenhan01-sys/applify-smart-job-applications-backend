// Tes unit + integrasi ringan untuk services/off-portal-ingest.service.ts dan api/routes/jobs.ts (/api/jobs/off-portal/parse): lowongan dari poster/caption di luar portal.
// Jenis: unit murni untuk parser, Fastify app.inject untuk rute, dan pembaca teks untuk draf migrasi SQL. Jalankan: npx tsx --test tests/off-portal-ingest.test.ts
// Padanan Laravel: unit test parser + feature test rute (postJson) + tes yang membaca file migrasi (assertStringContainsString).
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca file draf migrasi sebagai teks
import path from 'node:path'  // path.resolve: bangun path absolut
import { fileURLToPath } from 'node:url'  // ubah URL modul menjadi path file
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { buildPublicationFingerprint, parseOffPortalPosting } from '../services/off-portal-ingest.service.js'  // parser teks poster dan pembuat sidik jari publikasi
import { jobRoutes } from '../api/routes/jobs.js'  // plugin rute lowongan

const __dirname = path.dirname(fileURLToPath(import.meta.url))  // folder tempat file tes ini berada
const DRAFT_SQL_PATH = path.resolve(__dirname, '..', '..', 'database', 'migrations', 'DRAFT_2026-11-26_private_offportal_jobs.sql')  // path draf migrasi privat/RLS

// Perilaku: poster multi-role menghasilkan beberapa posisi dengan source_group_id sama dan sidik jari berbeda.
test('BS-P3-08 & P0-01: poster multi-role menghasilkan beberapa posisi dengan source_group_id sama dan fingerprint deterministik', () => {
  const posterText = [  // teks poster fiktif dengan dua posisi, lokasi, dan tautan WhatsApp
    'PT Nusantara Digital',
    'We Are Hiring:',
    '1. Frontend Engineer',
    '2. QA Automation Engineer',
    'Lokasi: Yogyakarta',
    'Kirim lamaran lewat Google Form atau WhatsApp https://wa.me/6281234567890',
  ].join('\n')

  const parsed = parseOffPortalPosting(  // parser dijalankan dengan tanggal tetap
    {
      rawText: posterText,
      sourceType: 'off_portal_poster',  // jenis sumber poster
      qrUrls: ['https://forms.gle/abc123xyz', 'http://127.0.0.1/admin', 'javascript:alert(1)'],  // tautan QR: satu sah, satu alamat internal, satu skema berbahaya
      sourceGroupId: '11111111-1111-4111-8111-111111111111',  // ID grup sumber tetap
    },
    new Date('2026-11-26T00:00:00Z'),
  )

  assert.equal(parsed.sourceGroupId, '11111111-1111-4111-8111-111111111111')  // ID grup dipakai
  assert.equal(parsed.jobs.length, 2)  // dua posisi
  assert.deepEqual(parsed.jobs.map((j) => j.title), ['Frontend Engineer', 'QA Automation Engineer'])  // judul kedua posisi benar
  assert.equal(parsed.jobs[0].sourceGroupId, parsed.jobs[1].sourceGroupId)  // grup sumber sama
  assert.notEqual(parsed.jobs[0].publicationFingerprint, parsed.jobs[1].publicationFingerprint)  // sidik jari berbeda
  assert.equal(parsed.jobs[0].applyUrl, 'https://forms.gle/abc123xyz')  // tautan lamar dari QR yang sah
  assert.equal(parsed.jobs[0].formProvider, 'google_forms')  // penyedia formulir Google Forms
  assert.equal(parsed.jobs[0].whatsappUrl, 'https://wa.me/6281234567890')  // tautan WhatsApp dari teks
  assert.equal(parsed.jobs[0].location, 'Yogyakarta')  // lokasi Yogyakarta
  assert.deepEqual(parsed.rejectedUrls, ['http://127.0.0.1/admin', 'javascript:alert(1)'])  // dua tautan berbahaya ditolak
  assert.equal(parsed.jobs[0].safety.riskLevel, 'caution')  // tingkat risiko "caution" (waspada)

  // Fingerprint identik untuk masukan yang sama (stabil untuk dedupe).
  const fp2 = buildPublicationFingerprint({  // hitung ulang sidik jari dengan judul berspasi dan huruf kecil
    title: '  frontend engineer ',
    company: parsed.jobs[0].company,
    applyUrl: parsed.jobs[0].applyUrl,
    applyEmail: parsed.jobs[0].applyEmail,
    description: parsed.jobs[0].description,
  })
  assert.equal(fp2, parsed.jobs[0].publicationFingerprint)  // sidik jari sama (dinormalkan)
})

// Perilaku: rute parse wajib login, menolak input kosong, dan mengembalikan pratinjau dengan penilaian risiko.
test('P0-01 rute POST /api/jobs/off-portal/parse: wajib auth, tolak input kosong, kembalikan pratinjau + deteksi anti-scam', async () => {
  const app = Fastify()  // aplikasi Fastify tanpa port
  app.addHook('preHandler', async (req) => {  // pengait yang menaruh pengguna dari header x-test-user (menggantikan middleware auth)
    if (req.headers['x-test-user']) {
      ;(req as any).user = { id: String(req.headers['x-test-user']) }
    }
  })
  await app.register(jobRoutes, { prefix: '/api/jobs' })  // daftarkan rute lowongan
  await app.ready()  // tunggu aplikasi siap
  try {
    const unauth = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { rawText: 'Halo' } })  // tanpa header pengguna
    assert.equal(unauth.statusCode, 401)  // 401 Unauthorized

    const empty = await app.inject({  // isi kosong
      method: 'POST',
      url: '/api/jobs/off-portal/parse',
      headers: { 'x-test-user': 'u1' },
      payload: {},
    })
    assert.equal(empty.statusCode, 400)  // 400 Bad Request

    const ok = await app.inject({  // caption mencurigakan: minta biaya administrasi
      method: 'POST',
      url: '/api/jobs/off-portal/parse',
      headers: { 'x-test-user': 'u1' },
      payload: {
        sourceType: 'off_portal_caption',
        rawText: 'Dibutuhkan Admin Gudang. Wajib bayar biaya administrasi Rp 200.000 ke hr@acme.id',
      },
    })
    assert.equal(ok.statusCode, 200)  // 200 OK
    const body = ok.json()
    assert.equal(body.jobs.length, 1)  // satu lowongan
    assert.equal(body.jobs[0].applyEmail, 'hr@acme.id')  // email lamar terbaca
    assert.equal(body.jobs[0].safety.riskLevel, 'high')  // risiko tinggi (minta uang)
  } finally {
    await app.close()  // aplikasi selalu ditutup
  }
})

// Pembantu: ambil nama perusahaan dari hasil parse baris-baris poster.
function parseCompany(lines: string[]): string {
  return parseOffPortalPosting(
    { rawText: lines.join('\n'), sourceType: 'off_portal_poster' },
    new Date('2026-11-26T00:00:00Z'),
  ).jobs[0].company
}

// Perilaku: baris "CV dan portofolio ke email" bukan nama perusahaan.
test('extractCompany: baris "CV dan portofolio ke email" bukan nama perusahaan', () => {
  for (const sendLine of [  // enam bentuk baris kirim CV
    'CV dan portofolio ke x@y.com',
    'CV & portofolio ke hrd@maju.co.id',
    'CV terbaru kirim ke HRD',
    'CV atau resume Anda',
    'CV lamaran ke hrd@maju.co.id',
    'CV Maju Jaya kirim ke hrd@maju.co.id',
  ]) {
    assert.equal(parseCompany(['Lowongan: Admin', sendLine]), 'Perusahaan (Off-Portal)', sendLine)  // jatuh ke nama bawaan
  }
  // Baris CV pengiriman dilewati, perusahaan sesungguhnya di baris berikutnya tetap terbaca.
  assert.equal(parseCompany(['CV dan portofolio ke x@y.com', 'PT Nusantara Digital']), 'PT Nusantara Digital')  // bila ada baris nama sungguhan, itu yang dipakai
})

// Perilaku: "CV" sebagai badan usaha (CV Maju Jaya) tetap terbaca sebagai perusahaan.
test('extractCompany: CV sebagai badan usaha (CV Maju Jaya) tetap terbaca sebagai perusahaan', () => {
  assert.equal(parseCompany(['CV Maju Jaya', 'Lowongan: Admin']), 'CV Maju Jaya')  // CV Maju Jaya
  assert.equal(parseCompany(['CV. Sinar Terang', 'Lokasi: Solo']), 'CV. Sinar Terang')  // CV. Sinar Terang
  assert.equal(parseCompany(['Perusahaan: CV Karya Bersama']), 'CV Karya Bersama')  // "Perusahaan: ..." dengan awalan CV
  assert.equal(parseCompany(['PT Nusantara Digital', 'Kirim CV ke hrd@x.com']), 'PT Nusantara Digital')  // baris kirim CV diabaikan
})

// Perilaku: draf migrasi privat memuat kolom isolasi dan kebijakan RLS (publik atau milik sendiri).
test('P0-02 draf migrasi privat memuat kolom isolasi dan kebijakan RLS visibility=public OR created_by=auth.uid()', () => {
  const sql = readFileSync(DRAFT_SQL_PATH, 'utf8')  // baca SQL draf
  assert.match(sql, /ADD COLUMN IF NOT EXISTS created_by UUID/)  // kolom created_by
  assert.match(sql, /visibility TEXT NOT NULL DEFAULT 'public'/)  // kolom visibility bawaan public
  assert.match(sql, /source_group_id UUID/)  // kolom source_group_id
  assert.match(sql, /publication_fingerprint TEXT/)  // kolom publication_fingerprint
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/)  // RLS diaktifkan
  assert.match(sql, /visibility = 'public'[\s\S]*created_by = auth\.uid\(\)/)  // kebijakan: public ATAU created_by = pengguna login
})
