// FILE TES: tests/approval-answers.test.ts. Menguji penyusunan jawaban pada kartu persetujuan: services/approval-answers.service.ts (buildApprovalAnswers, prepareApprovalAnswers, confidenceLevel,
// coverLetterFromApplication, sanitizeClientAnswers) dan services/form-autofill.service.ts. Jenis: tes integrasi tanpa jaringan; AI selalu diganti (jawaban asli diblokir), DB palsu FakeDb.
// Cara menjalankan: `npx tsx --test tests/approval-answers.test.ts`. Konsep: tiap jawaban punya sumber (rule, profile, ai, default), tingkat keyakinan (confidence), dan penanda needs_review. Jawaban AI selalu ditandai untuk dicek manusia.
// Padanan Laravel: unit test service dengan Http::fake untuk AI dan factory untuk pengaturan pengguna.
import { test, afterEach } from 'node:test'  // test dan afterEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // pipeline AI (generateAnswer diganti)
import { formAutofillService } from '../services/form-autofill.service.ts'  // layanan isian formulir
import {  // fungsi penyusun jawaban yang diuji
  buildApprovalAnswers,  // Impor buildApprovalAnswers
  confidenceLevel,  // Impor confidenceLevel
  coverLetterFromApplication,  // Impor coverLetterFromApplication
  prepareApprovalAnswers,  // Impor prepareApprovalAnswers
  sanitizeClientAnswers,  // Impor sanitizeClientAnswers
} from '../services/approval-answers.service.ts'  // Sumber impor: ../services/approval-answers.service.ts

// AI is always replaced: no OpenRouter or Groq request leaves the machine in these tests. Outside a test
// that installs its own mock, a call to the real AI throws instead of going to the network.
const blockRealAI = async () => {  // AI asli diblokir: tidak ada permintaan jaringan
  throw new Error('real AI call blocked in tests')  // galat bila dipanggil
}
;(aiPipelineService as any).generateAnswer = blockRealAI  // pasang pemblokir
let aiCalls = 0  // penghitung panggilan AI
const mockAI = (impl: () => Promise<string>) => {  // pembantu: pasang tiruan AI dengan perilaku tertentu
  aiCalls = 0  // reset penghitung
  ;(aiPipelineService as any).generateAnswer = async () => {  // ganti generateAnswer
    aiCalls++  // hitung
    return impl()  // jalankan perilaku tiruan
  }
}
afterEach(() => {  // sesudah tiap tes pulihkan pemblokir
  ;(aiPipelineService as any).generateAnswer = blockRealAI  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
})

const fullSettings = {  // pengaturan pengguna lengkap uji
  first_name: 'Budi',
  last_name: 'Uji',
  phone_number: '+628111111111',
  current_city: 'Yogyakarta',
  years_of_experience: '3',
  desired_salary: 9000000,
  notice_period: 30,
  // huruf kecil = pilihan pengguna di Pengaturan Agen; "No" persis adalah nilai bawaan database (applicant-fallbacks.ts)
  require_visa: 'no',
  linkedin_url: 'https://linkedin.example/in/budi',
}
// Lowongan di luar negara pelamar supaya kartu sponsor visa ikut (UAT-049); lowongan lokal diuji di tests/country-bound-cards.test.ts.
const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.', location: 'Singapore' }  // lowongan di luar negara pelamar supaya kartu visa ikut
const profile = { email: 'budi@contoh.test', skills: ['TypeScript'] }  // profil uji

const byQuestion = (rows: Awaited<ReturnType<typeof buildApprovalAnswers>>, part: string) => {  // pembantu: cari baris jawaban menurut potongan pertanyaan
  const r = rows.find((x) => x.question.includes(part))  // cari
  assert.ok(r, `pertanyaan "${part}" tidak ditemukan`)  // pastikan ada
  return r!
}

// Kasus: confidenceLevel: di atas 0,8 tinggi; 0,5 sampai 0,8 sedang; di bawah 0,5 rendah.
test('confidenceLevel: >0,8 tinggi; 0,5 sampai 0,8 sedang; <0,5 rendah', () => {
  assert.equal(confidenceLevel(0.99), 'high')  // 0,99 tinggi
  assert.equal(confidenceLevel(0.81), 'high')  // 0,81 tinggi
  assert.equal(confidenceLevel(0.8), 'medium')  // 0,8 sedang
  assert.equal(confidenceLevel(0.75), 'medium')  // 0,75 sedang
  assert.equal(confidenceLevel(0.5), 'medium')  // 0,5 sedang
  assert.equal(confidenceLevel(0.49), 'low')  // 0,49 rendah
  assert.equal(confidenceLevel(0), 'low')  // nol rendah
  assert.equal(confidenceLevel(Number.NaN), 'low')  // NaN rendah
})

// Kasus: data lengkap: jawaban aturan berkeyakinan tinggi dan tidak ditandai; jawaban AI ditandai.
test('data lengkap: jawaban aturan tetap berkeyakinan tinggi dan tidak ditandai; jawaban AI ditandai', async () => {
  mockAI(async () => 'Saya tertarik karena stack-nya cocok.')  // AI menjawab
  const rows = await buildApprovalAnswers({ settings: fullSettings, profile, job })  // susun jawaban
  assert.equal(rows.length, 11)  // sebelas kartu

  const name = byQuestion(rows, 'Nama lengkap')  // kartu nama
  assert.equal(name.answer, 'Budi Uji')  // nama lengkap
  assert.equal(name.source, 'rule')  // sumber aturan
  assert.ok(name.confidence > 0.8)  // keyakinan tinggi
  assert.equal(name.needs_review, false)  // tidak ditandai

  assert.equal(byQuestion(rows, 'Email').answer, 'budi@contoh.test')  // email
  assert.equal(byQuestion(rows, 'Kota domisili').answer, 'Yogyakarta')  // kota
  assert.equal(byQuestion(rows, 'Butuh sponsor visa').answer, 'No')  // visa

  const why = byQuestion(rows, 'Mengapa tertarik')  // kartu Mengapa tertarik
  assert.equal(why.source, 'ai')  // sumber AI
  assert.equal(why.confidence, 0.75)  // keyakinan 0,75
  assert.equal(why.needs_review, true, 'jawaban AI selalu ditandai untuk dicek')  // jawaban AI selalu ditandai
  assert.equal(aiCalls, 1, 'hanya satu pertanyaan yang memanggil AI')  // hanya satu pertanyaan memanggil AI
})

// Kasus: jawaban AI tetap ditandai walau pengguna mematikan pause_at_failed_question.
test('AI selalu ditandai walau pengguna mematikan pause_at_failed_question', async () => {
  mockAI(async () => 'Jawaban AI.')  // AI menjawab
  const rows = await buildApprovalAnswers({  // susun jawaban dengan opsi mati
    settings: { ...fullSettings, pause_at_failed_question: false },
    profile,
    job,
  })
  assert.equal(byQuestion(rows, 'Mengapa tertarik').needs_review, true)  // tetap ditandai
})

// Kasus: data sumber kosong: jawaban dikosongkan, keyakinan 0, wajib dicek (tidak ada nilai bawaan palsu).
test('data sumber kosong: jawaban dikosongkan, keyakinan 0, wajib dicek (tidak ada nilai bawaan palsu)', async () => {
  mockAI(async () => 'x')  // AI menjawab
  const rows = await buildApprovalAnswers({ settings: {}, profile: { email: null }, job })  // semua sumber kosong
  for (const part of ['Nama lengkap', 'Email', 'Nomor telepon', 'Kota domisili', 'Negara', 'Total pengalaman', 'Ekspektasi gaji', 'notice', 'sponsor visa', 'LinkedIn']) {  // pertanyaan yang harus kosong
    const r = byQuestion(rows, part)  // baris
    assert.equal(r.answer, '', part)  // jawaban kosong
    assert.equal(r.confidence, 0, part)  // keyakinan nol
    assert.equal(r.needs_review, true, part)  // wajib dicek
  }
})

// Kasus: kota kosong tidak lagi diisi dari kata terakhir judul lowongan.
test('kota kosong tidak lagi diisi dari kata terakhir judul lowongan', async () => {
  const res = await formAutofillService.fillField(  // isi kolom Current city tanpa data
    { type: 'text', label: 'Current city' },
    { jobTitle: 'Senior Backend Engineer', company: 'X', jobDescription: '', userSettings: {}, userProfile: {} }
  )
  assert.equal(res.value, '')  // nilai kosong
  assert.equal(res.confidence, 0)  // keyakinan nol
})

// Kasus: AI gagal: pertanyaan itu jatuh ke jawaban bawaan berkeyakinan rendah, bukan galat.
test('AI gagal: pertanyaan itu jatuh ke jawaban bawaan berkeyakinan rendah, bukan error', async () => {
  mockAI(async () => {  // AI melempar galat
    throw new Error('semua model gagal')
  })
  const rows = await buildApprovalAnswers({ settings: fullSettings, profile, job })  // susun jawaban
  const why = byQuestion(rows, 'Mengapa tertarik')  // kartu Mengapa tertarik
  assert.equal(why.source, 'default')  // sumber default
  assert.equal(why.confidence, 0.3)  // keyakinan 0,3
  assert.equal(why.needs_review, true)  // wajib dicek
  assert.equal(confidenceLevel(why.confidence), 'low')  // tingkat rendah
})

// Kasus: use_ai=false: AI tidak dipanggil.
test('use_ai=false: AI tidak dipanggil', async () => {
  mockAI(async () => 'x')  // pasang tiruan
  await buildApprovalAnswers({ settings: { ...fullSettings, use_ai: false }, profile, job })  // susun jawaban dengan AI dimatikan
  assert.equal(aiCalls, 0)  // tidak ada panggilan AI
})

// Kasus: nama perusahaan di label tidak memicu aturan kata kunci (GoPay, Real Estate).
test('nama perusahaan di label tidak memicu aturan kata kunci (GoPay, Real Estate)', async () => {
  mockAI(async () => 'AI')  // pasang tiruan
  for (const company of ['GoPay', 'Real Estate Group']) {  // dua nama perusahaan yang mengandung kata pemicu
    const rows = await buildApprovalAnswers({ settings: fullSettings, profile, job: { ...job, company } })  // susun jawaban
    assert.equal(byQuestion(rows, 'Mengapa tertarik').source, 'ai', company)  // tetap dijawab AI
  }
})

// Kasus: pengisi yang melempar galat: jawaban kosong dan ditandai, daftar tetap lengkap.
test('filler yang melempar: jawaban kosong dan ditandai, daftar tetap lengkap', async () => {
  const rows = await buildApprovalAnswers({ settings: fullSettings, profile, job }, async () => {  // pengisi yang selalu melempar
    throw new Error('boom')
  })
  assert.equal(rows.length, 11)  // tetap sebelas kartu
  assert.ok(rows.every((r) => r.needs_review && r.answer === ''))  // semua kosong dan ditandai
})

// Kasus: prepareApprovalAnswers membaca pengaturan dari database dan tidak pernah melempar.
test('prepareApprovalAnswers: baca pengaturan dari database dan tidak pernah melempar', async () => {
  mockAI(async () => 'AI')  // pasang tiruan
  const db = new FakeDb({  // DB palsu dengan pengaturan, skill, lowongan
    user_automation_settings: [{ user_id: 'u1', ...fullSettings }],
    user_skills: [{ user_id: 'u1', name: 'TypeScript' }],
    jobs: [{ id: 'j1', description: 'Bangun API.', location: 'Singapore' }],
  })
  const rows = await prepareApprovalAnswers(db, { userId: 'u1', email: 'budi@contoh.test', jobId: 'j1', jobTitle: 'BE', company: 'C' })  // siapkan jawaban
  assert.equal(rows.length, 11)  // sebelas kartu
  assert.equal(byQuestion(rows, 'Nama lengkap').answer, 'Budi Uji')  // nama dari pengaturan

  const broken = { from: () => { throw new Error('db down') } }  // DB yang melempar
  assert.deepEqual(await prepareApprovalAnswers(broken as any, { userId: 'u1', jobTitle: 'BE', company: 'C' }), [])  // hasil daftar kosong, tidak melempar
})

// Kasus: Profil mengisi kolom Pengaturan Otomasi yang kosong dengan sumber profile; Pengaturan Otomasi yang terisi tetap menang.
test('Profil mengisi kolom Pengaturan Otomasi yang kosong; sumber "profile"; Pengaturan Otomasi tetap menang', async () => {
  mockAI(async () => 'AI')  // pasang tiruan
  const profileRow = {  // baris profil uji
    full_name: 'Hans Gunawan',
    location: 'Yogyakarta, Indonesia',
    experience_years: 2,
    phone: '+6281234567890',
    linkedin_url: 'https://linkedin.example/in/hans',
    portfolio_url: 'https://hans.example',
  }
  // Pengaturan Otomasi kosong: semuanya dari Profil, email dari akun.
  const rows = await buildApprovalAnswers({ settings: {}, profileRow, profile: { email: 'hans@contoh.test' }, job })  // susun jawaban
  const name = byQuestion(rows, 'Nama lengkap')  // kartu nama
  assert.equal(name.answer, 'Hans Gunawan')  // nama dari Profil
  assert.equal(name.source, 'profile')  // sumber profile
  assert.equal(name.needs_review, false)  // tidak perlu dicek
  assert.equal(byQuestion(rows, 'Email').source, 'rule')  // email dari akun: sumber rule
  assert.equal(byQuestion(rows, 'Email').answer, 'hans@contoh.test')  // alamat email
  assert.equal(byQuestion(rows, 'Nomor telepon').answer, '+6281234567890')  // telepon dari Profil
  const city = byQuestion(rows, 'Kota domisili')  // kota diturunkan dari lokasi
  assert.equal(city.answer, 'Yogyakarta')  // kota
  assert.equal(city.source, 'profile')  // sumber profile
  assert.equal(city.confidence, 0.75)  // keyakinan 0,75
  assert.equal(city.needs_review, true, 'kota diturunkan dari teks bebas: dicek pengguna')  // perlu dicek karena dari teks bebas
  const years = byQuestion(rows, 'Total pengalaman')  // pengalaman
  assert.equal(years.answer, '2')  // nilai 2
  assert.equal(years.source, 'profile')  // sumber profile
  assert.equal(byQuestion(rows, 'LinkedIn').answer, 'https://linkedin.example/in/hans')  // LinkedIn dari Profil
  // Data yang memang tidak ada tetap kosong dan wajib dicek.
  assert.equal(byQuestion(rows, 'Ekspektasi gaji').answer, '')  // gaji kosong

  // Pengaturan Otomasi yang terisi menang atas Profil.
  const mixed = await buildApprovalAnswers({  // susun jawaban
    settings: { first_name: 'Budi', last_name: 'Uji', current_city: 'Bandung', years_of_experience: '5' },
    profileRow,
    profile: { email: 'x@contoh.test' },
    job,
  })
  assert.equal(byQuestion(mixed, 'Nama lengkap').answer, 'Budi Uji')  // nama dari pengaturan
  assert.equal(byQuestion(mixed, 'Nama lengkap').source, 'rule')  // sumber rule
  assert.equal(byQuestion(mixed, 'Kota domisili').answer, 'Bandung')  // kota dari pengaturan
  assert.equal(byQuestion(mixed, 'Total pengalaman').answer, '5')  // pengalaman dari pengaturan
  assert.equal(byQuestion(mixed, 'Nomor telepon').source, 'profile') // hanya kolom kosong yang diisi Profil

  // experience_years 0 (nilai bawaan kolom) tidak dianggap jawaban.
  const zero = await buildApprovalAnswers({ settings: {}, profileRow: { ...profileRow, experience_years: 0 }, profile: {}, job })  // susun jawaban
  assert.equal(byQuestion(zero, 'Total pengalaman').answer, '')  // kosong
})

// Kasus: prepareApprovalAnswers membaca tabel profiles dari database.
test('prepareApprovalAnswers membaca profiles dari database', async () => {
  mockAI(async () => 'AI')  // pasang tiruan
  const db = new FakeDb({  // DB palsu dengan profil
    profiles: [{ id: 'u2', full_name: 'Hans Gunawan', location: 'Yogyakarta, Indonesia', experience_years: 2 }],
  })
  const rows = await prepareApprovalAnswers(db, { userId: 'u2', email: 'hans@contoh.test', jobTitle: 'FE', company: 'C' })  // siapkan jawaban
  assert.equal(byQuestion(rows, 'Nama lengkap').answer, 'Hans Gunawan')  // nama dari profil
  assert.equal(byQuestion(rows, 'Kota domisili').answer, 'Yogyakarta')  // kota dari profil
})

// Kasus: coverLetterFromApplication: surat diambil dari ai_applications milik pengguna itu saja; kosong atau galat menghasilkan null.
test('coverLetterFromApplication: surat dari ai_applications milik pengguna itu saja', async () => {
  const db = new FakeDb({  // DB dengan tiga lamaran
    ai_applications: [
      { id: 'a1', user_id: 'u1', cover_letter: '  Surat saya.  ' },
      { id: 'a2', user_id: 'u2', cover_letter: 'Surat orang lain' },
      { id: 'a3', user_id: 'u1', cover_letter: '   ' },
    ],
  })
  assert.equal(await coverLetterFromApplication(db, 'u1', 'a1'), 'Surat saya.')  // surat milik u1 dirapikan
  assert.equal(await coverLetterFromApplication(db, 'u1', 'a2'), null, 'milik pengguna lain')  // milik pengguna lain: null
  assert.equal(await coverLetterFromApplication(db, 'u1', 'a3'), null, 'kosong')  // surat spasi saja: null
  assert.equal(await coverLetterFromApplication(db, 'u1', 'tidak-ada'), null)  // id tidak ada: null
  assert.equal(await coverLetterFromApplication({ from: () => { throw new Error('db down') } }, 'u1', 'a1'), null)  // DB melempar: null
})

// Kasus: sanitizeClientAnswers: bentuk salah dibuang, nilai dibatasi, needs_review default true.
test('sanitizeClientAnswers: bentuk salah dibuang, nilai dibatasi, needs_review default true', () => {
  assert.deepEqual(sanitizeClientAnswers('x'), [])  // bukan array: kosong
  const out = sanitizeClientAnswers([  // campuran data sah dan sampah
    { question: 'Q1', answer: 'A', confidence: 7, needs_review: false, source: 'rule' },
    { question: 'Q2', answer: 'B', confidence: 'abc' },
    { nope: 1 },
    null,
  ])
  assert.equal(out.length, 2)  // dua yang sah
  assert.equal(out[0].confidence, 1)  // keyakinan 7 dibatasi ke 1
  assert.equal(out[0].needs_review, false)  // needs_review false dipertahankan
  assert.equal(out[1].confidence, 0)  // keyakinan teks menjadi 0
  assert.equal(out[1].needs_review, true)  // needs_review default true
  assert.equal(out[1].source, 'default')  // sumber default
})

// Kasus: AI yang menggantung tidak menahan pengajuan: lewat batas waktu, jawaban dikosongkan dan ditandai.
test('AI yang menggantung tidak menahan pengajuan: lewat batas waktu, jawaban dikosongkan dan ditandai', async () => {
  const slow = async (field: any, ctx: any) => {  // pengisi lambat untuk textarea (300 ms)
    if (field.type === 'textarea') {  // hanya textarea yang lambat
      await new Promise((r) => setTimeout(r, 300))  // menunggu
      return { field, value: 'terlambat', confidence: 0.75, source: 'ai' as const, needsReview: true }  // hasil terlambat
    }
    return formAutofillService.fillField(field, ctx)  // kolom lain memakai pengisi asli
  }
  mockAI(async () => 'terlambat')  // pasang tiruan
  const started = Date.now()  // waktu mulai
  const rows = await buildApprovalAnswers({ settings: fullSettings, profile, job }, slow, 30)  // susun jawaban dengan batas 30 ms
  assert.ok(Date.now() - started < 250, 'tidak menunggu filler yang lambat')  // tidak menunggu pengisi lambat
  const why = byQuestion(rows, 'Mengapa tertarik')  // kartu Mengapa tertarik
  assert.equal(why.answer, '')  // dikosongkan
  assert.equal(why.needs_review, true)  // ditandai
  assert.equal(why.confidence, 0)  // keyakinan nol
  assert.equal(byQuestion(rows, 'Nama lengkap').answer, 'Budi Uji', 'pertanyaan lain tetap terjawab')  // pertanyaan lain tetap terjawab
})
