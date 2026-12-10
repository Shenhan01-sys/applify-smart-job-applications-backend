// Tes unit untuk services/country-bound-questions: menentukan apakah pertanyaan sponsor visa relevan bagi pelamar, dari lokasi lowongan dan frasa di deskripsi (countriesFromJobLocation, findImmigrationMention, countryFromDescription, explainCountryBound).
// Data lowongan dari fixture nyata (baris tabel jobs); fixture tidak diubah. Fungsi murni tanpa mock. Padanan Laravel: unit test dengan data provider. Jalankan: npx tsx --test tests/country-bound-questions.test.ts
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import {  // Impor fungsi dari country-bound-questions
  COUNTRY_BOUND_QUESTIONS,  // Impor COUNTRY_BOUND_QUESTIONS
  VISA_SPONSORSHIP_QUESTION,  // Impor VISA_SPONSORSHIP_QUESTION
  countriesFromJobLocation,  // Impor countriesFromJobLocation
  countryFromDescription,  // Impor countryFromDescription
  explainCountryBound,  // Impor explainCountryBound
  findImmigrationMention,  // Impor findImmigrationMention
  normalizeApplicantCountry,  // Impor normalizeApplicantCountry
} from '../services/country-bound-questions.ts'  // Sumber impor: ../services/country-bound-questions.ts

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts) | E2E BELUM
// Fixture: baris jobs production yang dibaca read-only 4 Desember 2026 (tests/fixtures/jobs-country-bound.json).
const fx = JSON.parse(readFileSync(new URL('./fixtures/jobs-country-bound.json', import.meta.url), 'utf8'))

// Tes: kartu terikat negara hanya kartu sponsor visa, teksnya sama dengan kartu di approval-answers
test('kartu terikat negara: hanya kartu sponsor visa, teksnya sama dengan kartu di approval-answers', () => {
  assert.deepEqual([...COUNTRY_BOUND_QUESTIONS], [VISA_SPONSORSHIP_QUESTION])  // Cek: [...COUNTRY_BOUND_QUESTIONS] berisi sama persis dengan [VISA_SPONSORSHIP_QUESTION]
  assert.equal(VISA_SPONSORSHIP_QUESTION, 'Butuh sponsor visa?')  // Cek: VISA_SPONSORSHIP_QUESTION sama dengan 'Butuh sponsor visa?'
})

// Tes: lokasi lowongan bentuk nyata di baris jobs menjadi nama negara kanonik
test('lokasi lowongan: bentuk nyata di baris jobs menjadi nama negara kanonik', () => {
  assert.deepEqual(countriesFromJobLocation(fx.artra.location), ['Indonesia'])  // Cek: countriesFromJobLocation(fx.artra.location) berisi sama persis dengan ['Indonesia']
  assert.deepEqual(countriesFromJobLocation(fx.insiderOne.location), ['Turkey'])  // Cek: countriesFromJobLocation(fx.insiderOne.location) berisi sama persis dengan ['Turkey']
  assert.deepEqual(countriesFromJobLocation(fx.agodaSingapore.location), ['Singapore'])
  assert.deepEqual(countriesFromJobLocation(fx.samsaraRemoteUs.location), ['United States'])
  assert.deepEqual(countriesFromJobLocation(fx.datadogJakarta.location), ['Indonesia'])
  assert.deepEqual(countriesFromJobLocation(fx.nuansaYogyakarta.location), ['Indonesia'])
  assert.deepEqual(countriesFromJobLocation(fx.anthropicSf.location), ['United States'])
  assert.deepEqual(countriesFromJobLocation('Remote, Canada; Remote, United States'), ['Canada', 'United States'])
})

// Tes: lokasi tanpa negara pasti menghasilkan kosong, bukan tebakan
test('lokasi tanpa negara pasti: kosong, bukan tebakan', () => {
  assert.deepEqual(countriesFromJobLocation(fx.elevenlabs.location), [])  // Cek: countriesFromJobLocation(fx.elevenlabs.location) berisi sama persis dengan []
  assert.deepEqual(countriesFromJobLocation('Worldwide'), [])  // Cek: countriesFromJobLocation('Worldwide') berisi sama persis dengan []
  assert.deepEqual(countriesFromJobLocation('Remote - CA'), [])  // Cek: countriesFromJobLocation('Remote - CA') berisi sama persis dengan []
  assert.deepEqual(countriesFromJobLocation(null), [])  // Cek: countriesFromJobLocation(null) berisi sama persis dengan []
  assert.deepEqual(countriesFromJobLocation(''), [])  // Cek: countriesFromJobLocation('') berisi sama persis dengan []
})

// Tes: frasa penyebutan visa atau izin kerja dikenali dan dikutip singkat
test('penyebutan visa atau izin kerja: frasa nyata dikenali dan dikutip singkat', () => {
  assert.equal(findImmigrationMention(fx.anthropicSf.description)?.quote, 'Visa sponsorship')  // Cek: findImmigrationMention(fx.anthropicSf.description)?.quote sama dengan 'Visa sponsorship'
  assert.equal(findImmigrationMention(fx.anthropicSf.description)?.kind, 'visa')  // Cek: findImmigrationMention(fx.anthropicSf.description)?.kind sama dengan 'visa'
  assert.equal(findImmigrationMention(fx.agodaSingapore.description)?.quote, 'visa sponsorship')
  assert.equal(findImmigrationMention(fx.samsaraRemoteUs.description)?.quote, 'legal right to work')
  assert.equal(findImmigrationMention(fx.samsaraRemoteUs.description)?.kind, 'permit')  // Cek: findImmigrationMention(fx.samsaraRemoteUs.description)?.kind sama dengan 'permit'
  assert.equal(findImmigrationMention('Candidates must have a valid work permit for Indonesia.')?.quote, 'work permit')
  assert.equal(findImmigrationMention('Applicants must be Singapore citizens or Permanent Residents.')?.kind, 'citizen')
})

// Tes: kata yang mirip tidak dihitung (citizenship di pernyataan kesetaraan, sponsorship acara, nama Visa)
test('kata yang mirip tidak dihitung: citizenship di pernyataan kesetaraan, sponsorship acara, nama Visa', () => {
  assert.equal(findImmigrationMention(fx.datadogJakarta.description), null)  // Cek: findImmigrationMention(fx.datadogJakarta.description) sama dengan null
  assert.equal(findImmigrationMention(fx.vidioJakarta.description), null)  // Cek: findImmigrationMention(fx.vidioJakarta.description) sama dengan null
  assert.equal(findImmigrationMention(fx.nuansaYogyakarta.description), null)  // Cek: findImmigrationMention(fx.nuansaYogyakarta.description) sama dengan null
  assert.equal(findImmigrationMention('Visa is a world leader in digital payments. Join Visa Jakarta.'), null)
  assert.equal(findImmigrationMention(fx.artra.description), null)  // Cek: findImmigrationMention(fx.artra.description) sama dengan null
  assert.equal(findImmigrationMention(''), null)  // Cek: findImmigrationMention('') sama dengan null
  assert.equal(findImmigrationMention(undefined), null)  // Cek: findImmigrationMention(undefined) sama dengan null
})

// Tes: Eligible to work in tempat tertentu dilewati bila di negara pelamar, dihitung bila tidak
test('"Eligible to work in <tempat>": dilewati bila tempatnya di negara pelamar, dihitung bila tidak', () => {
  // Decathlon Indonesia menulis syarat domisili "Eligible to work in Jakarta Selatan": bukan syarat izin kerja bagi pelamar Indonesia.
  assert.equal(findImmigrationMention(fx.decathlonJakarta.description, 'Indonesia'), null)
  assert.equal(explainCountryBound(fx.decathlonJakarta, 'Indonesia').relevant, false)  // Cek: explainCountryBound(fx.decathlonJakarta, 'Indonesia').relevant sama dengan false
  // Tanpa negara pelamar, atau untuk pelamar negara lain, frasa yang sama tetap dihitung dan kutipannya hanya frasa izin kerjanya.
  assert.equal(findImmigrationMention(fx.decathlonJakarta.description)?.quote, 'Eligible to work')
  assert.equal(findImmigrationMention(fx.decathlonJakarta.description, 'Singapore')?.kind, 'permit')
  assert.equal(findImmigrationMention('You must be legally authorized to work in the United States.', 'Indonesia')?.quote, 'legally authorized to work')
})

// Tes: ElevenLabs "based on the East Coast of the US" menjadi United States
test('lokasi dari deskripsi: ElevenLabs "based on the East Coast of the US" menjadi United States', () => {
  const r = countryFromDescription(fx.elevenlabs.description)  // Panggil countryFromDescription
  assert.equal(r?.country, 'United States')  // Cek: r?.country sama dengan 'United States'
  assert.match(r!.quote, /based on the East Coast of the US/)  // Cek: r!.quote cocok dengan pola /based on the East Coast of the US/
})

// Tes: kata ganti us bukan Amerika Serikat; tanpa frasa lokasi hasilnya null
test('lokasi dari deskripsi: kata ganti "us" bukan Amerika Serikat, dan tanpa frasa lokasi hasilnya null', () => {
  assert.equal(countryFromDescription('Candidates located in our hub, close to us.'), null)  // Cek: countryFromDescription('Candidates located in our hub, close to us.') sama dengan null
  assert.equal(countryFromDescription(fx.insiderOne.description), null)  // Cek: countryFromDescription(fx.insiderOne.description) sama dengan null
  assert.equal(countryFromDescription(fx.artra.description), null)  // Cek: countryFromDescription(fx.artra.description) sama dengan null
  assert.equal(countryFromDescription('Kandidat berdomisili di Sleman, Yogyakarta.')?.country, 'Indonesia')
})

// Tes: negara pelamar dinormalkan; kosong atau tidak dikenal dianggap belum diketahui
test('negara pelamar: dinormalkan; kosong atau tidak dikenal dianggap belum diketahui', () => {
  assert.equal(normalizeApplicantCountry('Indonesia'), 'Indonesia')  // Cek: normalizeApplicantCountry('Indonesia') sama dengan 'Indonesia'
  assert.equal(normalizeApplicantCountry(' indonesia '), 'Indonesia')  // Cek: normalizeApplicantCountry(' indonesia ') sama dengan 'Indonesia'
  assert.equal(normalizeApplicantCountry('Republik Indonesia'), 'Indonesia')  // Cek: normalizeApplicantCountry('Republik Indonesia') sama dengan 'Indonesia'
  assert.equal(normalizeApplicantCountry(''), null)  // Cek: normalizeApplicantCountry('') sama dengan null
  assert.equal(normalizeApplicantCountry('Planet Mars'), null)  // Cek: normalizeApplicantCountry('Planet Mars') sama dengan null
  assert.equal(normalizeApplicantCountry(null), null)  // Cek: normalizeApplicantCountry(null) sama dengan null
})

// Tes: pelamar Indonesia pada lowongan Artra tidak ditanya sponsor visa
test('UAT-049: pelamar Indonesia pada lowongan Dealls Artra (Indonesia, Remote) tidak ditanya sponsor visa', () => {
  const v = explainCountryBound(fx.artra, fx.applicant.country)  // Panggil explainCountryBound
  assert.equal(v.relevant, false)  // Cek: v.relevant sama dengan false
  assert.equal(v.reason, undefined)  // Cek: v.reason sama dengan undefined
})

// Tes: pelamar Indonesia pada lowongan Indonesia berlokasi lain tanpa penyebutan tidak ditanya
test('pelamar Indonesia pada lowongan Indonesia berlokasi lain tanpa penyebutan: tidak ditanya', () => {
  for (const key of ['datadogJakarta', 'vidioJakarta', 'nuansaYogyakarta']) {  // Ulangi untuk tiap data uji
    assert.equal(explainCountryBound(fx[key], 'Indonesia').relevant, false, key)  // Cek: explainCountryBound(fx[key], 'Indonesia').relevant sama dengan false
  }
})

// Tes: lowongan di luar negeri ditanya, dengan alasan negara lowongan dan negara pelamar
test('lowongan di luar negeri (lokasi): ditanya, dengan alasan negara lowongan dan negara pelamar', () => {
  const insider = explainCountryBound(fx.insiderOne, 'Indonesia')  // Panggil explainCountryBound
  assert.equal(insider.relevant, true)  // Cek: insider.relevant sama dengan true
  assert.equal(insider.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')

  const agoda = explainCountryBound(fx.agodaSingapore, 'Indonesia')  // Panggil explainCountryBound
  assert.equal(agoda.relevant, true)  // Cek: agoda.relevant sama dengan true
  assert.match(agoda.reason!, /^Ditanya karena lowongan ini di Singapore, sedangkan negaramu Indonesia\./)
  assert.match(agoda.reason!, /Deskripsi lowongan juga menyebut sponsor visa \("visa sponsorship"\)\./)
})

// Tes: lowongan remote tanpa negara tetapi deskripsi menyebut lokasi ditanya, alasan mengutip frasa lokasi
test('lowongan remote tanpa negara tetapi deskripsi menyebut lokasi: ditanya, alasan mengutip frasa lokasinya', () => {
  const v = explainCountryBound(fx.elevenlabs, 'Indonesia')  // Panggil explainCountryBound
  assert.equal(v.relevant, true)  // Cek: v.relevant sama dengan true
  assert.match(v.reason!, /^Ditanya karena deskripsi lowongan menyebut lokasi di United States \("based on the East Coast of the US"\), sedangkan negaramu Indonesia\.$/)
})

// Tes: lowongan Indonesia yang deskripsinya menyebut izin kerja atau visa ditanya, alasan mengutip frasanya
test('lowongan Indonesia yang deskripsinya menyebut izin kerja atau visa: ditanya, alasan mengutip frasanya', () => {
  const v = explainCountryBound(  // Panggil explainCountryBound
    { location: 'Jakarta, Indonesia', description: 'Foreign candidates must have a valid work permit (KITAS).' },
    'Indonesia'
  )
  assert.equal(v.relevant, true)  // Cek: v.relevant sama dengan true
  assert.equal(v.reason, 'Ditanya karena deskripsi lowongan menyebut izin kerja ("work permit").')

  const visa = explainCountryBound({ location: 'Bandung, Indonesia', description: 'We do not offer visa sponsorship.' }, 'Indonesia')  // Panggil explainCountryBound
  assert.equal(visa.reason, 'Ditanya karena deskripsi lowongan menyebut sponsor visa ("visa sponsorship").')
})

// Tes: lowongan dengan beberapa negara tidak ditanya bila negara pelamar termasuk di dalamnya
test('lowongan dengan beberapa negara: tidak ditanya bila negara pelamar termasuk di dalamnya', () => {
  const job = { location: 'Jakarta, Indonesia | Singapore', description: 'Bangun API.' }
  assert.equal(explainCountryBound(job, 'Indonesia').relevant, false)  // Cek: explainCountryBound(job, 'Indonesia').relevant sama dengan false
  const other = explainCountryBound({ location: 'Remote, Canada; Remote, United States', description: '' }, 'Indonesia')  // Panggil explainCountryBound
  assert.equal(other.relevant, true)  // Cek: other.relevant sama dengan true
  assert.equal(other.reason, 'Ditanya karena lowongan ini di Canada dan United States, sedangkan negaramu Indonesia.')
})

// Tes: negara pelamar belum terisi ditanya bila negara lowongan jelas; tidak ditanya bila tidak jelas
test('negara pelamar belum terisi: ditanya bila negara lowongan jelas, dengan alasannya; tidak ditanya bila negara lowongan juga tidak jelas', () => {
  const known = explainCountryBound(fx.insiderOne, '')  // Panggil explainCountryBound
  assert.equal(known.relevant, true)  // Cek: known.relevant sama dengan true
  assert.equal(known.reason, 'Ditanya karena lowongan ini di Turkey, dan negaramu belum terisi di Profil atau Pengaturan Agen.')
  assert.equal(explainCountryBound({ location: 'Remote', description: 'Bangun API.' }, null).relevant, false)
  assert.equal(explainCountryBound(null, 'Indonesia').relevant, false)  // Cek: explainCountryBound(null, 'Indonesia').relevant sama dengan false
  assert.equal(explainCountryBound({}, undefined).relevant, false)  // Cek: explainCountryBound({}, undefined).relevant sama dengan false
})

// Tes: lowongan AS dengan sponsor visa di deskripsi memberi kedua alasan, negara lebih dulu
test('lowongan Amerika Serikat dengan sponsor visa di deskripsi: kedua alasan ada, negara lebih dulu', () => {
  const v = explainCountryBound(fx.anthropicSf, 'Indonesia')  // Panggil explainCountryBound
  assert.equal(v.relevant, true)  // Cek: v.relevant sama dengan true
  assert.equal(
    v.reason,
    'Ditanya karena lowongan ini di United States, sedangkan negaramu Indonesia. Deskripsi lowongan juga menyebut sponsor visa ("Visa sponsorship").'
  )
})
