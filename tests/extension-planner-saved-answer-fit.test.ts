// Berkas tes ini menguji: services/extension-planner.ts (menurut nama berkas) (dengan pembantu tes helpers/plannerHarness.ts). Isinya 23 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: planner dijalankan lewat pembantu runPlanner dengan balasan model AI yang ditentukan tes.
// Jalankan: npx tsx --test tests/extension-planner-saved-answer-fit.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

// UAT-029, UAT-030, UAT-031 (3 Des 2026). Kontrol dan jawaban tersimpan asli dari lamaran SmartRecruiters "Lamar Cepat" ke
// Grab, "Intern [GIP] - Tech Engineering" (profil Hans: "Yogyakarta dan Sekitarnya"). Dulu jawaban tersimpan dipakai asal
// labelnya cocok: Facebook terisi "N/A" (portal menolak URL), City terisi headline profil ("City is required"), dan kolom minat
// terisi surat minat untuk lowongan Grab yang lain.

const HEADLINE =
  'Built multi-agent AI applications and full-stack Next.js/TypeScript systems including Applify and an LLM-powered ERP platform, alongside UKDW Teaching Assistant roles in Databases and Software Engineering...'
const OLD_GRAB_MOTIVATION =
  'I am excited to contribute my backend, mobile, and AI systems engineering experience to Grab Consumer Experience and build reliable products at Southeast Asia scale.'
const LINKEDIN_URL = 'https://www.linkedin.com/in/hans-gunawan01/'  // Konstanta data uji LINKEDIN_URL
const X_URL = 'https://x.com/HGunawan07'  // Konstanta data uji X_URL
const WEBSITE_URL = 'https://hans-porto-web.vercel.app/'  // Konstanta data uji WEBSITE_URL
const INTEREST_LABEL = 'Let the company know about your interest working there'  // Konstanta data uji INTEREST_LABEL

const link = (controlId: string, label: string, extra: Record<string, unknown> = {}) => ({  // Pembantu tes: fungsi link
  controlId,
  kind: 'text',
  label,
  inputType: 'text',
  required: false,
  sectionHeading: 'Your Profiles',
  ...extra,
})
const GRAB_CONTROLS = [  // Data uji GRAB_CONTROLS
  link('fb', 'Facebook'),
  link('x', 'X (fka Twitter)'),
  link('li', 'LinkedIn'),
  link('web', 'Website'),
  { controlId: 'city', kind: 'select', label: 'City', required: true, searchable: true, role: 'combobox', inputType: 'text', options: [], sectionHeading: 'Your Information' },
  { controlId: 'interest', kind: 'textarea', label: INTEREST_LABEL, required: false, sectionHeading: 'Message to the Hiring Team' },
]
const GRAB_ANSWERS = [  // Data uji GRAB_ANSWERS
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
const FRESH_MOTIVATION = 'I enjoy building reliable backend and AI systems, and the Grab Tech Engineering internship fits what I want to learn next.'  // Konstanta data uji FRESH_MOTIVATION

const run = (opts: Record<string, unknown> = {}) =>  // Pembantu tes: fungsi run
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

// Skenario uji: Facebook opsional dengan jawaban tersimpan "N/A" tidak diisi dan tidak ditanyakan
test('UAT-029: Facebook opsional dengan jawaban tersimpan "N/A" tidak diisi dan tidak ditanyakan', async () => {
  const { res, byId, asked, requests } = await run()  // Panggil run
  assert.equal(byId.fb, undefined, 'Facebook tidak boleh terisi "N/A"')  // Cek: byId.fb sama dengan undefined (Facebook tidak boleh terisi "N/A")
  assert.ok(!asked.includes('Facebook'), `Facebook tidak ditanyakan: ${JSON.stringify(asked)}`)  // Cek: asked.includes('Facebook') bernilai salah
  assert.deepEqual(res.skippedSavedAnswers?.filter((s) => s.controlId === 'fb'), [{ controlId: 'fb', label: 'Facebook', reason: 'null_like' }])
  // Kolom yang ditandai kosong juga tidak dikirim ke model.
  for (const r of requests) assert.ok(!r.user.includes('"Facebook"'), 'Facebook tidak ikut ke prompt model')
})

// Skenario uji: X, LinkedIn, dan Website tetap terisi dari jawaban tersimpan
test('UAT-029: X, LinkedIn, dan Website tetap terisi dari jawaban tersimpan', async () => {
  const { byId } = await run()  // Panggil run
  assert.equal(byId.x?.value, X_URL)  // Cek: byId.x?.value sama dengan X_URL
  assert.equal(byId.x?.source, 'saved')  // Cek: byId.x?.source sama dengan 'saved'
  assert.equal(byId.li?.value, LINKEDIN_URL)  // Cek: byId.li?.value sama dengan LINKEDIN_URL
  assert.equal(byId.li?.source, 'saved')  // Cek: byId.li?.source sama dengan 'saved'
  assert.equal(byId.web?.value, WEBSITE_URL)  // Cek: byId.web?.value sama dengan WEBSITE_URL
  assert.equal(byId.web?.source, 'saved')  // Cek: byId.web?.source sama dengan 'saved'
})

// Skenario uji: nama pengguna X tanpa tautan ("HGunawan07") tetap dipakai di kolom X
test('UAT-029: nama pengguna X tanpa tautan ("HGunawan07") tetap dipakai di kolom X', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'x fka twitter' ? { ...a, answer: 'HGunawan07' } : a))  // Panggil GRAB_ANSWERS.map
  const { byId } = await run({ answers })  // Panggil run
  assert.equal(byId.x?.value, 'HGunawan07')  // Cek: byId.x?.value sama dengan 'HGunawan07'
})

// Skenario uji: Facebook dengan URL asli tetap terisi
test('UAT-029: Facebook dengan URL asli tetap terisi', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'facebook' ? { ...a, answer: 'https://www.facebook.com/hans.gunawan' } : a))  // Panggil GRAB_ANSWERS.map
  const { byId } = await run({ answers })  // Panggil run
  assert.equal(byId.fb?.value, 'https://www.facebook.com/hans.gunawan')  // Cek: byId.fb?.value sama dengan 'https://www.facebook.com/hans.gunawan'
  assert.equal(byId.fb?.source, 'saved')  // Cek: byId.fb?.source sama dengan 'saved'
})

// Skenario uji: Facebook wajib dengan "N/A" tidak diisi; ditanyakan ke pengguna
test('UAT-029: Facebook wajib dengan "N/A" tidak diisi; ditanyakan ke pengguna', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'fb' ? { ...c, required: true } : c))  // Panggil GRAB_CONTROLS.map
  const { byId, asked } = await run({ controls })  // Panggil run
  assert.equal(byId.fb, undefined)  // Cek: byId.fb sama dengan undefined
  assert.ok(asked.includes('Facebook'), JSON.stringify(asked))  // Cek: asked.includes('Facebook') bernilai benar
})

// Skenario uji: City wajib tidak diisi headline; diisi kota dari profil ("Yogyakarta")
test('UAT-031: City wajib tidak diisi headline; diisi kota dari profil ("Yogyakarta")', async () => {
  const { res, byId, asked } = await run()  // Panggil run
  assert.ok(byId.city, `City harus terisi: ${JSON.stringify(res.actions)}`)  // Cek: byId.city bernilai benar
  assert.equal(byId.city.value, 'Yogyakarta')  // Cek: byId.city.value sama dengan 'Yogyakarta'
  assert.equal(byId.city.source, 'fact')  // Cek: byId.city.source sama dengan 'fact'
  assert.equal(byId.city.typeToSearch, true)  // Cek: byId.city.typeToSearch sama dengan true
  assert.ok(!String(byId.city.value).includes('multi-agent'))  // Cek: String(byId.city.value).includes('multi-agent') bernilai salah
  assert.ok(!asked.includes('City'))  // Cek: asked.includes('City') bernilai salah
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'city' && s.reason === 'not_a_place'), JSON.stringify(res.skippedSavedAnswers))
})

// Skenario uji: City tanpa kota di profil jadi pertanyaan, bukan headline
test('UAT-031: City tanpa kota di profil jadi pertanyaan, bukan headline', async () => {
  const { byId, asked } = await run({ profile: { location: '', linkedin_url: LINKEDIN_URL }, ai: { actions: [] } })  // Panggil run
  assert.equal(byId.city, undefined)  // Cek: byId.city sama dengan undefined
  assert.ok(asked.includes('City'), JSON.stringify(asked))  // Cek: asked.includes('City') bernilai benar
})

// Skenario uji: City dengan nama kota tersimpan yang wajar tetap dipakai
test('UAT-031: City dengan nama kota tersimpan yang wajar tetap dipakai', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'city' ? { ...a, answer: 'Sleman' } : a))  // Panggil GRAB_ANSWERS.map
  const { byId } = await run({ answers })  // Panggil run
  assert.equal(byId.city?.value, 'Sleman')  // Cek: byId.city?.value sama dengan 'Sleman'
  assert.equal(byId.city?.source, 'saved')  // Cek: byId.city?.source sama dengan 'saved'
})

// Skenario uji: City berbentuk input combobox bertipe text juga diisi dari profil
test('UAT-031: City berbentuk input combobox bertipe text juga diisi dari profil', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'city' ? { ...c, kind: 'text', searchable: undefined } : c))  // Panggil GRAB_CONTROLS.map
  const { byId } = await run({ controls })  // Panggil run
  assert.equal(byId.city?.value, 'Yogyakarta')  // Cek: byId.city?.value sama dengan 'Yogyakarta'
  assert.equal(byId.city?.source, 'fact')  // Cek: byId.city?.source sama dengan 'fact'
})

// Skenario uji: kolom minat tidak diisi dari jawaban tersimpan lowongan lain; model menulis untuk lowongan ini
test('UAT-030: kolom minat tidak diisi dari jawaban tersimpan lowongan lain; model menulis untuk lowongan ini', async () => {
  const { res, byId, requests } = await run()  // Panggil run
  assert.ok(byId.interest, JSON.stringify(res.actions))  // Cek: byId.interest bernilai benar
  assert.equal(byId.interest.source, 'ai')  // Cek: byId.interest.source sama dengan 'ai'
  assert.equal(byId.interest.value, FRESH_MOTIVATION)  // Cek: byId.interest.value sama dengan FRESH_MOTIVATION
  assert.notEqual(byId.interest.value, OLD_GRAB_MOTIVATION)  // Cek: byId.interest.value tidak sama dengan OLD_GRAB_MOTIVATION
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'interest' && s.reason === 'job_specific'))
  // Jawaban lama tidak ditawarkan ke model sebagai token yang bisa dipilih.
  assert.equal(requests.length, 1)
  assert.ok(!requests[0].user.includes('Q="Let the company know'), 'pertanyaan minat lama tidak masuk daftar saved_answer')  // Cek: requests[0].user.includes('Q="Let the company know') bernilai salah (pertanyaan minat lama tidak masuk daftar saved_answer)
  assert.ok(!requests[0].user.includes('Q="Facebook"'))  // Cek: requests[0].user.includes('Q="Facebook"') bernilai salah
  assert.ok(!requests[0].user.includes('Q="city"'))  // Cek: requests[0].user.includes('Q="city"') bernilai salah
  // Jawaban tersimpan lain yang sah tetap ditawarkan.
  assert.ok(requests[0].user.includes('Q="Headline"'))
})

// Skenario uji: /031: model yang tetap memilih token jawaban lama ditahan; kolomnya jadi pertanyaan
test('UAT-030/031: model yang tetap memilih token jawaban lama ditahan; kolomnya jadi pertanyaan', async () => {
  const index = (key: string) => GRAB_ANSWERS.findIndex((a) => a.question_key === key) + 1  // Pembantu tes: fungsi index
  const ai = {
    actions: [
      { controlId: 'interest', value: `{{saved_answer_${index('let the company know about your interest working there')}}}` },
      { controlId: 'city', value: `{{saved_answer_${index('city')}}}` },
      { controlId: 'fb', value: `{{saved_answer_${index('facebook')}}}` },
    ],
  }
  // Profil tanpa lokasi: kota tidak bisa diisi dari fakta, jadi hanya model (lewat token) yang bisa menjangkaunya.
  const { res, byId, asked } = await run({ ai, profile: { location: '', linkedin_url: LINKEDIN_URL } })
  assert.equal(byId.interest, undefined, 'surat minat lama tidak boleh lewat token')  // Cek: byId.interest sama dengan undefined (surat minat lama tidak boleh lewat token)
  assert.equal(byId.fb, undefined)  // Cek: byId.fb sama dengan undefined
  assert.equal(byId.city, undefined, 'headline lama tidak boleh lewat token di kolom City')  // Cek: byId.city sama dengan undefined (headline lama tidak boleh lewat token di kolom City)
  assert.ok(asked.includes(INTEREST_LABEL) && asked.includes('City'), JSON.stringify(asked))  // Cek: asked.includes(INTEREST_LABEL) && asked.includes('City') bernilai benar
  assert.ok(res.actions.every((a) => a.value !== OLD_GRAB_MOTIVATION && a.value !== HEADLINE), JSON.stringify(res.actions))
})

// Skenario uji: jawaban tersimpan umum (Headline, Summary) yang sah tidak terpengaruh
test('jawaban tersimpan umum (Headline, Summary) yang sah tidak terpengaruh', async () => {
  const controls = [
    { controlId: 'headline', kind: 'text', label: 'Headline', required: true },
    { controlId: 'summary', kind: 'textarea', label: 'Summary', required: true },
  ]
  const { byId } = await run({ controls, ai: { actions: [] } })  // Panggil run
  assert.equal(byId.headline?.value, HEADLINE)  // Cek: byId.headline?.value sama dengan HEADLINE
  assert.equal(byId.headline?.source, 'saved')  // Cek: byId.headline?.source sama dengan 'saved'
  assert.equal(byId.summary?.value, HEADLINE)  // Cek: byId.summary?.value sama dengan HEADLINE
  assert.equal(byId.summary?.source, 'saved')  // Cek: byId.summary?.source sama dengan 'saved'
})

// Skenario uji: kolom nama pendek menolak jawaban tersimpan multi-kalimat dan jatuh ke profil
test('kolom nama pendek menolak jawaban tersimpan multi-kalimat dan jatuh ke profil', async () => {
  const controls = [{ controlId: 'fn', kind: 'text', label: 'First name', required: true }]
  const answers = [{ question_key: 'first name', question_label: 'First name', answer: 'Hans builds apps. He also teaches databases.' }]
  const { byId } = await run({ controls, answers, ai: { actions: [] } })  // Panggil run
  assert.equal(byId.fn?.value, 'Hans')  // Cek: byId.fn?.value sama dengan 'Hans'
  assert.equal(byId.fn?.source, 'fact')  // Cek: byId.fn?.source sama dengan 'fact'
})

// ---------- UAT-029 (lanjutan): pengisian ulang di tab yang sama ----------
// Putaran sebelumnya meninggalkan "N/A" di kolom Facebook (portal menandainya salah) dan headline di kolom City. Perencana yang
// hanya membiarkan Facebook membuat "N/A" tetap menempel dan terus menghalangi kirim. Aksi bernilai "" berarti kosongkan kolom.

const FB_ERROR = 'Please enter a valid Facebook profile URL.'  // Konstanta data uji FB_ERROR
const withFacebook = (extra: Record<string, unknown>) => GRAB_CONTROLS.map((c) => (c.controlId === 'fb' ? { ...c, ...extra } : c))  // Pembantu tes: fungsi withFacebook
const noFacebookAnswer = GRAB_ANSWERS.filter((a) => a.question_key !== 'facebook')  // Panggil GRAB_ANSWERS.filter

// Skenario uji: rerun: Facebook berisi "N/A" dengan pesan galat dikosongkan (aksi bernilai kosong)
test('UAT-029 rerun: Facebook berisi "N/A" dengan pesan galat dikosongkan (aksi bernilai kosong)', async () => {
  const { res, byId, asked } = await run({ controls: withFacebook({ currentValue: 'N/A', errorText: FB_ERROR }) })  // Panggil run
  assert.deepEqual(byId.fb, { controlId: 'fb', kind: 'text', value: '', source: 'fact' })
  assert.ok(!asked.includes('Facebook'), JSON.stringify(asked))  // Cek: asked.includes('Facebook') bernilai salah
  // Kolom lain tidak terganggu.
  assert.equal(byId.x?.value, X_URL)
  assert.equal(res.actions.filter((a) => a.value === '').length, 1)  // Cek: res.actions.filter((a) => a.value === '').length sama dengan 1
})

// Skenario uji: rerun: Facebook berisi "N/A" tanpa pesan galat tetap dikosongkan karena jawaban tersimpannya "N/A"
test('UAT-029 rerun: Facebook berisi "N/A" tanpa pesan galat tetap dikosongkan karena jawaban tersimpannya "N/A"', async () => {
  const { byId } = await run({ controls: withFacebook({ currentValue: 'N/A' }) })  // Panggil run
  assert.equal(byId.fb?.value, '')  // Cek: byId.fb?.value sama dengan ''
})

// Skenario uji: rerun: isi bukan URL ("hans") dengan pesan galat dikosongkan walau tidak ada jawaban tersimpan
test('UAT-029 rerun: isi bukan URL ("hans") dengan pesan galat dikosongkan walau tidak ada jawaban tersimpan', async () => {
  const { byId, asked } = await run({ controls: withFacebook({ currentValue: 'hans', errorText: FB_ERROR }), answers: noFacebookAnswer })  // Panggil run
  assert.equal(byId.fb?.value, '')  // Cek: byId.fb?.value sama dengan ''
  assert.ok(!asked.includes('Facebook'))  // Cek: asked.includes('Facebook') bernilai salah
})

// Skenario uji: rerun: Facebook berisi URL yang sah tidak disentuh, juga bila jawaban tersimpannya "N/A"
test('UAT-029 rerun: Facebook berisi URL yang sah tidak disentuh, juga bila jawaban tersimpannya "N/A"', async () => {
  const controls = withFacebook({ currentValue: 'https://www.facebook.com/hans.gunawan' })  // Panggil withFacebook
  for (const answers of [GRAB_ANSWERS, noFacebookAnswer]) {  // Ulangi untuk tiap data uji
    const { byId, asked } = await run({ controls, answers })  // Panggil run
    assert.equal(byId.fb, undefined, 'tanpa aksi: isi yang sah dibiarkan')  // Cek: byId.fb sama dengan undefined (tanpa aksi: isi yang sah dibiarkan)
    assert.ok(!asked.includes('Facebook'))  // Cek: asked.includes('Facebook') bernilai salah
  }
  const withError = await run({ controls: withFacebook({ currentValue: 'https://www.facebook.com/hans.gunawan', errorText: 'Profile not found' }) })  // Panggil run
  assert.equal(withError.byId.fb, undefined, 'isi yang sah tidak dikosongkan walau halaman menandai galat')  // Cek: withError.byId.fb sama dengan undefined (isi yang sah tidak dikosongkan walau halaman menandai galat)
})

// Skenario uji: rerun: Facebook kosong tidak mendapat aksi apa pun
test('UAT-029 rerun: Facebook kosong tidak mendapat aksi apa pun', async () => {
  for (const currentValue of ['', '   ', undefined]) {  // Ulangi untuk tiap data uji
    const { res, byId, asked } = await run({ controls: withFacebook({ ...(currentValue === undefined ? {} : { currentValue }) }) })  // Panggil run
    assert.equal(byId.fb, undefined)  // Cek: byId.fb sama dengan undefined
    assert.ok(!res.actions.some((a) => a.controlId === 'fb'))  // Cek: res.actions.some((a) => a.controlId === 'fb') bernilai salah
    assert.ok(!asked.includes('Facebook'))  // Cek: asked.includes('Facebook') bernilai salah
  }
})

// Skenario uji: rerun: tanpa jawaban tersimpan dan tanpa pesan galat, isi "N/A" dibiarkan (tidak ada tanda halaman menolaknya)
test('UAT-029 rerun: tanpa jawaban tersimpan dan tanpa pesan galat, isi "N/A" dibiarkan (tidak ada tanda halaman menolaknya)', async () => {
  const { byId } = await run({ controls: withFacebook({ currentValue: 'N/A' }), answers: noFacebookAnswer })  // Panggil run
  assert.equal(byId.fb, undefined)  // Cek: byId.fb sama dengan undefined
})

// Skenario uji: rerun: jawaban tersimpan URL yang sah menimpa "N/A", bukan mengosongkan
test('UAT-029 rerun: jawaban tersimpan URL yang sah menimpa "N/A", bukan mengosongkan', async () => {
  const answers = GRAB_ANSWERS.map((a) => (a.question_key === 'facebook' ? { ...a, answer: 'https://www.facebook.com/hans.gunawan' } : a))  // Panggil GRAB_ANSWERS.map
  const { byId } = await run({ controls: withFacebook({ currentValue: 'N/A', errorText: FB_ERROR }), answers })  // Panggil run
  assert.equal(byId.fb?.value, 'https://www.facebook.com/hans.gunawan')  // Cek: byId.fb?.value sama dengan 'https://www.facebook.com/hans.gunawan'
  assert.equal(byId.fb?.source, 'saved')  // Cek: byId.fb?.source sama dengan 'saved'
})

// Skenario uji: rerun: kolom wajib tidak pernah dikosongkan; menjadi pertanyaan
test('UAT-029 rerun: kolom wajib tidak pernah dikosongkan; menjadi pertanyaan', async () => {
  const { byId, asked } = await run({ controls: withFacebook({ required: true, currentValue: 'N/A', errorText: FB_ERROR }) })  // Panggil run
  assert.equal(byId.fb, undefined)  // Cek: byId.fb sama dengan undefined
  assert.ok(asked.includes('Facebook'), JSON.stringify(asked))  // Cek: asked.includes('Facebook') bernilai benar
})

// Skenario uji: rerun: teks panjang di area teks opsional (bukan "N/A" atau URL salah) tidak dikosongkan
test('UAT-029 rerun: teks panjang di area teks opsional (bukan "N/A" atau URL salah) tidak dikosongkan', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'interest' ? { ...c, currentValue: OLD_GRAB_MOTIVATION, errorText: 'Too long' } : c))  // Panggil GRAB_CONTROLS.map
  const { res, byId } = await run({ controls, ai: { actions: [] } })  // Panggil run
  assert.equal(byId.interest, undefined)  // Cek: byId.interest sama dengan undefined
  assert.ok(!res.actions.some((a) => a.value === ''))  // Cek: res.actions.some((a) => a.value === '') bernilai salah
})

// Skenario uji: rerun: City berisi headline dari putaran lama ditimpa nama kota dari profil
test('UAT-031 rerun: City berisi headline dari putaran lama ditimpa nama kota dari profil', async () => {
  const controls = GRAB_CONTROLS.map((c) => (c.controlId === 'city' ? { ...c, currentValue: HEADLINE, errorText: 'City is required' } : c))  // Panggil GRAB_CONTROLS.map
  const { byId } = await run({ controls })  // Panggil run
  assert.equal(byId.city?.value, 'Yogyakarta')  // Cek: byId.city?.value sama dengan 'Yogyakarta'
  assert.equal(byId.city?.source, 'fact')  // Cek: byId.city?.source sama dengan 'fact'
  assert.equal(byId.city?.typeToSearch, true)  // Cek: byId.city?.typeToSearch sama dengan true
})
