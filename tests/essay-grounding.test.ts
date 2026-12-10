// Tes unit dan integrasi untuk services/essay-grounding (checkEssayGrounding, extractYearClaims, extractTeamSizeClaims, buildGroundingFactsText) dan penggunaannya di ExtensionPlanner.
// Konsep: grounding berarti jawaban esai AI hanya boleh memuat klaim (tahun pengalaman, ukuran tim, kepemimpinan, teknologi, gelar, sertifikasi, nama perusahaan) yang ada di fakta kandidat. Klaim di luar itu ditolak dan dijadikan pertanyaan ke pengguna.
// Padanan Laravel: validator kustom pada FormRequest. Planner dites dengan model AI palsu. Jalankan: npx tsx --test tests/essay-grounding.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { buildGroundingFactsText } from '../services/extension-planner.js'  // Impor buildGroundingFactsText dari ../services/extension-planner.js
import { checkEssayGrounding, extractTeamSizeClaims, extractYearClaims } from '../services/essay-grounding.js'  // Impor checkEssayGrounding, extractTeamSizeClaims, extractYearCl... dari ../services/essay-grounding.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * Jawaban esai buatan model harus berlandas profil. Lama pengalaman, ukuran tim, kepemimpinan, nama teknologi, gelar,
 * sertifikasi, dan nama perusahaan yang tidak ada di fakta kandidat membuat jawaban ditolak (kolom jadi pertanyaan).
 */

const FACTS = [  // Fakta kandidat yang sah
  'Python',
  'PostgreSQL',
  'Backend Developer Acme Corp Membangun layanan REST dengan Python dan PostgreSQL untuk tim produk.',
  'Universitas Kristen Duta Wacana S1 Sistem Informasi',
].join('\n')
const JOB = 'Software Engineer | Initech | Remote'  // Konstanta data uji JOB

const check = (answer: string, over: Partial<Parameters<typeof checkEssayGrounding>[0]> = {}) =>  // Pembantu: periksa jawaban terhadap fakta dan teks lowongan
  checkEssayGrounding({ answer, factsText: FACTS, jobText: JOB, allowedYears: [2], ...over })

// Tes: pengekstrak klaim tahun dan ukuran tim memahami angka, kata bilangan, dan bahasa Indonesia
test('extractYearClaims dan extractTeamSizeClaims: angka, kata bilangan, bahasa Indonesia', () => {
  assert.deepEqual(extractYearClaims('I have 5 years of experience and 10+ yrs overall'), [5, 10])  // Angka dan singkatan yrs
  assert.deepEqual(extractYearClaims('two years of Python, a 3-year degree'), [2, 3])  // Cek: extractYearClaims('two years of Python, a 3-year degree') berisi sama persis dengan [2, 3]
  assert.deepEqual(extractYearClaims('berpengalaman 5 tahun dan lima tahun lagi'), [5, 5])  // Bahasa Indonesia
  assert.deepEqual(extractYearClaims('over a decade in the field'), [10])  // Cek: extractYearClaims('over a decade in the field') berisi sama persis dengan [10]
  assert.deepEqual(extractYearClaims('I like building things'), [])  // Cek: extractYearClaims('I like building things') berisi sama persis dengan []
  assert.deepEqual(extractTeamSizeClaims('I led a team of 10 engineers'), [10])  // Cek: extractTeamSizeClaims('I led a team of 10 engineers') berisi sama persis dengan [10]
  assert.deepEqual(extractTeamSizeClaims('managed 8 developers and a 5-person team').sort(), [5, 8])  // Ukuran tim
  assert.deepEqual(extractTeamSizeClaims('memimpin tim beranggotakan 8 orang'), [8])  // Cek: extractTeamSizeClaims('memimpin tim beranggotakan 8 orang') berisi sama persis dengan [8]
  assert.deepEqual(extractTeamSizeClaims('Our team of five shipped it'), [5])  // Cek: extractTeamSizeClaims('Our team of five shipped it') berisi sama persis dengan [5]
  assert.deepEqual(extractTeamSizeClaims('I joined the team'), [])  // Cek: extractTeamSizeClaims('I joined the team') berisi sama persis dengan []
})

// Tes: contoh dari audit (5 tahun Kubernetes, memimpin tim 10) ditolak dengan semua alasannya
test('contoh dari audit: "5 years Kubernetes, led team of 10" ditolak dengan semua alasannya', () => {
  const r = check('I have 5 years of experience with Kubernetes and led a team of 10 engineers at Google.')  // Jawaban karangan
  assert.equal(r.ok, false)  // Cek: r.ok sama dengan false
  for (const reason of ['years:5', 'team_size:10', 'leadership:lead', 'tech:kubernetes', 'name:Google']) assert.ok(r.reasons.includes(reason), `${reason} dalam ${r.reasons}`)  // Ulangi untuk setiap data: cek: r.reasons.includes(reason) bernilai benar
})

// Tes: jawaban berlandas profil lolos
test('jawaban berlandas profil lolos', () => {
  const r = check('I enjoy building backend services with Python and PostgreSQL, and my two years at Acme Corp taught me to ship carefully.')  // Jawaban sesuai fakta
  assert.deepEqual(r, { ok: true, reasons: [] })  // Cek: r berisi sama persis dengan { ok: true, reasons: [] }
  assert.deepEqual(check('Saya tertarik pada peran ini karena saya suka membangun layanan dengan Python. Pengalaman dua tahun saya di Acme Corp relevan.'), { ok: true, reasons: [] })  // Jawaban Indonesia lolos
  assert.deepEqual(check('I am excited about this opportunity to grow as an engineer.'), { ok: true, reasons: [] })  // Jawaban umum tanpa klaim lolos
})

// Tes: setiap klaim ditolak sendiri-sendiri
test('setiap klaim ditolak sendiri-sendiri', () => {
  assert.deepEqual(check('I have 5 years of experience with Python.').reasons, ['years:5'])  // Klaim tahun
  assert.deepEqual(check('I have 2 years of experience with Python.').reasons, [])  // Cek: check('I have 2 years of experience with Python.').reasons berisi sama persis dengan []
  assert.deepEqual(check('I built Python services in a team of 10 people.').reasons, ['team_size:10'])  // Klaim ukuran tim
  assert.deepEqual(check('I led the Python migration at Acme Corp.').reasons, ['leadership:lead'])  // Klaim memimpin
  assert.deepEqual(check('I managed the Python services at Acme Corp.').reasons, ['leadership:manage'])  // Klaim mengelola
  assert.deepEqual(check('I was a founder who shipped Python tools.').reasons, ['leadership:found'])  // Klaim pendiri
  assert.deepEqual(check('I deployed Python services on Docker at Acme Corp.').reasons, ['tech:docker'])  // Klaim teknologi Docker
  assert.deepEqual(check("I hold a master's degree and write Python.").reasons, ['degree:master'])  // Klaim gelar master
  assert.ok(check('I hold a Master of Science and write Python.').reasons.includes('degree:master'))
  assert.deepEqual(check('I am AWS certified and write Python.').reasons.sort(), ['certification', 'tech:aws'])  // Klaim sertifikasi AWS
  assert.deepEqual(check('I interned at Tokopedia writing Python.').reasons, ['name:Tokopedia'])  // Nama perusahaan di luar fakta
  assert.deepEqual(check('Saya memiliki 5 tahun pengalaman dengan Python.').reasons, ['years:5'])  // Klaim tahun berbahasa Indonesia
  assert.deepEqual(check('Saya memimpin tim beranggotakan 8 orang di Acme Corp.').reasons.sort(), ['leadership:lead', 'team_size:8'])  // Klaim memimpin berbahasa Indonesia
})

// Tes: nama peran dan perusahaan lowongan, tautan, dan kata biasa tidak dihitung sebagai klaim
test('nama peran dan perusahaan lowongan, tautan, dan kata biasa tidak dihitung sebagai klaim', () => {
  assert.deepEqual(check('I would love to join Initech as a Software Engineer.'), { ok: true, reasons: [] })  // Nama perusahaan lowongan
  assert.deepEqual(check('I am excited about the Team Lead role', { jobText: 'Team Lead | Initech' }), { ok: true, reasons: [] })  // Nama peran lowongan
  assert.deepEqual(check('I look forward to speaking with the hiring manager about the go-to-market plan.'), { ok: true, reasons: [] })  // Kata hiring manager biasa
  assert.deepEqual(check('My portfolio is at https://github.com/someone/demo and mail me at me@example.com.'), { ok: true, reasons: [] })  // Tautan dan email
  assert.deepEqual(check('Pengalaman saya cocok dengan tim Anda.'), { ok: true, reasons: [] })  // Kalimat Indonesia biasa
  assert.deepEqual(check('I excel at communication.'), { ok: true, reasons: [] })  // Cek: check('I excel at communication.') berisi sama persis dengan { ok: true, reasons: [] }
})

// Tes: klaim yang memang tertulis di fakta kandidat lolos
test('klaim yang memang tertulis di fakta kandidat lolos', () => {
  const facts = `${FACTS}\nLed a team of 4 engineers at Acme Corp. 6 years of experience. Kubernetes certified (CKA). M.Sc. Computer Science.`  // Fakta ditambah klaim sah
  assert.deepEqual(check('I led a team of 4 engineers.', { factsText: facts }), { ok: true, reasons: [] })
  assert.deepEqual(check('I bring 6 years of experience with Kubernetes.', { factsText: facts }), { ok: true, reasons: [] })
  assert.deepEqual(check('I am certified and hold a master degree.', { factsText: facts }), { ok: true, reasons: [] })
  // Ukuran tim lain tetap ditolak walau kepemimpinan ada di fakta.
  assert.deepEqual(check('I led a team of 40 engineers.', { factsText: facts }).reasons, ['team_size:40'])
})

// Tes: jawaban angka polos untuk pertanyaan lama pengalaman dihitung sebagai klaim tahun
test('jawaban angka polos untuk pertanyaan lama pengalaman dihitung sebagai klaim tahun', () => {
  assert.deepEqual(check('7', { question: 'How many years of experience do you have with Kubernetes?' }).reasons, ['years:7'])  // Tujuh tahun tidak ada di fakta
  assert.deepEqual(check('2', { question: 'How many years of experience do you have?' }), { ok: true, reasons: [] })  // Dua tahun sesuai fakta
  assert.deepEqual(check('7', { question: 'How many projects have you shipped?' }), { ok: true, reasons: [] })  // Pertanyaan lain: angka bukan klaim tahun
})

// Tes: buildGroundingFactsText memuat skill, kerja, pendidikan, sertifikasi, token profil, dan jawaban tersimpan
test('buildGroundingFactsText: skill, kerja, pendidikan, sertifikasi, token profil, dan jawaban tersimpan; bukan email atau telepon', () => {
  const text = buildGroundingFactsText({  // Susun teks fakta
    profile: { full_name: 'Hans Gunawan', current_title: 'Backend Dev' },
    settings: { recent_employer: 'Acme' },
    skills: ['Python'],
    workRows: [{ role_title: 'Dev', company_name: 'Acme', description: 'Built APIs' }],
    educationRows: [{ institution: 'UKDW', degree: 'S1', field_of_study: 'Sistem Informasi' }],
    achievementRows: [{ title: 'AWS Cloud Practitioner', category: 'certification', issuer: 'Amazon' }],
    tokens: { full_name: 'Hans Gunawan', email: 'secret@example.com', phone: '+6281', summary: 'Ringkasan saya' },
    savedAnswers: ['Jawaban lama saya'],
  })
  for (const piece of ['Python', 'Acme', 'Built APIs', 'UKDW', 'Sistem Informasi', 'AWS Cloud Practitioner', 'Ringkasan saya', 'Jawaban lama saya', 'Backend Dev']) {  // Setiap potongan harus ada di teks fakta
    assert.ok(text.includes(piece), piece)  // Cek: text.includes(piece) bernilai benar
  }
  assert.ok(!text.includes('secret@example.com') && !text.includes('+6281'))  // Cek: text.includes('secret@example.com') && !text.includes('+6281') bernilai salah
})

// ---- lewat planner dengan model tiruan ------------------------------------------------------------------------------

const ESSAY = { controlId: 'why', kind: 'textarea', label: 'Why do you want to work here?', required: true }  // Kontrol esai uji
const PROFILE = {  // Profil uji
  skills: ['Python', 'PostgreSQL'],
  work: [{ role_title: 'Backend Developer', company_name: 'Acme Corp', description: 'Membangun layanan REST dengan Python dan PostgreSQL.', is_current: true, start_date: '2024-11-01' }],
  settings: { years_of_experience: '2' },
}

// Tes: planner menolak jawaban model dengan klaim karangan dan menjadikannya pertanyaan
test('planner: jawaban model "5 years Kubernetes, led team of 10" ditolak dan menjadi pertanyaan', async () => {
  const { byId, asked, res } = await runPlanner({  // Jalankan planner dengan model palsu
    ...PROFILE,
    controls: [ESSAY],
    ai: { actions: [{ controlId: 'why', value: 'I have 5 years of experience with Kubernetes and led a team of 10 engineers at Google.' }] },
  })
  assert.equal(byId.why, undefined)  // Cek: byId.why sama dengan undefined
  assert.ok(asked.includes('Why do you want to work here?'), JSON.stringify(asked))  // Cek: asked.includes('Why do you want to work here?') bernilai benar
  assert.equal(res.aiError, null, 'penolakan klaim bukan kegagalan AI')  // Cek: res.aiError sama dengan null (penolakan klaim bukan kegagalan AI)
})

// Tes: jawaban model berlandas profil diterima sebagai aksi ai
test('planner: jawaban model berlandas profil diterima sebagai aksi ai', async () => {
  const answer = 'I enjoy building backend services with Python and PostgreSQL, and my two years at Acme Corp taught me to ship carefully.'  // Jawaban sesuai profil
  const { byId } = await runPlanner({ ...PROFILE, controls: [ESSAY], ai: { actions: [{ controlId: 'why', value: answer }] } })  // Jalankan planner
  assert.equal(byId.why.value, answer)  // Cek: byId.why.value sama dengan answer
  assert.equal(byId.why.source, 'ai')  // Cek: byId.why.source sama dengan 'ai'
})

// Tes: jawaban satu token profil, pilihan select, dan kolom lain tidak diperiksa
test('planner: jawaban berupa satu token profil tidak diperiksa; pilihan select tidak diperiksa; kolom angka tahun diperiksa', async () => {
  const { byId, asked } = await runPlanner({  // Jalankan planner
    ...PROFILE,
    profile: { full_name: 'Hans Gunawan', summary: 'Pengembang backend dengan 9 tahun pengalaman di Kubernetes.' },
    controls: [
      { controlId: 'sum', kind: 'textarea', label: 'Tell us about yourself', required: true },
      { controlId: 'sel', kind: 'select', label: 'Preferred stack', options: ['Python', 'Kubernetes'], required: true },
      { controlId: 'yrs', kind: 'text', label: 'How many years of professional Kubernetes experience?', required: true },
    ],
    ai: { actions: [{ controlId: 'sum', value: '{{summary}}' }, { controlId: 'sel', value: 'Kubernetes' }, { controlId: 'yrs', value: '12' }] },
  })
  assert.equal(byId.sum.value, 'Pengembang backend dengan 9 tahun pengalaman di Kubernetes.')  // Cek: byId.sum.value sama dengan 'Pengembang backend dengan 9 tahun pengalaman di Kubernetes.'
  assert.equal(byId.sel.value, 'Kubernetes')  // Cek: byId.sel.value sama dengan 'Kubernetes'
  assert.equal(byId.yrs, undefined)  // Cek: byId.yrs sama dengan undefined
  assert.ok(asked.some((q) => /professional Kubernetes experience/i.test(q)), JSON.stringify(asked))  // Cek: asked.some((q) => /professional Kubernetes experience/i.test(q)) bernilai benar
})
