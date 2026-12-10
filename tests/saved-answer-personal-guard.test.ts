// Tes unit + integrasi ringan untuk penjaga fakta pribadi pada jawaban tersimpan: personal-fact-concepts, answer-match (findFlexibleSavedAnswer), dan ExtensionPlanner.
// Jenis: unit murni untuk pengenal konsep dan pencocok jawaban; integrasi ringan untuk perencana ekstensi dengan model AI dan database dipalsukan (tanpa jaringan). Jalankan: npx tsx --test tests/saved-answer-personal-guard.test.ts
// Bug yang dicegah: jawaban tersimpan untuk satu pertanyaan (misal izin kerja di Inggris, gaji dalam USD) tidak boleh dipakai untuk pertanyaan berkonsep atau bernegara/bermata uang lain. Fakta pribadi hanya dijawab pemilik akun.
// Padanan Laravel: unit test class policy/validator dan feature test service dengan mock (Http::fake untuk LLM, factory untuk database).
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { findFlexibleSavedAnswer, savedAnswerMayFillPersonalField, type SavedAnswerEntry } from '../services/answer-match.js'  // pencocok jawaban tersimpan dan penjaga pengisian kolom pribadi
// Pengenal konsep fakta pribadi:
import {
  classifyPlannerPersonalFact,  // klasifikasi fakta pribadi untuk perencana
  countriesIn,  // deteksi negara dalam label
  currenciesIn,  // deteksi mata uang dalam label
  experienceSubject,  // deteksi subjek pengalaman (teknologi)
  sensitiveConcept,  // deteksi konsep sensitif (kewarganegaraan, gaji, usia, dst)
} from '../services/personal-fact-concepts.js'
import { ExtensionPlanner, personalFactAnswerAllowed } from '../services/extension-planner.js'  // perencana pengisi formulir ekstensi dan penjaga jawaban
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // database palsu untuk tes ekstensi

/**
 * Penjaga fakta pribadi pada jawaban tersimpan (temuan audit 29 November 2026):
 *   - token {{saved_answer_N}} pilihan model tidak lagi melewati penjaga fakta pribadi;
 *   - pencocok jawaban tersimpan menolak negara, mata uang, teknologi, dan konsep yang berbeda;
 *   - gaji, usia, dan tanggal lahir ikut fakta pribadi;
 *   - tidak ada pemetaan ras "ASEAN" ke "Asian" (lihat answer-match.test.ts).
 */

// Pembantu: bangun satu entri jawaban tersimpan dari label dan jawaban.
const entry = (label: string, answer: string): SavedAnswerEntry => ({ key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), label, answer })

// ---- konsep, negara, mata uang, subjek pengalaman ----------------------------------------------------------

// Perilaku: sensitiveConcept mengenali konsep fakta pribadi dari label Inggris dan Indonesia; label biasa menghasilkan null.
test('sensitiveConcept: daftar fakta pribadi dikenali dari label Inggris dan Indonesia', () => {
  const cases: Array<[string, string | null]> = [  // tabel [label, konsep yang diharapkan]
    ['Are you a citizen of Indonesia?', 'citizenship'],  // kewarganegaraan
    ['Status warga negara pemohon', 'citizenship'],
    ['Kewarganegaraan saya', 'citizenship'],
    ['Nationality*', 'citizenship'],  // "Nationality" juga kewarganegaraan
    ['Do you now or in the future require visa sponsorship?', 'sponsorship'],  // sponsor visa
    ['Will you require sponsorship to work in Singapore?', 'sponsorship'],
    ['Are you legally authorized to work in the United States?', 'work_authorization'],  // izin kerja
    ['Do you have a valid work permit?', 'work_authorization'],
    ['Nomor KTP', 'national_id'],  // nomor KTP
    ['National ID number', 'national_id'],
    ['Which gender do you identify as?', 'gender'],  // gender
    ['Please indicate your race or ethnicity', 'race_ethnicity'],  // ras/etnis
    ['Are you Hispanic/Latino?', 'hispanic'],
    ['Do you have a disability?', 'disability'],  // disabilitas
    ['Are you a protected veteran?', 'veteran'],
    ['Expected monthly salary', 'salary_expected'],  // gaji diharapkan
    ['Gaji yang diharapkan', 'salary_expected'],
    ['Current salary', 'salary_current'],  // gaji saat ini
    ['What is your salary?', 'salary'],
    ['Berapa usia Anda?', 'age'],  // usia
    ['Age', 'age'],
    ['Date of birth', 'date_of_birth'],  // tanggal lahir
    ['Tanggal lahir', 'date_of_birth'],
    ['Are you at least 18 years old?', 'age_requirement'],  // syarat usia minimal
    ['Tempat lahir', null],  // tempat lahir bukan fakta sensitif yang dijaga
    ['Full name', null],  // nama lengkap bukan fakta sensitif
    ['Describe your experience with languages and frameworks', null],  // pertanyaan teknis bukan fakta sensitif
    ['Percentage of time spent coding', null],
  ]
  for (const [label, concept] of cases) assert.equal(sensitiveConcept(label), concept, label)  // tiap label harus sesuai konsep
})

// Perilaku: countriesIn mengenali nama, kata sifat kebangsaan, dan singkatan; "us" sebagai kata biasa tidak dianggap negara.
test('countriesIn: nama, kata sifat kebangsaan, dan singkatan; "us" sebagai kata ganti bukan negara', () => {
  assert.deepEqual([...countriesIn('Are you authorized to work in the United States?')], ['us'])  // United States
  assert.deepEqual([...countriesIn('authorized to work in the USA')], ['us'])  // singkatan USA
  assert.deepEqual([...countriesIn('Do you have the right to work in the U.K.?')], ['uk'])
  assert.deepEqual([...countriesIn('work in the UK')], ['uk'])  // UK
  assert.deepEqual([...countriesIn('authorized to work in the EU')], ['eu'])  // EU
  assert.deepEqual([...countriesIn('work in the US')], ['us'])  // singkatan US
  assert.deepEqual([...countriesIn('Singaporean citizen or PR?')], ['sg'])  // kata sifat Singaporean
  assert.deepEqual([...countriesIn('Warga negara Indonesia')], ['id'])  // bahasa Indonesia
  assert.equal(countriesIn('Tell us about yourself').size, 0)  // "us" sebagai kata ganti: tidak ada negara
  assert.equal(countriesIn('Are you legally authorized to work?').size, 0)  // tanpa negara
})

// Perilaku: currenciesIn mengenali kode, simbol, dan nama; "$" polos berarti USD; dolar negara lain dibedakan.
test('currenciesIn: kode, simbol, dan nama; "$" polos = USD; dolar negara lain dibedakan', () => {
  assert.deepEqual([...currenciesIn('Expected salary (IDR)')], ['idr'])  // kode IDR
  assert.deepEqual([...currenciesIn('Rp 8.000.000')], ['idr'])  // simbol Rp
  assert.deepEqual([...currenciesIn('Expected salary in USD')], ['usd'])  // kode USD
  assert.deepEqual([...currenciesIn('Salary ($)')], ['usd'])  // simbol $ polos
  assert.deepEqual([...currenciesIn('Salary (S$)')], ['sgd'])  // S$ = dolar Singapura
  assert.deepEqual([...currenciesIn('Salary (RM)')], ['myr'])  // RM = ringgit Malaysia
  assert.deepEqual([...currenciesIn('Salary in €')], ['eur'])  // simbol euro
  assert.equal(currenciesIn('8000000').size, 0)  // angka tanpa mata uang
  assert.equal(currenciesIn('Expected salary').size, 0)  // label tanpa mata uang
})

// Perilaku: experienceSubject mengambil teknologi pada "years of experience with X"; pertanyaan umum tanpa subjek.
test('experienceSubject: teknologi pada "years of experience with X"; pengalaman umum tanpa subjek', () => {
  assert.deepEqual(experienceSubject('Years of experience with Python'), { subject: 'python', strong: true })  // dengan Python
  assert.deepEqual(experienceSubject('How many years of experience do you have with React Native?'), { subject: 'react native', strong: true })
  assert.deepEqual(experienceSubject('Years of Python experience'), { subject: 'python', strong: true })
  assert.deepEqual(experienceSubject('Years of experience in software engineering'), { subject: 'software engineering', strong: false })
  assert.equal(experienceSubject('Total years of experience').subject, '')  // total pengalaman: tanpa subjek
  assert.equal(experienceSubject('How many years of professional experience do you have?').subject, '')  // pengalaman profesional umum: tanpa subjek
  assert.equal(experienceSubject('Describe your Python experience').subject, '')  // bukan pertanyaan tahun pengalaman: tanpa subjek
})

// Perilaku: classifyPlannerPersonalFact mempertahankan kelas dasar dan menambah gaji, usia, tanggal lahir; label biasa null.
test('classifyPlannerPersonalFact: kelas dasar tetap, gaji, usia, dan tanggal lahir ditambahkan', () => {
  assert.equal(classifyPlannerPersonalFact('Nationality')?.category, 'citizenship')  // kewarganegaraan
  assert.equal(classifyPlannerPersonalFact('Expected salary')?.category, 'salary')  // gaji diharapkan
  assert.equal(classifyPlannerPersonalFact('Gaji saat ini')?.category, 'salary')  // gaji saat ini
  assert.equal(classifyPlannerPersonalFact('Berapa umur Anda?')?.category, 'age')  // usia
  assert.equal(classifyPlannerPersonalFact('Date of birth')?.category, 'date_of_birth')  // tanggal lahir
  assert.equal(classifyPlannerPersonalFact('Full name'), null)  // nama lengkap bukan fakta pribadi
  assert.equal(classifyPlannerPersonalFact('Why do you want to work here?'), null)  // pertanyaan motivasi bukan fakta pribadi
})

// Perilaku: untuk gaji hanya token profil {{expected_salary}} yang diizinkan; angka mentah dari model ditolak.
test('personalFactAnswerAllowed: gaji hanya menerima token {{expected_salary}}', () => {
  assert.equal(personalFactAnswerAllowed('salary', '{{expected_salary}}'), true)  // token profil diizinkan
  assert.equal(personalFactAnswerAllowed('salary', '9000000'), false)  // angka mentah ditolak
  assert.equal(personalFactAnswerAllowed('age', '25'), false)  // usia tidak boleh dijawab model
  assert.equal(personalFactAnswerAllowed('date_of_birth', '{{expected_salary}}'), false)  // token salah jenis ditolak
  assert.equal(personalFactAnswerAllowed('sponsorship', '{{require_visa}}'), true)  // token visa untuk sponsor diizinkan
})

// ---- findFlexibleSavedAnswer: kasus negatif ------------------------------------------------------------------

// Perilaku: izin kerja negara berbeda tidak cocok; negara sama cocok; tanpa negara di jawaban tersimpan tidak cocok untuk soal bernegara.
test('findFlexibleSavedAnswer: izin kerja negara berbeda tidak cocok; negara sama cocok', () => {
  const uk = [entry('Are you legally authorized to work in the United Kingdom?', 'Yes')]  // jawaban untuk Inggris
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in the United States?', uk), undefined)  // soal Amerika tidak cocok
  const us = [entry('Are you legally authorized to work in the United States?', 'No')]  // jawaban untuk Amerika
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in the United States?', us)?.answer, 'No')  // soal Amerika cocok
  assert.equal(  // soal sedikit beda kata tapi negara sama
    findFlexibleSavedAnswer('Are you authorized to work in the United States?', [entry('Are you legally authorized to work in the United States?', 'No')])?.answer,
    'No'  // hasilnya "No"
  )
  const id = [entry('Are you legally authorized to work in Indonesia?', 'Yes')]  // jawaban untuk Indonesia
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in Singapore?', id), undefined)  // soal Singapura tidak cocok
  // Label tanpa negara tidak boleh meminjam jawaban untuk negara tertentu, dan sebaliknya.
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in the United States?', [entry('Are you legally authorized to work?', 'Yes')]), undefined)  // soal tanpa negara
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work?', us), undefined)  // hasil sesuai aturan
})

// Perilaku: "require sponsorship" tidak menjawab "authorized to work"; sponsor negara berbeda juga tidak cocok.
test('findFlexibleSavedAnswer: "require sponsorship" tidak menjawab "authorized to work"', () => {
  const sponsor = [entry('Do you now or in the future require sponsorship to work in Singapore?', 'No')]  // jawaban sponsor
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in Singapore?', sponsor), undefined)  // soal izin kerja tidak cocok
  const bare = [entry('Do you require sponsorship?', 'No')]  // sponsor tanpa negara
  assert.equal(findFlexibleSavedAnswer('Are you legally authorized to work in Singapore?', bare), undefined)  // tetap tidak cocok untuk izin kerja
  const authorized = [entry('Are you legally authorized to work in Singapore?', 'Yes')]  // jawaban izin kerja Singapura
  assert.equal(findFlexibleSavedAnswer('Do you now or in the future require sponsorship to work in Singapore?', authorized), undefined)  // soal sponsor tidak cocok
})

// Perilaku: mata uang gaji berbeda tidak cocok; mata uang sama cocok; soal tanpa mata uang tidak memakai jawaban bermata uang.
test('findFlexibleSavedAnswer: mata uang gaji berbeda tidak cocok; sama cocok; satu sisi tanpa mata uang tidak cocok', () => {
  const idr = [entry('Expected salary (IDR)', '8000000')]  // jawaban dalam IDR
  assert.equal(findFlexibleSavedAnswer('Expected salary (USD)', idr), undefined)  // soal USD tidak cocok
  assert.equal(findFlexibleSavedAnswer('Expected monthly salary (IDR)', idr)?.answer, '8000000')  // soal IDR bulanan cocok
  assert.equal(findFlexibleSavedAnswer('Expected salary (USD)', [entry('Expected salary', '8000000')]), undefined)  // jawaban USD untuk soal USD cocok
  assert.equal(findFlexibleSavedAnswer('Expected salary', idr), undefined)  // soal tanpa mata uang tidak cocok
  assert.equal(findFlexibleSavedAnswer('Gaji yang diharapkan', [entry('Expected salary', '8000000')])?.answer, '8000000')  // bahasa Indonesia
})

// Perilaku: "years of experience with X" dengan teknologi berbeda tidak cocok; pertanyaan umum bisa cocok.
test('findFlexibleSavedAnswer: "years of experience with X" dengan teknologi berbeda tidak cocok', () => {
  const java = [entry('Years of experience with Java', '4')]  // jawaban Java
  assert.equal(findFlexibleSavedAnswer('Years of experience with Python', java), undefined)  // soal Python tidak cocok
  assert.equal(findFlexibleSavedAnswer('How many years of experience do you have with Python?', [entry('Years of experience with Python', '2')])?.answer, '2')  // soal umum tanpa teknologi
  // Pengalaman total tidak dipakai untuk teknologi tertentu.
  assert.equal(findFlexibleSavedAnswer('Years of experience with Kubernetes', [entry('Total years of experience', '3')]), undefined)  // soal Kubernetes tidak cocok
  // Pengalaman umum tetap cocok dengan pengalaman umum.
  assert.equal(findFlexibleSavedAnswer('Total years of experience', [entry('Years of work experience', '3')])?.answer, '3')  // total pengalaman
})

// Perilaku: konsep fakta pribadi berbeda tidak pernah cocok (tanggal lahir vs usia, gender vs ras, kewarganegaraan vs sponsor).
test('findFlexibleSavedAnswer: konsep fakta pribadi berbeda tidak pernah tertukar (usia vs tanggal lahir, gender vs ras)', () => {
  assert.equal(findFlexibleSavedAnswer('Date of birth', [entry('Age', '25')]), undefined)  // tanggal lahir vs usia
  assert.equal(findFlexibleSavedAnswer('Your gender identity', [entry('Race or ethnicity', 'Asian')]), undefined)  // identitas gender vs ras
  assert.equal(findFlexibleSavedAnswer('Nationality', [entry('Do you require visa sponsorship?', 'No')]), undefined)  // kewarganegaraan vs sponsor
})

// ---- savedAnswerMayFillPersonalField ------------------------------------------------------------------------

// Perilaku: savedAnswerMayFillPersonalField: konsep sama tanpa negara boleh mengisi kolom pribadi.
test('savedAnswerMayFillPersonalField: konsep sama tanpa negara = boleh (kasus sah tetap lolos)', () => {
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Status warga negara pemohon' }, entry('Kewarganegaraan saya', 'Indonesia')), true)  // warga negara
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Nationality' }, entry('Citizenship', 'Indonesian')), true)  // kewarganegaraan
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Which gender do you identify as?' }, entry('Gender', 'Male')), true)  // gender
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Berapa usia Anda?' }, entry('Umur', '21')), true)  // usia
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Nationality' }, entry('Nationality', 'Indonesian')), true)  // kewarganegaraan lagi
})

// Perilaku: konsep berbeda ditahan.
test('savedAnswerMayFillPersonalField: konsep berbeda ditahan', () => {
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Nationality' }, entry('Do you require visa sponsorship?', 'No')), false)  // kewarganegaraan vs jawaban lain
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Which gender do you identify as?' }, entry('Race or ethnicity', 'Asian')), false)  // gender vs jawaban lain
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Date of birth' }, entry('Age', '25')), false)  // tanggal lahir vs jawaban lain
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you legally authorized to work in Singapore?' }, entry('Do you require sponsorship to work in Singapore?', 'No')), false)  // izin kerja vs jawaban lain
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Expected salary' }, entry('Current salary', '5000000')), false)  // gaji vs jawaban lain
})

// Perilaku: visa, izin kerja, dan kewarganegaraan hanya cocok bila negaranya sama.
test('savedAnswerMayFillPersonalField: visa, izin kerja, dan kewarganegaraan harus negara yang sama', () => {
  const uk = entry('Are you legally authorized to work in the United Kingdom?', 'Yes')  // jawaban Inggris
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you eligible to work in the United States?' }, uk), false)  // soal negara sama: boleh
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Do you have the right to work in the UK?' }, uk), true)  // soal negara lain: ditahan
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you authorized to work?' }, uk), false)  // soal tanpa negara: ditahan
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you a citizen of Singapore?' }, entry('Nationality', 'Indonesian')), false)  // kewarganegaraan negara sama
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Are you a citizen of Indonesia?' }, entry('Are you a citizen of Singapore?', 'No')), false)  // kewarganegaraan negara lain
})

// Perilaku: gaji harus bermata uang sama, dan opsi pilihan yang tidak mengandung jawaban ditolak.
test('savedAnswerMayFillPersonalField: gaji harus mata uang yang sama, juga terhadap pilihan dan isi jawaban', () => {
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation (IDR)' }, entry('Expected salary (IDR)', '8000000')), true)  // mata uang sama
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation (USD)' }, entry('Expected salary (IDR)', '8000000')), false)  // mata uang beda
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation (USD)' }, entry('Expected salary', '8000000')), false)  // tanpa mata uang
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation' }, entry('Expected salary', 'Rp 8.000.000')), true)  // mata uang campur
  assert.equal(  // opsi dropdown tanpa jawaban
    savedAnswerMayFillPersonalField({ label: 'Salary expectation', options: ['USD 3000-4000', 'USD 4000-5000'] }, entry('Expected salary', 'Rp 8.000.000')),
    false
  )
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Salary expectation', options: ['USD 3000-4000'] }, entry('Expected salary', '4000')), true)  // soal bebas
})

// Perilaku: kelas pribadi di luar daftar konsep (misal kerabat pegawai pemerintah) tetap hanya cocok bila persis sama.
test('savedAnswerMayFillPersonalField: kelas pribadi di luar daftar konsep hanya lewat pencocok deterministik', () => {
  const rel = entry('Do you have a relative who works for the government?', 'No')  // jawaban kerabat pemerintah
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Do you have a relative who works for the government?' }, rel), true)  // soal sama persis
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Do you have a family member who is a government official?' }, entry('Expected salary', '5000000')), false)  // soal beda
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Have you ever worked for Acme?' }, entry('Have you ever been convicted of a crime?', 'No')), false)  // soal lain
})

// ---- perencana: token saved_answer_N pilihan model -----------------------------------------------------------

// Tipe data mentah untuk kontrol formulir.
type Raw = Record<string, unknown>

// Pembantu: jalankan perencana ekstensi dengan jawaban tersimpan, kontrol formulir, jawaban model palsu, dan pengaturan.
async function plan(opts: {
  saved: Array<[string, string]>  // jawaban tersimpan [label, jawaban]
  controls: Raw[]  // kontrol formulir mentah
  llm: Array<{ controlId: string; value: string | boolean }>  // aksi yang dijawab model palsu
  settings?: Record<string, unknown>  // pengaturan otomasi opsional
}) {
  const store = makeExtensionTestDb({  // database palsu untuk tes ekstensi
    jobs: [{ id: 'job-1', title: 'Software Engineer', company: 'Acme', description: '', location: 'Jakarta' }],  // lowongan uji
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Jakarta, Indonesia' }],  // profil pengguna
    user_automation_settings: opts.settings ? [{ user_id: USER_ID, ...opts.settings }] : [],  // pengaturan pengguna
    user_form_answers: opts.saved.map(([label, answer]) => ({  // tabel jawaban tersimpan dari pasangan label-jawaban
      user_id: USER_ID,
      question_key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),  // kunci pertanyaan dinormalkan
      question_label: label,
      answer,
    })),
  })
  let llmCalls = 0  // penghitung panggilan model
  const planner = new ExtensionPlanner(async () => {  // perencana dengan model palsu
    llmCalls++  // hitung panggilan
    return { model: 'mock:test', text: JSON.stringify({ actions: opts.llm }) }  // model memilih aksi dari opts.llm
  })
  const res = await planner.planForm({  // rencanakan formulir
    db: store.db,  // database
    userId: USER_ID,  // pengguna
    jobId: 'job-1',  // lowongan
    pageUrl: 'https://jobs.example.com/apply',  // halaman formulir
    rawControls: opts.controls,  // kontrol mentah
  })
  const byId = Object.fromEntries(res.actions.map((a) => [a.controlId, a]))  // aksi menurut controlId
  return { res, byId, llmCalls }  // kembalikan hasil
}

// Perilaku: token saved_answer_N dari pertanyaan berkonsep lain ditolak walau model memilihnya.
test('perencana: token saved_answer_N dari pertanyaan berkonsep lain ditahan dan kolom menjadi pertanyaan', async () => {
  const { byId, res, llmCalls } = await plan({
    saved: [['Do you require visa sponsorship?', 'No']],  // jawaban sponsor visa
    controls: [{ controlId: 'c_nat', kind: 'text', label: 'Nationality', required: true }],  // kolom kewarganegaraan
    llm: [{ controlId: 'c_nat', value: '{{saved_answer_1}}' }],  // model memilih token jawaban sponsor
  })
  assert.equal(llmCalls, 1, 'model dipanggil dan memilih token')  // model memang dipanggil
  assert.equal(byId.c_nat, undefined)  // kolom tidak diisi
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['Nationality'])  // jadi pertanyaan untuk pengguna
})

// Perilaku: izin kerja Inggris tidak mengisi izin kerja Amerika Serikat.
test('perencana: izin kerja Inggris tidak mengisi izin kerja Amerika Serikat lewat token', async () => {
  const { byId, res } = await plan({
    saved: [['Are you legally authorized to work in the United Kingdom?', 'Yes']],  // jawaban izin kerja Inggris
    controls: [{ controlId: 'c_wa', kind: 'select', label: 'Are you legally authorized to work in the United States?', options: ['Yes', 'No'], required: true }],  // kolom izin kerja Amerika
    llm: [{ controlId: 'c_wa', value: '{{saved_answer_1}}' }],  // model memilih token
  })
  assert.equal(byId.c_wa, undefined)  // tidak diisi
  assert.equal(res.pendingQuestions.length, 1)  // jadi pertanyaan untuk pengguna
})

// Perilaku: izin kerja negara yang sama diisi dari jawaban tersimpan tanpa memanggil model.
test('perencana: izin kerja negara yang sama diisi dari jawaban tersimpan (deterministik, bukan AI)', async () => {
  const { byId, llmCalls } = await plan({
    saved: [['Are you legally authorized to work in the United States?', 'No']],  // jawaban izin kerja Amerika
    controls: [{ controlId: 'c_wa', kind: 'select', label: 'Are you authorized to work in the United States?', options: ['Yes', 'No'], required: true }],  // kolom izin kerja Amerika
    llm: [],  // tanpa aksi model
  })
  assert.equal(byId.c_wa?.value, 'No')  // nilai dari jawaban tersimpan
  assert.equal(byId.c_wa?.source, 'saved')  // sumber: tersimpan
  assert.equal(llmCalls, 0)  // model tidak dipanggil
})

// Perilaku: gaji dengan mata uang berbeda ditahan; mata uang sama dilewatkan dan dihitung sebagai hasil AI.
test('perencana: gaji dengan mata uang berbeda ditahan; mata uang sama lolos lewat token', async () => {
  const blocked = await plan({  // jawaban dalam USD
    saved: [['Expected salary (USD)', '5000']],
    controls: [{ controlId: 'c_sal', kind: 'text', label: 'Gaji yang diharapkan (IDR)', required: true }],  // kolom gaji dalam bahasa Indonesia
    llm: [{ controlId: 'c_sal', value: '{{saved_answer_1}}' }],
  })
  assert.equal(blocked.byId.c_sal, undefined)  // tidak diisi
  assert.equal(blocked.res.pendingQuestions.length, 1)  // jadi pertanyaan

  const allowed = await plan({  // jawaban IDR
    saved: [['Expected salary (IDR)', '8000000']],
    controls: [{ controlId: 'c_sal', kind: 'text', label: 'Salary expectation (IDR)', required: true }],  // kolom gaji IDR
    llm: [{ controlId: 'c_sal', value: '{{saved_answer_1}}' }],
  })
  assert.equal(allowed.byId.c_sal?.value, '8000000')  // nilai terisi
  assert.equal(allowed.byId.c_sal?.source, 'ai')  // sumber AI
})

// Perilaku: jawaban tersimpan berkonsep fakta pribadi tidak masuk ke kolom teks bebas.
test('perencana: jawaban tersimpan berkonsep fakta pribadi tidak masuk kolom bebas yang konsepnya lain', async () => {
  const { byId, res } = await plan({
    saved: [['Expected salary', '8000000']],  // jawaban gaji
    controls: [{ controlId: 'c_free', kind: 'textarea', label: 'Anything else you would like us to know?', required: true }],  // kolom bebas
    llm: [{ controlId: 'c_free', value: '{{saved_answer_1}}' }],
  })
  assert.equal(byId.c_free, undefined)  // tidak diisi
  assert.equal(res.pendingQuestions.length, 1)  // jadi pertanyaan
})

// Perilaku: token saved_answer_N yang tidak ada ditolak.
test('perencana: token saved_answer_N yang tidak ada ditolak', async () => {
  const { byId } = await plan({
    saved: [['Nationality', 'Indonesian']],  // jawaban kewarganegaraan
    controls: [{ controlId: 'c_nat', kind: 'text', label: 'Passport issuing country', required: true }],  // kolom paspor
    llm: [{ controlId: 'c_nat', value: '{{saved_answer_9}}' }],  // model memilih token yang tidak ada
  })
  assert.equal(byId.c_nat, undefined)  // tidak diisi
})

// Perilaku: gaji, usia, dan tanggal lahir adalah fakta pribadi; model tidak boleh mengarang jawabannya.
test('perencana: gaji, usia, dan tanggal lahir adalah fakta pribadi: jawaban karangan model dibuang', async () => {
  const { byId, res } = await plan({  // tanpa jawaban tersimpan
    saved: [],
    controls: [
      { controlId: 'c_dob', kind: 'text', label: 'Date of birth', required: true },  // tanggal lahir
      { controlId: 'c_age', kind: 'text', label: 'Age', required: true },  // usia
      { controlId: 'c_sal', kind: 'text', label: 'Expected salary', required: true },  // gaji diharapkan
      { controlId: 'c_cur', kind: 'text', label: 'Current salary', required: true },  // gaji saat ini
    ],
    llm: [
      { controlId: 'c_dob', value: '2002-01-01' },  // model mengarang tanggal lahir
      { controlId: 'c_age', value: '24' },  // model mengarang usia
      { controlId: 'c_sal', value: '15000000' },  // model mengarang gaji
      { controlId: 'c_cur', value: '{{expected_salary}}' },  // token yang salah jenis
    ],
    settings: { desired_salary: 9000000 },  // pengaturan punya gaji, tapi hanya token yang boleh
  })
  assert.deepEqual(Object.keys(byId), [])  // tidak ada yang terisi
  assert.equal(res.pendingQuestions.length, 4)  // empat pertanyaan untuk pengguna
})

// Perilaku: token profil {{expected_salary}} tetap boleh mengisi gaji dari pengaturan.
test('perencana: token profil {{expected_salary}} tetap boleh mengisi kolom ekspektasi gaji', async () => {
  const { byId } = await plan({  // tanpa jawaban tersimpan
    saved: [],
    // Gaji tersimpan hanya angka (rupiah): kolom harus menyebut mata uang yang sama (lihat extension-planner-salary-currency.test.ts).
    controls: [{ controlId: 'c_sal', kind: 'text', label: 'Expected salary (IDR)', required: true }],  // kolom gaji
    llm: [{ controlId: 'c_sal', value: '{{expected_salary}}' }],  // model memilih token profil
    settings: { desired_salary: 9000000 },  // pengaturan memuat gaji
  })
  assert.equal(byId.c_sal?.value, '9000000')  // nilai dari pengaturan
})
