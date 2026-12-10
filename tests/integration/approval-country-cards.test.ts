// Tes integrasi: kartu pertanyaan visa pada persetujuan hanya muncul untuk lowongan di luar negara user (POST /api/approvals dan GET /api/approvals/pending).
// Jenis: integrasi penuh via backendHarness; fixture jobs-country-bound.json dari baris production (tidak diubah). Jalan: `npx tsx --test tests/integration/approval-country-cards.test.ts`.
import { test, beforeEach, after } from 'node:test'  // test, beforeEach, after dari node:test
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // readFileSync: baca fixture JSON

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/integration/approval-country-cards.test.ts) | E2E BELUM
/**
 * Integrasi UAT-049: POST /api/approvals dan GET /api/approvals/pending pada server backend sungguhan dan Supabase tiruan
 * strik (kolom jobs.location dan jobs.description, user_automation_settings.country harus ada di skema SQL). Persetujuan
 * untuk lowongan Dealls Artra (Indonesia, Remote) tidak memuat kartu "Butuh sponsor visa?", persetujuan untuk lowongan
 * Insider One (Turkey) memuatnya dengan alasan. Data dari tests/fixtures/jobs-country-bound.json (baris production).
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, uuid } = h  // helper harness
const fx = JSON.parse(readFileSync(new URL('../fixtures/jobs-country-bound.json', import.meta.url), 'utf8'))  // fixture dua lowongan: satu Indonesia, satu Turkey

// Sebelum tiap tes: reset data dan tanam pengaturan user (negara Indonesia).
beforeEach(() => {
  fake.reset()  // reset
  fake.seed('user_automation_settings', { user_id: USER_A.id, first_name: 'Hans', last_name: 'Gunawan', country: 'Indonesia', current_city: 'Yogyakarta' })  // tanam pengaturan otomasi
})
after(async () => {  // tutup server setelah semua tes
  await fake.close()  // tutup Supabase tiruan
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()  // paksa proses selesai
})

const VISA = 'Butuh sponsor visa?'  // teks kartu yang diperiksa
const seedJob = (j: any, id: string) =>  // seedJob: tanam satu lowongan dari data fixture
  fake.seed('jobs', { id, title: 'QA Engineer', company: j.company, platform_source: j.platform_source, external_url: 'https://example.test/job', location: j.location, description: j.description })
const create = (jobId: string, j: any) =>  // create: panggil POST /api/approvals untuk lowongan tertentu
  api('POST', '/api/approvals', { body: { job_id: jobId, job_title: 'QA Engineer', company: j.company, platform: j.platform_source, cover_letter: 'Surat dari pengguna' } })
const questions = (answers: any[]) => answers.map((a) => a.question)  // questions: daftar teks pertanyaan dari jawaban

// Perilaku: lowongan Indonesia tidak memuat kartu visa, lowongan Turkey memuatnya dengan alasan, dan daftar pending konsisten.
// Dicegah: pengguna ditanya soal sponsor visa untuk pekerjaan di negaranya sendiri (kartu tidak perlu), atau sebaliknya lupa ditanya.
test('buat persetujuan untuk lowongan Indonesia: tanpa kartu visa; untuk lowongan Turkey: kartu visa dengan alasan, dan daftar pending sama', async () => {
  const artraJob = uuid('a1a1')  // id lowongan Indonesia
  const insiderJob = uuid('b2b2')  // id lowongan Turkey
  seedJob(fx.artra, artraJob)  // tanam lowongan Indonesia
  seedJob(fx.insiderOne, insiderJob)  // tanam lowongan Turkey

  const artra = await create(artraJob, fx.artra)  // buat persetujuan lowongan Indonesia
  assert.equal(artra.status, 200, artra.text)  // harapan: 200
  assert.equal(artra.body.answers.length, 10)  // harapan: 10 kartu
  assert.ok(!questions(artra.body.answers).includes(VISA))  // harapan: tidak ada kartu visa

  const insider = await create(insiderJob, fx.insiderOne)  // buat persetujuan lowongan Turkey
  assert.equal(insider.status, 200, insider.text)  // harapan: 200
  assert.equal(insider.body.answers.length, 11)  // harapan: 11 kartu (satu tambahan)
  const visa = insider.body.answers.find((a: any) => a.question === VISA)  // kartu visa
  assert.equal(visa.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')  // harapan: alasan menyebut negara lowongan dan negara user

  const pending = await api('GET', '/api/approvals/pending')  // daftar pending
  assert.equal(pending.status, 200, pending.text)  // harapan: 200
  const byId = new Map<string, any>(pending.body.map((r: any) => [r.id, r]))  // peta id -> persetujuan
  assert.ok(!questions(byId.get(artra.body.id).answers).includes(VISA))  // harapan: pending Indonesia tanpa kartu visa
  assert.equal(byId.get(insider.body.id).answers.find((a: any) => a.question === VISA).reason, visa.reason)  // harapan: pending Turkey memuat kartu dengan alasan sama

  // Alasan dihitung saat dikirim ke layar, tidak disimpan di kolom answers.
  for (const stored of fake.rows('approval_requests')) {  // tiap baris tersimpan
    assert.ok(stored.answers.every((a: any) => !('reason' in a)))  // harapan: alasan tidak ikut tersimpan di database
  }
})
