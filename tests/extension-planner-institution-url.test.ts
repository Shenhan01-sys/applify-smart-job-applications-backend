// Tes unit dan integrasi untuk kolom institusi dan URL di ExtensionPlanner (services/extension-planner.ts: isUrlValue, isUrlishControl, isInstitutionControl, dropMisplacedUrlActions, planInstitutionAnswers): nama kampus dan tautan profil tidak boleh tertukar.
// Aturan: kolom Institution diisi nama kuliah dari baris pendidikan (satu kolom = kuliah terbaru, beberapa kolom = baris ke-N), URL tidak boleh masuk kolom non-URL, dan blok pendidikan berulang melebihi baris profil tidak diisi model. Model dipalsukan. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache, orderedEducation, planInstitutionAnswers, sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache, orderedE... dari ../services/extension-planner.js
import {  // Impor fungsi pendukung dari planner
  dropMisplacedUrlActions,  // Impor dropMisplacedUrlActions
  isHighSchoolInstitutionControl,  // Impor isHighSchoolInstitutionControl
  isInstitutionControl,  // Impor isInstitutionControl
  isUrlValue,  // Impor isUrlValue
  isUrlishControl,  // Impor isUrlishControl
} from '../services/extension-field-guards.js'  // Sumber impor: ../services/extension-field-guards.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Uji kirim nyata SmartRecruiters (27 November 2026, Pusat Inovasi Global): kolom wajib "Institution*" pada blok Education
// ke-4 terisi URL LinkedIn. Aturan: URL hanya ke kolom URL, nama institusi hanya dari tabel `education`.

const LINKEDIN = 'https://www.linkedin.com/in/hans-gunawan01'  // Konstanta data uji LINKEDIN
const GITHUB = 'https://github.com/Shenhan01-sys'  // Konstanta data uji GITHUB

const EDUCATION = [  // Baris pendidikan uji
  { institution: 'SMA Negeri 1 Yogyakarta', degree: 'SMA/IPA', start_year: 2018, end_year: 2021, is_current: false },  // Baris pendidikan uji
  { institution: 'Universitas Kristen Duta Wacana', degree: 'S1 Sistem Informasi', start_year: 2022, end_year: 2026, is_current: true },  // Baris pendidikan uji
]

async function plan(opts: {  // Pembantu: jalankan planner dan kembalikan aksi, pertanyaan, dan prompt
  jobId: string
  controls: any[]
  ai?: unknown
  education?: any[]
  answers?: Array<{ question_key: string; question_label: string; answer: string }>
  pageUrl?: string
}) {
  invalidatePlannerContextCache()
  let prompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan model palsu
    prompt = JSON.stringify(req)
    return { model: 'm', text: JSON.stringify(opts.ai ?? { actions: [] }) }
  })
  const res = await planner.planForm({  // Minta rencana pengisian
    db: makeExtensionTestDb({
      jobs: [{ id: opts.jobId, title: 'Python Developer', company: 'Pusat Inovasi Global', description: '', location: 'Kochi' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], linkedin_url: LINKEDIN, github_url: GITHUB }],
      education: (opts.education ?? EDUCATION).map((e) => ({ user_id: USER_ID, ...e })),
      user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, ...a })),
    }).db,
    userId: USER_ID,
    jobId: opts.jobId,
    pageUrl: opts.pageUrl ?? 'https://jobs.smartrecruiters.com/oneclick-ui/company/PusatInovasiGlobal/publication/x',
    rawControls: opts.controls,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))  // Peta controlId ke aksi
  const asked = res.pendingQuestions.map((q: any) => q.label)  // Daftar label pertanyaan
  return { res, byId, asked, prompt }
}

const inst = (id: string, extra: Record<string, unknown> = {}) => ({ controlId: id, kind: 'text', label: 'Institution*', required: true, ...extra })  // Pembuat kontrol institusi

// ---------------------------------------------------------------------------------------------------------------------
// Penjaga murni
// ---------------------------------------------------------------------------------------------------------------------

// Tes: isUrlValue hanya untuk nilai yang seluruhnya satu URL
test('isUrlValue: hanya nilai yang seluruhnya satu URL', () => {
  for (const v of [LINKEDIN, GITHUB, 'http://example.com/a', 'www.hans.dev', 'linkedin.com/in/hans', 'github.com/Shenhan01-sys', ' https://x.io/y ']) {  // Untuk tiap nilai URL
    assert.equal(isUrlValue(v), true, v)  // Cek: isUrlValue(v) sama dengan true
  }
  for (const v of [  // Untuk tiap nilai bukan URL
    'Universitas Kristen Duta Wacana',
    'Node.js',
    'Lihat https://github.com/x untuk contoh kode saya',
    'hans@example.com',
    '',
    '   ',
    null,
    undefined,
    42,
    true,
  ]) {
    assert.equal(isUrlValue(v as unknown), false, String(v))  // Cek: isUrlValue(v as unknown) sama dengan false
  }
})

// Tes: isUrlishControl; label yang menanyakan URL lolos, Institution tidak
test('isUrlishControl: label yang menanyakan URL lolos, Institution tidak, walau grup atau name menyebut LinkedIn', () => {
  const base = { kind: 'text' as const, groupLabel: '', name: '', placeholder: '', inputType: 'text' }  // Kontrol dasar
  for (const label of ['LinkedIn', 'LinkedIn Profile URL', 'Github Profile*', 'Website', 'Portfolio', 'Portofolio / Tautan', 'Personal site', 'Link to your work', 'X (fka Twitter)']) {  // Label yang menanyakan URL
    assert.equal(isUrlishControl({ ...base, label }), true, label)  // Cek: isUrlishControl({ ...base, label }) sama dengan true
  }
  assert.equal(isUrlishControl({ ...base, label: 'Anything', inputType: 'url' }), true, 'inputType url')  // Cek: isUrlishControl({ ...base, label: 'Anything', inputType: 'url' }) sama dengan true (inputType url)
  assert.equal(isUrlishControl({ ...base, label: 'Anything', placeholder: 'https://' }), true, 'placeholder http')  // Cek: isUrlishControl({ ...base, label: 'Anything', placeholder: 'https://' }) sama dengan true (placeholder http)
  assert.equal(isUrlishControl({ ...base, label: 'Profile', groupLabel: 'Links' }), true, 'label polos ikut grup')  // Cek: isUrlishControl({ ...base, label: 'Profile', groupLabel: 'Links' }) sama dengan true (label polos ikut grup)
  assert.equal(isUrlishControl({ ...base, label: '', name: '', groupLabel: 'Web profiles' }), true, 'tanpa label ikut grup')  // Cek: tanpa label ikut grup

  for (const label of ['Institution*', 'School', 'University', 'Company', 'Job title', 'Description', 'Major', 'Full name']) {  // Label yang bukan URL
    assert.equal(isUrlishControl({ ...base, label }), false, label)  // Cek: isUrlishControl({ ...base, label }) sama dengan false
  }
  assert.equal(isUrlishControl({ ...base, label: 'Institution*', groupLabel: 'LinkedIn', name: 'linkedin' }), false, 'grup dan name tercemar')  // Cek: grup dan name tercemar
  assert.equal(isUrlishControl({ ...base, label: 'Institution*', groupLabel: 'Links' }), false)  // Cek: isUrlishControl({ ...base, label: 'Institution*', groupLabel: 'Links' }) sama dengan false
  assert.equal(isUrlishControl({ ...base, label: 'Company', groupLabel: 'Links profile' }), false, 'label bermakna lain tidak ikut grup')  // Cek: label bermakna lain tidak ikut grup
  assert.equal(isUrlishControl({ ...base, label: 'Major', groupLabel: 'LinkedIn' }), false)  // Cek: isUrlishControl({ ...base, label: 'Major', groupLabel: 'LinkedIn' }) sama dengan false
})

// Tes: isInstitutionControl; nama institusi ya, atribut pendidikan dan pertanyaan lain tidak
test('isInstitutionControl: nama institusi ya; atribut pendidikan, pertanyaan, dan jenis lain tidak', () => {
  const base = { kind: 'text' as const, groupLabel: '', name: '', placeholder: '', inputType: 'text' }  // Kontrol dasar
  for (const label of ['Institution*', 'School', 'University', 'College', 'School name', 'Name of school', 'Nama sekolah', 'Universitas', 'Last university attended', 'High school']) {  // Label institusi
    assert.equal(isInstitutionControl({ ...base, label }), true, label)  // Cek: isInstitutionControl({ ...base, label }) sama dengan true
  }
  assert.equal(isInstitutionControl({ ...base, kind: 'select', label: 'University' }), true, 'select ikut')  // Cek: isInstitutionControl({ ...base, kind: 'select', label: 'University' }) sama dengan true (select ikut)
  for (const label of [  // Label yang bukan institusi
    'School location',
    'University graduation year',
    'Degree',
    'Field of study',
    'Institution website',
    'Did you attend a university?',
    'Which university did you attend?',
    'Apakah Anda lulusan universitas',
    'Company',
    'Job title',
    '',
  ]) {
    assert.equal(isInstitutionControl({ ...base, label }), false, label)  // Cek: isInstitutionControl({ ...base, label }) sama dengan false
  }
  assert.equal(isInstitutionControl({ ...base, kind: 'checkbox', label: 'University' }), false, 'checkbox bukan nama')  // Cek: isInstitutionControl({ ...base, kind: 'checkbox', label: 'University' }) sama dengan false (checkbox bukan nama)
  assert.equal(isInstitutionControl({ ...base, kind: 'textarea', label: 'University' }), false, 'textarea bukan nama')  // Cek: isInstitutionControl({ ...base, kind: 'textarea', label: 'University' }) sama dengan false (textarea bukan nama)
  assert.equal(isHighSchoolInstitutionControl({ ...base, label: 'High school' }), true)  // Cek: isHighSchoolInstitutionControl({ ...base, label: 'High school' }) sama dengan true
  assert.equal(isHighSchoolInstitutionControl({ ...base, label: 'SMA/SMK' }), true)  // Cek: isHighSchoolInstitutionControl({ ...base, label: 'SMA/SMK' }) sama dengan true
  assert.equal(isHighSchoolInstitutionControl({ ...base, label: 'University' }), false)  // Cek: isHighSchoolInstitutionControl({ ...base, label: 'University' }) sama dengan false
})

// Tes: dropMisplacedUrlActions membuang URL di kolom non-URL, tetapi tidak di kolom URL dan teks biasa
test('dropMisplacedUrlActions: URL di kolom non-URL dibuang, di kolom URL dan teks biasa dibiarkan', () => {
  const controls = sanitizeExtensionControls([  // Saring kontrol
    { controlId: 'inst', kind: 'text', label: 'Institution*' },  // Kontrol uji inst: jenis text, label Institution*
    { controlId: 'li', kind: 'text', label: 'LinkedIn' },  // Kontrol uji li: jenis text, label LinkedIn
    { controlId: 'about', kind: 'textarea', label: 'Tell us about yourself' },  // Kontrol uji about: jenis textarea, label Tell us about yourself
    { controlId: 'chk', kind: 'checkbox', label: 'Remote' },  // Kontrol uji chk: jenis checkbox, label Remote
  ])
  const { actions, droppedControlIds } = dropMisplacedUrlActions(  // Buang aksi yang salah tempat
    [
      { controlId: 'inst', value: LINKEDIN },  // Balasan model: isi inst dengan LINKEDIN
      { controlId: 'li', value: LINKEDIN },  // Balasan model: isi li dengan LINKEDIN
      { controlId: 'about', value: `Profil saya ada di ${LINKEDIN} dan kode di ${GITHUB}.` },
      { controlId: 'chk', value: true },  // Balasan model: isi chk dengan true
      { controlId: 'ghost', value: LINKEDIN },  // Balasan model: isi ghost dengan LINKEDIN
    ],
    controls
  )
  assert.deepEqual(droppedControlIds, ['inst'])  // Cek: droppedControlIds berisi sama persis dengan ['inst']
  assert.deepEqual(actions.map((a) => a.controlId), ['li', 'about', 'chk', 'ghost'])  // Cek: actions.map((a) => a.controlId) berisi sama persis dengan ['li', 'about', 'chk', 'ghost']
})

// Tes: planInstitutionAnswers; satu kolom kuliah terbaru, beberapa kolom baris ke-N
test('planInstitutionAnswers: satu kolom = kuliah terbaru; beberapa kolom = baris ke-N; kelebihan blok = null', () => {
  const ctl = (id: string, extra: Record<string, unknown> = {}) =>  // Pembuat kontrol
    sanitizeExtensionControls([{ controlId: id, kind: 'text', label: 'Institution*', ...extra }])[0]
  const single = planInstitutionAnswers([ctl('a')], EDUCATION)  // Satu kolom
  assert.deepEqual(single.get('a'), { answer: 'Universitas Kristen Duta Wacana', repeated: false })

  const four = planInstitutionAnswers([ctl('a'), ctl('b'), ctl('c'), ctl('d')], EDUCATION)  // Empat kolom
  assert.deepEqual([...four.values()].map((v) => v.answer), ['Universitas Kristen Duta Wacana', 'SMA Negeri 1 Yogyakarta', null, null])
  assert.ok([...four.values()].every((v) => v.repeated))  // Cek: [...four.values()].every((v) => v.repeated) bernilai benar

  // repeaterIndex (mulai 1) menentukan baris walau hanya satu kolom yang dikirim.
  const second = planInstitutionAnswers([ctl('x', { repeaterIndex: 2 })], EDUCATION)
  assert.deepEqual(second.get('x'), { answer: 'SMA Negeri 1 Yogyakarta', repeated: true })
  const beyond = planInstitutionAnswers([ctl('y', { repeaterIndex: 3 })], EDUCATION)  // Indeks berulang melebihi baris
  assert.deepEqual(beyond.get('y'), { answer: null, repeated: true })  // Cek: beyond.get('y') berisi sama persis dengan { answer: null, repeated: true }

  assert.deepEqual(planInstitutionAnswers([ctl('a')], []).get('a'), { answer: null, repeated: false })
  assert.deepEqual(planInstitutionAnswers([ctl('a')], null).get('a'), { answer: null, repeated: false })
  assert.equal(planInstitutionAnswers([sanitizeExtensionControls([{ controlId: 'c', kind: 'text', label: 'Company' }])[0]], EDUCATION).size, 0)
  assert.deepEqual(orderedEducation(EDUCATION).map((r) => r.institution), ['Universitas Kristen Duta Wacana', 'SMA Negeri 1 Yogyakarta'])
  assert.deepEqual(orderedEducation([{ institution: '  ' }, null, { institution: 'X' }] as any), [{ institution: 'X' }])
})

// ---------------------------------------------------------------------------------------------------------------------
// Perencana lengkap
// ---------------------------------------------------------------------------------------------------------------------

// Tes: SmartRecruiters dengan empat blok Education dan dua baris di profil; blok 3 dan 4 kosong
test('SmartRecruiters: empat blok Education, dua baris di profil. Blok 3 dan 4 kosong dan menjadi Perlu dicek, bukan URL LinkedIn', async () => {
  const controls = [  // Daftar kontrol
    inst('i1'),
    inst('i2'),
    inst('i3'),
    inst('i4'),
    { controlId: 'li', kind: 'text', label: 'LinkedIn', required: false },  // Kontrol uji li: jenis text, label LinkedIn
    { controlId: 'x', kind: 'text', label: 'X (fka Twitter)', required: false },  // Kontrol uji x: jenis text, label X (fka Twitter)
  ]
  // Model yang keliru menaruh {{linkedin_url}} di semua Institution (perilaku yang terjadi di uji nyata).
  const ai = { actions: ['i1', 'i2', 'i3', 'i4'].map((controlId) => ({ controlId, value: '{{linkedin_url}}' })) }
  const { res, byId, asked, prompt } = await plan({ jobId: 'job-sr-4edu', controls, ai })  // Jalankan

  assert.equal(byId.i1.value, 'Universitas Kristen Duta Wacana')  // Cek: byId.i1.value sama dengan 'Universitas Kristen Duta Wacana'
  assert.equal(byId.i2.value, 'SMA Negeri 1 Yogyakarta')  // Cek: byId.i2.value sama dengan 'SMA Negeri 1 Yogyakarta'
  assert.equal(byId.i1.source, 'fact')  // Cek: byId.i1.source sama dengan 'fact'
  assert.ok(!('i3' in byId) && !('i4' in byId), JSON.stringify(res.actions))  // Cek: 'i3' in byId) && !('i4' in byId bernilai salah
  assert.equal(byId.li.value, LINKEDIN, 'kolom LinkedIn sungguhan tetap terisi')  // Cek: byId.li.value sama dengan LINKEDIN (kolom LinkedIn sungguhan tetap terisi)
  assert.ok(!res.actions.some((a: any) => a.controlId.startsWith('i') && String(a.value).includes('linkedin')), JSON.stringify(res.actions))
  // Blok kelebihan dilaporkan sebagai pertanyaan wajib dan tidak pernah dikirim ke model.
  assert.equal(res.pendingQuestions.filter((q: any) => /institution/i.test(q.label)).length >= 1, true, JSON.stringify(asked))
  assert.doesNotMatch(prompt, /\\"controlId\\":\\"i[1-4]\\"/)  // Cek: prompt tidak cocok dengan pola /\\"controlId\\":\\"i[1-4]\\"/
})

// Tes: Institution tunggal dengan grup dan name tercemar LinkedIn tetap nama kuliah
test('Institution tunggal dengan grup dan name tercemar "LinkedIn": tetap nama kuliah, tidak URL (jalur pencocokan label)', async () => {
  const { byId } = await plan({  // Jalankan
    jobId: 'job-polluted',
    controls: [inst('i1', { groupLabel: 'LinkedIn', name: 'linkedin_institution', placeholder: 'LinkedIn' })],
  })
  assert.equal(byId.i1.value, 'Universitas Kristen Duta Wacana')  // Cek: byId.i1.value sama dengan 'Universitas Kristen Duta Wacana'
})

// Tes: Institution tanpa data pendidikan tidak diisi, tidak ke AI, jadi pertanyaan
test('Institution tanpa data pendidikan: tidak diisi, tidak ke AI, jadi Perlu dicek walau AI menjawab URL atau nama karangan', async () => {
  const { res, byId, asked, prompt } = await plan({  // Jalankan
    jobId: 'job-no-edu',
    education: [],
    controls: [inst('i1'), { controlId: 'li', kind: 'text', label: 'LinkedIn', required: false }],
    ai: { actions: [{ controlId: 'i1', value: '{{linkedin_url}}' }, { controlId: 'li', value: '{{linkedin_url}}' }] },
  })
  assert.ok(!('i1' in byId), JSON.stringify(res.actions))  // Cek: 'i1' in byId bernilai salah
  assert.ok(asked.includes('Institution*'), JSON.stringify(asked))  // Cek: asked.includes('Institution*') bernilai benar
  assert.doesNotMatch(prompt, /\\"controlId\\":\\"i1\\"/)  // Cek: prompt tidak cocok dengan pola /\\"controlId\\":\\"i1\\"/
  assert.equal(byId.li.value, LINKEDIN)  // Cek: byId.li.value sama dengan LINKEDIN
})

// Tes: jawaban tersimpan berupa URL untuk Institution dibuang oleh penjaga URL
test('jawaban tersimpan berupa URL untuk Institution dibuang oleh penjaga URL dan kolomnya menjadi pertanyaan', async () => {
  const { res, byId, asked } = await plan({  // Jalankan
    jobId: 'job-saved-url',
    education: [],
    controls: [inst('i1')],
    answers: [{ question_key: 'institution', question_label: 'Institution', answer: LINKEDIN }],
  })
  assert.ok(!('i1' in byId), JSON.stringify(res.actions))  // Cek: 'i1' in byId bernilai salah
  assert.ok(asked.includes('Institution*'), JSON.stringify(asked))  // Cek: asked.includes('Institution*') bernilai benar
})

// Tes: jawaban tersimpan teks biasa untuk Institution tunggal tetap dipakai
test('jawaban tersimpan teks biasa untuk Institution tunggal tetap dipakai, tetapi tidak untuk blok berulang', async () => {
  const answers = [{ question_key: 'institution', question_label: 'Institution', answer: 'Institut Teknologi Bandung' }]  // Jawaban tersimpan
  const single = await plan({ jobId: 'job-saved-single', education: [], controls: [inst('i1')], answers })  // Institution tunggal
  assert.equal(single.byId.i1.value, 'Institut Teknologi Bandung')  // Cek: single.byId.i1.value sama dengan 'Institut Teknologi Bandung'
  assert.equal(single.byId.i1.source, 'saved')  // Cek: single.byId.i1.source sama dengan 'saved'

  const repeated = await plan({ jobId: 'job-saved-rep', education: [], controls: [inst('i1'), inst('i2')], answers })  // Institution berulang
  assert.ok(!('i1' in repeated.byId) && !('i2' in repeated.byId), JSON.stringify(repeated.res.actions))  // Cek: 'i1' in repeated.byId) && !('i2' in repeated.byId bernilai salah
})

// Tes: Institution yang sudah berisi nama dibiarkan; yang berisi URL sisa isian salah ditimpa
test('Institution yang sudah berisi nama dibiarkan; yang berisi URL sisa isian salah diganti nama kuliah', async () => {
  const { byId, res } = await plan({  // Jalankan
    jobId: 'job-prefilled',
    controls: [inst('i1', { currentValue: 'Universitas Gadjah Mada' }), inst('i2', { currentValue: LINKEDIN })],
  })
  assert.ok(!('i1' in byId), JSON.stringify(res.actions))  // Cek: 'i1' in byId bernilai salah
  assert.equal(byId.i2.value, 'SMA Negeri 1 Yogyakarta', 'blok ke-2 = baris pendidikan ke-2')  // Cek: byId.i2.value sama dengan 'SMA Negeri 1 Yogyakarta' (blok ke-2 = baris pendidikan ke-2)
})

// Tes: SMA; kolom High school diisi dari baris SMA, bukan dari kuliah
test('SMA: kolom "High school" diisi dari baris SMA, bukan dari kuliah', async () => {
  const { byId } = await plan({  // Jalankan
    jobId: 'job-hs',
    controls: [
      { controlId: 'uni', kind: 'text', label: 'University', required: true },  // Kontrol uji uni: jenis text, label University
      { controlId: 'hs', kind: 'text', label: 'High school', required: false },  // Kontrol uji hs: jenis text, label High school
    ],
  })
  assert.equal(byId.uni.value, 'Universitas Kristen Duta Wacana')  // Cek: byId.uni.value sama dengan 'Universitas Kristen Duta Wacana'
  assert.equal(byId.hs.value, 'SMA Negeri 1 Yogyakarta')  // Cek: byId.hs.value sama dengan 'SMA Negeri 1 Yogyakarta'
})

// Tes: negatif; model menaruh token URL di kolom non-URL (Company, Description, Job title) dibuang
test('negatif: model menaruh token URL di kolom non-URL (Company, Description, Job title) dibuang; di GitHub tetap masuk', async () => {
  const controls = [  // Daftar kontrol
    { controlId: 'co', kind: 'text', label: 'Company', required: true },  // Kontrol uji co: jenis text, label Company
    { controlId: 'desc', kind: 'textarea', label: 'Description', required: false },  // Kontrol uji desc: jenis textarea, label Description
    { controlId: 'jt', kind: 'text', label: 'Job title', required: true },  // Kontrol uji jt: jenis text, label Job title
    { controlId: 'gh', kind: 'text', label: 'Github Profile*', required: true },  // Kontrol uji gh: jenis text, label Github Profile*
  ]
  const { res, byId, asked } = await plan({  // Jalankan
    jobId: 'job-url-tokens',
    controls,
    ai: {
      actions: [
        { controlId: 'co', value: '{{linkedin_url}}' },  // Balasan model: isi co dengan '{{linkedin_url}}'
        { controlId: 'desc', value: GITHUB },  // Balasan model: isi desc dengan GITHUB
        { controlId: 'jt', value: '{{portfolio_url}}' },  // Balasan model: isi jt dengan '{{portfolio_url}}'
        { controlId: 'gh', value: '{{github_url}}' },  // Balasan model: isi gh dengan '{{github_url}}'
      ],
    },
  })
  assert.ok(!('co' in byId) && !('desc' in byId) && !('jt' in byId), JSON.stringify(res.actions))  // Cek: 'co' in byId) && !('desc' in byId) && !('jt' in byId bernilai salah
  assert.equal(byId.gh.value, GITHUB)  // Cek: byId.gh.value sama dengan GITHUB
  assert.ok(asked.includes('Company') && asked.includes('Job title'), JSON.stringify(asked))  // Cek: asked.includes('Company') && asked.includes('Job title') bernilai benar
  assert.ok(asked.includes('Description') || res.pendingQuestions.length >= 2)  // Cek: asked.includes('Description') || res.pendingQuestions.length >= 2 bernilai benar
})

// Tes: URL literal dari model di kolom non-URL dibuang, tetapi kalimat yang memuat tautan tetap
test('URL literal dari model di kolom non-URL dibuang, tetapi kalimat yang memuat tautan di kolom esai tetap diterima', async () => {
  const essay = `Kode saya ada di ${GITHUB} dan profil di ${LINKEDIN}.`  // Esai yang memuat tautan
  const { byId } = await plan({  // Jalankan
    jobId: 'job-essay',
    controls: [
      { controlId: 'q', kind: 'textarea', label: 'Describe your open source work', required: true },  // Kontrol uji q: jenis textarea, label Describe your open source work
      { controlId: 'n', kind: 'text', label: 'Referral name', required: false },  // Kontrol uji n: jenis text, label Referral name
    ],
    ai: { actions: [{ controlId: 'q', value: essay }, { controlId: 'n', value: LINKEDIN }] },
  })
  assert.equal(byId.q?.value, essay)  // Cek: byId.q?.value sama dengan essay
  assert.ok(!('n' in byId))  // Cek: 'n' in byId bernilai salah
})

// Tes: kolom URL sungguhan tetap terisi (LinkedIn, GitHub, Website, dan inputType url)
test('kolom URL sungguhan tetap terisi: LinkedIn, GitHub, Website, dan inputType url lewat jalur fakta dan AI', async () => {
  const { byId } = await plan({  // Jalankan
    jobId: 'job-url-ok',
    controls: [
      { controlId: 'li', kind: 'text', label: 'LinkedIn Profile URL', required: false },
      { controlId: 'gh', kind: 'text', label: 'GitHub', required: false },
      { controlId: 'web', kind: 'text', label: 'Anything', inputType: 'url', required: false },
      { controlId: 'pf', kind: 'text', label: 'Link to your best work', required: false },
    ],
    ai: { actions: [{ controlId: 'web', value: '{{portfolio_url}}' }, { controlId: 'pf', value: '{{github_url}}' }] },
  })
  assert.equal(byId.li.value, LINKEDIN)  // Cek: byId.li.value sama dengan LINKEDIN
  assert.equal(byId.gh.value, GITHUB)  // Cek: byId.gh.value sama dengan GITHUB
  assert.equal(byId.pf.value, GITHUB)  // Cek: byId.pf.value sama dengan GITHUB
  // Tidak ada website di profil uji, jadi token portofolio tidak terurai dan kolom dibiarkan.
  assert.ok(!('web' in byId))
})

// Tes: blok pendidikan berulang melebihi baris profil tidak diisi AI
test('blok pendidikan berulang melebihi baris profil (repeaterIndex) tidak diisi AI; blok yang punya data tetap ditawarkan', async () => {
  const controls = [  // Daftar kontrol
    { controlId: 'm1', kind: 'text', label: 'Major', sectionHeading: 'Education', repeaterIndex: 1, required: false },
    { controlId: 'm2', kind: 'text', label: 'Major', sectionHeading: 'Education', repeaterIndex: 2, required: false },
    { controlId: 'm3', kind: 'text', label: 'Major', sectionHeading: 'Education', repeaterIndex: 3, required: false },
    { controlId: 'w3', kind: 'text', label: 'Role', sectionHeading: 'Experience', repeaterIndex: 3, required: false },
  ]
  const { byId, prompt } = await plan({  // Jalankan
    jobId: 'job-overflow',
    controls,
    // Jurusan ada di profil: jawaban model berlandas fakta, jadi lolos pemeriksaan klaim.
    education: EDUCATION.map((e) => ({ ...e, field_of_study: 'Informatics' })),
    ai: { actions: controls.map((c) => ({ controlId: c.controlId, value: 'Informatics' })) },
  })
  assert.equal(byId.m1?.value, 'Informatics')  // Cek: byId.m1?.value sama dengan 'Informatics'
  assert.equal(byId.m2?.value, 'Informatics')  // Cek: byId.m2?.value sama dengan 'Informatics'
  assert.ok(!('m3' in byId), 'blok ke-3 melebihi 2 baris pendidikan')  // Cek: 'm3' in byId bernilai salah (blok ke-3 melebihi 2 baris pendidikan)
  assert.equal(byId.w3?.value, 'Informatics', 'bagian lain (Experience) tidak terpengaruh')  // Cek: byId.w3?.value sama dengan 'Informatics' (bagian lain (Experience) tidak terpengaruh)
  assert.doesNotMatch(prompt, /\\"controlId\\":\\"m3\\"/)  // Cek: prompt tidak cocok dengan pola /\\"controlId\\":\\"m3\\"/
  assert.match(prompt, /Riwayat pendidikan di profil: 2 baris/)  // Cek: prompt cocok dengan pola /Riwayat pendidikan di profil: 2 baris/
})

// Tes: prompt memuat aturan token URL dan institusi
test('prompt memuat aturan token URL dan institusi', async () => {
  const { prompt } = await plan({  // Jalankan
    jobId: 'job-prompt',
    controls: [{ controlId: 'q', kind: 'textarea', label: 'Why us?', required: true }],
  })
  assert.match(prompt, /hanya untuk kolom yang labelnya menanyakan URL/)  // Cek: prompt cocok dengan pola /hanya untuk kolom yang labelnya menanyakan URL/
  assert.match(prompt, /nama institusi pendidikan/)  // Cek: prompt cocok dengan pola /nama institusi pendidikan/
})
