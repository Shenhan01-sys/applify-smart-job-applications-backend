import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  COUNTRY_BOUND_QUESTIONS,
  VISA_SPONSORSHIP_QUESTION,
  countriesFromJobLocation,
  countryFromDescription,
  explainCountryBound,
  findImmigrationMention,
  normalizeApplicantCountry,
} from '../services/country-bound-questions.ts'

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts) | E2E BELUM
// Fixture: baris jobs production yang dibaca read-only 4 Desember 2026 (tests/fixtures/jobs-country-bound.json).
const fx = JSON.parse(readFileSync(new URL('./fixtures/jobs-country-bound.json', import.meta.url), 'utf8'))

test('kartu terikat negara: hanya kartu sponsor visa, teksnya sama dengan kartu di approval-answers', () => {
  assert.deepEqual([...COUNTRY_BOUND_QUESTIONS], [VISA_SPONSORSHIP_QUESTION])
  assert.equal(VISA_SPONSORSHIP_QUESTION, 'Butuh sponsor visa?')
})

test('lokasi lowongan: bentuk nyata di baris jobs menjadi nama negara kanonik', () => {
  assert.deepEqual(countriesFromJobLocation(fx.artra.location), ['Indonesia'])
  assert.deepEqual(countriesFromJobLocation(fx.insiderOne.location), ['Turkey'])
  assert.deepEqual(countriesFromJobLocation(fx.agodaSingapore.location), ['Singapore'])
  assert.deepEqual(countriesFromJobLocation(fx.samsaraRemoteUs.location), ['United States'])
  assert.deepEqual(countriesFromJobLocation(fx.datadogJakarta.location), ['Indonesia'])
  assert.deepEqual(countriesFromJobLocation(fx.nuansaYogyakarta.location), ['Indonesia'])
  assert.deepEqual(countriesFromJobLocation(fx.anthropicSf.location), ['United States'])
  assert.deepEqual(countriesFromJobLocation('Remote, Canada; Remote, United States'), ['Canada', 'United States'])
})

test('lokasi tanpa negara pasti: kosong, bukan tebakan', () => {
  assert.deepEqual(countriesFromJobLocation(fx.elevenlabs.location), [])
  assert.deepEqual(countriesFromJobLocation('Worldwide'), [])
  assert.deepEqual(countriesFromJobLocation('Remote - CA'), [])
  assert.deepEqual(countriesFromJobLocation(null), [])
  assert.deepEqual(countriesFromJobLocation(''), [])
})

test('penyebutan visa atau izin kerja: frasa nyata dikenali dan dikutip singkat', () => {
  assert.equal(findImmigrationMention(fx.anthropicSf.description)?.quote, 'Visa sponsorship')
  assert.equal(findImmigrationMention(fx.anthropicSf.description)?.kind, 'visa')
  assert.equal(findImmigrationMention(fx.agodaSingapore.description)?.quote, 'visa sponsorship')
  assert.equal(findImmigrationMention(fx.samsaraRemoteUs.description)?.quote, 'legal right to work')
  assert.equal(findImmigrationMention(fx.samsaraRemoteUs.description)?.kind, 'permit')
  assert.equal(findImmigrationMention('Candidates must have a valid work permit for Indonesia.')?.quote, 'work permit')
  assert.equal(findImmigrationMention('Applicants must be Singapore citizens or Permanent Residents.')?.kind, 'citizen')
})

test('kata yang mirip tidak dihitung: citizenship di pernyataan kesetaraan, sponsorship acara, nama Visa', () => {
  assert.equal(findImmigrationMention(fx.datadogJakarta.description), null)
  assert.equal(findImmigrationMention(fx.vidioJakarta.description), null)
  assert.equal(findImmigrationMention(fx.nuansaYogyakarta.description), null)
  assert.equal(findImmigrationMention('Visa is a world leader in digital payments. Join Visa Jakarta.'), null)
  assert.equal(findImmigrationMention(fx.artra.description), null)
  assert.equal(findImmigrationMention(''), null)
  assert.equal(findImmigrationMention(undefined), null)
})

test('"Eligible to work in <tempat>": dilewati bila tempatnya di negara pelamar, dihitung bila tidak', () => {
  // Decathlon Indonesia menulis syarat domisili "Eligible to work in Jakarta Selatan": bukan syarat izin kerja bagi pelamar Indonesia.
  assert.equal(findImmigrationMention(fx.decathlonJakarta.description, 'Indonesia'), null)
  assert.equal(explainCountryBound(fx.decathlonJakarta, 'Indonesia').relevant, false)
  // Tanpa negara pelamar, atau untuk pelamar negara lain, frasa yang sama tetap dihitung dan kutipannya hanya frasa izin kerjanya.
  assert.equal(findImmigrationMention(fx.decathlonJakarta.description)?.quote, 'Eligible to work')
  assert.equal(findImmigrationMention(fx.decathlonJakarta.description, 'Singapore')?.kind, 'permit')
  assert.equal(findImmigrationMention('You must be legally authorized to work in the United States.', 'Indonesia')?.quote, 'legally authorized to work')
})

test('lokasi dari deskripsi: ElevenLabs "based on the East Coast of the US" menjadi United States', () => {
  const r = countryFromDescription(fx.elevenlabs.description)
  assert.equal(r?.country, 'United States')
  assert.match(r!.quote, /based on the East Coast of the US/)
})

test('lokasi dari deskripsi: kata ganti "us" bukan Amerika Serikat, dan tanpa frasa lokasi hasilnya null', () => {
  assert.equal(countryFromDescription('Candidates located in our hub, close to us.'), null)
  assert.equal(countryFromDescription(fx.insiderOne.description), null)
  assert.equal(countryFromDescription(fx.artra.description), null)
  assert.equal(countryFromDescription('Kandidat berdomisili di Sleman, Yogyakarta.')?.country, 'Indonesia')
})

test('negara pelamar: dinormalkan; kosong atau tidak dikenal dianggap belum diketahui', () => {
  assert.equal(normalizeApplicantCountry('Indonesia'), 'Indonesia')
  assert.equal(normalizeApplicantCountry(' indonesia '), 'Indonesia')
  assert.equal(normalizeApplicantCountry('Republik Indonesia'), 'Indonesia')
  assert.equal(normalizeApplicantCountry(''), null)
  assert.equal(normalizeApplicantCountry('Planet Mars'), null)
  assert.equal(normalizeApplicantCountry(null), null)
})

test('UAT-049: pelamar Indonesia pada lowongan Dealls Artra (Indonesia, Remote) tidak ditanya sponsor visa', () => {
  const v = explainCountryBound(fx.artra, fx.applicant.country)
  assert.equal(v.relevant, false)
  assert.equal(v.reason, undefined)
})

test('pelamar Indonesia pada lowongan Indonesia berlokasi lain tanpa penyebutan: tidak ditanya', () => {
  for (const key of ['datadogJakarta', 'vidioJakarta', 'nuansaYogyakarta']) {
    assert.equal(explainCountryBound(fx[key], 'Indonesia').relevant, false, key)
  }
})

test('lowongan di luar negeri (lokasi): ditanya, dengan alasan negara lowongan dan negara pelamar', () => {
  const insider = explainCountryBound(fx.insiderOne, 'Indonesia')
  assert.equal(insider.relevant, true)
  assert.equal(insider.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')

  const agoda = explainCountryBound(fx.agodaSingapore, 'Indonesia')
  assert.equal(agoda.relevant, true)
  assert.match(agoda.reason!, /^Ditanya karena lowongan ini di Singapore, sedangkan negaramu Indonesia\./)
  assert.match(agoda.reason!, /Deskripsi lowongan juga menyebut sponsor visa \("visa sponsorship"\)\./)
})

test('lowongan remote tanpa negara tetapi deskripsi menyebut lokasi: ditanya, alasan mengutip frasa lokasinya', () => {
  const v = explainCountryBound(fx.elevenlabs, 'Indonesia')
  assert.equal(v.relevant, true)
  assert.match(v.reason!, /^Ditanya karena deskripsi lowongan menyebut lokasi di United States \("based on the East Coast of the US"\), sedangkan negaramu Indonesia\.$/)
})

test('lowongan Indonesia yang deskripsinya menyebut izin kerja atau visa: ditanya, alasan mengutip frasanya', () => {
  const v = explainCountryBound(
    { location: 'Jakarta, Indonesia', description: 'Foreign candidates must have a valid work permit (KITAS).' },
    'Indonesia'
  )
  assert.equal(v.relevant, true)
  assert.equal(v.reason, 'Ditanya karena deskripsi lowongan menyebut izin kerja ("work permit").')

  const visa = explainCountryBound({ location: 'Bandung, Indonesia', description: 'We do not offer visa sponsorship.' }, 'Indonesia')
  assert.equal(visa.reason, 'Ditanya karena deskripsi lowongan menyebut sponsor visa ("visa sponsorship").')
})

test('lowongan dengan beberapa negara: tidak ditanya bila negara pelamar termasuk di dalamnya', () => {
  const job = { location: 'Jakarta, Indonesia | Singapore', description: 'Bangun API.' }
  assert.equal(explainCountryBound(job, 'Indonesia').relevant, false)
  const other = explainCountryBound({ location: 'Remote, Canada; Remote, United States', description: '' }, 'Indonesia')
  assert.equal(other.relevant, true)
  assert.equal(other.reason, 'Ditanya karena lowongan ini di Canada dan United States, sedangkan negaramu Indonesia.')
})

test('negara pelamar belum terisi: ditanya bila negara lowongan jelas, dengan alasannya; tidak ditanya bila negara lowongan juga tidak jelas', () => {
  const known = explainCountryBound(fx.insiderOne, '')
  assert.equal(known.relevant, true)
  assert.equal(known.reason, 'Ditanya karena lowongan ini di Turkey, dan negaramu belum terisi di Profil atau Pengaturan Agen.')
  assert.equal(explainCountryBound({ location: 'Remote', description: 'Bangun API.' }, null).relevant, false)
  assert.equal(explainCountryBound(null, 'Indonesia').relevant, false)
  assert.equal(explainCountryBound({}, undefined).relevant, false)
})

test('lowongan Amerika Serikat dengan sponsor visa di deskripsi: kedua alasan ada, negara lebih dulu', () => {
  const v = explainCountryBound(fx.anthropicSf, 'Indonesia')
  assert.equal(v.relevant, true)
  assert.equal(
    v.reason,
    'Ditanya karena lowongan ini di United States, sedangkan negaramu Indonesia. Deskripsi lowongan juga menyebut sponsor visa ("Visa sponsorship").'
  )
})
