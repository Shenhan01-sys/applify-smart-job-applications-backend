import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  canonicalLink,
  isSocialNetworkControl,
  isWrongProfileSite,
  profileLinkAnswerFits,
  savedAnswerFits,
  type FitControl,
} from '../services/saved-answer-fit.js'

// STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
//
// UAT-029 (SmartRecruiters Grab, 3 Des 2026): kolom opsional "Facebook" terisi "N/A" dan portal menolaknya ("Please enter a valid
// Facebook profile URL."). Perbaikan pertama (jawaban tersimpan "N/A" dilewati) tidak menutup tiga jalan lain yang ditemukan dari
// data produksi: model mengetik "N/A", alamat karangan, atau alamat situs lain ({{linkedin_url}}) di kolom Facebook, dan kolom
// opsional tanpa sumber tetap ditanyakan ke pengguna. Fixture: baris `user_form_answers` dan kontrol dari log produksi.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))
const fb = FIXTURE.controls.facebookOptional as FitControl
const fbRequired = FIXTURE.controls.facebookRequired as FitControl
const x = FIXTURE.controls.xRequired as FitControl
const linkedin = FIXTURE.controls.linkedinOptional as FitControl
const LINKEDIN_URL = FIXTURE.saved.linkedin.answer as string
const X_URL = FIXTURE.saved.xUrl.answer as string

const text = (label: string, extra: Partial<FitControl> = {}): FitControl => ({ kind: 'text', label, inputType: 'text', required: false, ...extra })

test('isSocialNetworkControl: Facebook, Instagram, TikTok, YouTube, X dikenali; LinkedIn, GitHub, Website, dan pertanyaan bukan', () => {
  for (const label of ['Facebook', 'Instagram', 'TikTok', 'YouTube channel', 'X (fka Twitter)', 'Twitter URL', 'Twitter / X profile', 'Telegram']) {
    assert.equal(isSocialNetworkControl(text(label)), true, label)
  }
  assert.equal(isSocialNetworkControl(fb), true)
  assert.equal(isSocialNetworkControl(text('Facebook', { inputType: 'url' })), true)
  for (const label of ['LinkedIn', 'GitHub', 'Website', 'Portfolio URL', 'Do you have a Facebook account?', 'Full name', 'City']) {
    assert.equal(isSocialNetworkControl(text(label)), false, label)
  }
  assert.equal(isSocialNetworkControl({ kind: 'textarea', label: 'Facebook' }), false)
  assert.equal(isSocialNetworkControl(linkedin), false)
})

test('isWrongProfileSite: alamat situs lain di kolom satu situs; label tanpa situs atau dengan beberapa situs tidak bentrok', () => {
  assert.equal(isWrongProfileSite(fb, LINKEDIN_URL), true, 'LinkedIn di kolom Facebook')
  assert.equal(isWrongProfileSite(fb, 'https://github.com/hans'), true)
  assert.equal(isWrongProfileSite(fb, 'https://www.facebook.com/hans.gunawan'), false)
  assert.equal(isWrongProfileSite(fb, 'fb.me/hans'), false)
  assert.equal(isWrongProfileSite(x, X_URL), false)
  assert.equal(isWrongProfileSite(x, 'https://twitter.com/HGunawan07'), false)
  assert.equal(isWrongProfileSite(x, LINKEDIN_URL), true)
  assert.equal(isWrongProfileSite(linkedin, LINKEDIN_URL), false)
  assert.equal(isWrongProfileSite(text('Website'), LINKEDIN_URL), false, 'kolom Website menerima alamat apa pun')
  assert.equal(isWrongProfileSite(text('Portfolio (GitHub or Behance)'), 'https://www.behance.net/hans'), false)
  assert.equal(isWrongProfileSite(text('Portfolio (GitHub or Behance)'), LINKEDIN_URL), true)
  assert.equal(isWrongProfileSite(fb, 'https://hans-porto-web.vercel.app/'), false, 'domain pribadi tidak dikenal: dibiarkan')
  assert.equal(isWrongProfileSite(fb, 'N/A'), false)
})

test('savedAnswerFits: LinkedIn tersimpan di kolom Facebook ditolak (wrong_site); opsional dibiarkan kosong, wajib jatuh ke langkah berikutnya', () => {
  const optional = savedAnswerFits(fb, LINKEDIN_URL)
  assert.ok('reason' in optional && optional.reason === 'wrong_site' && optional.leaveEmpty === true, JSON.stringify(optional))
  const required = savedAnswerFits(fbRequired, LINKEDIN_URL)
  assert.ok('reason' in required && required.reason === 'wrong_site' && required.leaveEmpty === false, JSON.stringify(required))
  assert.deepEqual(savedAnswerFits(fb, 'https://www.facebook.com/hans.gunawan'), { ok: true })
  assert.deepEqual(savedAnswerFits(linkedin, LINKEDIN_URL), { ok: true })
})

test('canonicalLink: skema, www, @, dan garis miring akhir tidak membedakan', () => {
  assert.equal(canonicalLink('https://www.LinkedIn.com/in/hans-gunawan01/'), 'linkedin.com/in/hans-gunawan01')
  assert.equal(canonicalLink('linkedin.com/in/hans-gunawan01'), 'linkedin.com/in/hans-gunawan01')
  assert.equal(canonicalLink('@HGunawan07'), 'hgunawan07')
  assert.equal(canonicalLink(' http://x.com/HGunawan07/ '), 'x.com/hgunawan07')
})

test('profileLinkAnswerFits: "N/A", "-", dan "none" dari model ditolak; opsional dibiarkan kosong, wajib ditanyakan', () => {
  for (const value of ['N/A', 'n/a', '-', 'None', 'Tidak ada', '']) {
    const optional = profileLinkAnswerFits(fb, value, [LINKEDIN_URL])
    assert.ok('reason' in optional && optional.reason === 'null_like' && optional.leaveEmpty === true, `${value}: ${JSON.stringify(optional)}`)
    const required = profileLinkAnswerFits(fbRequired, value, [LINKEDIN_URL])
    assert.ok('reason' in required && required.reason === 'null_like' && required.leaveEmpty === false, `${value}: ${JSON.stringify(required)}`)
  }
})

test('profileLinkAnswerFits: alamat karangan model ditolak, alamat dari profil atau jawaban tersimpan lolos', () => {
  const invented = profileLinkAnswerFits(fb, 'https://www.facebook.com/hansgunawan', [LINKEDIN_URL, X_URL])
  assert.ok('reason' in invented && invented.reason === 'unverified_link' && invented.leaveEmpty === true, JSON.stringify(invented))
  assert.deepEqual(profileLinkAnswerFits(fb, 'https://www.facebook.com/hans.gunawan', ['https://www.facebook.com/hans.gunawan']), { ok: true })
  // Bentuk berbeda dari alamat yang sama (tanpa skema, www, garis miring akhir) tetap alamat yang sama.
  assert.deepEqual(profileLinkAnswerFits(linkedin, 'linkedin.com/in/hans-gunawan01', [LINKEDIN_URL]), { ok: true })
  assert.deepEqual(profileLinkAnswerFits(x, 'HGunawan07', ['HGunawan07']), { ok: true }, 'nama pengguna X tersimpan tetap sah')
})

test('profileLinkAnswerFits: LinkedIn milik profil di kolom Facebook ditolak walau alamatnya dikenal; teks bukan URL ditolak', () => {
  const wrongSite = profileLinkAnswerFits(fb, LINKEDIN_URL, [LINKEDIN_URL])
  assert.ok('reason' in wrongSite && wrongSite.reason === 'wrong_site', JSON.stringify(wrongSite))
  const notUrl = profileLinkAnswerFits(fb, 'hansgunawan', [])
  assert.ok('reason' in notUrl && notUrl.reason === 'not_a_url', JSON.stringify(notUrl))
})

test('profileLinkAnswerFits: kontrol yang bukan kolom tautan tidak diperiksa', () => {
  assert.deepEqual(profileLinkAnswerFits(text('City'), 'N/A', []), { ok: true })
  assert.deepEqual(profileLinkAnswerFits({ kind: 'textarea', label: 'Facebook' }, 'N/A', []), { ok: true })
  assert.deepEqual(profileLinkAnswerFits({ kind: 'select', label: 'Facebook', options: ['N/A'] }, 'N/A', []), { ok: true })
})
