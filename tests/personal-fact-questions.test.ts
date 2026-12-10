// Tes untuk penjaga fakta pribadi pada pertanyaan formulir: services/personal-fact-questions.ts, personal-fact-extras.ts, ai-pipeline, form-autofill, approval-answers, rute /api/ai, dan ExtensionPlanner.
// Jenis: unit (pengklasifikasi berbasis tabel kasus) + integrasi ringan (Fastify app.inject, model AI dipalsukan lewat mockAi). Satu test membandingkan file salinan dengan aslinya. Jalankan: npx tsx --test tests/personal-fact-questions.test.ts
// Konsep: pertanyaan fakta pribadi (kewarganegaraan, izin kerja, sponsor visa, gaji, gender, dll) tidak boleh dijawab AI. Jawabannya dikosongkan, diberi label "Perlu dicek", dan dilempar ke pengguna; pertanyaan teknis biasa tetap dijawab.
// Padanan Laravel: unit test class klasifikasi dengan data provider (dataset Pest) dan feature test endpoint dengan mock layanan AI.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { existsSync, readFileSync } from 'node:fs'  // cek dan baca file
import { fileURLToPath } from 'node:url'  // ubah URL modul jadi path
import path from 'node:path'  // susun path
import Fastify from 'fastify'  // Fastify untuk tes rute
// Dari pengklasifikasi pertanyaan fakta pribadi:
import {
  NEEDS_CHECK_LABEL,  // label "Perlu dicek"
  personalFactCategory,  // kategori fakta pribadi suatu pertanyaan
  splitPersonalFactQuestions,  // pisahkan pertanyaan yang boleh dijawab dari yang harus ditanyakan ke pengguna
} from '../services/personal-fact-questions.ts'
import { classifyPersonalFact } from '../services/personal-fact-extras.ts'  // kategori tambahan (usia, produk, NIK, kantor, PR, penawaran, persetujuan)
import { aiPipelineService, PersonalFactQuestionError } from '../services/ai-pipeline.service.ts'  // pipeline AI dan galat pertanyaan fakta pribadi
import { formAutofillService, type FormContext, type FormField } from '../services/form-autofill.service.ts'  // pengisi formulir otomatis dan tipenya
import { buildApprovalAnswers } from '../services/approval-answers.service.ts'  // penyusun jawaban untuk persetujuan
import { aiRoutes } from '../api/routes/ai.ts'  // rute AI
import { ExtensionPlanner, personalFactAnswerAllowed, questionKey } from '../services/extension-planner.ts'  // perencana ekstensi, izin jawaban, kunci pertanyaan
import { makeExtensionTestDb, USER_ID } from './extension-test-db.ts'  // database palsu dan id pengguna uji

/**
 * Pertanyaan formulir yang menanyakan fakta pribadi tidak dijawab AI (temuan E2E production 27 November 2026): kartunya
 * "Perlu dicek" dan pengguna yang menjawab. Hanya data yang pengguna simpan sendiri untuk pertanyaan yang sama yang dipakai.
 * Klasifikatornya salinan dari frontend (personal-fact-questions.ts) plus pelengkap lokal (personal-fact-extras.ts).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))  // folder file tes ini
const MARKER = '// ---- salinan dimulai di bawah baris ini ----\n'  // penanda awal bagian salinan dalam file

// Perilaku: salinan di backend sama persis dengan berkas asal di bawah penanda (tes paritas; dilewati bila repositori frontend tidak ada).
test('personal-fact-questions.ts: isi di bawah penanda sama persis dengan berkas frontend', (t) => {
  const original = path.resolve(  // path berkas asal di repositori frontend
    HERE,
    '..',
    '..',
    'applify-smart-job-applications',
    'supabase',
    'functions',
    '_shared',
    'personal-fact-questions.ts',
  )
  if (!existsSync(original)) return t.skip('repositori frontend tidak ada di samping backend')  // lewati bila tidak ada
  const copy = readFileSync(path.resolve(HERE, '../services/personal-fact-questions.ts'), 'utf8')  // baca salinan
  const at = copy.indexOf(MARKER)  // posisi penanda
  assert.ok(at > 0, 'penanda salinan hilang')  // penanda harus ada
  assert.equal(copy.slice(at + MARKER.length), readFileSync(original, 'utf8'))  // isi di bawah penanda sama persis
  assert.match(copy.slice(0, at), /SALINAN\. Asal: applify-smart-job-applications\/supabase\/functions\/_shared\/personal-fact-questions\.ts/)  // kepala salinan menyebut asalnya
})

// ---- salinan frontend: perilaku yang sama --------------------------------------------------------------------------

// Perilaku: klasifikator mengenali pertanyaan fakta pribadi (Inggris dan Indonesia) beserta kategorinya.
test('klasifikator frontend: pertanyaan fakta pribadi dikenali (Inggris dan Indonesia)', () => {
  const personal: Array<[string, string]> = [  // tabel [label, kategori]
    ['Are you a citizen of the United States?', 'citizenship'],  // kewarganegaraan
    ['Apakah Anda warga negara Indonesia?', 'citizenship'],  // kewarganegaraan (Indonesia)
    ['Nationality', 'citizenship'],
    ['Are you legally authorized to work in the country where this job is located?', 'work_authorization'],  // izin kerja
    ['Apakah Anda memiliki izin kerja?', 'work_authorization'],
    ['Do you hold a valid work visa?', 'work_authorization'],
    ['Will you now or in the future require sponsorship for employment visa status?', 'sponsorship'],  // sponsor visa
    ['Do you have any relatives who are government officials or employees?', 'government_relative'],  // kerabat pejabat pemerintah
    ['Apakah Anda memiliki kerabat yang menjabat sebagai pejabat pemerintah?', 'government_relative'],
    ['Have you previously worked at Coinbase?', 'prior_employment'],  // pernah bekerja di perusahaan ini
    ['Apakah Anda pernah bekerja di perusahaan ini?', 'prior_employment'],
    ['How did you hear about this job?', 'job_source'],  // sumber lowongan
    ['Dari mana Anda mengetahui lowongan ini?', 'job_source'],
    ['Are you available for a 12-week internship from June to August?', 'internship_availability'],  // ketersediaan magang
    ['Apakah Anda bersedia mengikuti durasi magang selama 6 bulan?', 'internship_availability'],
    ['What is your earliest start date?', 'internship_availability'],  // tanggal mulai tercepat
    ['Have you ever been convicted of a felony?', 'criminal_record'],  // catatan kriminal
    ['Gender', 'demographics'],  // data demografis
    ['Veteran status', 'demographics'],
  ]
  for (const [label, category] of personal) assert.equal(personalFactCategory(label), category, label)  // tiap label sesuai kategori
})

// Perilaku: pertanyaan yang boleh dijawab dari profil tidak ikut ditandai.
test('klasifikator frontend: pertanyaan yang boleh dijawab dari profil tidak ikut ditandai', () => {
  const fine = [  // pertanyaan biasa dan teknis
    'Why do you want to work at Coinbase?',
    'Link to your GitHub profile',
    'Years of experience with TypeScript',
    'Describe a project you are proud of',
    'Apa alasan Anda tertarik pada posisi ini?',
    'LinkedIn URL',
    'Nama lengkap',
    'Which programming languages do you know?',
    '',
  ]
  for (const label of fine) assert.equal(personalFactCategory(label), null, label)  // tiap label tidak ditandai
  assert.equal(personalFactCategory(undefined), null)  // tanpa label
  assert.equal(personalFactCategory(null, ['Yes', 'No']), null)  // hanya opsi, tanpa label
})

// Perilaku: splitPersonalFactQuestions memisahkan yang harus dijawab pengguna dan yang boleh dijawab otomatis.
test('splitPersonalFactQuestions memisahkan yang harus dijawab pengguna dan memberi alasan, pilihan ikut dibaca', () => {
  const questions = [  // empat pertanyaan
    { key: 'why', label: 'Why do you want to join?' },  // pertanyaan motivasi
    { key: 'citizen', label: 'Citizenship status', options: ['Citizen', 'Permanent resident'] },  // kewarganegaraan dengan opsi
    { key: 'src', label: 'Source', options: ['LinkedIn', 'How did you hear about us - referral'] },  // sumber dengan opsi
    { key: 'visa', label: 'Apakah Anda membutuhkan sponsor visa?' },  // sponsor visa
  ]
  const { answerable, needsUser } = splitPersonalFactQuestions(questions)  // pisahkan
  assert.deepEqual(answerable.map((q) => q.key), ['why'])  // hanya "why" yang boleh dijawab
  assert.deepEqual(needsUser.map((n) => [n.question.key, n.category]), [  // tiga perlu pengguna
    ['citizen', 'citizenship'],  // kewarganegaraan
    ['src', 'job_source'],  // sumber lowongan
    ['visa', 'sponsorship'],  // sponsor visa
  ])
  assert.ok(needsUser.every((n) => n.reason.length > 10))  // tiap yang ditahan punya alasan
  assert.equal(NEEDS_CHECK_LABEL, 'Perlu dicek')  // label tetap
})

// ---- pelengkap lokal ---------------------------------------------------------------------------------------------

// Perilaku: classifyPersonalFact: usia, pemakaian produk, NIK atau KTP, hadir di kantor, rujukan, dan demografi.
test('classifyPersonalFact: usia, pemakaian produk, NIK atau KTP, hadir di kantor, rujukan, dan bekerja di perusahaan itu', () => {
  const cases: Array<[string, string]> = [  // tabel [label, kategori]
    ['Are you at least 18 years of age?', 'age_requirement'],  // syarat usia
    ['Are you over 18?', 'age_requirement'],
    ['Are you 18 or older?', 'age_requirement'],
    ['Apakah usia Anda minimal 18 tahun?', 'age_requirement'],
    ['Do you currently use any Coinbase products?', 'product_usage'],  // pemakaian produk
    ['Are you an existing customer of ours?', 'product_usage'],
    ['Please enter your NIK (national ID number)', 'national_id'],  // NIK
    ['Nomor KTP', 'national_id'],
    ['Are you willing to work from the office 5 days a week?', 'office_attendance'],  // hadir di kantor
    ['Are you open to hybrid work?', 'office_attendance'],
    ['Bersedia bekerja dari kantor?', 'office_attendance'],
    ['Were you referred by a senior leader at the company?', 'job_source'],  // rujukan
    ['Do you know anyone who works at Coinbase?', 'employee_referral'],  // referral karyawan
    ['Do you have any friends or family members that work at Coinbase?', 'employee_referral'],
    ['Are you currently or have you previously been employed by Coinbase?', 'prior_employment'],
    ['Are you Hispanic/Latino?', 'demographics'],  // demografi
    ['What is your gender identity?', 'demographics'],
    ['Do you have a conflict of interest with Coinbase?', 'government_relative'],  // benturan kepentingan
  ]
  for (const [label, category] of cases) assert.equal(classifyPersonalFact(label)?.category, category, label)  // tiap label sesuai kategori
  // Aturan frontend tetap menang dan reasonnya dari tabel frontend.
  assert.equal(classifyPersonalFact('How did you hear about this job?')?.reason, 'Dari mana kamu menemukan lowongan ini hanya kamu yang tahu.')
  assert.equal(classifyPersonalFact('Are you at least 18 years of age?')?.reason, 'Usiamu hanya kamu yang tahu.')  // alasan penahanan terisi
})

// Perilaku: temuan audit Lever (Palantir SG New Grad): PR, penawaran lain, persetujuan, dan magang terakhir.
test('classifyPersonalFact: temuan audit Lever (Palantir SG New Grad): PR, tawaran lain, persetujuan, magang terakhir', () => {
  const cases: Array<[string, string]> = [  // tabel [label, kategori]
    ['Are you a Singapore permanent resident?', 'permanent_residency'],  // penduduk tetap
    ['Do you hold a green card?', 'permanent_residency'],
    ['Are you a Singapore PR?', 'permanent_residency'],
    ['Do you have PR status in Singapore?', 'permanent_residency'],
    ['Apakah Anda penduduk tetap Singapura?', 'permanent_residency'],  // dalam bahasa Indonesia
    ['Do you have any upcoming offer deadlines?', 'competing_offers'],  // penawaran lain
    ['Do you currently hold any other offers?', 'competing_offers'],
    ['Have you received offers from other companies?', 'competing_offers'],
    ['Do you have a job offer from another company?', 'competing_offers'],
    ['Apakah Anda memiliki penawaran kerja lain?', 'competing_offers'],  // dalam bahasa Indonesia
    ['Do you consent to the use of an AI Notetaker during interviews?', 'consent'],  // persetujuan perekaman
    ['Are you comfortable with the interview being recorded?', 'consent'],
    ['Do you agree to your call being recorded?', 'consent'],
    ['Do you consent to us retaining your data for future roles?', 'consent'],
    ['Apakah Anda bersedia wawancara direkam?', 'consent'],  // dalam bahasa Indonesia
    ['Is this your final internship before graduating?', 'final_internship'],  // magang terakhir
    ['Will this be your last internship before you graduate?', 'final_internship'],
    ['Apakah ini magang terakhir Anda sebelum lulus?', 'final_internship'],  // dalam bahasa Indonesia
  ]
  for (const [label, category] of cases) {  // tiap label
    const verdict = classifyPersonalFact(label)  // klasifikasi
    assert.equal(verdict?.category, category, label)  // kategori sesuai
    assert.ok(verdict?.reason && verdict.reason.length > 0, `alasan kosong: ${label}`)  // alasan ada
  }
  assert.equal(classifyPersonalFact('Are you a Singapore permanent resident?')?.reason, 'Status penduduk tetap (permanent resident atau green card) hanya kamu yang tahu.')  // pertanyaan "PR" biasa tetap lolos
})

// Perilaku: pertanyaan teknis dengan kata "PR", "offer", "record" tidak salah ditandai.
test('classifyPersonalFact: pertanyaan teknis, kata "PR", "offer", "record", dan kotak persetujuan wajib tidak ikut ditandai', () => {
  const fine = [  // daftar pertanyaan teknis
    'Describe a project where you used AI',
    'Which programming languages do you know?',
    'Describe your experience with pull requests and PR reviews',
    'Do you have experience in Singapore PR and communications?',
    'Are you a PR professional?',
    'What does the company offer?',
    'Tell us about a tight deadline you handled',
    'Do you have experience with offer management systems?',
    'Describe your last internship',
    'Tell us about your final year project before graduating',
    'When do you expect to graduate?',
    'Do you have experience with call recording software?',
    'Tell us about your track record',
    'Do you have experience taking meeting notes?',
    // Kebijakan privasi, syarat, dan pemrosesan data wajib tetap lewat jalur kotak persetujuan yang sudah ada.
    'I agree to the Privacy Policy',
    'I consent to the processing of my personal data',
    'I consent to the Terms of Service',
  ]
  for (const label of fine) assert.equal(classifyPersonalFact(label), null, label)  // tiap label tidak ditandai
})

// Perilaku: pertanyaan biasa dan teknis tidak ikut ditandai sebagai fakta pribadi.
test('classifyPersonalFact: pertanyaan biasa dan teknis tidak ikut ditandai', () => {
  const fine = [  // daftar pertanyaan biasa
    'Why are you interested in this role?',
    'Why do you want to work at Coinbase?',
    'LinkedIn Profile URL',
    'First Name',
    'Full name',
    'Nama lengkap (sesuai KTP)',
    'Full name as on passport',
    'Email',
    'Phone',
    'Current company',
    'Location (City)',
    'Describe your experience with TypeScript and Python',
    'Do you have at least 18 months of experience with React?',
    'Have you built more than 21 projects?',
    'Do you have experience using our platform APIs?',
    'Describe your experience working with hybrid cloud architectures',
    'Do you have experience working with on-site support teams?',
    'Are you comfortable working in a fast-paced environment?',
    'Tell us about a time you worked at a startup',
    'What is your expected salary?',
    'GitHub URL',
    'Website',
    '',
  ]
  for (const label of fine) assert.equal(classifyPersonalFact(label), null, label)  // tiap label tidak ditandai
  assert.equal(classifyPersonalFact(undefined), null)  // tanpa label
  assert.equal(classifyPersonalFact(null, ['Yes', 'No']), null)  // hanya opsi
})

// ---- 21 pertanyaan Greenhouse Coinbase Software Engineer Intern ---------------------------------------------------

/**
 * Daftar disusun dari pola pertanyaan formulir Greenhouse Coinbase Software Engineer Intern (6 biasa, 15 fakta pribadi);
 * bukan salinan resmi formulirnya. Dipakai untuk memastikan model tidak dipanggil untuk satu pun fakta pribadi.
 */
const COINBASE: Array<{ label: string; type: FormField['type']; personal: boolean }> = [
  // Data uji: 21 pertanyaan formulir Coinbase; personal=true berarti harus dikosongkan.
  { label: 'First Name', type: 'text', personal: false },  // pertanyaan umum
  { label: 'Last Name', type: 'text', personal: false },
  { label: 'Email', type: 'text', personal: false },
  { label: 'Phone', type: 'text', personal: false },
  { label: 'LinkedIn Profile URL', type: 'text', personal: false },
  { label: 'Why are you interested in this role?', type: 'textarea', personal: false },  // motivasi: boleh dijawab AI
  { label: 'What is your citizenship status in Singapore?', type: 'text', personal: true },  // kewarganegaraan: fakta pribadi
  { label: 'Will you require sponsorship to work in Singapore now or in the future?', type: 'radio', personal: true },  // sponsor visa
  { label: 'Are you a close relative of a government official or politically exposed person?', type: 'radio', personal: true },
  { label: 'How did you hear about this job?', type: 'text', personal: true },
  { label: 'Will you be able to make the internship duration of 12 weeks (June to August)?', type: 'radio', personal: true },
  { label: 'Are you currently or have you previously been employed by Coinbase?', type: 'radio', personal: true },  // durasi magang
  { label: 'Do you currently use any Coinbase products?', type: 'radio', personal: true },
  { label: 'Are you at least 18 years of age?', type: 'radio', personal: true },  // syarat usia
  { label: 'Were you referred by a Coinbase employee or a senior leader?', type: 'radio', personal: true },
  { label: 'Do you have a conflict of interest with Coinbase?', type: 'radio', personal: true },  // benturan kepentingan
  { label: 'Are you willing to work from the office 5 days a week?', type: 'radio', personal: true },
  { label: 'Gender', type: 'select', personal: true },  // gender
  { label: 'Race/Ethnicity', type: 'select', personal: true },
  { label: 'Veteran Status', type: 'select', personal: true },
  { label: 'Disability Status', type: 'select', personal: true },  // status disabilitas
]

const YES_NO = ['Yes', 'No']  // opsi untuk radio
const optionsFor = (type: FormField['type']): string[] | undefined => (type === 'radio' ? YES_NO : type === 'select' ? ['Decline to self-identify', 'Yes', 'No'] : undefined)  // pembantu: opsi sesuai tipe kontrol

let aiCalls: string[] = []  // catatan pertanyaan yang sampai ke AI
const mockAi = (answer = 'Saya tertarik karena produknya.') => {  // pembantu: pasang AI palsu yang menjawab tetap
  aiCalls = []  // reset catatan
  ;(aiPipelineService as any).generateAnswer = async (p: { question: string }) => {  // ganti generateAnswer
    aiCalls.push(p.question)  // catat
    return answer  // jawaban tetap
  }
}
// Sesudah tiap test: AI asli diblokir agar tidak ada panggilan nyata.
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = async () => {  // ganti dengan galat
    throw new Error('real AI call blocked in tests')  // pesan galat
  }
})

// Pembantu: konteks formulir uji (profil pengguna dan lowongan Singapura).
const ctx = (settings: Record<string, unknown> = {}): FormContext => ({
  jobTitle: 'Software Engineer Intern',  // jabatan
  company: 'Coinbase',  // perusahaan
  jobDescription: 'Intern for 12 weeks.',  // deskripsi
  userSettings: { first_name: 'Budi', last_name: 'Uji', phone_number: '+628111111111', linkedin_url: 'https://linkedin.example/in/budi', use_ai: true, ...settings },  // pengaturan pengguna
  userProfile: { email: 'budi@example.test', skills: ['TypeScript'] },  // profil
  jobLocation: 'Singapore',  // lokasi lowongan
})
// Pembantu: ubah pertanyaan uji jadi kolom formulir.
const toField = (q: (typeof COINBASE)[number]): FormField => {
  const options = optionsFor(q.type)  // opsi sesuai tipe
  return { type: q.type, label: q.label, ...(options ? { options } : {}) }  // kolom
}

// Perilaku: 21 pertanyaan Coinbase: 15 fakta pribadi kosong dan "Perlu dicek", sisanya dijawab.
test('21 pertanyaan Coinbase: 15 fakta pribadi kosong dan "Perlu dicek" tanpa memanggil model; 6 pertanyaan biasa dijawab seperti biasa', async () => {
  assert.equal(COINBASE.length, 21)  // 21 pertanyaan
  mockAi()  // AI palsu
  for (const q of COINBASE) {  // tiap pertanyaan
    const r = await formAutofillService.fillField(toField(q), ctx())  // isi kolom
    if (q.personal) {  // fakta pribadi
      assert.ok(r.value === '' || (Array.isArray(r.value) && r.value.length === 0), q.label)  // nilai kosong
      assert.equal(r.confidence, 0, q.label)  // keyakinan nol
      assert.equal(r.needsReview, true, q.label)  // perlu ditinjau
      assert.equal(r.source, 'default', q.label)  // sumber default
      assert.ok(r.personalFact && r.personalFact.reason.length > 10, q.label)  // ada alasan
    } else {
      assert.equal(r.personalFact, undefined, q.label)  // bukan fakta pribadi: tanpa penanda
      assert.notEqual(r.value, '', q.label)  // nilai terisi
    }
  }
  // Model hanya dipanggil untuk satu pertanyaan: "Why are you interested in this role?".
  assert.deepEqual(aiCalls, ['Why are you interested in this role?'])
})

// Perilaku: "How did you hear about this job?" tidak lagi dijawab "LinkedIn Job Post"; dikosongkan dan tanpa memanggil AI.
test('"How did you hear about this job?" tidak lagi dijawab "LinkedIn Job Posting"', async () => {
  mockAi()  // AI palsu
  const r = await formAutofillService.fillField({ type: 'text', label: 'How did you hear about this job?' }, ctx())  // isi kolom
  assert.equal(r.value, '')  // kosong
  assert.equal(r.confidence, 0)  // keyakinan nol
  assert.equal(r.needsReview, true)  // perlu ditinjau
  assert.equal(r.personalFact?.category, 'job_source')  // kategori sumber lowongan
  assert.equal(aiCalls.length, 0)  // AI tidak dipanggil
})

// Perilaku: data yang pengguna simpan sendiri untuk pertanyaan yang sama tetap dipakai; yang tidak tersimpan dikosongkan.
test('data yang pengguna simpan sendiri untuk pertanyaan yang sama tetap dipakai; sisanya tetap kosong', async () => {
  mockAi()  // AI palsu
  const saved = ctx({ require_visa: 'yes', gender: 'Female', veteran_status: 'Not a veteran', notice_period: 30 })  // pengaturan tersimpan pengguna

  const sponsor = await formAutofillService.fillField({ type: 'radio', label: 'Will you require sponsorship to work in Singapore?', options: YES_NO }, saved)  // sponsor visa
  assert.equal(sponsor.value, 'Yes')  // Yes dari data pengguna
  assert.equal(sponsor.source, 'rule')  // sumber aturan
  assert.equal(sponsor.needsReview, false)  // tidak perlu ditinjau

  const gender = await formAutofillService.fillField({ type: 'select', label: 'Gender', options: ['Male', 'Female', 'Decline to self-identify'] }, saved)  // gender
  assert.equal(gender.value, 'Female')  // Female
  const veteran = await formAutofillService.fillField({ type: 'select', label: 'Veteran Status', options: ['Veteran', 'Not a veteran'] }, saved)  // veteran
  assert.equal(veteran.value, 'Not a veteran')  // Not a veteran
  const notice = await formAutofillService.fillField({ type: 'text', label: 'Notice period (days)' }, saved)  // masa pemberitahuan
  assert.equal(notice.value, '30')  // 30 hari

  // Kolom yang tidak disimpan pengguna: tetap kosong. Sponsor visa tidak menjawab "Do you hold a valid visa?".
  const race = await formAutofillService.fillField({ type: 'select', label: 'Race/Ethnicity', options: ['Asian', 'Decline to self-identify'] }, saved)
  assert.equal(race.value, '')  // ras tidak tersimpan: kosong
  assert.equal(race.needsReview, true)  // perlu ditinjau
  const holdsVisa = await formAutofillService.fillField({ type: 'radio', label: 'Do you hold a valid work visa?', options: YES_NO }, saved)  // izin visa tidak tersimpan
  assert.equal(holdsVisa.value, '')  // kosong
  assert.equal(holdsVisa.needsReview, true)  // perlu ditinjau
  const earliest = await formAutofillService.fillField({ type: 'text', label: 'What is your earliest start date?' }, saved)  // tanggal mulai tercepat
  assert.equal(earliest.value, '')  // kosong
  assert.equal(aiCalls.length, 0)  // AI tidak dipanggil
})

// Perilaku: aturan lokasi tidak menjawab pertanyaan fakta pribadi yang labelnya memuat kata lokasi.
test('aturan lokasi tidak menjawab pertanyaan fakta pribadi yang labelnya memuat "state" atau "country"', async () => {
  mockAi()  // AI palsu
  const base = { ...ctx({ state: 'Jawa Tengah', country: 'Indonesia' }), jobLocation: 'Remote' }  // konteks dengan provinsi dan negara
  for (const label of [  // tiga pertanyaan fakta pribadi
    'Are you a close relative of a state-owned enterprise employee or government official?',
    'Are you legally authorized to work in this country?',
    'What is your nationality?',
  ]) {
    const r = await formAutofillService.fillField({ type: 'text', label }, base)  // isi kolom
    assert.equal(r.value, '', label)  // kosong
    assert.equal(r.needsReview, true, label)  // perlu ditinjau
  }
})

// Perilaku: buildApprovalAnswers: pertanyaan standar tetap, sponsor visa dari data pengguna, dikosongkan bila tidak ada.
test('buildApprovalAnswers: pertanyaan standar tetap, sponsor visa dari data tersimpan, tidak ada jawaban karangan', async () => {
  mockAi()  // AI palsu
  const rows = await buildApprovalAnswers({  // susun jawaban
    settings: { first_name: 'Budi', last_name: 'Uji', phone_number: '+62811', current_city: 'Jogja', country: 'Indonesia', years_of_experience: '2', desired_salary: 5000000, notice_period: 30, require_visa: 'no', linkedin_url: 'https://linkedin.example/in/budi' },
    profile: { email: 'budi@example.test' },
    job: { title: 'Intern', company: 'Coinbase', description: '', location: 'Singapore' },
  })
  const visa = rows.find((r) => r.question.startsWith('Butuh sponsor visa'))!  // baris sponsor visa
  assert.equal(visa.answer, 'No')  // jawaban No
  assert.equal(visa.source, 'rule')  // sumber aturan
  const notice = rows.find((r) => r.question.startsWith('Masa pemberitahuan'))!  // baris masa pemberitahuan
  assert.equal(notice.answer, '30')  // 30 hari

  const empty = await buildApprovalAnswers({  // tanpa data pengguna dan tanpa AI
    settings: { first_name: 'Budi', last_name: 'Uji', use_ai: false },
    profile: { email: 'budi@example.test' },
    job: { title: 'Intern', company: 'Coinbase', description: '', location: 'Singapore' },
  })
  const emptyVisa = empty.find((r) => r.question.startsWith('Butuh sponsor visa'))!  // baris sponsor visa
  assert.equal(emptyVisa.answer, '')  // kosong
  assert.equal(emptyVisa.needs_review, true)  // perlu ditinjau
})

// Perilaku: generateAnswer menolak pertanyaan fakta pribadi sebelum memanggil model.
test('generateAnswer menolak pertanyaan fakta pribadi sebelum memanggil model', async () => {
  const real = new (aiPipelineService.constructor as any)()  // pipeline asli
  for (const question of ['What is your citizenship status in Singapore?', 'How did you hear about this job?', 'Are you at least 18 years of age?']) {  // pertanyaan fakta pribadi
    await assert.rejects(  // harus ditolak
      () => real.generateAnswer({ question, questionType: 'text', jobDescription: '', userProfile: {} }),
      (e: unknown) => e instanceof PersonalFactQuestionError && e.reason.length > 10,  // galat khusus beserta alasan
      question,  // pertanyaan ikut dilaporkan
    )
  }
})

// Perilaku: POST /api/ai/answer: fakta pribadi dijawab kosong dan "Perlu dicek"; pertanyaan biasa tetap dijawab; fill-form sama.
test('POST /api/ai/answer: fakta pribadi dijawab kosong dan "Perlu dicek" tanpa model; pertanyaan biasa dijawab model', async () => {
  const app = Fastify()  // aplikasi Fastify
  app.addHook('preHandler', async (req) => {  // pengait pengguna
    ;(req as any).user = { id: 'u1' }  // pengguna login palsu
  })
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }  // guard kuota palsu
  await app.register(aiRoutes, { prefix: '/api/ai', guard })  // daftarkan rute AI
  mockAi('Karena produknya relevan.')  // AI palsu

  const personal = await app.inject({ method: 'POST', url: '/api/ai/answer', payload: { question: 'How did you hear about this job?', questionType: 'text', jobDescription: '', userProfile: {} } })  // pertanyaan fakta pribadi
  assert.equal(personal.statusCode, 200)  // 200 OK
  assert.equal(personal.json().answer, '')  // jawaban kosong
  assert.equal(personal.json().needsReview, true)  // perlu ditinjau
  assert.equal(personal.json().personalFact.category, 'job_source')  // kategori sumber lowongan
  assert.equal(aiCalls.length, 0)  // AI tidak dipanggil

  const ordinary = await app.inject({ method: 'POST', url: '/api/ai/answer', payload: { question: 'Why are you interested in this role?', questionType: 'textarea', jobDescription: '', userProfile: {} } })  // pertanyaan biasa
  assert.equal(ordinary.json().answer, 'Karena produknya relevan.')  // dijawab AI
  assert.deepEqual(aiCalls, ['Why are you interested in this role?'])  // hanya pertanyaan biasa sampai ke AI

  const fill = await app.inject({  // isi formulir
    method: 'POST',
    url: '/api/ai/fill-form',
    payload: { fields: [{ type: 'text', label: 'What is your citizenship status in Singapore?' }], context: { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: { first_name: 'A', last_name: 'B' }, userProfile: {} } },  // satu kolom fakta pribadi
  })
  assert.equal(fill.statusCode, 200)  // 200 OK
  assert.equal(fill.json().results[0].value, '')  // nilai kosong
  assert.equal(fill.json().results[0].needsReview, true)  // perlu ditinjau
  assert.equal(fill.json().results[0].personalFact.category, 'citizenship')  // kategori kewarganegaraan
  await app.close()  // tutup aplikasi
})

// ---- planner ekstensi --------------------------------------------------------------------------------------------

// Pembantu: jalankan perencana ekstensi dengan kontrol, jawaban AI palsu, pengaturan, dan jawaban tersimpan.
async function planWithAi(opts: { controls: any[]; settings?: Record<string, unknown>; saved?: Array<{ label: string; answer: string }>; aiActions: Array<{ controlId: string; value: string | boolean }> }) {
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: opts.aiActions }) }))  // perencana dengan model palsu
  const store = makeExtensionTestDb({  // database palsu
    jobs: [{ id: 'job-1', title: 'Engineer', company: 'Coinbase', description: '', location: 'Singapore' }],  // lowongan
    user_automation_settings: [{ user_id: USER_ID, email: 'budi@example.id', use_ai: true, ...(opts.settings ?? {}) }],  // pengaturan pengguna
    user_form_answers: (opts.saved ?? []).map((x) => ({ user_id: USER_ID, question_key: questionKey(x.label), question_label: x.label, answer: x.answer })),  // jawaban tersimpan
  })
  return planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: 'https://boards.greenhouse.io/coinbase/jobs/1', rawControls: opts.controls })
}

// Perilaku: perencana ekstensi: jawaban AI untuk fakta pribadi dibuang dan menjadi pertanyaan untuk pengguna.
test('planner ekstensi: jawaban AI untuk fakta pribadi dibuang dan menjadi pertanyaan; pertanyaan biasa tetap diisi', async () => {
  const res = await planWithAi({  // jalankan perencana
    controls: [  // lima kontrol
      { controlId: 'c1', kind: 'select', label: 'What is your citizenship status in Singapore?', options: ['Citizen', 'Permanent resident', 'Other'], required: true },  // kewarganegaraan
      { controlId: 'c2', kind: 'select', label: 'How did you hear about this job?', options: ['LinkedIn', 'Referral', 'Other'], required: true },  // sumber lowongan
      { controlId: 'c3', kind: 'radio', label: 'Are you at least 18 years of age?', groupLabel: 'Are you at least 18 years of age?', options: ['Yes', 'No'], required: true },  // syarat usia
      { controlId: 'c4', kind: 'select', label: 'Gender', options: ['Male', 'Female', 'Decline to self-identify'], required: true },  // gender
      { controlId: 'c5', kind: 'select', label: 'Preferred editor', options: ['Vim', 'Emacs'], required: true },  // pertanyaan biasa: editor
    ],
    aiActions: [  // model menjawab semuanya
      { controlId: 'c1', value: 'Citizen' },  // kewarganegaraan
      { controlId: 'c2', value: 'LinkedIn' },  // sumber
      { controlId: 'c3', value: 'Yes' },  // usia
      { controlId: 'c4', value: 'Decline to self-identify' },  // gender
      { controlId: 'c5', value: 'Vim' },  // editor
    ],
  })
  assert.deepEqual(res.actions.map((a) => [a.controlId, a.value]), [['c5', 'Vim']])  // hanya c5 yang diisi
  const pending = res.pendingQuestions.map((q) => q.key)  // empat pertanyaan untuk pengguna
  for (const label of ['What is your citizenship status in Singapore?', 'How did you hear about this job?', 'Are you at least 18 years of age?', 'Gender']) {  // tiap label fakta pribadi
    assert.ok(pending.includes(questionKey(label)), label)  // ada di daftar pertanyaan
  }
})

// Perilaku: perencana ekstensi: token profil untuk pertanyaan yang sama persis dan data tersimpan dipakai; token salah jenis ditolak.
test('planner ekstensi: token profil untuk pertanyaan yang sama persis dan jawaban tersimpan tetap dipakai', async () => {
  const res = await planWithAi({  // jalankan perencana
    settings: { require_visa: 'no' },  // pengaturan sponsor visa tidak
    controls: [  // kontrol
      { controlId: 'c1', kind: 'select', label: 'Will you require sponsorship to work in Singapore?', options: ['Yes', 'No'], required: true },  // sponsor visa
      { controlId: 'c2', kind: 'select', label: 'How did you hear about this job?', options: ['LinkedIn', 'Referral', 'Other'], required: true },  // sumber lowongan
      { controlId: 'c3', kind: 'select', label: 'Gender', options: ['Male', 'Female'], required: true },  // gender
    ],
    saved: [{ label: 'How did you hear about this job?', answer: 'Referral' }],  // jawaban tersimpan sumber lowongan
    aiActions: [  // model menjawab
      { controlId: 'c1', value: '{{require_visa}}' },  // token sponsor untuk kolom sponsor
      { controlId: 'c3', value: '{{require_visa}}' },  // token sponsor untuk kolom gender
    ],
  })
  const byId = new Map(res.actions.map((a) => [a.controlId, a.value]))  // peta jawaban
  assert.equal(byId.get('c1'), 'No')  // sponsor visa No dari token
  assert.equal(byId.get('c2'), 'Referral') // jawaban tersimpan pengguna untuk pertanyaan yang sama persis
  assert.equal(byId.has('c3'), false) // token sponsor visa bukan jawaban untuk gender
  assert.equal(personalFactAnswerAllowed('sponsorship', '{{require_visa}}'), true)  // token sponsor boleh untuk sponsor
  assert.equal(personalFactAnswerAllowed('sponsorship', 'No'), false)  // jawaban mentah tidak boleh
  assert.equal(personalFactAnswerAllowed('job_source', '{{require_visa}}'), false)  // token sponsor tidak boleh untuk sumber lowongan
})

// UAT-021 (3 Des 2026). Label dan pilihan asli Dealls, PT Metrodata Electronics QA Internship (dibaca dari modal Lamar
// Cepat langkah 2). Penilaian kemahiran diri adalah klaim pengguna: dulu dijawab model ("Mahir / Fasih") tanpa bertanya.
test('UAT-021 classifyPersonalFact: penilaian kemahiran diri hanya dijawab pengguna', () => {
  // Perilaku: pertanyaan penilaian diri (seberapa mahir) dikategorikan self_rating dan ditahan.
  const cases = [  // daftar pertanyaan kemahiran
    'Seberapa mahir keahlian Anda dalam SQL?',
    'Seberapa mahir keahlian Anda dalam Testing & Quality Assurance?',
    'Seberapa mahir Anda dalam Bahasa English?',
    'Seberapa mahir Anda dalam Bahasa Indonesia?',
    'What is your level of proficiency in English?',
    'How proficient are you in Python?',
    'Please rate your proficiency in SQL',
    'Tingkat kemahiran bahasa Inggris Anda',
  ]
  for (const label of cases) {  // tiap label
    const verdict = classifyPersonalFact(label)  // klasifikasi
    assert.equal(verdict?.category, 'self_rating', label)  // kategori self_rating
    assert.ok(verdict?.reason && verdict.reason.length > 0, label)  // alasan ada
  }
  const fine = [  // pertanyaan yang tidak ditandai
    'Which programming languages do you know?',  // daftar
    'Describe your experience with SQL',
    'Do you have experience with Playwright?',
    'What tools do you use for testing?',
    'Why are you interested in this role?',
  ]
  for (const label of fine) assert.equal(classifyPersonalFact(label), null, label)  // tiap label tidak ditandai
})
