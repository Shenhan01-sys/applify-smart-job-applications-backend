import test from 'node:test'
import assert from 'node:assert/strict'
import { isNullLikeAnswer, isProfileLinkControl, looksLikeWebUrl, savedAnswerFits, sentenceCount, type FitControl } from '../services/saved-answer-fit.js'
import { searchableCityName } from '../services/applicant-fallbacks.js'

// UAT-029, UAT-030, UAT-031 (3 Des 2026). Label dan nilai asli dari lamaran SmartRecruiters ke Grab, "Intern [GIP] - Tech Engineering":
// jawaban tersimpan dipakai asal labelnya cocok, tanpa melihat apakah nilainya muat di kontrol.

const HEADLINE =
  'Built multi-agent AI applications and full-stack Next.js/TypeScript systems including Applify and an LLM-powered ERP platform, alongside UKDW Teaching Assistant roles in Databases and Software Engineering...'
const OLD_GRAB_MOTIVATION =
  'I am excited to contribute my backend, mobile, and AI systems engineering experience to Grab Consumer Experience and build reliable products at Southeast Asia scale.'

const profileField = (label: string, extra: Partial<FitControl> = {}): FitControl => ({
  kind: 'text',
  label,
  inputType: 'text',
  required: false,
  sectionHeading: 'Your Profiles',
  options: [],
  ...extra,
})
const FACEBOOK = profileField('Facebook')
const LINKEDIN = profileField('LinkedIn')
const X = profileField('X (fka Twitter)')
const WEBSITE = profileField('Website')
const CITY: FitControl = { kind: 'select', label: 'City', required: true, searchable: true, role: 'combobox', inputType: 'text', options: [] }
const INTEREST: FitControl = {
  kind: 'textarea',
  label: 'Let the company know about your interest working there',
  required: false,
  sectionHeading: 'Message to the Hiring Team',
  options: [],
}

function reasonOf(control: FitControl, answer: string): string {
  const fit = savedAnswerFits(control, answer)
  return 'reason' in fit ? fit.reason : 'ok'
}

// ---------- aturan 1: nilai kosong ----------

test('UAT-029: "N/A" di kolom Facebook opsional ditolak dan kolomnya dibiarkan kosong', () => {
  const fit = savedAnswerFits(FACEBOOK, 'N/A')
  assert.equal(fit.ok, false)
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'null_like')
  assert.equal(fit.leaveEmpty, true)
})

test('nilai kosong pada kolom wajib ditolak tanpa dibiarkan kosong (jatuh ke fakta, AI, atau pertanyaan)', () => {
  const fit = savedAnswerFits({ ...FACEBOOK, required: true }, 'N/A')
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'null_like')
  assert.equal(fit.leaveEmpty, false)
})

test('isNullLikeAnswer: varian "N/A", strip, none, null, "tidak ada", kosong; jawaban nyata bukan', () => {
  for (const v of ['N/A', 'n/a', 'NA', 'na', 'N/A.', 'n.a', 'N / A', '-', '--', '—', '...', 'none', 'None', 'null', 'tidak ada', 'Tidak ada.', 'kosong', '', '   ', '"N/A"']) {
    assert.equal(isNullLikeAnswer(v), true, JSON.stringify(v))
  }
  for (const v of ['No', 'Yes', '0', 'Nana', 'Nanda', 'Nancy', 'https://x.com/HGunawan07', 'Yogyakarta', 'None of the above apply to me', 'Naomi']) {
    assert.equal(isNullLikeAnswer(v), false, JSON.stringify(v))
  }
})

test('nilai kosong tidak diketik ke teks, textarea, atau kotak cari bebas; dropdown dengan pilihan "N/A" tetap boleh', () => {
  for (const kind of ['text', 'textarea']) assert.equal(reasonOf({ kind, label: 'Middle name', required: false }, '-'), 'null_like')
  assert.equal(reasonOf({ ...CITY, label: 'Neighbourhood' }, 'none'), 'null_like')
  assert.equal(reasonOf({ kind: 'select', label: 'Veteran status', options: ['Yes', 'No', 'N/A'], required: true }, 'N/A'), 'ok')
  assert.equal(reasonOf({ kind: 'radio', label: 'Disability', options: ['Yes', 'No', 'None'], required: true }, 'None'), 'ok')
})

// ---------- aturan 2: tautan profil ----------

test('kolom tautan profil: LinkedIn, X, dan Website dengan URL nyata lolos', () => {
  assert.equal(reasonOf(LINKEDIN, 'https://www.linkedin.com/in/hans-gunawan01/'), 'ok')
  assert.equal(reasonOf(X, 'https://x.com/HGunawan07'), 'ok')
  assert.equal(reasonOf(WEBSITE, 'https://hans-porto-web.vercel.app/'), 'ok')
  assert.equal(reasonOf(WEBSITE, 'hans-porto-web.vercel.app'), 'ok', 'domain tanpa skema tetap dipakai seperti sebelumnya')
  assert.equal(reasonOf(FACEBOOK, 'https://www.facebook.com/hans.gunawan'), 'ok')
})

test('X dan Twitter menerima nama pengguna tanpa tautan; kolom lain tidak', () => {
  assert.equal(reasonOf(X, 'HGunawan07'), 'ok')
  assert.equal(reasonOf(X, '@HGunawan07'), 'ok')
  assert.equal(reasonOf(profileField('Twitter'), '@HGunawan07'), 'ok')
  assert.equal(reasonOf(LINKEDIN, 'HGunawan07'), 'not_a_url')
  assert.equal(reasonOf(FACEBOOK, 'HGunawan07'), 'not_a_url')
  assert.equal(reasonOf(WEBSITE, '@HGunawan07'), 'not_a_url')
})

test('kolom tautan menolak kalimat dan teks bukan URL; opsional dibiarkan kosong, wajib jatuh ke langkah berikutnya', () => {
  const optional = savedAnswerFits(FACEBOOK, 'I do not use Facebook')
  assert.ok('reason' in optional)
  assert.equal(optional.reason, 'not_a_url')
  assert.equal(optional.leaveEmpty, true)
  const required = savedAnswerFits({ ...WEBSITE, required: true }, 'my portfolio is on request')
  assert.ok('reason' in required)
  assert.equal(required.leaveEmpty, false)
  assert.equal(reasonOf({ kind: 'text', label: 'Profile', inputType: 'url', required: true }, 'hans'), 'not_a_url')
})

test('isProfileLinkControl: pertanyaan, area teks, dan label panjang bukan kolom tautan', () => {
  assert.equal(isProfileLinkControl(FACEBOOK), true)
  assert.equal(isProfileLinkControl(X), true)
  assert.equal(isProfileLinkControl(profileField('Do you have a LinkedIn profile?')), false)
  assert.equal(isProfileLinkControl({ kind: 'textarea', label: 'LinkedIn' }), false)
  assert.equal(isProfileLinkControl(profileField('Describe your most relevant open source contributions on GitHub in detail please')), false)
  assert.equal(reasonOf(profileField('Do you have a LinkedIn profile?'), 'Yes'), 'ok')
})

test('looksLikeWebUrl: http(s), www, domain; bukan "N/A", kalimat, atau nama pengguna', () => {
  for (const v of ['https://x.com/HGunawan07', 'http://example.com', 'www.example.com/a', 'github.com/budi', 'hans-porto-web.vercel.app']) assert.equal(looksLikeWebUrl(v), true, v)
  for (const v of ['N/A', 'HGunawan07', 'my site', 'https://', 'ftp://example.com/file', 'https://localhost']) assert.equal(looksLikeWebUrl(v), false, v)
})

// ---------- aturan 3: kota dan lokasi ----------

test('UAT-031: headline di kolom City wajib ditolak, kolomnya jatuh ke profil', () => {
  const fit = savedAnswerFits(CITY, HEADLINE)
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'not_a_place')
  assert.equal(fit.leaveEmpty, false)
})

test('nama kota yang wajar lolos di kolom City dan Lokasi', () => {
  for (const v of ['Yogyakarta', 'Jakarta Selatan', 'Yogyakarta, Indonesia', 'St. Louis', 'Sleman, Daerah Istimewa Yogyakarta, Indonesia']) {
    assert.equal(reasonOf(CITY, v), 'ok', v)
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Current location', required: true }, 'Yogyakarta, Indonesia'), 'ok')
  assert.equal(reasonOf({ kind: 'text', label: 'Kota domisili', required: true }, 'Yogyakarta'), 'ok')
})

test('kolom lokasi menolak kalimat, lebih dari 6 kata, dan lebih dari 60 huruf', () => {
  for (const label of ['City', 'Kota', 'Location', 'Lokasi', 'Domisili', 'Town', 'Current location']) {
    assert.equal(reasonOf({ kind: 'text', label, required: true }, 'I currently live somewhere near the city centre of Yogyakarta'), 'not_a_place', label)
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Location', required: true }, 'Yogyakarta. Open to relocate.'), 'not_a_place')
  assert.equal(reasonOf({ kind: 'text', label: 'Location', required: true }, 'Kabupaten Sleman Daerah Istimewa Yogyakarta Indonesia Asia'), 'not_a_place')
  assert.equal(reasonOf({ kind: 'text', label: 'Location', required: true }, 'Supercalifragilisticexpialidocious-Yogyakarta-Specialregionofindonesia1'), 'not_a_place')
})

test('pertanyaan berkata "location" dan area teks bukan kolom lokasi', () => {
  assert.equal(reasonOf({ kind: 'text', label: 'Are you open to working from our Jakarta location?', required: true }, 'Yes, I can start working from the Jakarta office next month.'), 'ok')
  assert.equal(reasonOf({ kind: 'textarea', label: 'Location', required: false }, 'I live in Yogyakarta. I can relocate to Jakarta if needed.'), 'ok')
})

// ---------- aturan 4: kolom pendek ----------

test('kolom pendek (nama, telepon, email, kode pos) menolak nilai lebih dari satu kalimat atau lebih dari 100 huruf', () => {
  const two = 'Hans builds apps. He also teaches databases.'
  for (const label of ['First name', 'Last name', 'Full name', 'Name', 'Nama lengkap', 'Phone', 'Email', 'Zip code', 'Postal code', 'Kode pos']) {
    assert.equal(reasonOf({ kind: 'text', label, required: true }, two), 'too_long_for_short_field', label)
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Phone', required: true, inputType: 'tel' }, 'x'.repeat(101)), 'too_long_for_short_field')
  assert.equal(reasonOf({ kind: 'text', label: 'First name', required: true }, 'Hans'), 'ok')
  assert.equal(reasonOf({ kind: 'text', label: 'Full name', required: true }, 'Hans Gunawan'), 'ok')
  assert.equal(reasonOf({ kind: 'text', label: 'Phone', required: true, inputType: 'tel' }, '+6281234567890'), 'ok')
  assert.equal(reasonOf({ kind: 'text', label: 'Email', required: true, inputType: 'email' }, 'hans@example.com'), 'ok')
})

test('kontrol dengan maxLength <= 100 menolak nilai multi-kalimat; area teks panjang tidak terpengaruh', () => {
  const two = 'I build backend services. I also write mobile apps.'
  assert.equal(reasonOf({ kind: 'text', label: 'Current employer or project', required: true, maxLength: 80 }, two), 'too_long_for_short_field')
  assert.equal(reasonOf({ kind: 'textarea', label: 'Anything else', required: false, maxLength: 100 }, two), 'too_long_for_short_field')
  assert.equal(reasonOf({ kind: 'textarea', label: 'Anything else', required: false, maxLength: 500 }, two), 'ok')
  assert.equal(reasonOf({ kind: 'text', label: 'Current employer or project', required: true, maxLength: 80 }, 'Applify'), 'ok')
})

test('sentenceCount: singkatan pendek dan alamat bukan akhir kalimat', () => {
  assert.equal(sentenceCount('Hans Gunawan'), 1)
  assert.equal(sentenceCount('St. Louis'), 1)
  assert.equal(sentenceCount('Dr. Budi Santoso'), 1)
  assert.equal(sentenceCount('Jl. Kaliurang No. 5'), 1)
  assert.equal(sentenceCount('john.doe@example.com'), 1)
  assert.equal(sentenceCount('I build apps. I teach databases.'), 2)
  assert.equal(sentenceCount('Really? Yes! Done.'), 3)
  assert.equal(sentenceCount('first line\nsecond line'), 2)
  assert.equal(sentenceCount(''), 0)
})

// ---------- aturan 5: motivasi khusus lowongan ----------

test('UAT-030: kolom minat Grab tidak pernah dari jawaban tersimpan', () => {
  const fit = savedAnswerFits(INTEREST, OLD_GRAB_MOTIVATION)
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'job_specific')
  assert.equal(fit.leaveEmpty, false)
})

test('teks motivasi dikenali dari label (Inggris dan Indonesia), placeholder, dan judul bagian', () => {
  for (const label of [
    'Why are you interested in this role?',
    'Why do you want to work at Acme?',
    'Why do you want to join us?',
    'What is your motivation for applying?',
    'Message to the Hiring Team',
    'Cover letter',
    'Tell us why you are a great fit',
    'Let the company know about your interest working there',
    'Mengapa Anda tertarik melamar posisi ini?',
    'Alasan melamar',
    'Motivasi bergabung',
    'What excites you about this opportunity?',
  ]) {
    assert.equal(reasonOf({ kind: 'textarea', label, required: true }, OLD_GRAB_MOTIVATION), 'job_specific', label)
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Why us?', placeholder: 'Tell us why you want to join', required: false }, 'Because it is great'), 'job_specific')
  assert.equal(reasonOf({ kind: 'textarea', label: 'Your message', sectionHeading: 'Message to the Hiring Team', required: false }, OLD_GRAB_MOTIVATION), 'job_specific')
})

test('pertanyaan terbuka biasa tetap boleh memakai jawaban tersimpan', () => {
  for (const label of [
    'What are you interested in?',
    'Please describe your relevant experience in one concise sentence!',
    'Describe a project you are proud of',
    'Why did you leave your last workplace?',
    'Headline',
    'Summary',
  ]) {
    assert.equal(reasonOf({ kind: 'textarea', label, required: true }, HEADLINE), 'ok', label)
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Years of experience', required: true }, '3'), 'ok')
  assert.equal(reasonOf({ kind: 'select', label: 'Why are you interested in this role?', options: ['Growth', 'Impact'], required: true }, 'Growth'), 'ok')
})

// ---------- searchableCityName ----------

test('searchableCityName: membuang embel-embel wilayah supaya kotak cari kota menemukan kota', () => {
  assert.equal(searchableCityName('Yogyakarta dan Sekitarnya'), 'Yogyakarta')
  assert.equal(searchableCityName('Jakarta & Sekitarnya'), 'Jakarta')
  assert.equal(searchableCityName('Yogyakarta and surrounding areas'), 'Yogyakarta')
  assert.equal(searchableCityName('Greater Jakarta Area'), 'Jakarta')
  assert.equal(searchableCityName('Bandung Metropolitan Area'), 'Bandung')
  assert.equal(searchableCityName('Yogyakarta'), 'Yogyakarta')
  assert.equal(searchableCityName('Daerah Istimewa Yogyakarta'), 'Daerah Istimewa Yogyakarta')
  assert.equal(searchableCityName('  '), null)
  assert.equal(searchableCityName(undefined), null)
})
