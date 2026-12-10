// Tes unit untuk services/saved-answer-fit.ts: jawaban tersimpan yang menyebut perusahaan atau peran tertentu tidak boleh dipakai ulang di lowongan lain.
// Jenis: unit dengan fixture JSON jawaban tersimpan dari produksi (tidak diubah). Jalankan: npx tsx --test dengan nama file tes ini.
// Padanan Laravel: tes validasi kontekstual: jawaban lama dicek terhadap lowongan baru (Rule dengan dependensi data lowongan).
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { employerMentions, isJobSpecificMotivation, savedAnswerFits, type FitControl } from '../services/saved-answer-fit.js'  // isJobSpecificMotivation: label motivasi khusus lowongan; employerMentions: nama perusahaan/peran di teks; savedAnswerFits: layak dipakai ulang atau tidak

// STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
//
// UAT-030 gelombang 2 (REQ-071): jawaban tersimpan untuk teks bebas yang khusus perusahaan harus sadar lowongan. Perbaikan pertama
// hanya mengenali label "Let the company know about your interest..." dan beberapa pola motivasi. Dari baris `user_form_answers`
// produksi ditemukan dua jalan lain: label motivasi yang tidak ada di daftar ("Tell us what motivates you to apply for Decathlon
// Indonesia?", "What's most exciting to you about Palantir's mission") dan label umum yang isinya ditulis untuk perusahaan lain
// ("Cover note": "Dear Grab hiring team ..."). Tabel jawaban tersimpan tidak menyimpan id lowongan, jadi isinya yang diperiksa.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))  // fixture berisi jawaban tersimpan produksi
const S = FIXTURE.saved  // kumpulan jawaban tersimpan
const ta = (label: string, extra: Partial<FitControl> = {}): FitControl => ({ kind: 'textarea', label, required: true, sectionHeading: 'Questions', ...extra })  // pembantu: kontrol textarea berlabel
const ACME = { title: 'Data Analyst', company: 'Acme Corp' }  // lowongan contoh Acme Corp
const GRAB_JOB = { title: 'Senior Software Engineer, Mobile (Android) - Consumer Experience', company: 'Grab' }  // lowongan Grab untuk tes catatan pengantar
const COVER_NOTE = 'Dear Grab hiring team, I am applying for Senior Software Engineer, Mobile (Android). I enjoy building reliable consumer apps.'  // catatan pengantar yang menyebut Grab dan perannya

// Perilaku: label motivasi khusus lowongan dikenali; pertanyaan umum bukan.
test('isJobSpecificMotivation: label motivasi asli dari produksi dikenali (Decathlon, Palantir), pertanyaan umum bukan', () => {
  assert.equal(isJobSpecificMotivation(S.decathlon.question_label), true)  // label Decathlon
  assert.equal(isJobSpecificMotivation(S.palantir.question_label), true)  // label Palantir
  assert.equal(isJobSpecificMotivation('What do you hope to achieve? What motivated you to choose this career?'), true)
  assert.equal(isJobSpecificMotivation('Apa yang memotivasi Anda untuk melamar posisi ini?'), true)
  assert.equal(isJobSpecificMotivation('Why would you be a good fit for the team? Make a good fit for this role clear.'), true)
  for (const label of [  // label umum dari produksi dan contoh lain: bukan
    S.manualTesting.question_label,
    S.posKebayaOma.question_label,
    S.ampera.question_label,
    'Tell us about a project you are proud of',
    'Share your proudest sports moment and why it matters to you!',
    'What is your biggest strength?',
    'Please describe your relevant experience in one concise sentence!',
  ]) {
    assert.equal(isJobSpecificMotivation(label), false, label)  // harus false
  }
})

// Perilaku: jawaban Decathlon tidak dipakai di label motivasi perusahaan lain, juga tanpa konteks lowongan.
test('savedAnswerFits: jawaban Decathlon tidak dipakai di label motivasi perusahaan lain, juga tanpa konteks lowongan', () => {
  const acmeLabel = 'Tell us what motivates you to apply for Acme Corp? // Ceritakan kepada kami apa yang memotivasi Anda untuk melamar di Acme Corp?'
  const fit = savedAnswerFits(ta(acmeLabel), S.decathlon.answer, { job: ACME, savedLabel: S.decathlon.question_label })  // cek dengan konteks lowongan Acme
  assert.ok('reason' in fit && fit.reason === 'job_specific', JSON.stringify(fit))  // ditolak dengan alasan job_specific
  const withoutContext = savedAnswerFits(ta(acmeLabel), S.decathlon.answer)  // tanpa konteks lowongan
  assert.ok('reason' in withoutContext && withoutContext.reason === 'job_specific', 'label motivasi cukup, tanpa konteks')  // label motivasi saja sudah cukup untuk menolak
  const palantir = savedAnswerFits(ta('What’s most exciting to you about Anduril’s mission'), S.palantir.answer, { job: { title: 'Engineer', company: 'Anduril' } })  // label motivasi Anduril dengan jawaban Palantir
  assert.ok('reason' in palantir && palantir.reason === 'job_specific', JSON.stringify(palantir))  // ditolak
})

// Perilaku: employerMentions mengenali sapaan, "milik perusahaan", dan "apply for"; teknologi dan nama biasa tidak dihitung.
test('employerMentions: sapaan, "milik perusahaan", dan "apply for" menunjuk perusahaan atau peran; teknologi dan proyek tidak', () => {
  assert.deepEqual(employerMentions(COVER_NOTE), ['Grab', 'Senior Software Engineer'])  // Grab dan perannya
  assert.deepEqual(employerMentions(S.decathlon.answer), ['Decathlon'])  // Decathlon
  assert.deepEqual(employerMentions(S.decathlon.question_label), ['Decathlon Indonesia', 'Decathlon Indonesia'])
  assert.deepEqual(employerMentions('I would love to join Acme Corp and work at Globex.'), ['Acme Corp', 'Globex'])  // dua perusahaan dalam satu kalimat
  assert.deepEqual(employerMentions('Dear Hiring Manager, I am applying for the Data Analyst position.'), ['Data Analyst'])  // peran tanpa nama perusahaan
  assert.deepEqual(employerMentions('Saya tertarik bergabung dengan Decathlon Indonesia karena misinya.'), ['Decathlon Indonesia'])
  for (const answer of [  // jawaban umum dari produksi tidak menyebut perusahaan
    S.posKebayaOma.answer,
    S.ampera.answer,
    S.manualTesting.answer,
    'I work asynchronously across freelance full-stack builds with Next.js and Supabase.',
    'Built multi-agent AI applications and full-stack Next.js/TypeScript systems including Applify.',
  ]) {
    assert.deepEqual(employerMentions(answer), [], answer)  // hasil kosong
  }
})

// Perilaku: catatan pengantar untuk Grab tidak dipakai di perusahaan lain, walau labelnya umum.
test('savedAnswerFits: catatan pengantar untuk Grab tidak dipakai di perusahaan lain, label umum sekalipun', () => {
  const coverNote = ta('Cover note')  // label umum
  const atAcme = savedAnswerFits(coverNote, COVER_NOTE, { job: ACME, savedLabel: 'Cover note' })  // di Acme
  assert.ok('reason' in atAcme && atAcme.reason === 'job_specific' && /Grab/.test(atAcme.detail), JSON.stringify(atAcme))  // ditolak dan alasan menyebut Grab
  // Lowongan yang sama (perusahaan dan peran cocok): jawaban itu memang ditulis untuknya.
  assert.deepEqual(savedAnswerFits(coverNote, COVER_NOTE, { job: GRAB_JOB, savedLabel: 'Cover note' }), { ok: true })  // di Grab sendiri: boleh
  // Perusahaan sama, peran lain (magang Grab): peran di surat tidak cocok.
  const grabIntern = savedAnswerFits(coverNote, COVER_NOTE, { job: { title: 'Intern [GIP] - Tech Engineering', company: 'Grab' } })  // di lowongan Grab lain (magang): tetap ditolak (peran beda)
  assert.ok('reason' in grabIntern && grabIntern.reason === 'job_specific', JSON.stringify(grabIntern))  // ditolak
})

// Perilaku: label tersimpan yang menyebut perusahaan lain ikut diperiksa walau jawabannya umum.
test('savedAnswerFits: label tersimpan yang menyebut perusahaan lain ikut diperiksa (jawaban umum di label perusahaan)', () => {
  const generic = ta('Anything else you want to share?')  // label baru yang umum
  const fit = savedAnswerFits(generic, 'I enjoy hands-on work and mentoring juniors.', { job: ACME, savedLabel: S.decathlon.question_label })  // label tersimpan menyebut perusahaan lain
  assert.ok('reason' in fit && fit.reason === 'job_specific', JSON.stringify(fit))  // ditolak
  // Perusahaan yang sama: tidak bentrok.
  assert.deepEqual(  // bila label tersimpan menyebut perusahaan yang sama, boleh
    savedAnswerFits(generic, 'I enjoy hands-on work and mentoring juniors.', { job: { title: 'Data Analyst', company: 'Decathlon Indonesia' }, savedLabel: S.decathlon.question_label }),
    { ok: true }
  )
})

// Perilaku: tanpa konteks lowongan atau perusahaan, isi tidak diperiksa (perilaku lama).
test('savedAnswerFits: tanpa konteks lowongan atau perusahaan, isi tidak diperiksa (perilaku lama)', () => {
  assert.deepEqual(savedAnswerFits(ta('Cover note'), COVER_NOTE), { ok: true })  // tanpa konteks: lolos
  assert.deepEqual(savedAnswerFits(ta('Cover note'), COVER_NOTE, { job: { title: 'Data Analyst', company: '' } }), { ok: true })  // lowongan tanpa perusahaan: lolos
  assert.deepEqual(savedAnswerFits(ta('Cover note'), COVER_NOTE, { job: null }), { ok: true })  // lowongan null: lolos
})

// Perilaku: jawaban umum milik pengguna dari produksi tetap boleh dipakai ulang.
test('savedAnswerFits: jawaban umum milik pengguna dari produksi tetap boleh dipakai ulang di perusahaan mana pun', () => {
  for (const entry of [S.manualTesting, S.posKebayaOma, S.ampera]) {  // tiga jawaban umum
    assert.deepEqual(savedAnswerFits(ta(entry.question_label), entry.answer, { job: ACME, savedLabel: entry.question_label, ownOrgs: ['AMPERA', 'POS KebayaOma'] }), { ok: true }, entry.question_label)  // semua lolos
  }
})

// Perilaku: organisasi milik pengguna sendiri (tempat kerja, kampus) tidak dihitung sebagai perusahaan lain.
test('savedAnswerFits: organisasi milik pengguna sendiri (tempat kerja, kampus) tidak dihitung perusahaan tujuan', () => {
  const answer = 'My strongest preparation was my role at AMPERA, where I owned user acquisition.'  // jawaban yang menyebut tempat kerja pengguna
  const withoutOrgs = savedAnswerFits(ta('Tell us about your background'), answer, { job: ACME })  // tanpa daftar organisasi pengguna
  assert.ok('reason' in withoutOrgs && withoutOrgs.reason === 'job_specific', 'tanpa daftar organisasi pengguna, "role at AMPERA" dianggap perusahaan tujuan')  // ditolak
  assert.deepEqual(savedAnswerFits(ta('Tell us about your background'), answer, { job: ACME, ownOrgs: ['AMPERA', 'Universitas Kristen Duta Wacana'] }), { ok: true })  // dengan daftar organisasi pengguna: lolos
})

// Perilaku: kolom tautan, nama, dan teks pendek tidak diperiksa isinya.
test('savedAnswerFits: kolom tautan, nama, dan teks pendek tidak diperiksa isinya (tidak ada nama perusahaan di sana)', () => {
  assert.deepEqual(savedAnswerFits({ kind: 'text', label: 'Facebook', inputType: 'url', required: false }, 'https://www.facebook.com/join-grab', { job: ACME }), { ok: true })  // kolom tautan: lolos
  assert.deepEqual(savedAnswerFits({ kind: 'text', label: 'Current employer', required: false }, 'Globex', { job: ACME }), { ok: true })  // kolom nama pemberi kerja: lolos
})
