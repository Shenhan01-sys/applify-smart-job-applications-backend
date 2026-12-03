import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/integration/approval-country-cards.test.ts) | E2E BELUM
/**
 * Integrasi UAT-049: POST /api/approvals dan GET /api/approvals/pending pada server backend sungguhan dan Supabase tiruan
 * strik (kolom jobs.location dan jobs.description, user_automation_settings.country harus ada di skema SQL). Persetujuan
 * untuk lowongan Dealls Artra (Indonesia, Remote) tidak memuat kartu "Butuh sponsor visa?", persetujuan untuk lowongan
 * Insider One (Turkey) memuatnya dengan alasan. Data dari tests/fixtures/jobs-country-bound.json (baris production).
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, uuid } = h
const fx = JSON.parse(readFileSync(new URL('../fixtures/jobs-country-bound.json', import.meta.url), 'utf8'))

beforeEach(() => {
  fake.reset()
  fake.seed('user_automation_settings', { user_id: USER_A.id, first_name: 'Hans', last_name: 'Gunawan', country: 'Indonesia', current_city: 'Yogyakarta' })
})
after(async () => {
  await fake.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()
})

const VISA = 'Butuh sponsor visa?'
const seedJob = (j: any, id: string) =>
  fake.seed('jobs', { id, title: 'QA Engineer', company: j.company, platform_source: j.platform_source, external_url: 'https://example.test/job', location: j.location, description: j.description })
const create = (jobId: string, j: any) =>
  api('POST', '/api/approvals', { body: { job_id: jobId, job_title: 'QA Engineer', company: j.company, platform: j.platform_source, cover_letter: 'Surat dari pengguna' } })
const questions = (answers: any[]) => answers.map((a) => a.question)

test('buat persetujuan untuk lowongan Indonesia: tanpa kartu visa; untuk lowongan Turkey: kartu visa dengan alasan, dan daftar pending sama', async () => {
  const artraJob = uuid('a1a1')
  const insiderJob = uuid('b2b2')
  seedJob(fx.artra, artraJob)
  seedJob(fx.insiderOne, insiderJob)

  const artra = await create(artraJob, fx.artra)
  assert.equal(artra.status, 200, artra.text)
  assert.equal(artra.body.answers.length, 10)
  assert.ok(!questions(artra.body.answers).includes(VISA))

  const insider = await create(insiderJob, fx.insiderOne)
  assert.equal(insider.status, 200, insider.text)
  assert.equal(insider.body.answers.length, 11)
  const visa = insider.body.answers.find((a: any) => a.question === VISA)
  assert.equal(visa.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')

  const pending = await api('GET', '/api/approvals/pending')
  assert.equal(pending.status, 200, pending.text)
  const byId = new Map<string, any>(pending.body.map((r: any) => [r.id, r]))
  assert.ok(!questions(byId.get(artra.body.id).answers).includes(VISA))
  assert.equal(byId.get(insider.body.id).answers.find((a: any) => a.question === VISA).reason, visa.reason)

  // Alasan dihitung saat dikirim ke layar, tidak disimpan di kolom answers.
  for (const stored of fake.rows('approval_requests')) {
    assert.ok(stored.answers.every((a: any) => !('reason' in a)))
  }
})
