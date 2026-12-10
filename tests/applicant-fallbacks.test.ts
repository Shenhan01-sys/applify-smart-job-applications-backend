// FILE TES: tests/applicant-fallbacks.test.ts. Menguji pembacaan negara dan kota dari teks lokasi Profil: services/applicant-fallbacks.ts (countryFromLocation, cityFromLocation) dan pemakaiannya di
// services/approval-answers.service.ts (mergeProfileIntoSettings, buildApprovalAnswers, confidenceLevel). Jenis: tes unit/integrasi tanpa jaringan; data sintetis; AI diganti jawaban tetap.
// Cara menjalankan: `npx tsx --test tests/applicant-fallbacks.test.ts`. Tujuan: kolom Negara pada formulir lamaran terisi dari lokasi Profil bila bisa dibaca dengan yakin; bila tidak, dikosongkan (tidak ditebak) dan wajib dicek.
// Catatan: file sumber applicant-fallbacks.ts adalah salinan paritas yang wajib sama di semua repo. Padanan Laravel: accessor model yang menurunkan kolom country dari alamat.
import { test, afterEach } from 'node:test'  // test dan afterEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // pipeline AI (generateAnswer diganti tiruan)
import { cityFromLocation, countryFromLocation } from '../services/applicant-fallbacks.ts'  // pembaca negara dan kota dari lokasi
import { buildApprovalAnswers, confidenceLevel, mergeProfileIntoSettings } from '../services/approval-answers.service.ts'  // pembentuk jawaban kartu persetujuan dan penggabung profil ke pengaturan

// Semua data di berkas ini sintetis. AI selalu diganti: tidak ada permintaan jaringan.
;(aiPipelineService as any).generateAnswer = async () => 'Jawaban AI uji.'  // AI diganti jawaban tetap: tidak ada permintaan jaringan
afterEach(() => {  // sesudah tiap tes pulihkan tiruan
  ;(aiPipelineService as any).generateAnswer = async () => 'Jawaban AI uji.'  // jawaban tiruan
})

const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.' }  // lowongan uji
const profile = { email: 'budi@contoh.test', skills: ['TypeScript'] }  // profil uji
const row = (rows: Awaited<ReturnType<typeof buildApprovalAnswers>>, part: string) => {  // pembantu: ambil baris jawaban yang pertanyaannya memuat teks tertentu
  const r = rows.find((x) => x.question.includes(part))  // cari baris
  assert.ok(r, `pertanyaan "${part}" tidak ditemukan`)  // pastikan ada
  return r!
}

// ───────────────────────────────────────────────────────────── temuan 14: negara dan telepon dari Profil

// Kasus: countryFromLocation: nama negara di bagian terakhir; tanpa nama negara, provinsi atau kota Indonesia yang dikenal; sisanya tidak ditebak.
test('countryFromLocation: nama negara di bagian terakhir; tanpa nama negara, provinsi atau kota Indonesia yang dikenal; sisanya tidak ditebak', () => {
  assert.equal(countryFromLocation('Yogyakarta, Indonesia'), 'Indonesia')  // nama negara di bagian terakhir
  assert.equal(countryFromLocation('Greater Jakarta Area, Jakarta Raya, Indonesia'), 'Indonesia')  // lokasi panjang
  assert.equal(countryFromLocation('  indonesia '), 'Indonesia')  // huruf kecil dan spasi
  assert.equal(countryFromLocation('Indonesia'), 'Indonesia')  // hanya negara
  assert.equal(countryFromLocation('Austin, Texas, United States'), 'United States')  // negara lain
  // nama lain dan bahasa Indonesia dipetakan ke nama kanonik bahasa Inggris
  assert.equal(countryFromLocation('Kuala Lumpur, Malaysia'), 'Malaysia')  // nama lain dipetakan ke nama kanonik Inggris
  assert.equal(countryFromLocation('Surabaya, Amerika Serikat'), 'United States')  // Amerika Serikat
  assert.equal(countryFromLocation('Tokyo, Jepang'), 'Japan')  // Jepang
  assert.equal(countryFromLocation('Berlin, Deutschland'), 'Germany')  // Deutschland
  assert.equal(countryFromLocation('Istanbul, Türkiye'), 'Turkey')  // Türkiye
  // nama negara yang tertulis jelas menang atas nama provinsi atau kota Indonesia
  assert.equal(countryFromLocation('Jakarta, Singapore'), 'Singapore')  // nama negara jelas menang atas kota Indonesia
  assert.equal(countryFromLocation('Surabaya, Malaysia'), 'Malaysia')  // Surabaya, Malaysia
  // tanpa nama negara: provinsi atau kota Indonesia yang dikenal menjadi "Indonesia"
  assert.equal(countryFromLocation('Daerah Istimewa Yogyakarta'), 'Indonesia')  // provinsi Indonesia tanpa nama negara
  assert.equal(countryFromLocation('Yogyakarta'), 'Indonesia')  // kota Indonesia
  assert.equal(countryFromLocation('Sleman, Yogyakarta'), 'Indonesia')  // kabupaten dan kota
  assert.equal(countryFromLocation('Bandung, Jawa Barat'), 'Indonesia')  // provinsi
  assert.equal(countryFromLocation('Jakarta, DKI Jakarta'), 'Indonesia')  // DKI
  assert.equal(countryFromLocation('Remote, Jakarta'), 'Indonesia', 'salah satu bagian cukup')  // salah satu bagian cukup
  for (const place of [  // berbagai penulisan tempat Indonesia
    'DI Yogyakarta', 'D.I. Yogyakarta', 'DIY', 'Special Region of Yogyakarta', 'Jogja', 'DKI Jakarta', 'Jakarta',
    'Jawa Barat', 'West Java', 'Bali', 'Surabaya', 'Bandung', 'Medan', 'Semarang', 'Makassar', 'Malang', 'Solo', 'Surakarta',
    'Denpasar', 'Palembang', 'Batam', 'Bekasi', 'Tangerang', 'Depok', 'Bogor', 'Sleman', 'Bantul', 'Papua Barat Daya',
    'Kalimantan Utara', 'North Sumatra', 'East Nusa Tenggara', 'NTT', 'Kota Bandung', 'Kab. Sleman', 'Greater Jakarta Area',
    'Yogyakarta City', 'jawa timur', 'JAWA TENGAH',
  ]) {
    assert.equal(countryFromLocation(place), 'Indonesia', place)  // semua menghasilkan Indonesia
  }
  // susunan kata lain yang memuat nama tempat khas sebagai kata utuh (uji klik produksi 20 November 2026)
  assert.equal(countryFromLocation('Special Region Yogyakarta'), 'Indonesia')  // susunan kata lain
  assert.equal(countryFromLocation('Jakarta Selatan'), 'Indonesia')  // Jakarta Selatan
  assert.equal(countryFromLocation('Bandung Barat'), 'Indonesia')  // Bandung Barat
  assert.equal(countryFromLocation('Balikpapanese Street'), null, 'harus kata utuh, bukan potongan kata')  // harus kata utuh, bukan potongan
  assert.equal(countryFromLocation('Bali Nyonga'), null, 'nama di bawah enam huruf tidak dicari di dalam teks')  // nama pendek tidak dicari dalam teks
  // bukan Indonesia atau tidak dikenal: tidak ada tebakan
  assert.equal(countryFromLocation('Atlanta, Georgia'), null, '"Georgia" sengaja tidak dikenal: bisa negara bagian AS')  // Georgia sengaja tidak dikenal (bisa negara bagian AS)
  assert.equal(countryFromLocation('Austin, Texas'), null)  // Texas: tidak ditebak
  assert.equal(countryFromLocation('Kota Kinabalu'), null, 'awalan "Kota" dibuang, sisanya bukan tempat Indonesia')  // Kota Kinabalu bukan tempat Indonesia
  assert.equal(countryFromLocation('Timur'), null)  // nama arah saja
  assert.equal(countryFromLocation('Sumatera'), null, 'nama pulau tidak ada di daftar')  // pulau tidak ada di daftar
  assert.equal(countryFromLocation('Indonesia, Remote'), null, 'negara bukan di bagian terakhir')  // negara bukan di bagian terakhir
  assert.equal(countryFromLocation(''), null)  // kosong
  assert.equal(countryFromLocation(null), null)  // null
  assert.equal(countryFromLocation(undefined), null)  // undefined
  assert.equal(countryFromLocation(42), null)  // bukan string
  assert.equal(countryFromLocation(' , , '), null)  // hanya pemisah
})

// Kasus: cityFromLocation: bagian sebelum koma pertama; lokasi yang hanya nama negara tidak menjadi kota.
test('cityFromLocation: bagian sebelum koma pertama; lokasi yang hanya nama negara tidak menjadi kota', () => {
  assert.equal(cityFromLocation('Yogyakarta, Indonesia'), 'Yogyakarta')  // kota sebelum koma
  assert.equal(cityFromLocation('Yogyakarta'), 'Yogyakarta')  // satu bagian
  assert.equal(cityFromLocation('Sleman, Yogyakarta'), 'Sleman')  // kota kecil dulu
  assert.equal(cityFromLocation('Daerah Istimewa Yogyakarta'), 'Daerah Istimewa Yogyakarta', 'lokasi satu bagian dipakai apa adanya')  // lokasi satu bagian dipakai apa adanya
  assert.equal(cityFromLocation('Indonesia'), null)  // hanya negara: bukan kota
  assert.equal(cityFromLocation(''), null)  // kosong
  assert.equal(cityFromLocation(null), null)  // null
})

// Kasus: mergeProfileIntoSettings: negara dari lokasi Profil hanya bila terbaca; Pengaturan yang sudah terisi menang.
test('mergeProfileIntoSettings: negara dari lokasi Profil hanya bila terbaca; Pengaturan yang terisi menang', () => {
  const ok = mergeProfileIntoSettings({}, { location: 'Yogyakarta, Indonesia' })  // lokasi lengkap
  assert.equal(ok.settings.country, 'Indonesia')  // negara terisi
  assert.ok(ok.fromProfile.has('country'))  // ditandai berasal dari Profil
  assert.equal(ok.settings.current_city, 'Yogyakarta')  // kota terisi

  const noCountry = mergeProfileIntoSettings({}, { location: 'Atlanta, Georgia' })  // negara tidak terbaca
  assert.equal(noCountry.settings.country, undefined)  // negara dibiarkan kosong
  assert.ok(!noCountry.fromProfile.has('country'))  // tidak ditandai dari Profil
  assert.equal(noCountry.settings.current_city, 'Atlanta')  // kota tetap terisi

  // Provinsi atau kota Indonesia tanpa kata "Indonesia": negara tetap terisi (data produksi, 20 November 2026).
  const province = mergeProfileIntoSettings({}, { location: 'Daerah Istimewa Yogyakarta' })  // provinsi tanpa kata Indonesia
  assert.equal(province.settings.country, 'Indonesia')  // negara tetap terisi
  assert.ok(province.fromProfile.has('country'))  // ditandai dari Profil
  assert.equal(province.settings.current_city, 'Daerah Istimewa Yogyakarta')  // kota apa adanya
  const cityProvince = mergeProfileIntoSettings({}, { location: 'Sleman, Yogyakarta' })  // kota dan provinsi
  assert.equal(cityProvince.settings.country, 'Indonesia')  // negara Indonesia
  assert.equal(cityProvince.settings.current_city, 'Sleman')  // kota Sleman

  const onlyCountry = mergeProfileIntoSettings({}, { location: 'Indonesia' })  // hanya negara
  assert.equal(onlyCountry.settings.country, 'Indonesia')  // negara terisi
  assert.equal(onlyCountry.settings.current_city, undefined, 'nama negara bukan kota')  // nama negara bukan kota

  const own = mergeProfileIntoSettings({ country: 'Singapore' }, { location: 'Yogyakarta, Indonesia' })  // pengaturan sudah punya negara
  assert.equal(own.settings.country, 'Singapore')  // pengaturan menang
  assert.ok(!own.fromProfile.has('country'))  // tidak ditandai dari Profil

  const blank = mergeProfileIntoSettings({ country: '  ', phone_number: '' }, { location: 'Bandung, Indonesia', phone: '+6281200000001' })  // pengaturan berisi string spasi
  assert.equal(blank.settings.country, 'Indonesia', 'string kosong di Pengaturan dianggap belum diisi')  // dianggap belum diisi
  assert.equal(blank.settings.phone_number, '+6281200000001')  // telepon dari Profil
})

// Kasus: jawaban kolom Negara: dari Profil bersumber profile, keyakinan sedang, wajib dicek; dari Pengaturan keyakinan tinggi.
test('jawaban "Negara": dari Profil bersumber profile, keyakinan sedang, wajib dicek; dari Pengaturan tinggi', async () => {
  const fromProfile = await buildApprovalAnswers({ settings: {}, profileRow: { location: 'Yogyakarta, Indonesia' }, profile, job })  // pengaturan kosong, lokasi Profil
  const c = row(fromProfile, 'Negara')  // baris Negara
  assert.equal(c.answer, 'Indonesia')  // jawaban Indonesia
  assert.equal(c.source, 'profile')  // sumber profile
  assert.equal(c.confidence, 0.7)  // keyakinan 0,7
  assert.equal(confidenceLevel(c.confidence), 'medium')  // tingkat sedang
  assert.equal(c.needs_review, true)  // wajib dicek

  const own = await buildApprovalAnswers({ settings: { country: 'Indonesia' }, profileRow: { location: 'Yogyakarta, Indonesia' }, profile, job })  // pengaturan sudah punya negara
  const o = row(own, 'Negara')  // baris Negara
  assert.deepEqual([o.answer, o.source, o.needs_review], ['Indonesia', 'rule', false])  // sumber rule, tanpa wajib cek
  assert.ok(o.confidence > 0.8)  // keyakinan tinggi

  // lokasi provinsi Indonesia tanpa kata "Indonesia": negara terisi, tetap "sedang" dan wajib dicek, bukan yakin
  const province = await buildApprovalAnswers({ settings: {}, profileRow: { location: 'Daerah Istimewa Yogyakarta' }, profile, job })  // lokasi provinsi tanpa kata Indonesia
  const p = row(province, 'Negara')  // baris Negara
  assert.deepEqual([p.answer, p.source, p.confidence, p.needs_review], ['Indonesia', 'profile', 0.7, true])  // terisi, sedang, wajib dicek
  assert.equal(confidenceLevel(p.confidence), 'medium')  // tingkat sedang

  // lokasi kota yang tidak dikenal: negara tidak ditebak, kosong dan wajib dicek
  const guess = await buildApprovalAnswers({ settings: {}, profileRow: { location: 'Atlanta, Georgia' }, profile, job })  // lokasi tidak dikenal
  const g = row(guess, 'Negara')  // baris Negara
  assert.deepEqual([g.answer, g.confidence, g.needs_review, g.source], ['', 0, true, 'default'])  // kosong, keyakinan 0, wajib dicek, sumber default
})

// Kasus: jawaban nomor telepon: kolom Pengaturan yang kosong atau spasi diisi dari Profil, bersumber profile.
test('jawaban nomor telepon: kolom telepon Pengaturan yang kosong atau spasi diisi dari Profil, bersumber profile', async () => {
  for (const blank of [undefined, null, '', '   ']) {  // empat bentuk kosong
    const rows = await buildApprovalAnswers({ settings: { phone_number: blank }, profileRow: { phone: '+6281200000001' }, profile, job })  // bangun jawaban
    const p = row(rows, 'Nomor telepon')  // baris telepon
    assert.equal(p.answer, '+6281200000001', JSON.stringify(blank))  // diisi dari Profil
    assert.equal(p.source, 'profile')  // sumber profile
  }
  const none = await buildApprovalAnswers({ settings: {}, profileRow: { phone: '' }, profile, job })  // Profil juga kosong
  assert.deepEqual([row(none, 'Nomor telepon').answer, row(none, 'Nomor telepon').needs_review], ['', true])  // jawaban kosong dan wajib dicek
})
