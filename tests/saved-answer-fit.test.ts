// Tes unit untuk services/saved-answer-fit.ts: apakah jawaban tersimpan pantas diketik ke satu kolom formulir lamaran.
// Jenis: unit murni, tanpa jaringan dan tanpa database; kontrol formulir digambarkan sebagai objek biasa. Jalankan: npx tsx --test tests/saved-answer-fit.test.ts
// Konsep: fungsi savedAnswerFits mengembalikan {ok:true} atau {ok:false, reason, leaveEmpty}; leaveEmpty=true berarti kolom dibiarkan kosong, false berarti pindah ke langkah berikutnya (fakta, AI, atau tanya Hans).
// Padanan Laravel: unit test untuk class validator/rule; reasonOf() di bawah mirip memanggil Rule::passes() lalu membaca pesannya.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { isNullLikeAnswer, isProfileLinkControl, looksLikeWebUrl, savedAnswerFits, sentenceCount, type FitControl } from '../services/saved-answer-fit.js'  // lima fungsi penjaga kecocokan jawaban dan tipe kontrol formulir
import { searchableCityName } from '../services/applicant-fallbacks.js'  // pembersih nama kota untuk kotak cari

// UAT-029, UAT-030, UAT-031 (3 Des 2026). Label dan nilai asli dari lamaran SmartRecruiters ke Grab, "Intern [GIP] - Tech Engineering":
// jawaban tersimpan dipakai asal labelnya cocok, tanpa melihat apakah nilainya muat di kontrol.

// Fixture: headline profil yang panjang, dipakai sebagai contoh jawaban yang SALAH untuk kolom kota.
const HEADLINE =
  'Built multi-agent AI applications and full-stack Next.js/TypeScript systems including Applify and an LLM-powered ERP platform, alongside UKDW Teaching Assistant roles in Databases and Software Engineering...'
// Fixture: jawaban motivasi lama untuk satu perusahaan, tidak boleh dipakai ulang di lowongan lain.
const OLD_GRAB_MOTIVATION =
  'I am excited to contribute my backend, mobile, and AI systems engineering experience to Grab Consumer Experience and build reliable products at Southeast Asia scale.'

// Pembantu: membuat kontrol kolom profil (teks) dengan label tertentu; extra menimpa bawaan.
const profileField = (label: string, extra: Partial<FitControl> = {}): FitControl => ({
  kind: 'text',  // jenis kontrol: input teks
  label,
  inputType: 'text',  // tipe input HTML text
  required: false,  // tidak wajib
  sectionHeading: 'Your Profiles',  // judul bagian formulir
  options: [],
  ...extra,  // sisipkan properti tambahan dari pemanggil
})
const FACEBOOK = profileField('Facebook')  // kolom Facebook opsional
const LINKEDIN = profileField('LinkedIn')  // kolom LinkedIn opsional
const X = profileField('X (fka Twitter)')  // kolom X (dulu Twitter)
const WEBSITE = profileField('Website')  // kolom Website
const CITY: FitControl = { kind: 'select', label: 'City', required: true, searchable: true, role: 'combobox', inputType: 'text', options: [] }  // kolom City: dropdown yang bisa dicari dan wajib
const INTEREST: FitControl = {  // kolom textarea pesan untuk tim perekrut
  kind: 'textarea',
  label: 'Let the company know about your interest working there',
  required: false,
  sectionHeading: 'Message to the Hiring Team',
  options: [],
}

// Pembantu: ringkas hasil savedAnswerFits menjadi alasan penolakan atau "ok".
function reasonOf(control: FitControl, answer: string): string {
  const fit = savedAnswerFits(control, answer)  // panggil penjaga
  return 'reason' in fit ? fit.reason : 'ok'  // ambil alasan bila ditolak
}

// ---------- aturan 1: nilai kosong ----------

// Perilaku: "N/A" di kolom Facebook opsional ditolak dan kolom dibiarkan kosong.
test('UAT-029: "N/A" di kolom Facebook opsional ditolak dan kolomnya dibiarkan kosong', () => {
  const fit = savedAnswerFits(FACEBOOK, 'N/A')  // jawaban tersimpan "N/A"
  assert.equal(fit.ok, false)  // tidak cocok
  assert.ok('reason' in fit)  // ada alasan penolakan
  assert.equal(fit.reason, 'null_like')  // alasannya mirip-kosong
  assert.equal(fit.leaveEmpty, true)  // kolom dibiarkan kosong
})

// Perilaku: nilai kosong pada kolom wajib ditolak tapi tidak dibiarkan kosong; jatuh ke fakta, AI, atau pertanyaan.
test('nilai kosong pada kolom wajib ditolak tanpa dibiarkan kosong (jatuh ke fakta, AI, atau pertanyaan)', () => {
  const fit = savedAnswerFits({ ...FACEBOOK, required: true }, 'N/A')  // kolom dijadikan wajib
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'null_like')  // alasan tetap mirip-kosong
  assert.equal(fit.leaveEmpty, false)  // tidak dibiarkan kosong
})

// Perilaku: isNullLikeAnswer mengenali varian "N/A", strip, none, null, "tidak ada", dan kosong; jawaban nyata bukan.
test('isNullLikeAnswer: varian "N/A", strip, none, null, "tidak ada", kosong; jawaban nyata bukan', () => {
  for (const v of ['N/A', 'n/a', 'NA', 'na', 'N/A.', 'n.a', 'N / A', '-', '--', '—', '...', 'none', 'None', 'null', 'tidak ada', 'Tidak ada.', 'kosong', '', '   ', '"N/A"']) {
    assert.equal(isNullLikeAnswer(v), true, JSON.stringify(v))  // semua varian dianggap kosong
  }
  for (const v of ['No', 'Yes', '0', 'Nana', 'Nanda', 'Nancy', 'https://x.com/HGunawan07', 'Yogyakarta', 'None of the above apply to me', 'Naomi']) {
    assert.equal(isNullLikeAnswer(v), false, JSON.stringify(v))  // jawaban nyata (No, Yes, nama, URL) bukan kosong
  }
})

// Perilaku: nilai kosong tidak diketik ke teks, textarea, atau kotak cari; dropdown yang punya pilihan "N/A" resmi boleh.
test('nilai kosong tidak diketik ke teks, textarea, atau kotak cari bebas; dropdown dengan pilihan "N/A" tetap boleh', () => {
  for (const kind of ['text', 'textarea']) assert.equal(reasonOf({ kind, label: 'Middle name', required: false }, '-'), 'null_like')  // teks dan textarea menolak
  assert.equal(reasonOf({ ...CITY, label: 'Neighbourhood' }, 'none'), 'null_like')  // kotak cari menolak
  assert.equal(reasonOf({ kind: 'select', label: 'Veteran status', options: ['Yes', 'No', 'N/A'], required: true }, 'N/A'), 'ok')  // dropdown dengan opsi N/A menerima
  assert.equal(reasonOf({ kind: 'radio', label: 'Disability', options: ['Yes', 'No', 'None'], required: true }, 'None'), 'ok')  // radio dengan opsi None menerima
})

// ---------- aturan 2: tautan profil ----------

// Perilaku: kolom tautan LinkedIn, X, dan Website dengan URL nyata lolos.
test('kolom tautan profil: LinkedIn, X, dan Website dengan URL nyata lolos', () => {
  assert.equal(reasonOf(LINKEDIN, 'https://www.linkedin.com/in/hans-gunawan01/'), 'ok')  // LinkedIn lolos
  assert.equal(reasonOf(X, 'https://x.com/HGunawan07'), 'ok')  // X lolos
  assert.equal(reasonOf(WEBSITE, 'https://hans-porto-web.vercel.app/'), 'ok')  // Website lolos
  assert.equal(reasonOf(WEBSITE, 'hans-porto-web.vercel.app'), 'ok', 'domain tanpa skema tetap dipakai seperti sebelumnya')  // domain tanpa skema tetap dipakai
  assert.equal(reasonOf(FACEBOOK, 'https://www.facebook.com/hans.gunawan'), 'ok')  // Facebook lolos
})

// Perilaku: X dan Twitter menerima nama pengguna tanpa tautan; kolom lain tidak.
test('X dan Twitter menerima nama pengguna tanpa tautan; kolom lain tidak', () => {
  assert.equal(reasonOf(X, 'HGunawan07'), 'ok')  // nama pengguna di X
  assert.equal(reasonOf(X, '@HGunawan07'), 'ok')  // dengan tanda @
  assert.equal(reasonOf(profileField('Twitter'), '@HGunawan07'), 'ok')  // Twitter sama
  assert.equal(reasonOf(LINKEDIN, 'HGunawan07'), 'not_a_url')  // LinkedIn menolak nama pengguna
  assert.equal(reasonOf(FACEBOOK, 'HGunawan07'), 'not_a_url')  // Facebook menolak nama pengguna
  assert.equal(reasonOf(WEBSITE, '@HGunawan07'), 'not_a_url')  // Website menolak @nama
})

// Perilaku: kolom tautan menolak kalimat; opsional dibiarkan kosong, wajib jatuh ke langkah berikutnya.
test('kolom tautan menolak kalimat dan teks bukan URL; opsional dibiarkan kosong, wajib jatuh ke langkah berikutnya', () => {
  const optional = savedAnswerFits(FACEBOOK, 'I do not use Facebook')  // kalimat di kolom opsional
  assert.ok('reason' in optional)
  assert.equal(optional.reason, 'not_a_url')  // bukan URL
  assert.equal(optional.leaveEmpty, true)  // dibiarkan kosong
  const required = savedAnswerFits({ ...WEBSITE, required: true }, 'my portfolio is on request')  // kalimat di kolom wajib
  assert.ok('reason' in required)
  assert.equal(required.leaveEmpty, false)  // tidak dibiarkan kosong
  assert.equal(reasonOf({ kind: 'text', label: 'Profile', inputType: 'url', required: true }, 'hans'), 'not_a_url')  // input bertipe url menolak "hans"
})

// Perilaku: isProfileLinkControl: pertanyaan, area teks, dan label panjang bukan kolom tautan.
test('isProfileLinkControl: pertanyaan, area teks, dan label panjang bukan kolom tautan', () => {
  assert.equal(isProfileLinkControl(FACEBOOK), true)  // Facebook adalah kolom tautan
  assert.equal(isProfileLinkControl(X), true)
  assert.equal(isProfileLinkControl(profileField('Do you have a LinkedIn profile?')), false)  // pertanyaan berformat kalimat bukan kolom tautan
  assert.equal(isProfileLinkControl({ kind: 'textarea', label: 'LinkedIn' }), false)  // textarea bukan kolom tautan
  assert.equal(isProfileLinkControl(profileField('Describe your most relevant open source contributions on GitHub in detail please')), false)
  assert.equal(reasonOf(profileField('Do you have a LinkedIn profile?'), 'Yes'), 'ok')  // jawaban "Yes" untuk pertanyaan itu lolos
})

// Perilaku: looksLikeWebUrl menerima http(s), www, dan domain; menolak "N/A", kalimat, dan nama pengguna.
test('looksLikeWebUrl: http(s), www, domain; bukan "N/A", kalimat, atau nama pengguna', () => {
  for (const v of ['https://x.com/HGunawan07', 'http://example.com', 'www.example.com/a', 'github.com/budi', 'hans-porto-web.vercel.app']) assert.equal(looksLikeWebUrl(v), true, v)  // bentuk yang dianggap URL
  for (const v of ['N/A', 'HGunawan07', 'my site', 'https://', 'ftp://example.com/file', 'https://localhost']) assert.equal(looksLikeWebUrl(v), false, v)  // bentuk yang bukan URL
})

// ---------- aturan 3: kota dan lokasi ----------

// Perilaku: headline di kolom City ditolak dan kolom jatuh ke profil.
test('UAT-031: headline di kolom City wajib ditolak, kolomnya jatuh ke profil', () => {
  const fit = savedAnswerFits(CITY, HEADLINE)  // headline panjang dimasukkan ke kolom kota
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'not_a_place')  // bukan nama tempat
  assert.equal(fit.leaveEmpty, false)  // tidak dibiarkan kosong
})

// Perilaku: nama kota yang wajar lolos di kolom City dan Lokasi.
test('nama kota yang wajar lolos di kolom City dan Lokasi', () => {
  for (const v of ['Yogyakarta', 'Jakarta Selatan', 'Yogyakarta, Indonesia', 'St. Louis', 'Sleman, Daerah Istimewa Yogyakarta, Indonesia']) {  // berbagai nama kota
    assert.equal(reasonOf(CITY, v), 'ok', v)  // semua lolos
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Current location', required: true }, 'Yogyakarta, Indonesia'), 'ok')  // label Current location
  assert.equal(reasonOf({ kind: 'text', label: 'Kota domisili', required: true }, 'Yogyakarta'), 'ok')  // label Kota domisili
})

// Perilaku: kolom lokasi menolak kalimat, lebih dari 6 kata, dan lebih dari 60 huruf.
test('kolom lokasi menolak kalimat, lebih dari 6 kata, dan lebih dari 60 huruf', () => {
  for (const label of ['City', 'Kota', 'Location', 'Lokasi', 'Domisili', 'Town', 'Current location']) {  // berbagai label kolom lokasi
    assert.equal(reasonOf({ kind: 'text', label, required: true }, 'I currently live somewhere near the city centre of Yogyakarta'), 'not_a_place', label)  // kalimat panjang ditolak
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Location', required: true }, 'Yogyakarta. Open to relocate.'), 'not_a_place')  // dua kalimat ditolak
  assert.equal(reasonOf({ kind: 'text', label: 'Location', required: true }, 'Kabupaten Sleman Daerah Istimewa Yogyakarta Indonesia Asia'), 'not_a_place')  // lebih dari 6 kata ditolak
  assert.equal(reasonOf({ kind: 'text', label: 'Location', required: true }, 'Supercalifragilisticexpialidocious-Yogyakarta-Specialregionofindonesia1'), 'not_a_place')  // lebih dari 60 huruf ditolak
})

// Perilaku: label berupa pertanyaan ("location") dan textarea bukan kolom lokasi.
test('pertanyaan berkata "location" dan area teks bukan kolom lokasi', () => {
  assert.equal(reasonOf({ kind: 'text', label: 'Are you open to working from our Jakarta location?', required: true }, 'Yes, I can start working from the Jakarta office next month.'), 'ok')  // pertanyaan berkata location dilewatkan
  assert.equal(reasonOf({ kind: 'textarea', label: 'Location', required: false }, 'I live in Yogyakarta. I can relocate to Jakarta if needed.'), 'ok')  // textarea dilewatkan
})

// ---------- aturan 4: kolom pendek ----------

// Perilaku: kolom pendek (nama, telepon, email, kode pos) menolak lebih dari satu kalimat atau lebih dari 100 huruf.
test('kolom pendek (nama, telepon, email, kode pos) menolak nilai lebih dari satu kalimat atau lebih dari 100 huruf', () => {
  const two = 'Hans builds apps. He also teaches databases.'  // dua kalimat
  for (const label of ['First name', 'Last name', 'Full name', 'Name', 'Nama lengkap', 'Phone', 'Email', 'Zip code', 'Postal code', 'Kode pos']) {  // label kolom pendek
    assert.equal(reasonOf({ kind: 'text', label, required: true }, two), 'too_long_for_short_field', label)  // ditolak karena terlalu panjang untuk kolom pendek
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Phone', required: true, inputType: 'tel' }, 'x'.repeat(101)), 'too_long_for_short_field')  // 101 huruf ditolak
  assert.equal(reasonOf({ kind: 'text', label: 'First name', required: true }, 'Hans'), 'ok')  // nama pendek lolos
  assert.equal(reasonOf({ kind: 'text', label: 'Full name', required: true }, 'Hans Gunawan'), 'ok')  // nama lengkap lolos
  assert.equal(reasonOf({ kind: 'text', label: 'Phone', required: true, inputType: 'tel' }, '+6281234567890'), 'ok')  // telepon lolos
  assert.equal(reasonOf({ kind: 'text', label: 'Email', required: true, inputType: 'email' }, 'hans@example.com'), 'ok')  // email lolos
})

// Perilaku: kontrol dengan maxLength sampai 100 menolak multi-kalimat; textarea panjang tidak terpengaruh.
test('kontrol dengan maxLength <= 100 menolak nilai multi-kalimat; area teks panjang tidak terpengaruh', () => {
  const two = 'I build backend services. I also write mobile apps.'  // dua kalimat
  assert.equal(reasonOf({ kind: 'text', label: 'Current employer or project', required: true, maxLength: 80 }, two), 'too_long_for_short_field')  // teks dengan maxLength 80 ditolak
  assert.equal(reasonOf({ kind: 'textarea', label: 'Anything else', required: false, maxLength: 100 }, two), 'too_long_for_short_field')  // textarea maxLength 100 ditolak
  assert.equal(reasonOf({ kind: 'textarea', label: 'Anything else', required: false, maxLength: 500 }, two), 'ok')  // textarea maxLength 500 lolos
  assert.equal(reasonOf({ kind: 'text', label: 'Current employer or project', required: true, maxLength: 80 }, 'Applify'), 'ok')
})

// Perilaku: sentenceCount tidak menghitung singkatan pendek dan alamat sebagai akhir kalimat.
test('sentenceCount: singkatan pendek dan alamat bukan akhir kalimat', () => {
  assert.equal(sentenceCount('Hans Gunawan'), 1)  // satu kalimat
  assert.equal(sentenceCount('St. Louis'), 1)  // singkatan St.
  assert.equal(sentenceCount('Dr. Budi Santoso'), 1)  // singkatan Dr.
  assert.equal(sentenceCount('Jl. Kaliurang No. 5'), 1)  // alamat Jl. dengan No.
  assert.equal(sentenceCount('john.doe@example.com'), 1)  // email dengan titik
  assert.equal(sentenceCount('I build apps. I teach databases.'), 2)  // dua kalimat
  assert.equal(sentenceCount('Really? Yes! Done.'), 3)  // tanda tanya, seru, titik: tiga
  assert.equal(sentenceCount('first line\nsecond line'), 2)  // dua baris dihitung dua
  assert.equal(sentenceCount(''), 0)  // kosong dihitung nol
})

// ---------- aturan 5: motivasi khusus lowongan ----------

// Perilaku: kolom minat perusahaan tidak pernah memakai jawaban tersimpan dari lowongan lain.
test('UAT-030: kolom minat Grab tidak pernah dari jawaban tersimpan', () => {
  const fit = savedAnswerFits(INTEREST, OLD_GRAB_MOTIVATION)  // jawaban motivasi lama dimasukkan
  assert.ok('reason' in fit)
  assert.equal(fit.reason, 'job_specific')  // ditolak karena spesifik lowongan
  assert.equal(fit.leaveEmpty, false)  // tidak dibiarkan kosong
})

// Perilaku: teks motivasi dikenali dari label (Inggris dan Indonesia), placeholder, dan judul bagian.
test('teks motivasi dikenali dari label (Inggris dan Indonesia), placeholder, dan judul bagian', () => {
  for (const label of [  // daftar label motivasi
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
    assert.equal(reasonOf({ kind: 'textarea', label, required: true }, OLD_GRAB_MOTIVATION), 'job_specific', label)  // semuanya job_specific
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Why us?', placeholder: 'Tell us why you want to join', required: false }, 'Because it is great'), 'job_specific')  // dikenali lewat placeholder
  assert.equal(reasonOf({ kind: 'textarea', label: 'Your message', sectionHeading: 'Message to the Hiring Team', required: false }, OLD_GRAB_MOTIVATION), 'job_specific')  // dikenali lewat judul bagian
})

// Perilaku: pertanyaan terbuka biasa tetap boleh memakai jawaban tersimpan.
test('pertanyaan terbuka biasa tetap boleh memakai jawaban tersimpan', () => {
  for (const label of [  // label pertanyaan umum
    'What are you interested in?',
    'Please describe your relevant experience in one concise sentence!',
    'Describe a project you are proud of',
    'Why did you leave your last workplace?',
    'Headline',
    'Summary',
  ]) {
    assert.equal(reasonOf({ kind: 'textarea', label, required: true }, HEADLINE), 'ok', label)  // lolos
  }
  assert.equal(reasonOf({ kind: 'text', label: 'Years of experience', required: true }, '3'), 'ok')  // pertanyaan angka lolos
  assert.equal(reasonOf({ kind: 'select', label: 'Why are you interested in this role?', options: ['Growth', 'Impact'], required: true }, 'Growth'), 'ok')  // dropdown tidak dianggap teks motivasi
})

// ---------- searchableCityName ----------

// Perilaku: searchableCityName membuang embel-embel wilayah supaya kotak cari kota menemukan kota.
test('searchableCityName: membuang embel-embel wilayah supaya kotak cari kota menemukan kota', () => {
  assert.equal(searchableCityName('Yogyakarta dan Sekitarnya'), 'Yogyakarta')  // "dan Sekitarnya" dibuang
  assert.equal(searchableCityName('Jakarta & Sekitarnya'), 'Jakarta')  // "& Sekitarnya" dibuang
  assert.equal(searchableCityName('Yogyakarta and surrounding areas'), 'Yogyakarta')  // bentuk Inggris dibuang
  assert.equal(searchableCityName('Greater Jakarta Area'), 'Jakarta')  // "Greater ... Area" dibuang
  assert.equal(searchableCityName('Bandung Metropolitan Area'), 'Bandung')  // "Metropolitan Area" dibuang
  assert.equal(searchableCityName('Yogyakarta'), 'Yogyakarta')  // nama bersih tidak berubah
  assert.equal(searchableCityName('Daerah Istimewa Yogyakarta'), 'Daerah Istimewa Yogyakarta')  // nama provinsi lengkap dipertahankan
  assert.equal(searchableCityName('  '), null)  // spasi saja menghasilkan null
  assert.equal(searchableCityName(undefined), null)  // undefined menghasilkan null
})
