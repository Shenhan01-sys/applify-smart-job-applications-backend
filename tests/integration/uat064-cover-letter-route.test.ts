// Sumber yang diuji: api/routes/ai.ts, services/ai-pipeline.service.ts (diganti stub), dan penjaga klaim. Jenis: integrasi ringan (Fastify inject + FakeDb). Jalankan dengan `npx tsx --test` pada file ini.
// Tes integrasi: rute POST /api/ai/cover-letter memuat pengalaman kerja dan pendidikan milik user yang login sebelum teks AI dijaga.
// Konsep: stub = fungsi pengganti sementara (di sini generateCoverLetter dibajak lalu dikembalikan di finally), padanan `$this->mock()` di Laravel.
import { test } from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import Fastify from 'fastify'  // Fastify: server uji
import { aiRoutes } from '../../api/routes/ai.ts'  // rute AI
import { aiPipelineService } from '../../services/ai-pipeline.service.ts'  // service pipeline AI (fungsi generateCoverLetter dibajak)
import { FakeDb } from '../helpers/fakeDb.ts'  // FakeDb

// Perilaku: rute memuat data kerja dan pendidikan dari database (bukan dari klien), menjaga klaim, tidak menulis ke database, dan dijawab 502 bila datanya tidak dapat dimuat.
// Dicegah: klien memalsukan riwayat untuk memaksa AI membuat klaim palsu, atau data milik user lain ikut terbaca.
test('UAT-064: HTTP cover-letter loads authenticated work and education before guarding output', async () => {
  const db = new FakeDb({  // FakeDb: pengalaman user u1 dan u2, pendidikan u1
    work_experiences: [
      { user_id: 'u1', role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { user_id: 'u1', role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
      { user_id: 'u2', role_title: 'Software Engineer', start_date: '2010-01-01', end_date: '2025-01-01' },
    ],
    education: [{ user_id: 'u1', degree: 'B.Sc.', is_current: true, end_year: null }],
  })
  const app = Fastify()  // server uji
  app.addHook('preHandler', async (req) => { (req as any).user = { id: 'u1' } })  // hook auth palsu: user u1
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }  // guard palsu: kuota selalu cukup
  await app.register(aiRoutes, { prefix: '/api/ai', guard, db } as any)  // daftarkan rute AI dengan db palsu
  const original = aiPipelineService.generateCoverLetter  // simpan generator asli
  let facts: any  // penampung fakta klaim
  let total: unknown  // penampung total tahun
  ;(aiPipelineService as any).generateCoverLetter = async (input: any) => {  // ganti generator AI dengan stub
    facts = input.userProfile.claimFacts  // tangkap fakta klaim yang dikirim ke AI
    total = input.userProfile.yearsOfExperience  // tangkap total tahun
    return { text: 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems.', warnings: [], language: 'en', model: 'test' }  // stub menjawab surat yang melebih-lebihkan
  }
  try {  // try/finally: generator dipulihkan
    const res = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: { jobTitle: 'QA', company: 'Example', jobDescription: '', userProfile: { yearsOfExperience: '3', claimFacts: { experience: { totalYears: 50, relevantYears: 50 }, currentDegrees: [] } } } })  // kirim request surat lamaran
    assert.equal(res.statusCode, 200, res.body)  // harapan: 200
    assert.match(res.json().coverLetter, /about 1 year of work experience/)  // harapan: pengalaman dikoreksi 1 tahun
    assert.match(res.json().coverLetter, /currently pursuing a B\.Sc\./)  // harapan: gelar sedang ditempuh
    assert.ok(facts.experience.relevantYears < 1.01)  // harapan: tahun relevan di fakta di bawah 1,01
    assert.deepEqual(facts.currentDegrees, ['B.Sc.'])  // harapan: gelar berjalan terdeteksi
    assert.equal(total, '3')  // harapan: total tahun mentah '3'
    assert.equal(db.writes.length, 0)  // harapan: tidak ada tulisan ke database
    db.failOn('work_experiences', 'select')  // paksa gagal baca pengalaman kerja
    db.failOn('education', 'select')  // paksa gagal baca pendidikan
    const unavailable = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: {  // kirim ulang dengan data dari klien
      jobTitle: 'QA', company: 'Example', jobDescription: '',
      userProfile: { education: [{ degree: 'B.Sc.', end_year: 2020 }], work_experiences: [{ role_title: 'Software Engineer', start_date: '2010-01-01', end_date: '2025-01-01' }] },
    } })
    assert.equal(unavailable.statusCode, 502)  // harapan: 502 (data tak dapat diverifikasi)
  } finally {  // finally
    aiPipelineService.generateCoverLetter = original  // pulihkan generator asli
    await app.close()  // tutup server
  }
})

// Perilaku: fallback memakai data yang dikirim klien; tanpa data pendidikan, klaim gelar ditolak 502 unsupported_claims.
test('UAT-064: fallback uses supplied rows; absent education rejects unsupported degree claim', async () => {
  const app = Fastify()  // server uji
  app.addHook('preHandler', async (req) => { (req as any).user = { id: 'u1' } })  // hook auth palsu
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }  // guard palsu
  await app.register(aiRoutes, { prefix: '/api/ai', guard })  // daftarkan rute tanpa db
  const original = aiPipelineService.generateCoverLetter  // simpan generator asli
  ;(aiPipelineService as any).generateCoverLetter = async () => ({ text: 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems.', warnings: [], language: 'en', model: 'test' })  // stub generator
  const profile = {  // profil dari klien
    work_experiences: [{ role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' }],
    education: [{ degree: 'B.Sc.', is_current: true, end_year: null }],
  }
  try {  // try/finally
    const request = (userProfile: unknown) => app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: { jobTitle: 'QA', company: 'Example', jobDescription: '', userProfile } })  // helper request
    const ok = await request(profile)  // kirim profil lengkap
    assert.equal(ok.statusCode, 200, ok.body)  // harapan: 200
    assert.match(ok.json().coverLetter, /about 1 year/)  // harapan: pengalaman 1 tahun
    assert.match(ok.json().coverLetter, /currently pursuing a B\.Sc\./)  // harapan: gelar sedang ditempuh
    const unknown = await request({})  // kirim profil kosong
    assert.equal(unknown.statusCode, 502)  // harapan: 502
    assert.equal(unknown.json().code, 'unsupported_claims')  // harapan: kode unsupported_claims
  } finally {
    aiPipelineService.generateCoverLetter = original  // pulihkan generator
    await app.close()  // tutup server
  }
})
