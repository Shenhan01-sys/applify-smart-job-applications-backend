import test from 'node:test'
import assert from 'node:assert/strict'
import { runPlanner } from './helpers/plannerHarness.ts'

// UAT-029, UAT-030, UAT-031 (3 Des 2026). Kontrol dan jawaban tersimpan asli dari lamaran SmartRecruiters "Lamar Cepat" ke
// Grab, "Intern [GIP] - Tech Engineering" (profil Hans: "Yogyakarta dan Sekitarnya"). Dulu jawaban tersimpan dipakai asal
// labelnya cocok: Facebook terisi "N/A" (portal menolak URL), City terisi headline profil ("City is required"), dan kolom minat
// terisi surat minat untuk lowongan Grab yang lain.

const HEADLINE =
  'Built multi-agent AI applications and full-stack Next.js/TypeScript systems including Applify and an LLM-powered ERP platform, alongside UKDW Teaching Assistant roles in Databases and Software Engineering...'
const OLD_GRAB_MOTIVATION =
  'I am excited to contribute my backend, mobile, and AI systems engineering experience to Grab Consumer Experience and build reliable products at Southeast Asia scale.'
const LINKEDIN_URL = 'https://www.linkedin.com/in/hans-gunawan01/'
const X_URL = 'https://x.com/HGunawan07'
const WEBSITE_URL = 'https://hans-porto-web.vercel.app/'
const INTEREST_LABEL = 'Let the company know about your interest working there'

const link = (controlId: string, label: string, extra: Record<string, unknown> = {}) => ({
  controlId,
  kind: 'text',
  label,
  inputType: 'text',
  required: false,
  sectionHeading: 'Your Profiles',
  ...extra,
})
const GRAB_CONTROLS = [
  link('fb', 'Facebook'),
  link('x', 'X (fka Twitter)'),
  link('li', 'LinkedIn'),
  link('web', 'Website'),
  { controlId: 'city', kind: 'select', label: 'City', required: true, searchable: true, role: 'combobox', inputType: 'text', options: [], sectionHeading: 'Your Information' },
  { controlId: 'interest', kind: 'textarea', label: INTEREST_LABEL, required: false, sectionHeading: 'Message to the Hiring Team' },
]
const GRAB_ANSWERS = [
  { question_key: 'facebook', question_label: 'Facebook', answer: 'N/A' },
  { question_key: 'x fka twitter', question_label: 'X (fka Twitter)', answer: X_URL },
  { question_key: 'linkedin', question_label: 'LinkedIn', answer: LINKEDIN_URL },
  { question_key: 'website', question_label: 'Website', answer: WEBSITE_URL },
  { question_key: 'city', question_label: 'city', answer: HEADLINE },
  { question_key: 'headline', question_label: 'Headline', answer: HEADLINE },
  { question_key: 'summary', question_label: 'Summary', answer: HEADLINE },
  { question_key: 'please describe your relevant experience in one concise sentence', question_label: 'Please describe your relevant experience in one concise sentence!', answer: HEADLINE },
  { question_key: 'let the company know about your interest working there', question_label: INTEREST_LABEL, answer: OLD_GRAB_MOTIVATION },
]
const FRESH_MOTIVATION = 'I enjoy building reliable backend and AI systems, and the Grab Tech Engineering internship fits what I want to learn next.'

const run = (opts: Record<string, unknown> = {}) =>
  runPlanner({
    controls: GRAB_CONTROLS,
    answers: GRAB_ANSWERS,
    skills: ['TypeScript', 'Node.js', 'PostgreSQL'],
    profile: { location: 'Yogyakarta dan Sekitarnya', linkedin_url: LINKEDIN_URL },
    job: { title: 'Intern [GIP] - Tech Engineering', company: 'Grab', location: 'Singapore' },
    pageUrl: 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/e0e9bbe0-0000-4000-8000-000000000001',
    ai: { actions: [{ controlId: 'interest', value: FRESH_MOTIVATION }] },
    ...opts,
  } as any)

test('UAT-029: Facebook opsional dengan jawaban tersimpan "N/A" tidak diisi dan tidak ditanyakan', async () => {
  const { res, byId, asked, requests } = await run()
  assert.equal(byId.fb, undefined, 'Facebook tidak boleh terisi "N/A"')
  assert.ok(!asked.includes('Facebook'), `Facebook tidak ditanyakan: ${JSON.stringify(asked)}`)
  assert.deepEqual(res.skippedSavedAnswers?.filter((s) => s.controlId === 'fb'), [{ controlId: 'fb', label: 'Facebook', reason: 'null_like' }])
  // Kolom yang ditandai kosong juga tidak dikirim ke model.
  for (const r of requests) assert.ok(!r.user.includes('"Facebook"'), 'Facebook tidak ikut ke prompt model')
})

test('UAT-029: X, LinkedIn, dan Website tetap terisi dari jawaban tersimpan', async () => {
  const { byId } = await run()
  assert.equal(byId.x?.value, X_URL)
  assert.equal(byId.x?.source, 'saved')
  assert.equal(byId.li?.value, LINKEDIN_URL)
  assert.equal(byId.li?.source, 'saved')
  assert.equal(byId.web?.value, WEBSITE_URL)
  assert.equal(byId.web?.source, 'saved')
})

test('UAT-029: nama pengguna X tanpa tautan ("HGunawan07") tetap dipakai di kolom X', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'x fka twitter' ? { ...a, answer: 'HGunawan07' } : a))
  const { byId } = await run({ answers })
  assert.equal(byId.x?.value, 'HGunawan07')
})

test('UAT-029: Facebook dengan URL asli tetap terisi', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'facebook' ? { ...a, answer: 'https://www.facebook.com/hans.gunawan' } : a))
  const { byId } = await run({ answers })
  assert.equal(byId.fb?.value, 'https://www.facebook.com/hans.gunawan')
  assert.equal(byId.fb?.source, 'saved')
})

test('UAT-029: Facebook wajib dengan "N/A" tidak diisi; ditanyakan ke pengguna', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'fb' ? { ...c, required: true } : c))
  const { byId, asked } = await run({ controls })
  assert.equal(byId.fb, undefined)
  assert.ok(asked.includes('Facebook'), JSON.stringify(asked))
})

test('UAT-031: City wajib tidak diisi headline; diisi kota dari profil ("Yogyakarta")', async () => {
  const { res, byId, asked } = await run()
  assert.ok(byId.city, `City harus terisi: ${JSON.stringify(res.actions)}`)
  assert.equal(byId.city.value, 'Yogyakarta')
  assert.equal(byId.city.source, 'fact')
  assert.equal(byId.city.typeToSearch, true)
  assert.ok(!String(byId.city.value).includes('multi-agent'))
  assert.ok(!asked.includes('City'))
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'city' && s.reason === 'not_a_place'), JSON.stringify(res.skippedSavedAnswers))
})

test('UAT-031: City tanpa kota di profil jadi pertanyaan, bukan headline', async () => {
  const { byId, asked } = await run({ profile: { location: '', linkedin_url: LINKEDIN_URL }, ai: { actions: [] } })
  assert.equal(byId.city, undefined)
  assert.ok(asked.includes('City'), JSON.stringify(asked))
})

test('UAT-031: City dengan nama kota tersimpan yang wajar tetap dipakai', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'city' ? { ...a, answer: 'Sleman' } : a))
  const { byId } = await run({ answers })
  assert.equal(byId.city?.value, 'Sleman')
  assert.equal(byId.city?.source, 'saved')
})

test('UAT-031: City berbentuk input combobox bertipe text juga diisi dari profil', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'city' ? { ...c, kind: 'text', searchable: undefined } : c))
  const { byId } = await run({ controls })
  assert.equal(byId.city?.value, 'Yogyakarta')
  assert.equal(byId.city?.source, 'fact')
})

test('UAT-030: kolom minat tidak diisi dari jawaban tersimpan lowongan lain; model menulis untuk lowongan ini', async () => {
  const { res, byId, requests } = await run()
  assert.ok(byId.interest, JSON.stringify(res.actions))
  assert.equal(byId.interest.source, 'ai')
  assert.equal(byId.interest.value, FRESH_MOTIVATION)
  assert.notEqual(byId.interest.value, OLD_GRAB_MOTIVATION)
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'interest' && s.reason === 'job_specific'))
  // Jawaban lama tidak ditawarkan ke model sebagai token yang bisa dipilih.
  assert.equal(requests.length, 1)
  assert.ok(!requests[0].user.includes('Q="Let the company know'), 'pertanyaan minat lama tidak masuk daftar saved_answer')
  assert.ok(!requests[0].user.includes('Q="Facebook"'))
  assert.ok(!requests[0].user.includes('Q="city"'))
  // Jawaban tersimpan lain yang sah tetap ditawarkan.
  assert.ok(requests[0].user.includes('Q="Headline"'))
})

test('UAT-030/031: model yang tetap memilih token jawaban lama ditahan; kolomnya jadi pertanyaan', async () => {
  const index = (key: string) => GRAB_ANSWERS.findIndex((a) => a.question_key === key) + 1
  const ai = {
    actions: [
      { controlId: 'interest', value: `{{saved_answer_${index('let the company know about your interest working there')}}}` },
      { controlId: 'city', value: `{{saved_answer_${index('city')}}}` },
      { controlId: 'fb', value: `{{saved_answer_${index('facebook')}}}` },
    ],
  }
  // Profil tanpa lokasi: kota tidak bisa diisi dari fakta, jadi hanya model (lewat token) yang bisa menjangkaunya.
  const { res, byId, asked } = await run({ ai, profile: { location: '', linkedin_url: LINKEDIN_URL } })
  assert.equal(byId.interest, undefined, 'surat minat lama tidak boleh lewat token')
  assert.equal(byId.fb, undefined)
  assert.equal(byId.city, undefined, 'headline lama tidak boleh lewat token di kolom City')
  assert.ok(asked.includes(INTEREST_LABEL) && asked.includes('City'), JSON.stringify(asked))
  assert.ok(res.actions.every((a) => a.value !== OLD_GRAB_MOTIVATION && a.value !== HEADLINE), JSON.stringify(res.actions))
})

test('jawaban tersimpan umum (Headline, Summary) yang sah tidak terpengaruh', async () => {
  const controls = [
    { controlId: 'headline', kind: 'text', label: 'Headline', required: true },
    { controlId: 'summary', kind: 'textarea', label: 'Summary', required: true },
  ]
  const { byId } = await run({ controls, ai: { actions: [] } })
  assert.equal(byId.headline?.value, HEADLINE)
  assert.equal(byId.headline?.source, 'saved')
  assert.equal(byId.summary?.value, HEADLINE)
  assert.equal(byId.summary?.source, 'saved')
})

test('kolom nama pendek menolak jawaban tersimpan multi-kalimat dan jatuh ke profil', async () => {
  const controls = [{ controlId: 'fn', kind: 'text', label: 'First name', required: true }]
  const answers = [{ question_key: 'first name', question_label: 'First name', answer: 'Hans builds apps. He also teaches databases.' }]
  const { byId } = await run({ controls, answers, ai: { actions: [] } })
  assert.equal(byId.fn?.value, 'Hans')
  assert.equal(byId.fn?.source, 'fact')
})

// ---------- UAT-029 (lanjutan): pengisian ulang di tab yang sama ----------
// Putaran sebelumnya meninggalkan "N/A" di kolom Facebook (portal menandainya salah) dan headline di kolom City. Perencana yang
// hanya membiarkan Facebook membuat "N/A" tetap menempel dan terus menghalangi kirim. Aksi bernilai "" berarti kosongkan kolom.

const FB_ERROR = 'Please enter a valid Facebook profile URL.'
const withFacebook = (extra: Record<string, unknown>) => GRAB_CONTROLS.map((c) => (c.controlId === 'fb' ? { ...c, ...extra } : c))
const noFacebookAnswer = GRAB_ANSWERS.filter((a) => a.question_key !== 'facebook')

test('UAT-029 rerun: Facebook berisi "N/A" dengan pesan galat dikosongkan (aksi bernilai kosong)', async () => {
  const { res, byId, asked } = await run({ controls: withFacebook({ currentValue: 'N/A', errorText: FB_ERROR }) })
  assert.deepEqual(byId.fb, { controlId: 'fb', kind: 'text', value: '', source: 'fact' })
  assert.ok(!asked.includes('Facebook'), JSON.stringify(asked))
  // Kolom lain tidak terganggu.
  assert.equal(byId.x?.value, X_URL)
  assert.equal(res.actions.filter((a) => a.value === '').length, 1)
})

test('UAT-029 rerun: Facebook berisi "N/A" tanpa pesan galat tetap dikosongkan karena jawaban tersimpannya "N/A"', async () => {
  const { byId } = await run({ controls: withFacebook({ currentValue: 'N/A' }) })
  assert.equal(byId.fb?.value, '')
})

test('UAT-029 rerun: isi bukan URL ("hans") dengan pesan galat dikosongkan walau tidak ada jawaban tersimpan', async () => {
  const { byId, asked } = await run({ controls: withFacebook({ currentValue: 'hans', errorText: FB_ERROR }), answers: noFacebookAnswer })
  assert.equal(byId.fb?.value, '')
  assert.ok(!asked.includes('Facebook'))
})

test('UAT-029 rerun: Facebook berisi URL yang sah tidak disentuh, juga bila jawaban tersimpannya "N/A"', async () => {
  const controls = withFacebook({ currentValue: 'https://www.facebook.com/hans.gunawan' })
  for (const answers of [GRAB_ANSWERS, noFacebookAnswer]) {
    const { byId, asked } = await run({ controls, answers })
    assert.equal(byId.fb, undefined, 'tanpa aksi: isi yang sah dibiarkan')
    assert.ok(!asked.includes('Facebook'))
  }
  const withError = await run({ controls: withFacebook({ currentValue: 'https://www.facebook.com/hans.gunawan', errorText: 'Profile not found' }) })
  assert.equal(withError.byId.fb, undefined, 'isi yang sah tidak dikosongkan walau halaman menandai galat')
})

test('UAT-029 rerun: Facebook kosong tidak mendapat aksi apa pun', async () => {
  for (const currentValue of ['', '   ', undefined]) {
    const { res, byId, asked } = await run({ controls: withFacebook({ ...(currentValue === undefined ? {} : { currentValue }) }) })
    assert.equal(byId.fb, undefined)
    assert.ok(!res.actions.some((a) => a.controlId === 'fb'))
    assert.ok(!asked.includes('Facebook'))
  }
})

test('UAT-029 rerun: tanpa jawaban tersimpan dan tanpa pesan galat, isi "N/A" dibiarkan (tidak ada tanda halaman menolaknya)', async () => {
  const { byId } = await run({ controls: withFacebook({ currentValue: 'N/A' }), answers: noFacebookAnswer })
  assert.equal(byId.fb, undefined)
})

test('UAT-029 rerun: jawaban tersimpan URL yang sah menimpa "N/A", bukan mengosongkan', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'facebook' ? { ...a, answer: 'https://www.facebook.com/hans.gunawan' } : a))
  const { byId } = await run({ controls: withFacebook({ currentValue: 'N/A', errorText: FB_ERROR }), answers })
  assert.equal(byId.fb?.value, 'https://www.facebook.com/hans.gunawan')
  assert.equal(byId.fb?.source, 'saved')
})

test('UAT-029 rerun: kolom wajib tidak pernah dikosongkan; menjadi pertanyaan', async () => {
  const { byId, asked } = await run({ controls: withFacebook({ required: true, currentValue: 'N/A', errorText: FB_ERROR }) })
  assert.equal(byId.fb, undefined)
  assert.ok(asked.includes('Facebook'), JSON.stringify(asked))
})

test('UAT-029 rerun: teks panjang di area teks opsional (bukan "N/A" atau URL salah) tidak dikosongkan', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'interest' ? { ...c, currentValue: OLD_GRAB_MOTIVATION, errorText: 'Too long' } : c))
  const { res, byId } = await run({ controls, ai: { actions: [] } })
  assert.equal(byId.interest, undefined)
  assert.ok(!res.actions.some((a) => a.value === ''))
})

test('UAT-031 rerun: City berisi headline dari putaran lama ditimpa nama kota dari profil', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'city' ? { ...c, currentValue: HEADLINE, errorText: 'City is required' } : c))
  const { byId } = await run({ controls })
  assert.equal(byId.city?.value, 'Yogyakarta')
  assert.equal(byId.city?.source, 'fact')
  assert.equal(byId.city?.typeToSearch, true)
})
