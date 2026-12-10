// Tes unit dan integrasi untuk ExtensionPlanner dan fungsi pendukung (regex pengenal rahasia, fileTargets, pendingQuestions, aiError, detectExtensionBlocker): perencana pengisian formulir ekstensi versi kedua.
// Aturan: kolom berlabel Shipping address, opinion, atau Pinterest tidak dibuang sebagai rahasia, tetapi password, PIN, dan nomor kartu tetap dibuang; kolom wajib tidak tergeser oleh opsional; berkas CV, surat, transkrip dipetakan dari label; CAPTCHA Turnstile dikenali sebagai penghalang.
// Model AI dipalsukan dengan fungsi yang mencatat prompt atau memberi balasan tetap. Padanan Laravel: unit test pengklasifikasi input dan feature test planner. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {  // Impor fungsi planner, sanitizer, dan detektor
  EXT_MAX_PENDING_QUESTIONS,  // Impor EXT_MAX_PENDING_QUESTIONS
  ExtensionPlanner,  // Impor ExtensionPlanner
  detectExtensionBlocker,  // Impor detectExtensionBlocker
  isSecretLabel,  // Impor isSecretLabel
  sanitizeExtensionControls,  // Impor sanitizeExtensionControls
  sanitizePendingQuestions,  // Impor sanitizePendingQuestions
  sanitizeSecretSkips,  // Impor sanitizeSecretSkips
  SECRET_LABEL_RE,  // Impor SECRET_LABEL_RE
} from '../services/extension-planner.js'  // Sumber impor: ../services/extension-planner.js
import { planFileTargets } from '../services/extension-file-targets.js'  // Impor planFileTargets dari ../services/extension-file-targets.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap

// -------------------------------------------------------------------------------------------------------------
// 1. SECRET_LABEL_RE dengan batas kata
// -------------------------------------------------------------------------------------------------------------

// Tes: regex rahasia tidak lagi membuang Shipping address, opinion, dan Pinterest, tetapi tetap membuang yang rahasia
test('regex rahasia: tidak lagi membuang "Shipping address", "opinion", "Pinterest", tetapi tetap menangkap "Password" dan "CVV"', () => {
  for (const ok of [  // Label yang boleh diproses
    'Shipping address',
    'Your opinion of our product',
    'Pinterest profile URL',
    'Spinner experience',
    'Mapping tools you have used',
    'Notification preferences',
    'Do you accept the privacy policy?',
    'Technik',
    'Sandia National Laboratories',
    'Company pinned repositories',
    'Current City',
    'Full Name',
    'LinkedIn Profile',
    'Cover letter',
  ]) {
    assert.equal(isSecretLabel(ok), false, ok)  // Cek: isSecretLabel(ok) sama dengan false
    assert.equal(SECRET_LABEL_RE.test(ok), false, ok)  // Cek: SECRET_LABEL_RE.test(ok) sama dengan false
  }
  for (const secret of [  // Label rahasia yang harus dibuang
    'Password',
    'Create a password',
    'Confirm Password *',
    'Enter your PIN',
    'CVV',
    'cvv2',
    'Card number',
    'Credit card',
    'One-time passcode',
    'OTP code',
    'Security code',
    'SSN',
    'Social Security Number',
    'IBAN',
    'Kata sandi',
    'KTP',
    'NIK (Nomor Induk Kependudukan)',
    'NPWP',
    'Passport number',
    'Bank account',
    'Nomor rekening',
  ]) {
    assert.equal(isSecretLabel(secret), true, secret)  // Cek: isSecretLabel(secret) sama dengan true
  }
})

// Tes: nama atribut dengan garis bawah, tanda hubung, angka, dan camelCase tetap terdeteksi
test('regex rahasia: nama atribut dengan garis bawah, tanda hubung, angka, dan camelCase tetap tertangkap', () => {
  for (const name of ['user_pin', 'card_number', 'cc-number card number', 'password1', 'password_confirmation', 'confirmPassword', 'userPin', 'OTPCode', 'new-password', 'newpassword', 'userpasscode', 'confirmcvv']) {  // Nama atribut rahasia
    assert.equal(isSecretLabel(name), true, name)  // Cek: isSecretLabel(name) sama dengan true
  }
  for (const name of ['shipping_address', 'job_application[opinion]', 'pinterest_url', 'mapping_experience', 'classname', 'footprint', 'compass_code', 'Passport Country', 'passport_country', 'Country of Passport', 'Negara Paspor']) {  // Nama atribut yang aman
    assert.equal(isSecretLabel(name), false, name)  // Cek: isSecretLabel(name) sama dengan false
  }
  for (const name of ['Passport', 'Passport Number', 'passport_number', 'No. Paspor', 'Passport Country and Number']) {  // Nama atribut paspor
    assert.equal(isSecretLabel(name), true, name)  // Cek: isSecretLabel(name) sama dengan true
  }
})

// Tes: Passport Country tidak dianggap secret_skip, dijaga fakta pribadi kewarganegaraan
test('planner: Passport Country tidak dianggap secret_skip, dijaga fakta pribadi citizenship, dan ditanyakan ke pengguna', async () => {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'SDK Engineer - Python', company: 'Supabase', description: '', location: 'Remote' }],  // Field jobs pada data uji
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Jakarta, Indonesia' }],  // Field profiles pada data uji
  })
  let aiPrompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req) => {  // Planner dengan model palsu
    aiPrompt = req.user
    return { model: 'm', text: JSON.stringify({ actions: [{ controlId: 'c1', value: 'Indonesia' }] }) }
  }, () => NOW.getTime())

  const res = await planner.planForm({  // Minta rencana pengisian
    db: store.db,  // Field db pada data uji
    userId: USER_ID,  // Field userId pada data uji
    jobId: 'job-1',  // Field jobId pada data uji
    pageUrl: 'https://jobs.ashbyhq.com/supabase/1/application',  // Field pageUrl pada data uji
    rawControls: [
      { controlId: 'c1', kind: 'text', label: 'Passport Country', required: true },  // Kontrol uji c1: jenis text, label Passport Country
      { controlId: 'c2', kind: 'text', label: 'Passport Number', required: true },  // Kontrol uji c2: jenis text, label Passport Number
    ],
  })

  // AI diblokir menebak kewarganegaraan/paspor (citizenship), tetapi Passport Country tetap jadi pertanyaan yang bisa dijawab user.
  assert.deepEqual(res.actions, [])
  assert.ok(aiPrompt.includes('c1'), 'Passport Country bukan secret')  // Cek: aiPrompt.includes('c1') bernilai benar (Passport Country bukan secret)
  assert.ok(!aiPrompt.includes('c2'), 'Passport Number tetap secret dan tidak dikirim ke AI')  // Cek: aiPrompt.includes('c2') bernilai salah (Passport Number tetap secret dan tidak dikirim ke AI)
  assert.deepEqual(res.pendingQuestions, [
    { key: 'passport country', label: 'Passport Country', kind: 'text', required: true },  // Baris data uji
    { key: 'passport number', label: 'Passport Number', kind: 'secret_skip', required: true },  // Baris data uji
  ])
})

// Tes: kontrol Shipping address dan Pinterest kembali diproses, kontrol rahasia tetap dibuang
test('planner: kontrol "Shipping address" dan "Pinterest" kembali diproses (tidak dibuang), kontrol rahasia dilaporkan secret_skip', async () => {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'Backend', company: 'Acme', description: '', location: 'Jakarta' }],  // Field jobs pada data uji
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],  // Field profiles pada data uji
    user_form_answers: [
      { user_id: USER_ID, question_key: 'shipping address', question_label: 'Shipping address', answer: 'Jl. Merdeka 1' },  // Baris data uji
      { user_id: USER_ID, question_key: 'pinterest profile', question_label: 'Pinterest profile', answer: 'pinterest.com/budi' },  // Baris data uji
    ],
  })
  let aiPrompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req) => {  // Planner dengan model palsu
    aiPrompt = req.user
    return { model: 'm', text: '{"actions":[]}' }
  }, () => NOW.getTime())

  const res = await planner.planForm({  // Minta rencana pengisian
    db: store.db,  // Field db pada data uji
    userId: USER_ID,  // Field userId pada data uji
    jobId: 'job-1',  // Field jobId pada data uji
    pageUrl: 'https://jobs.lever.co/acme/1/apply',  // Field pageUrl pada data uji
    rawControls: [
      { controlId: 'c1', kind: 'text', label: 'Shipping address', required: false },  // Kontrol uji c1: jenis text, label Shipping address
      { controlId: 'c2', kind: 'text', label: 'Pinterest profile', required: false },  // Kontrol uji c2: jenis text, label Pinterest profile
      { controlId: 'c3', kind: 'text', label: 'Your opinion', required: false },  // Kontrol uji c3: jenis text, label Your opinion
      { controlId: 'c4', kind: 'text', label: 'CVV', required: true },  // Kontrol uji c4: jenis text, label CVV
      { controlId: 'c5', kind: 'text', label: 'Password', required: false },  // Kontrol uji c5: jenis text, label Password
    ],
  })

  // Dua kontrol pertama terisi dari jawaban tersimpan: tanda bahwa tidak dibuang sebagai rahasia.
  assert.deepEqual(res.actions.map((a) => [a.controlId, a.source, a.value]), [
    ['c1', 'saved', 'Jl. Merdeka 1'],
    ['c2', 'saved', 'pinterest.com/budi'],
  ])
  // Kontrol rahasia: tidak diisi, tidak dikirim ke AI.
  assert.ok(!res.actions.some((a) => a.controlId === 'c4' || a.controlId === 'c5'))
  assert.ok(!aiPrompt.includes('c4') && !aiPrompt.includes('c5') && !aiPrompt.includes('CVV') && !aiPrompt.includes('Password'))
  assert.ok(aiPrompt.includes('c3'), 'kolom "Your opinion" ikut ke AI')  // Cek: aiPrompt.includes('c3') bernilai benar (kolom "Your opinion" ikut ke AI)
  // Dilaporkan sebagai pertanyaan: wajib dulu, lalu opsional.
  assert.deepEqual(res.pendingQuestions, [
    { key: 'cvv', label: 'CVV', kind: 'secret_skip', required: true },  // Baris data uji
    { key: 'your opinion', label: 'Your opinion', kind: 'text', required: false },  // Baris data uji
    { key: 'password', label: 'Password', kind: 'secret_skip', required: false },  // Baris data uji
  ])
})

// Tes: pada portal login (JobStreet, Glints, Kalibrr, Dealls) kata sandi dan OTP tidak pernah direncanakan
test('planner di portal login (JobStreet, Glints, Kalibrr, Dealls): kata sandi dan OTP tidak pernah diisi atau dikirim ke AI', async () => {
  for (const pageUrl of [  // Untuk tiap URL portal
    'https://id.jobstreet.com/id/job/1/apply',
    'https://glints.com/id/opportunities/jobs/abc/apply',
    'https://www.kalibrr.com/c/acme/jobs/1/apply',
    'https://dealls.com/loker/backend~acme',
  ]) {
    const store = makeExtensionTestDb({  // Siapkan database palsu di memori
      jobs: [{ id: 'job-1', title: 'Backend', company: 'Acme', description: '', location: 'Jakarta', external_url: pageUrl }],  // Field jobs pada data uji
      profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],  // Field profiles pada data uji
    })
    let aiPrompt = ''  // Prompt yang dilihat AI
    const planner = new ExtensionPlanner(async (req) => {  // Planner dengan model palsu
      aiPrompt = req.user
      return { model: 'm', text: '{"actions":[]}' }
    }, () => NOW.getTime())

    const res = await planner.planForm({  // Minta rencana pengisian
      db: store.db,  // Field db pada data uji
      userId: USER_ID,  // Field userId pada data uji
      jobId: 'job-1',  // Field jobId pada data uji
      pageUrl,
      rawControls: [
        { controlId: 'c1', kind: 'text', label: 'Your opinion', required: false },  // Kontrol uji c1: jenis text, label Your opinion
        { controlId: 'c2', kind: 'text', label: 'Kata sandi', required: true },  // Kontrol uji c2: jenis text, label Kata sandi
        { controlId: 'c3', kind: 'text', label: 'Kode OTP', required: true },  // Kontrol uji c3: jenis text, label Kode OTP
        { controlId: 'c4', kind: 'text', label: 'Confirm Password', required: false },  // Kontrol uji c4: jenis text, label Confirm Password
      ],
    })

    assert.ok(!res.actions.some((a) => ['c2', 'c3', 'c4'].includes(a.controlId)), pageUrl)  // Cek: res.actions.some((a) => ['c2', 'c3', 'c4'].includes(a.controlId)) bernilai salah
    assert.ok(!aiPrompt.includes('c2') && !aiPrompt.includes('c3') && !aiPrompt.includes('c4'), `${pageUrl}: kontrol rahasia ikut ke AI`)
    assert.ok(!/kata sandi|otp|password/i.test(aiPrompt), `${pageUrl}: label rahasia ikut ke AI`)  // Cek: /kata sandi|otp|password/i.test(aiPrompt) bernilai salah
    assert.deepEqual(
      res.pendingQuestions.filter((q) => q.kind === 'secret_skip').map((q) => q.label).sort(),
      ['Confirm Password', 'Kata sandi', 'Kode OTP'],
      pageUrl
    )
  }
})

// -------------------------------------------------------------------------------------------------------------
// 2. pendingQuestions untuk kontrol opsional
// -------------------------------------------------------------------------------------------------------------

// Pembantu: jalankan planner dengan kontrol mentah dan model palsu
async function plan(rawControls: unknown[], opts: { ai?: (user: string) => Promise<string> } = {}) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'Backend', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],
  })
  const planner = new ExtensionPlanner(  // Planner dengan model palsu
    async (req) => ({ model: 'm', text: opts.ai ? await opts.ai(req.user) : '{"actions":[]}' }),
    () => NOW.getTime()
  )
  return planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: 'https://jobs.lever.co/acme/1/apply', rawControls })
}

// Tes: pendingQuestions menyertakan kolom opsional yang tidak terisi dengan required false; wajib lebih dulu
test('pendingQuestions: kolom opsional yang tidak terisi ikut dengan required:false; wajib lebih dulu', async () => {
  const res = await plan([  // Jalankan
    { controlId: 'o1', kind: 'text', label: 'Referral name', required: false },  // Kontrol uji o1: jenis text, label Referral name
    { controlId: 'r1', kind: 'textarea', label: 'Why us?', required: true },  // Kontrol uji r1: jenis textarea, label Why us?
    { controlId: 'o2', kind: 'select', label: 'How did you hear about us?', options: ['LinkedIn', 'Friend'], required: false },  // Kontrol uji o2: jenis select, label How did you hear about us?
    { controlId: 'r2', kind: 'radio', groupLabel: 'Willing to relocate?', label: 'Yes', options: ['Yes', 'No'], required: true },  // Kontrol uji r2: jenis radio, label Yes
  ])
  assert.deepEqual(
    res.pendingQuestions.map((q) => [q.label, q.required, q.kind]),
    [
      ['Why us?', true, 'textarea'],
      ['Willing to relocate?', true, 'radio'],
      ['Referral name', false, 'text'],
      ['How did you hear about us?', false, 'select'],
    ]
  )
  assert.deepEqual(res.pendingQuestions[3].options, ['LinkedIn', 'Friend'])  // Cek: res.pendingQuestions[3].options berisi sama persis dengan ['LinkedIn', 'Friend']
  for (const q of res.pendingQuestions) assert.equal(typeof q.required, 'boolean')  // Ulangi untuk setiap data: cek: typeof q.required sama dengan 'boolean'
})

// Tes: opsional yang sudah berisi, kotak centang opsional, dan kolom tanpa label tidak ditanyakan
test('pendingQuestions: opsional yang sudah berisi, kotak centang opsional, tanpa label, dan yang sudah direncanakan tidak ikut', async () => {
  const res = await plan([  // Jalankan
    { controlId: 'a', kind: 'text', label: 'First Name', required: false }, // terisi fakta
    { controlId: 'b', kind: 'text', label: 'Nickname', required: false, currentValue: 'Bud' }, // sudah berisi
    { controlId: 'c', kind: 'checkbox', label: 'Send me job alerts', required: false }, // kotak centang opsional
    { controlId: 'd', kind: 'text', label: '', required: false }, // tanpa label, nama, atau placeholder
    { controlId: 'e', kind: 'checkbox', label: 'I agree to the terms', required: true }, // wajib tetap ikut
    { controlId: 'f', kind: 'text', label: 'Middle name', required: false },  // Kontrol uji f: jenis text, label Middle name
  ])
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['I agree to the terms', 'Middle name'])
  assert.equal(res.pendingQuestions[0].kind, 'check')  // Cek: res.pendingQuestions[0].kind sama dengan 'check'
})

// Tes: pendingQuestions sampai 200 sesudah disaring; wajib tidak tergeser oleh opsional
test('pendingQuestions: hingga 200 sesudah disaring, wajib tidak tergeser oleh opsional', async () => {
  const optional = Array.from({ length: 210 }, (_, i) => ({ controlId: `o${i}`, kind: 'text', label: `Optional question ${i}`, required: false }))  // 210 kolom opsional
  const required = Array.from({ length: 3 }, (_, i) => ({ controlId: `r${i}`, kind: 'text', label: `Required question ${i}`, required: true }))  // 3 kolom wajib
  const res = await plan([...optional, ...required])  // Jalankan
  assert.equal(res.pendingQuestions.length, EXT_MAX_PENDING_QUESTIONS)  // Cek: res.pendingQuestions.length sama dengan EXT_MAX_PENDING_QUESTIONS
  assert.equal(EXT_MAX_PENDING_QUESTIONS, 200)  // Cek: EXT_MAX_PENDING_QUESTIONS sama dengan 200
  assert.deepEqual(res.pendingQuestions.slice(0, 3).map((q) => q.label), ['Required question 0', 'Required question 1', 'Required question 2'])
  assert.equal(res.pendingQuestions.filter((q) => q.required).length, 3)  // Cek: res.pendingQuestions.filter((q) => q.required).length sama dengan 3
})

// Tes: kontrol rahasia yang sudah terisi pengguna tidak dilaporkan
test('pendingQuestions: kontrol rahasia yang sudah terisi pengguna tidak dilaporkan, dan nilainya tidak pernah masuk respons', async () => {
  const res = await plan([  // Jalankan
    { controlId: 'p', kind: 'text', label: 'OTP code', required: true, currentValue: '123456' },  // Kontrol uji p: jenis text, label OTP code
    { controlId: 'q', kind: 'text', label: 'Security PIN', required: true },  // Kontrol uji q: jenis text, label Security PIN
  ])
  assert.deepEqual(res.pendingQuestions, [{ key: 'security pin', label: 'Security PIN', kind: 'secret_skip', required: true }])
  assert.ok(!JSON.stringify(res).includes('123456'))  // Cek: JSON.stringify(res).includes('123456') bernilai salah
})

// Tes: sanitizePendingQuestions; required boolean bawaan true, kontrol rahasia dipisah
test('sanitizePendingQuestions: required boolean (bawaan true), kontrol rahasia dipisah ke sanitizeSecretSkips', () => {
  const raw = [  // Masukan mentah
    { label: 'Why us?', kind: 'textarea', required: true },  // Baris data uji
    { label: 'Nickname', kind: 'text', required: false },  // Baris data uji
    { label: 'Old client question', kind: 'text' },  // Baris data uji
    { label: 'Weird', kind: 'text', required: 'yes' },  // Baris data uji
    { label: 'Account password', kind: 'secret_skip', required: true },  // Baris data uji
    { label: 'Enter your PIN', kind: 'text', required: false },  // Baris data uji
    { label: 'Custom secret', kind: 'secret_skip', required: false },  // Baris data uji
  ]
  assert.deepEqual(sanitizePendingQuestions(raw), [
    { key: 'why us', label: 'Why us?', kind: 'textarea', required: true },  // Baris data uji
    { key: 'nickname', label: 'Nickname', kind: 'text', required: false },  // Baris data uji
    { key: 'old client question', label: 'Old client question', kind: 'text', required: true },  // Baris data uji
    { key: 'weird', label: 'Weird', kind: 'text', required: true },  // Baris data uji
  ])
  assert.deepEqual(sanitizeSecretSkips(raw), [
    { key: 'account password', label: 'Account password', kind: 'secret_skip', required: true },  // Baris data uji
    { key: 'enter your pin', label: 'Enter your PIN', kind: 'secret_skip', required: false },  // Baris data uji
    { key: 'custom secret', label: 'Custom secret', kind: 'secret_skip', required: false },  // Baris data uji
  ])
  assert.deepEqual(sanitizeSecretSkips('bukan array'), [])  // Cek: sanitizeSecretSkips('bukan array') berisi sama persis dengan []
})

// Tes: galat AI dan keluaran tanpa JSON ditandai generik; isian faktual tetap ada
test('aiError: galat AI dan keluaran tanpa JSON ditandai generik; isian faktual tetap ada; tanpa galat bernilai null', async () => {
  const controls = [  // Daftar kontrol
    { controlId: 'n', kind: 'text', label: 'Full Name', required: true },  // Kontrol uji n: jenis text, label Full Name
    { controlId: 'x', kind: 'textarea', label: 'Tell us about a hard problem', required: true },  // Kontrol uji x: jenis textarea, label Tell us about a hard problem
  ]
  const store = makeExtensionTestDb({ jobs: [{ id: 'job-1', title: 'B', company: 'A', description: '', location: '' }], profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }] })  // Siapkan database palsu di memori
  const run = (fn: () => Promise<{ text: string; model: string }>) =>  // Pembantu: jalankan dengan model tertentu
    new ExtensionPlanner(fn, () => NOW.getTime()).planForm({
      db: store.db,
      userId: USER_ID,
      jobId: 'job-1',
      pageUrl: 'https://jobs.lever.co/acme/1/apply',
      rawControls: controls,
    })

  const thrown = await run(async () => {  // Model melempar galat
    throw new Error('401 invalid api key sk-SECRET-123 from provider')
  })
  assert.equal(thrown.aiError, 'ai_failed')  // Cek: thrown.aiError sama dengan 'ai_failed'
  assert.equal(thrown.actions.length, 1)  // Cek: thrown.actions.length sama dengan 1
  assert.ok(!JSON.stringify(thrown).includes('sk-SECRET'))  // Cek: JSON.stringify(thrown).includes('sk-SECRET') bernilai salah

  const garbage = await run(async () => ({ model: 'm', text: 'maaf, tidak bisa' }))  // Model membalas teks tanpa JSON
  assert.equal(garbage.aiError, 'ai_failed')  // Cek: garbage.aiError sama dengan 'ai_failed'
  const brokenJson = await run(async () => ({ model: 'm', text: '{"actions": [oops]}' }))  // Model membalas JSON rusak
  assert.equal(brokenJson.aiError, 'ai_failed')  // Cek: brokenJson.aiError sama dengan 'ai_failed'
  const fine = await run(async () => ({ model: 'm', text: '{"actions":[]}' }))  // Model membalas sehat
  assert.equal(fine.aiError, null)  // Cek: fine.aiError sama dengan null
})

// -------------------------------------------------------------------------------------------------------------
// 3. fileTargets
// -------------------------------------------------------------------------------------------------------------

const fileCtl = (controlId: string, label: string, extra: Record<string, unknown> = {}) => ({ controlId, kind: 'file', label, ...extra })  // Pembuat kontrol berkas uji

// Tes: fileTargets memetakan CV, surat lamaran, transkrip, portofolio dari label; satu kontrol satu target
test('fileTargets: CV, surat lamaran, transkrip, portofolio dipetakan dari label; satu kontrol hanya satu jenis', () => {
  const controls = sanitizeExtensionControls([  // Saring
    fileCtl('f1', 'Resume/CV'),
    fileCtl('f2', 'Cover Letter'),
    fileCtl('f3', 'Academic Transcript'),
    fileCtl('f4', 'Portfolio'),
    { controlId: 's', kind: 'submit', label: 'Submit' },  // Kontrol uji s: jenis submit, label Submit
  ])
  assert.deepEqual(planFileTargets(controls), [
    { controlId: 'f1', kind: 'resume' },  // Kontrol uji f1: jenis resume
    { controlId: 'f2', kind: 'cover_letter' },  // Kontrol uji f2: jenis cover_letter
    { controlId: 'f3', kind: 'transcript' },  // Kontrol uji f3: jenis transcript
    { controlId: 'f4', kind: 'portfolio' },  // Kontrol uji f4: jenis portfolio
  ])
})

// Tes: petunjuk dari name dan id (Greenhouse resume, cover_letter) didahulukan
test('fileTargets: petunjuk dari name dan id (Greenhouse id:resume, cover_letter) didahulukan, termasuk camelCase', () => {
  const controls = sanitizeExtensionControls([  // Saring
    fileCtl('a', 'Attach', { name: 'job_application[cover_letter]', elementId: 'cover_letter' }),
    fileCtl('b', 'Attach', { name: 'job_application[resume]', elementId: 'resume' }),
    fileCtl('c', 'Choose file', { elementId: 'academicTranscriptFile' }),
    fileCtl('d', 'Choose file', { name: 'portfolio_upload' }),
  ])
  assert.deepEqual(planFileTargets(controls), [
    { controlId: 'b', kind: 'resume' },  // Kontrol uji b: jenis resume
    { controlId: 'a', kind: 'cover_letter' },  // Kontrol uji a: jenis cover_letter
    { controlId: 'c', kind: 'transcript' },  // Kontrol uji c: jenis transcript
    { controlId: 'd', kind: 'portfolio' },  // Kontrol uji d: jenis portfolio
  ])
})

// Tes: label Indonesia, satu kontrol tidak dipakai dua kali, kontrol tanpa kecocokan tidak dipaksakan
test('fileTargets: label Indonesia, satu kontrol tidak dipakai dua kali, kontrol tanpa kecocokan tidak dilaporkan', () => {
  const controls = sanitizeExtensionControls([  // Saring
    fileCtl('a', 'Unggah Surat Lamaran'),
    fileCtl('b', 'Transkrip Nilai'),
    fileCtl('c', 'Work samples'),
    fileCtl('d', 'Curriculum Vitae'),
    fileCtl('e', 'Lainnya'),
  ])
  const targets = planFileTargets(controls)  // Rencana berkas
  assert.deepEqual(targets, [
    { controlId: 'd', kind: 'resume' },  // Kontrol uji d: jenis resume
    { controlId: 'a', kind: 'cover_letter' },  // Kontrol uji a: jenis cover_letter
    { controlId: 'b', kind: 'transcript' },  // Kontrol uji b: jenis transcript
    { controlId: 'c', kind: 'portfolio' },  // Kontrol uji c: jenis portfolio
  ])
  assert.equal(new Set(targets.map((t) => t.controlId)).size, targets.length)  // Cek: new Set(targets.map((t) => t.controlId)).size sama dengan targets.length
})

// Tes: bila tidak ada yang menyebut CV, kontrol berkas pertama yang bebas dipakai untuk CV
test('fileTargets: tidak ada yang menyebut CV -> kontrol berkas pertama yang bebas dipakai untuk CV, bukan kolom foto', () => {
  assert.deepEqual(planFileTargets(sanitizeExtensionControls([fileCtl('a', 'Upload')])), [{ controlId: 'a', kind: 'resume' }])
  assert.deepEqual(planFileTargets(sanitizeExtensionControls([fileCtl('p', 'Profile photo'), fileCtl('a', 'Attach file')])), [{ controlId: 'a', kind: 'resume' }])
  assert.deepEqual(planFileTargets(sanitizeExtensionControls([fileCtl('p', 'Profile photo')])), [])
  // Kontrol yang sudah dipakai jenis lain tidak ikut menjadi CV.
  assert.deepEqual(planFileTargets(sanitizeExtensionControls([fileCtl('a', 'Cover letter')])), [{ controlId: 'a', kind: 'cover_letter' }])
  assert.deepEqual(planFileTargets([]), [])  // Cek: planFileTargets([]) berisi sama persis dengan []
})

// Tes: respons plan-form memuat fileTargets dan fileControlId lama; tanpa kontrol berkas keduanya kosong
test('plan-form: fileTargets dan fileControlId/resumeUrl lama ada pada respons; tanpa kontrol berkas daftarnya kosong', async () => {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'B', company: 'A', description: '', location: '' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso', resume_url: `${USER_ID}/cv-budi.pdf` }],
  })
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), () => NOW.getTime())  // Planner dengan model palsu
  const base = { db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: 'https://jobs.lever.co/acme/1/apply' }  // Parameter dasar

  const withFiles = await planner.planForm({  // Dengan kontrol berkas
    ...base,
    rawControls: [fileCtl('f1', 'Resume', { elementId: 'resume' }), fileCtl('f2', 'Cover letter'), { controlId: 's', kind: 'submit', label: 'Submit' }],
  })
  assert.deepEqual(withFiles.fileTargets, [
    { controlId: 'f1', kind: 'resume' },  // Kontrol uji f1: jenis resume
    { controlId: 'f2', kind: 'cover_letter' },  // Kontrol uji f2: jenis cover_letter
  ])
  assert.equal(withFiles.fileControlId, 'f1')  // Cek: withFiles.fileControlId sama dengan 'f1'
  assert.match(String(withFiles.resumeUrl), /^https:\/\/storage\.test\/resumes\//)  // Cek: String(withFiles.resumeUrl) cocok dengan pola /^https:\/\/storage\.test\/resumes\//

  const none = await planner.planForm({ ...base, rawControls: [{ controlId: 'n', kind: 'text', label: 'Full Name', required: true }] })  // Tanpa kontrol berkas
  assert.deepEqual(none.fileTargets, [])  // Cek: none.fileTargets berisi sama persis dengan []
  assert.equal(none.fileControlId, null)  // Cek: none.fileControlId sama dengan null

  // Hanya input foto profil (JobStreet langkah profil): CV tidak boleh dipasang lewat jalur lama ke input foto.
  const photoOnly = await planner.planForm({ ...base, rawControls: [fileCtl('p1', 'Profile photo (JPG, PNG)')] })
  assert.deepEqual(photoOnly.fileTargets, [])  // Cek: photoOnly.fileTargets berisi sama persis dengan []
  assert.equal(photoOnly.fileControlId, null)  // Cek: photoOnly.fileControlId sama dengan null
  assert.equal(photoOnly.resumeUrl, null)  // Cek: photoOnly.resumeUrl sama dengan null

  const blocked = await planner.planForm({ ...base, pageUrl: 'https://jobs.lever.co/login', hasPasswordInput: true, rawControls: [] })  // Halaman login yang memblokir
  assert.equal(blocked.blocked, 'auth_required')  // Cek: blocked.blocked sama dengan 'auth_required'
  assert.deepEqual(blocked.fileTargets, [])  // Cek: blocked.fileTargets berisi sama persis dengan []
  assert.equal(blocked.aiError, null)  // Cek: blocked.aiError sama dengan null
})

// Tes: iframe Turnstile atau frasa Turnstile memblokir sebagai captcha_blocked
test('B7 Turnstile: iframe challenges.cloudflare.com atau frasa Turnstile memblokir sebagai captcha_blocked meski ada kolom login', () => {
  const withIframe = detectExtensionBlocker({  // Dengan iframe
    pageUrl: 'https://www.kalibrr.com/login',
    noticeText: 'Masuk ke akun Kalibrr',
    hasPasswordInput: true,
    hasCaptchaIframe: true,
    controls: [],
  })
  assert.equal(withIframe?.reason, 'captcha_blocked')  // Cek: withIframe?.reason sama dengan 'captcha_blocked'

  const withPhrase = detectExtensionBlocker({  // Dengan frasa
    pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply',
    noticeText: 'Verifikasi bahwa Anda manusia sebelum melanjutkan (Cloudflare Turnstile)',
    hasPasswordInput: false,
    hasCaptchaIframe: false,
    controls: [],
  })
  assert.equal(withPhrase?.reason, 'captcha_blocked')  // Cek: withPhrase?.reason sama dengan 'captcha_blocked'
})
