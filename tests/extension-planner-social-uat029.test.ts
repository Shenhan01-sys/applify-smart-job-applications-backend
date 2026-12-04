import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runPlanner } from './helpers/plannerHarness.ts'

// STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-social-uat029.test.ts) | E2E BELUM
//
// UAT-029 gelombang 2 (REQ-071): kolom tautan profil tidak pernah diisi placeholder. Kontrol dan jawaban tersimpan dari produksi
// (SmartRecruiters Grab, Qraved, Pusat Inovasi Global; profil Hans tanpa Facebook). Sebelum perbaikan, tanpa jawaban tersimpan "N/A"
// model sendiri mengisi "N/A", alamat karangan, atau {{linkedin_url}} di kolom Facebook, dan kolom opsional tetap ditanyakan.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))
const C = FIXTURE.controls
const S = FIXTURE.saved
const LINKEDIN_URL = S.linkedin.answer as string
const X_URL = S.xUrl.answer as string
const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/84dad92f-b1c1-42dc-9815-b8543b337a77'
const JOB = { title: 'Intern [GIP] - Tech Engineering', company: 'Grab', location: 'Singapore' }

const run = (opts: Record<string, unknown>) =>
  runPlanner({
    pageUrl: PAGE,
    job: JOB,
    skills: ['TypeScript'],
    profile: { location: 'Yogyakarta dan Sekitarnya', linkedin_url: LINKEDIN_URL },
    ...opts,
  } as any)

const prompts = (requests: Array<{ user: string }>): string => requests.map((r) => r.user).join('\n')

test('UAT-029: Facebook opsional tanpa jawaban tersimpan: model tidak diajak, kolom kosong, tidak ditanyakan', async () => {
  const { byId, asked, requests } = await run({ controls: [C.facebookOptional], ai: { actions: [{ controlId: 'fb', value: 'N/A' }] } })
  assert.equal(byId.fb, undefined, 'tidak boleh terisi apa pun')
  assert.ok(!asked.includes('Facebook'), JSON.stringify(asked))
  assert.ok(!prompts(requests).includes('"Facebook"'), 'kolom tanpa sumber tidak dikirim ke model')
})

test('UAT-029: Facebook wajib tanpa jawaban tersimpan (Qraved): tidak diisi dan ditanyakan ke pengguna', async () => {
  const { byId, asked, requests } = await run({ controls: [C.facebookRequired, C.xRequired], ai: { actions: [{ controlId: 'fb', value: 'N/A' }, { controlId: 'x', value: 'N/A' }] } })
  assert.equal(byId.fb, undefined)
  assert.equal(byId.x, undefined)
  assert.ok(asked.includes('Facebook') && asked.includes('X (fka Twitter)'), JSON.stringify(asked))
  assert.ok(!prompts(requests).includes('"Facebook"'))
})

test('UAT-029: X dari jawaban tersimpan tetap terisi, Facebook di sebelahnya tetap kosong', async () => {
  const { byId, asked } = await run({ controls: [C.facebookOptional, C.xOptional, C.linkedinOptional], answers: [S.xUrl, S.linkedin] })
  assert.equal(byId.x?.value, X_URL)
  assert.equal(byId.x?.source, 'saved')
  assert.equal(byId.li?.value, LINKEDIN_URL)
  assert.equal(byId.fb, undefined)
  assert.ok(!asked.includes('Facebook'), JSON.stringify(asked))
})

test('UAT-029: alamat LinkedIn yang salah tersimpan di label Facebook tidak dipakai; opsional kosong, tidak ditanyakan', async () => {
  const wrong = { question_key: 'facebook', question_label: 'Facebook', answer: LINKEDIN_URL }
  const optional = await run({ controls: [C.facebookOptional], answers: [wrong] })
  assert.equal(optional.byId.fb, undefined)
  assert.ok(!optional.asked.includes('Facebook'))
  assert.deepEqual(optional.res.skippedSavedAnswers?.filter((s) => s.controlId === 'fb'), [{ controlId: 'fb', label: 'Facebook', reason: 'wrong_site' }])
  const required = await run({ controls: [C.facebookRequired], answers: [wrong] })
  assert.equal(required.byId.fb, undefined)
  assert.ok(required.asked.includes('Facebook'), JSON.stringify(required.asked))
})

test('UAT-029: Facebook berisi URL yang diketik pengguna di halaman tidak disentuh dan tidak ditanyakan', async () => {
  const typed = { ...C.facebookOptional, currentValue: 'https://www.facebook.com/hans.gunawan' }
  const { res, byId, asked } = await run({ controls: [typed], ai: { actions: [{ controlId: 'fb', value: 'N/A' }] } })
  assert.equal(byId.fb, undefined)
  assert.ok(!res.actions.some((a) => a.controlId === 'fb'))
  assert.ok(!asked.includes('Facebook'))
})

test('UAT-029: Instagram, TikTok, dan YouTube opsional tidak ditanyakan', async () => {
  const link = (controlId: string, label: string) => ({ ...C.facebookOptional, controlId, label })
  const { asked, res } = await run({ controls: [link('ig', 'Instagram'), link('tt', 'TikTok'), link('yt', 'YouTube channel')] })
  assert.deepEqual(asked, [])
  assert.deepEqual(res.actions, [])
})

test('UAT-029: "-" tersimpan untuk pertanyaan lain ("If other, please specify below") tidak ikut mengubah kolom tautan', async () => {
  const { byId } = await run({ controls: [C.linkedinOptional], answers: [S.ifOtherDash] })
  assert.equal(byId.li?.value, LINKEDIN_URL)
  assert.equal(byId.li?.source, 'fact')
})

test('UAT-029: Website tanpa alamat di profil: "N/A" dari model dibuang (opsional kosong, wajib ditanyakan)', async () => {
  const website = { controlId: 'web', kind: 'text', label: 'Website', inputType: 'text', required: false }
  const optional = await run({ controls: [website], ai: { actions: [{ controlId: 'web', value: 'N/A' }] } })
  assert.equal(optional.byId.web, undefined)
  assert.ok(!optional.asked.includes('Website'), 'opsional yang ditolak dibiarkan kosong')
  assert.deepEqual(optional.res.skippedSavedAnswers?.filter((s) => s.controlId === 'web'), [{ controlId: 'web', label: 'Website', reason: 'null_like' }])
  const required = await run({ controls: [{ ...website, required: true }], ai: { actions: [{ controlId: 'web', value: 'N/A' }] } })
  assert.equal(required.byId.web, undefined)
  assert.ok(required.asked.includes('Website'), JSON.stringify(required.asked))
})

test('UAT-029: GitHub: alamat karangan model dibuang, alamat dari profil lewat token diterima', async () => {
  const github = { controlId: 'gh', kind: 'text', label: 'GitHub', inputType: 'text', required: false }
  const invented = await run({ controls: [github], ai: { actions: [{ controlId: 'gh', value: 'https://github.com/hans-gunawan' }] } })
  assert.equal(invented.byId.gh, undefined, 'alamat tanpa dasar di profil tidak dipakai')
  const real = await run({
    controls: [github],
    profile: { location: 'Yogyakarta', github_url: 'https://github.com/hgunawan07' },
    ai: { actions: [{ controlId: 'gh', value: '{{github_url}}' }] },
  })
  assert.equal(real.byId.gh?.value, 'https://github.com/hgunawan07')
})

test('UAT-029: model yang memasang {{linkedin_url}} di kolom Website tetap diterima (alamat profil, kolom tanpa situs)', async () => {
  const website = { controlId: 'web', kind: 'text', label: 'Website', inputType: 'text', required: false }
  const { byId } = await run({ controls: [website], ai: { actions: [{ controlId: 'web', value: '{{linkedin_url}}' }] } })
  assert.equal(byId.web?.value, LINKEDIN_URL)
})

test('UAT-029: pertanyaan ya atau tidak tentang akun sosial (bukan kolom tautan) tetap dijawab model seperti biasa', async () => {
  const q = { controlId: 'q', kind: 'text', label: 'Do you have a Facebook account?', inputType: 'text', required: false }
  const { byId } = await run({ controls: [q], ai: { actions: [{ controlId: 'q', value: 'No' }] } })
  assert.equal(byId.q?.value, 'No')
  assert.equal(byId.q?.source, 'ai')
})
