import test from 'node:test'
import assert from 'node:assert/strict'
import { findFlexibleSavedAnswer, savedAnswerMayFillPersonalField, type SavedAnswerEntry } from '../services/answer-match.js'
import {
  classifyPlannerPersonalFact,
  countriesIn,
  currenciesIn,
  experienceSubject,
  sensitiveConcept,
} from '../services/personal-fact-concepts.js'
import { ExtensionPlanner, personalFactAnswerAllowed } from '../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

/**
 * Penjaga fakta pribadi pada jawaban tersimpan (temuan audit 29 November 2026):
 *   - token {{saved_answer_N}} pilihan model tidak lagi melewati penjaga fakta pribadi;
 *   - pencocok jawaban tersimpan menolak negara, mata uang, teknologi, dan konsep yang berbeda;
 *   - gaji, usia, dan tanggal lahir ikut fakta pribadi;
 *   - tidak ada pemetaan ras "ASEAN" ke "Asian" (lihat answer-match.test.ts).
 */

const entry = (label: string, answer: string): SavedAnswerEntry => ({ key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), label, answer })

// ---- konsep, negara, mata uang, subjek pengalaman ----------------------------------------------------------

test('sensitiveConcept: daftar fakta pribadi dikenali dari label Inggris dan Indonesia', () => {
  const cases: Array<[string, string | null]> = [
    ['Are you a citizen of Indonesia?', 'citizenship'],
    ['Status warga negara pemohon', 'citizenship'],
    ['Kewarganegaraan saya', 'citizenship'],
    ['Nationality*', 'citizenship'],
    ['Do you now or in the future require visa sponsorship?', 'sponsorship'],
    ['Will you require sponsorship to work in Singapore?', 'sponsorship'],
    ['Are you legally authorized to work in the United States?', 'work_authorization'],
    ['Do you have a valid work permit?', 'work_authorization'],
    ['Nomor KTP', 'national_id'],
    ['National ID number', 'national_id'],
    ['Which gender do you identify as?', 'gender'],
    ['Please indicate your race or ethnicity', 'race_ethnicity'],
    ['Are you Hispanic/Latino?', 'hispanic'],
    ['Do you have a disability?', 'disability'],
    ['Are you a protected veteran?', 'veteran'],
    ['Expected monthly salary', 'salary_expected'],
    ['Gaji yang diharapkan', 'salary_expected'],
    ['Current salary', 'salary_current'],
    ['What is your salary?', 'salary'],
    ['Berapa usia Anda?', 'age'],
    ['Age', 'age'],
    ['Date of birth', 'date_of_birth'],
    ['Tanggal lahir', 'date_of_birth'],
    ['Are you at least 18 years old?', 'age_requirement'],
    ['Tempat lahir', null],
    ['Full name', null],
    ['Describe your experience with languages and frameworks', null],
    ['Percentage of time spent coding', null],
  ]
  for (const [label, concept] of cases) assert.equal(sensitiveConcept(label), concept, label)
})

test('countriesIn: nama, kata sifat kebangsaan, dan singkatan; "us" sebagai kata ganti bukan negara', () => {
  assert.deepEqual([...countriesIn('Are you authorized to work in the United States?')], ['us'])
  assert.deepEqual([...countriesIn('authorized to work in the USA')], ['us'])
  assert.deepEqual([...countriesIn('Do you have the right to work in the U.K.?')], ['uk'])
  assert.deepEqual([...countriesIn('work in the UK')], ['uk'])
  assert.deepEqual([...countriesIn('authorized to work in the EU')], ['eu'])
  assert.deepEqual([...countriesIn('work in the US')], ['us'])
  assert.deepEqual([...countriesIn('Singaporean citizen or PR?')], ['sg'])
  assert.deepEqual([...countriesIn('Warga negara Indonesia')], ['id'])
  assert.equal(countriesIn('Tell us about yourself').size, 0)
  assert.equal(countriesIn('Are you legally authorized to work?').size, 0)
})

test('currenciesIn: kode, simbol, dan nama; "$" polos = USD; dolar negara lain dibedakan', () => {
  assert.deepEqual([...currenciesIn('Expected salary (IDR)')], ['idr'])
  assert.deepEqual([...currenciesIn('Rp 8.000.000')], ['idr'])
  assert.deepEqual([...currenciesIn('Expected salary in USD')], ['usd'])
  assert.deepEqual([...currenciesIn('Salary ($)')], ['usd'])
  assert.deepEqual([...currenciesIn('Salary (S$)')], ['sgd'])
  assert.deepEqual([...currenciesIn('Salary (RM)')], ['myr'])
  assert.deepEqual([...currenciesIn('Salary in €')], ['eur'])
  assert.equal(currenciesIn('8000000').size, 0)
  assert.equal(currenciesIn('Expected salary').size, 0)
})

test('experienceSubject: teknologi pada "years of experience with X"; pengalaman umum tanpa subjek', () => {
  assert.deepEqual(experienceSubject('Years of experience with Python'), { subject: 'python', strong: true })
  assert.deepEqual(experienceSubject('How many years of experience do you have with React Native?'), { subject: 'react native', strong: true })
  assert.deepEqual(experienceSubject('Years of Python experience'), { subject: 'python', strong: true })
  assert.deepEqual(experienceSubject('Years of experience in software engineering'), { subject: 'software engineering', strong: false })
  assert.equal(experienceSubject('Total years of experience').subject, '')
  assert.equal(experienceSubject('How many years of professional experience do you have?').subject, '')
  assert.equal(experienceSubject('Describe your Python experience').subject, '')
})

test('classifyPlannerPersonalFact: kelas dasar tetap, gaji, usia, dan tanggal lahir ditambahkan', () => {
  assert.equal(classifyPlannerPersonalFact('Nationality')?.category, 'citizenship')
  assert.equal(classifyPlannerPersonalFact('Expected salary')?.category, 'salary')
  assert.equal(classifyPlannerPersonalFact('Gaji saat ini')?.category, 'salary')
  assert.equal(classifyPlannerPersonalFact('Berapa umur Anda?')?.category, 'age')
  assert.equal(classifyPlannerPersonalFact('Date of birth')?.category, 'date_of_birth')
  assert.equal(classifyPlannerPersonalFact('Full name'), null)
  assert.equal(classifyPlannerPersonalFact('Why do you want to work here?'), null)
})

test('personalFactAnswerAllowed: gaji hanya menerima token {{expected_salary}}', () => {
  assert.equal(personalFactAnswerAllowed('salary', '{{expected_salary}}'), true)
  assert.equal(personalFactAnswerAllowed('salary', '9000000'), false)
  assert.equal(personalFactAnswerAllowed('age', '25'), false)
  assert.equal(personalFactAnswerAllowed('date_of_birth', '{{expected_salary}}'), false)
  assert.equal(personalFactAnswerAllowed('sponsorship', '{{require_visa}}'), true)
})

// ---- findFlexibleSavedAnswer: kasus negatif ------------------------------------------------------------------

test('findFlexibleSavedAnswer: izin kerja negara berbeda tidak cocok; negara sama cocok', () => {
  const uk = [entry('Are you legally authorized to work in the United Kingdom?', 'Yes')]
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in the United States?', uk), undefined)
  const us = [entry('Are you legally authorized to work in the United States?', 'No')]
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in the United States?', us)?.answer, 'No')
  assert.equal(
    findFlexibleSavedAnswer('Are you authorized to work in the United States?', [entry('Are you legally authorized to work in the United States?', 'No')])?.answer,
    'No'
  )
  const id = [entry('Are you legally authorized to work in Indonesia?', 'Yes')]
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in Singapore?', id), undefined)
  // Label tanpa negara tidak boleh meminjam jawaban untuk negara tertentu, dan sebaliknya.
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in the United States?', [entry('Are you legally authorized to work?', 'Yes')]), undefined)
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work?', us), undefined)
})

test('findFlexibleSavedAnswer: "require sponsorship" tidak menjawab "authorized to work"', () => {
  const sponsor = [entry('Do you now or in the future require sponsorship to work in Singapore?', 'No')]
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in Singapore?', sponsor), undefined)
  const bare = [entry('Do you require sponsorship?', 'No')]
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in Singapore?', bare), undefined)
  const authorized = [entry('Are you legally authorized to work in Singapore?', 'Yes')]
  assert.equal(findFlexibleSavedAnswer('Do you now or in the future require sponsorship to work in Singapore?', authorized), undefined)
})

test('findFlexibleSavedAnswer: mata uang gaji berbeda tidak cocok; sama cocok; satu sisi tanpa mata uang tidak cocok', () => {
  const idr = [entry('Expected salary (IDR)', '8000000')]
  assert.equal(findFlexibleSavedAnswer('Expected salary (USD)', idr), undefined)
  assert.equal(findFlexibleSavedAnswer('Expected monthly salary (IDR)', idr)?.answer, '8000000')
  assert.equal(findFlexibleSavedAnswer('Expected salary (USD)', [entry('Expected salary', '8000000')]), undefined)
  assert.equal(findFlexibleSavedAnswer('Expected salary', idr), undefined)
  assert.equal(findFlexibleSavedAnswer('Gaji yang diharapkan', [entry('Expected salary', '8000000')])?.answer, '8000000')
})

test('findFlexibleSavedAnswer: "years of experience with X" dengan teknologi berbeda tidak cocok', () => {
  const java = [entry('Years of experience with Java', '4')]
  assert.equal(findFlexibleSavedAnswer('Years of experience with Python', java), undefined)
  assert.equal(findFlexibleSavedAnswer('How many years of experience do you have with Python?', [entry('Years of experience with Python', '2')])?.answer, '2')
  // Pengalaman total tidak dipakai untuk teknologi tertentu.
  assert.equal(findFlexibleSavedAnswer('Years of experience with Kubernetes', [entry('Total years of experience', '3')]), undefined)
  // Pengalaman umum tetap cocok dengan pengalaman umum.
  assert.equal(findFlexibleSavedAnswer('Total years of experience', [entry('Years of work experience', '3')])?.answer, '3')
})

test('findFlexibleSavedAnswer: konsep fakta pribadi berbeda tidak pernah tertukar (usia vs tanggal lahir, gender vs ras)', () => {
  assert.equal(findFlexibleSavedAnswer('Date of birth', [entry('Age', '25')]), undefined)
  assert.equal(findFlexibleSavedAnswer('Your gender identity', [entry('Race or ethnicity', 'Asian')]), undefined)
  assert.equal(findFlexibleSavedAnswer('Nationality', [entry('Do you require visa sponsorship?', 'No')]), undefined)
})

// ---- savedAnswerMayFillPersonalField ------------------------------------------------------------------------

test('savedAnswerMayFillPersonalField: konsep sama tanpa negara = boleh (kasus sah tetap lolos)', () => {
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Status warga negara pemohon' }, entry('Kewarganegaraan saya', 'Indonesia')), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Nationality' }, entry('Citizenship', 'Indonesian')), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Which gender do you identify as?' }, entry('Gender', 'Male')), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Berapa usia Anda?' }, entry('Umur', '21')), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Nationality' }, entry('Nationality', 'Indonesian')), true)
})

test('savedAnswerMayFillPersonalField: konsep berbeda ditahan', () => {
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Nationality' }, entry('Do you require visa sponsorship?', 'No')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Which gender do you identify as?' }, entry('Race or ethnicity', 'Asian')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Date of birth' }, entry('Age', '25')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you legally authorized to work in Singapore?' }, entry('Do you require sponsorship to work in Singapore?', 'No')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Expected salary' }, entry('Current salary', '5000000')), false)
})

test('savedAnswerMayFillPersonalField: visa, izin kerja, dan kewarganegaraan harus negara yang sama', () => {
  const uk = entry('Are you legally authorized to work in the United Kingdom?', 'Yes')
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you eligible to work in the United States?' }, uk), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Do you have the right to work in the UK?' }, uk), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you authorized to work?' }, uk), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you a citizen of Singapore?' }, entry('Nationality', 'Indonesian')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you a citizen of Indonesia?' }, entry('Are you a citizen of Singapore?', 'No')), false)
})

test('savedAnswerMayFillPersonalField: gaji harus mata uang yang sama, juga terhadap pilihan dan isi jawaban', () => {
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation (IDR)' }, entry('Expected salary (IDR)', '8000000')), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation (USD)' }, entry('Expected salary (IDR)', '8000000')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation (USD)' }, entry('Expected salary', '8000000')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation' }, entry('Expected salary', 'Rp 8.000.000')), true)
  assert.equal(
    savedAnswerMayFillPersonalField({ label: 'Salary expectation', options: ['USD 3000-4000', 'USD 4000-5000'] }, entry('Expected salary', 'Rp 8.000.000')),
    false
  )
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation', options: ['USD 3000-4000'] }, entry('Expected salary', '4000')), true)
})

test('savedAnswerMayFillPersonalField: kelas pribadi di luar daftar konsep hanya lewat pencocok deterministik', () => {
  const rel = entry('Do you have a relative who works for the government?', 'No')
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Do you have a relative who works for the government?' }, rel), true)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Do you have a family member who is a government official?' }, entry('Expected salary', '5000000')), false)
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Have you ever worked for Acme?' }, entry('Have you ever been convicted of a crime?', 'No')), false)
})

// ---- perencana: token saved_answer_N pilihan model -----------------------------------------------------------

type Raw = Record<string, unknown>

async function plan(opts: {
  saved: Array<[string, string]>
  controls: Raw[]
  llm: Array<{ controlId: string; value: string | boolean }>
  settings?: Record<string, unknown>
}) {
  const store = makeExtensionTestDb({
    jobs: [{ id: 'job-1', title: 'Software Engineer', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Jakarta, Indonesia' }],
    user_automation_settings: opts.settings ? [{ user_id: USER_ID, ...opts.settings }] : [],
    user_form_answers: opts.saved.map(([label, answer]) => ({
      user_id: USER_ID,
      question_key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
      question_label: label,
      answer,
    })),
  })
  let llmCalls = 0
  const planner = new ExtensionPlanner(async () => {
    llmCalls++
    return { model: 'mock:test', text: JSON.stringify({ actions: opts.llm }) }
  })
  const res = await planner.planForm({
    db: store.db,
    userId: USER_ID,
    jobId: 'job-1',
    pageUrl: 'https://jobs.example.com/apply',
    rawControls: opts.controls,
  })
  const byId = Object.fromEntries(res.actions.map((a) => [a.controlId, a]))
  return { res, byId, llmCalls }
}

test('perencana: token saved_answer_N dari pertanyaan berkonsep lain ditahan dan kolom menjadi pertanyaan', async () => {
  const { byId, res, llmCalls } = await plan({
    saved: [['Do you require visa sponsorship?', 'No']],
    controls: [{ controlId: 'c_nat', kind: 'text', label: 'Nationality', required: true }],
    llm: [{ controlId: 'c_nat', value: '{{saved_answer_1}}' }],
  })
  assert.equal(llmCalls, 1, 'model dipanggil dan memilih token')
  assert.equal(byId.c_nat, undefined)
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['Nationality'])
})

test('perencana: izin kerja Inggris tidak mengisi izin kerja Amerika Serikat lewat token', async () => {
  const { byId, res } = await plan({
    saved: [['Are you legally authorized to work in the United Kingdom?', 'Yes']],
    controls: [{ controlId: 'c_wa', kind: 'select', label: 'Are you legally authorized to work in the United States?', options: ['Yes', 'No'], required: true }],
    llm: [{ controlId: 'c_wa', value: '{{saved_answer_1}}' }],
  })
  assert.equal(byId.c_wa, undefined)
  assert.equal(res.pendingQuestions.length, 1)
})

test('perencana: izin kerja negara yang sama diisi dari jawaban tersimpan (deterministik, bukan AI)', async () => {
  const { byId, llmCalls } = await plan({
    saved: [['Are you legally authorized to work in the United States?', 'No']],
    controls: [{ controlId: 'c_wa', kind: 'select', label: 'Are you authorized to work in the United States?', options: ['Yes', 'No'], required: true }],
    llm: [],
  })
  assert.equal(byId.c_wa?.value, 'No')
  assert.equal(byId.c_wa?.source, 'saved')
  assert.equal(llmCalls, 0)
})

test('perencana: gaji dengan mata uang berbeda ditahan; mata uang sama lolos lewat token', async () => {
  const blocked = await plan({
    saved: [['Expected salary (USD)', '5000']],
    controls: [{ controlId: 'c_sal', kind: 'text', label: 'Gaji yang diharapkan (IDR)', required: true }],
    llm: [{ controlId: 'c_sal', value: '{{saved_answer_1}}' }],
  })
  assert.equal(blocked.byId.c_sal, undefined)
  assert.equal(blocked.res.pendingQuestions.length, 1)

  const allowed = await plan({
    saved: [['Expected salary (IDR)', '8000000']],
    controls: [{ controlId: 'c_sal', kind: 'text', label: 'Salary expectation (IDR)', required: true }],
    llm: [{ controlId: 'c_sal', value: '{{saved_answer_1}}' }],
  })
  assert.equal(allowed.byId.c_sal?.value, '8000000')
  assert.equal(allowed.byId.c_sal?.source, 'ai')
})

test('perencana: jawaban tersimpan berkonsep fakta pribadi tidak masuk kolom bebas yang konsepnya lain', async () => {
  const { byId, res } = await plan({
    saved: [['Expected salary', '8000000']],
    controls: [{ controlId: 'c_free', kind: 'textarea', label: 'Anything else you would like us to know?', required: true }],
    llm: [{ controlId: 'c_free', value: '{{saved_answer_1}}' }],
  })
  assert.equal(byId.c_free, undefined)
  assert.equal(res.pendingQuestions.length, 1)
})

test('perencana: token saved_answer_N yang tidak ada ditolak', async () => {
  const { byId } = await plan({
    saved: [['Nationality', 'Indonesian']],
    controls: [{ controlId: 'c_nat', kind: 'text', label: 'Passport issuing country', required: true }],
    llm: [{ controlId: 'c_nat', value: '{{saved_answer_9}}' }],
  })
  assert.equal(byId.c_nat, undefined)
})

test('perencana: gaji, usia, dan tanggal lahir adalah fakta pribadi: jawaban karangan model dibuang', async () => {
  const { byId, res } = await plan({
    saved: [],
    controls: [
      { controlId: 'c_dob', kind: 'text', label: 'Date of birth', required: true },
      { controlId: 'c_age', kind: 'text', label: 'Age', required: true },
      { controlId: 'c_sal', kind: 'text', label: 'Expected salary', required: true },
      { controlId: 'c_cur', kind: 'text', label: 'Current salary', required: true },
    ],
    llm: [
      { controlId: 'c_dob', value: '2002-01-01' },
      { controlId: 'c_age', value: '24' },
      { controlId: 'c_sal', value: '15000000' },
      { controlId: 'c_cur', value: '{{expected_salary}}' },
    ],
    settings: { desired_salary: 9000000 },
  })
  assert.deepEqual(Object.keys(byId), [])
  assert.equal(res.pendingQuestions.length, 4)
})

test('perencana: token profil {{expected_salary}} tetap boleh mengisi kolom ekspektasi gaji', async () => {
  const { byId } = await plan({
    saved: [],
    // Gaji tersimpan hanya angka (rupiah): kolom harus menyebut mata uang yang sama (lihat extension-planner-salary-currency.test.ts).
    controls: [{ controlId: 'c_sal', kind: 'text', label: 'Expected salary (IDR)', required: true }],
    llm: [{ controlId: 'c_sal', value: '{{expected_salary}}' }],
    settings: { desired_salary: 9000000 },
  })
  assert.equal(byId.c_sal?.value, '9000000')
})
