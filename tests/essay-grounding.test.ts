import test from 'node:test'
import assert from 'node:assert/strict'
import { buildGroundingFactsText } from '../services/extension-planner.js'
import { checkEssayGrounding, extractTeamSizeClaims, extractYearClaims } from '../services/essay-grounding.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * Jawaban esai buatan model harus berlandas profil. Lama pengalaman, ukuran tim, kepemimpinan, nama teknologi, gelar,
 * sertifikasi, dan nama perusahaan yang tidak ada di fakta kandidat membuat jawaban ditolak (kolom jadi pertanyaan).
 */

const FACTS = [
  'Python',
  'PostgreSQL',
  'Backend Developer Acme Corp Membangun layanan REST dengan Python dan PostgreSQL untuk tim produk.',
  'Universitas Kristen Duta Wacana S1 Sistem Informasi',
].join('\n')
const JOB = 'Software Engineer | Initech | Remote'

const check = (answer: string, over: Partial<Parameters<typeof checkEssayGrounding>[0]> = {}) =>
  checkEssayGrounding({ answer, factsText: FACTS, jobText: JOB, allowedYears: [2], ...over })

test('extractYearClaims dan extractTeamSizeClaims: angka, kata bilangan, bahasa Indonesia', () => {
  assert.deepEqual(extractYearClaims('I have 5 years of experience and 10+ yrs overall'), [5, 10])
  assert.deepEqual(extractYearClaims('two years of Python, a 3-year degree'), [2, 3])
  assert.deepEqual(extractYearClaims('berpengalaman 5 tahun dan lima tahun lagi'), [5, 5])
  assert.deepEqual(extractYearClaims('over a decade in the field'), [10])
  assert.deepEqual(extractYearClaims('I like building things'), [])
  assert.deepEqual(extractTeamSizeClaims('I led a team of 10 engineers'), [10])
  assert.deepEqual(extractTeamSizeClaims('managed 8 developers and a 5-person team').sort(), [5, 8])
  assert.deepEqual(extractTeamSizeClaims('memimpin tim beranggotakan 8 orang'), [8])
  assert.deepEqual(extractTeamSizeClaims('Our team of five shipped it'), [5])
  assert.deepEqual(extractTeamSizeClaims('I joined the team'), [])
})

test('contoh dari audit: "5 years Kubernetes, led team of 10" ditolak dengan semua alasannya', () => {
  const r = check('I have 5 years of experience with Kubernetes and led a team of 10 engineers at Google.')
  assert.equal(r.ok, false)
  for (const reason of ['years:5', 'team_size:10', 'leadership:lead', 'tech:kubernetes', 'name:Google']) assert.ok(r.reasons.includes(reason), `${reason} dalam ${r.reasons}`)
})

test('jawaban berlandas profil lolos', () => {
  const r = check('I enjoy building backend services with Python and PostgreSQL, and my two years at Acme Corp taught me to ship carefully.')
  assert.deepEqual(r, { ok: true, reasons: [] })
  assert.deepEqual(check('Saya tertarik pada peran ini karena saya suka membangun layanan dengan Python. Pengalaman dua tahun saya di Acme Corp relevan.'), { ok: true, reasons: [] })
  assert.deepEqual(check('I am excited about this opportunity to grow as an engineer.'), { ok: true, reasons: [] })
})

test('setiap klaim ditolak sendiri-sendiri', () => {
  assert.deepEqual(check('I have 5 years of experience with Python.').reasons, ['years:5'])
  assert.deepEqual(check('I have 2 years of experience with Python.').reasons, [])
  assert.deepEqual(check('I built Python services in a team of 10 people.').reasons, ['team_size:10'])
  assert.deepEqual(check('I led the Python migration at Acme Corp.').reasons, ['leadership:lead'])
  assert.deepEqual(check('I managed the Python services at Acme Corp.').reasons, ['leadership:manage'])
  assert.deepEqual(check('I was a founder who shipped Python tools.').reasons, ['leadership:found'])
  assert.deepEqual(check('I deployed Python services on Docker at Acme Corp.').reasons, ['tech:docker'])
  assert.deepEqual(check("I hold a master's degree and write Python.").reasons, ['degree:master'])
  assert.ok(check('I hold a Master of Science and write Python.').reasons.includes('degree:master'))
  assert.deepEqual(check('I am AWS certified and write Python.').reasons.sort(), ['certification', 'tech:aws'])
  assert.deepEqual(check('I interned at Tokopedia writing Python.').reasons, ['name:Tokopedia'])
  assert.deepEqual(check('Saya memiliki 5 tahun pengalaman dengan Python.').reasons, ['years:5'])
  assert.deepEqual(check('Saya memimpin tim beranggotakan 8 orang di Acme Corp.').reasons.sort(), ['leadership:lead', 'team_size:8'])
})

test('nama peran dan perusahaan lowongan, tautan, dan kata biasa tidak dihitung sebagai klaim', () => {
  assert.deepEqual(check('I would love to join Initech as a Software Engineer.'), { ok: true, reasons: [] })
  assert.deepEqual(check('I am excited about the Team Lead role', { jobText: 'Team Lead | Initech' }), { ok: true, reasons: [] })
  assert.deepEqual(check('I look forward to speaking with the hiring manager about the go-to-market plan.'), { ok: true, reasons: [] })
  assert.deepEqual(check('My portfolio is at https://github.com/someone/demo and mail me at me@example.com.'), { ok: true, reasons: [] })
  assert.deepEqual(check('Pengalaman saya cocok dengan tim Anda.'), { ok: true, reasons: [] })
  assert.deepEqual(check('I excel at communication.'), { ok: true, reasons: [] })
})

test('klaim yang memang tertulis di fakta kandidat lolos', () => {
  const facts = `${FACTS}\nLed a team of 4 engineers at Acme Corp. 6 years of experience. Kubernetes certified (CKA). M.Sc. Computer Science.`
  assert.deepEqual(check('I led a team of 4 engineers.', { factsText: facts }), { ok: true, reasons: [] })
  assert.deepEqual(check('I bring 6 years of experience with Kubernetes.', { factsText: facts }), { ok: true, reasons: [] })
  assert.deepEqual(check('I am certified and hold a master degree.', { factsText: facts }), { ok: true, reasons: [] })
  // Ukuran tim lain tetap ditolak walau kepemimpinan ada di fakta.
  assert.deepEqual(check('I led a team of 40 engineers.', { factsText: facts }).reasons, ['team_size:40'])
})

test('jawaban angka polos untuk pertanyaan lama pengalaman dihitung sebagai klaim tahun', () => {
  assert.deepEqual(check('7', { question: 'How many years of experience do you have with Kubernetes?' }).reasons, ['years:7'])
  assert.deepEqual(check('2', { question: 'How many years of experience do you have?' }), { ok: true, reasons: [] })
  assert.deepEqual(check('7', { question: 'How many projects have you shipped?' }), { ok: true, reasons: [] })
})

test('buildGroundingFactsText: skill, kerja, pendidikan, sertifikasi, token profil, dan jawaban tersimpan; bukan email atau telepon', () => {
  const text = buildGroundingFactsText({
    profile: { full_name: 'Hans Gunawan', current_title: 'Backend Dev' },
    settings: { recent_employer: 'Acme' },
    skills: ['Python'],
    workRows: [{ role_title: 'Dev', company_name: 'Acme', description: 'Built APIs' }],
    educationRows: [{ institution: 'UKDW', degree: 'S1', field_of_study: 'Sistem Informasi' }],
    achievementRows: [{ title: 'AWS Cloud Practitioner', category: 'certification', issuer: 'Amazon' }],
    tokens: { full_name: 'Hans Gunawan', email: 'secret@example.com', phone: '+6281', summary: 'Ringkasan saya' },
    savedAnswers: ['Jawaban lama saya'],
  })
  for (const piece of ['Python', 'Acme', 'Built APIs', 'UKDW', 'Sistem Informasi', 'AWS Cloud Practitioner', 'Ringkasan saya', 'Jawaban lama saya', 'Backend Dev']) {
    assert.ok(text.includes(piece), piece)
  }
  assert.ok(!text.includes('secret@example.com') && !text.includes('+6281'))
})

// ---- lewat planner dengan model tiruan ------------------------------------------------------------------------------

const ESSAY = { controlId: 'why', kind: 'textarea', label: 'Why do you want to work here?', required: true }
const PROFILE = {
  skills: ['Python', 'PostgreSQL'],
  work: [{ role_title: 'Backend Developer', company_name: 'Acme Corp', description: 'Membangun layanan REST dengan Python dan PostgreSQL.', is_current: true, start_date: '2024-11-01' }],
  settings: { years_of_experience: '2' },
}

test('planner: jawaban model "5 years Kubernetes, led team of 10" ditolak dan menjadi pertanyaan', async () => {
  const { byId, asked, res } = await runPlanner({
    ...PROFILE,
    controls: [ESSAY],
    ai: { actions: [{ controlId: 'why', value: 'I have 5 years of experience with Kubernetes and led a team of 10 engineers at Google.' }] },
  })
  assert.equal(byId.why, undefined)
  assert.ok(asked.includes('Why do you want to work here?'), JSON.stringify(asked))
  assert.equal(res.aiError, null, 'penolakan klaim bukan kegagalan AI')
})

test('planner: jawaban model berlandas profil diterima sebagai aksi ai', async () => {
  const answer = 'I enjoy building backend services with Python and PostgreSQL, and my two years at Acme Corp taught me to ship carefully.'
  const { byId } = await runPlanner({ ...PROFILE, controls: [ESSAY], ai: { actions: [{ controlId: 'why', value: answer }] } })
  assert.equal(byId.why.value, answer)
  assert.equal(byId.why.source, 'ai')
})

test('planner: jawaban berupa satu token profil tidak diperiksa; pilihan select tidak diperiksa; kolom angka tahun diperiksa', async () => {
  const { byId, asked } = await runPlanner({
    ...PROFILE,
    profile: { full_name: 'Hans Gunawan', summary: 'Pengembang backend dengan 9 tahun pengalaman di Kubernetes.' },
    controls: [
      { controlId: 'sum', kind: 'textarea', label: 'Tell us about yourself', required: true },
      { controlId: 'sel', kind: 'select', label: 'Preferred stack', options: ['Python', 'Kubernetes'], required: true },
      { controlId: 'yrs', kind: 'text', label: 'How many years of professional Kubernetes experience?', required: true },
    ],
    ai: { actions: [{ controlId: 'sum', value: '{{summary}}' }, { controlId: 'sel', value: 'Kubernetes' }, { controlId: 'yrs', value: '12' }] },
  })
  assert.equal(byId.sum.value, 'Pengembang backend dengan 9 tahun pengalaman di Kubernetes.')
  assert.equal(byId.sel.value, 'Kubernetes')
  assert.equal(byId.yrs, undefined)
  assert.ok(asked.some((q) => /professional Kubernetes experience/i.test(q)), JSON.stringify(asked))
})
