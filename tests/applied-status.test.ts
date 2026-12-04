import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { FakeDb } from './helpers/fakeDb.ts'
import { MAX_APPLIED_STATUS_IDS, appliedStatusForJobs, cleanJobIds } from '../services/applied-status.js'
import { DuplicateCheckError, findSubmittedDuplicate } from '../services/duplicate-application-guard.js'

/**
 * UAT-023 / REQ-038: penanda "sudah dilamar" di /jobs. Datanya bentuk baris production nyata (disamarkan, lihat
 * fixtures/uat023-applied-status.json). Aturannya harus sama dengan penjaga lamaran ganda (409 already_applied).
 */

interface Fixture {
  user_id: string
  other_user_id: string
  jobs: Array<Record<string, any>>
  ai_applications: Array<Record<string, any>>
  approval_requests: Array<Record<string, any>>
}
const fx = JSON.parse(readFileSync(new URL('./fixtures/uat023-applied-status.json', import.meta.url), 'utf8')) as Fixture
const USER = fx.user_id
const OTHER = fx.other_user_id
const J = (n: string) => `10000000-0000-4000-8000-${n.padStart(12, '0')}`

const NOW = Date.parse('2026-12-04T03:00:00Z') // sebelum persetujuan amarbank kedaluwarsa (17:42 UTC)

function seeded(extraJobs: Array<Record<string, any>> = []) {
  const jobs = [...fx.jobs, ...extraJobs].map(({ _sintetis, ...row }) => row)
  const db = new FakeDb({ jobs, ai_applications: fx.ai_applications, approval_requests: fx.approval_requests })
  const calls: string[] = []
  const counted = { from: (table: string) => (calls.push(table), db.from(table)) }
  return { db, counted, calls }
}
const allIds = () => fx.jobs.map((j) => j.id as string)

// ---- cleanJobIds -----------------------------------------------------------------------------------------

test('cleanJobIds: hanya uuid, unik, huruf kecil; selain itu dibuang tanpa melempar', () => {
  assert.deepEqual(cleanJobIds([J('1'), J('1').toUpperCase(), 'bukan-uuid', 42, null, '', J('2')]), [J('1'), J('2')])
  assert.deepEqual(cleanJobIds('x'), [])
  assert.deepEqual(cleanJobIds(undefined), [])
})

// ---- tiga penanda ----------------------------------------------------------------------------------------

test('lowongan yang sama sudah terkirim (Insider One, Lever): same_job + tanggal WIB, tombol diblokir', async () => {
  const { counted } = seeded()
  const out = await appliedStatusForJobs(counted, USER, [J('6')], NOW)
  const s = out[J('6')]
  assert.equal(s.sent?.kind, 'same_job')
  assert.equal(s.sent?.submitted_at, '2026-12-03T09:47:53.601Z')
  assert.equal(s.sent?.date_label, '3 Desember 2026')
  assert.equal(s.sent?.company, 'Insider One')
  assert.equal(s.in_progress, null)
  assert.equal(s.blocks_apply, true)
})

test('perusahaan sama posisi berbeda (UAT-065): penanda info tampil, tombol TIDAK diblokir ("Cermati" vs "Cermati.com" dan "amarbank" vs "Amar Bank")', async () => {
  const { counted } = seeded()
  const out = await appliedStatusForJobs(counted, USER, [J('5'), J('3')], NOW)

  const cermati = out[J('5')]
  assert.equal(cermati.sent?.kind, 'same_company')
  assert.equal(cermati.sent?.company, 'Cermati', 'nama yang dilihat pengguna pada kartu ini')
  assert.equal(cermati.sent?.prior_company, 'Cermati.com')
  assert.equal(cermati.sent?.prior_title, 'Software Engineer In Test Automation Testing (junior- senior level)')
  assert.equal(cermati.sent?.date_label, '4 Desember 2026')
  assert.equal(cermati.guard_applies, true)
  assert.equal(cermati.blocks_apply, false, 'UAT-065: beda posisi di perusahaan sama boleh dilamar')

  const tax = out[J('3')]
  assert.equal(tax.sent?.kind, 'same_company')
  assert.equal(tax.sent?.company, 'amarbank')
  assert.equal(tax.sent?.prior_company, 'Amar Bank', 'lamaran 29 November 2026 ke Amar Bank (lowongan privat sendiri)')
  assert.equal(tax.sent?.date_label, '29 November 2026')
  assert.equal(tax.blocks_apply, false)
})

test('persetujuan menunggu di perusahaan sama posisi berbeda (amarbank Lever): in_progress pending_approval + same_company tanpa blokir', async () => {
  const { counted } = seeded()
  const s = (await appliedStatusForJobs(counted, USER, [J('2')], NOW))[J('2')]
  assert.equal(s.in_progress?.stage, 'pending_approval')
  assert.equal(s.in_progress?.approval_id, '30000000-0000-4000-8000-000000000002')
  assert.equal(s.in_progress?.application_id, '20000000-0000-4000-8000-000000000002')
  assert.equal(s.in_progress?.expires_at, '2026-12-04T17:42:45.495Z')
  assert.equal(s.sent?.kind, 'same_company')
  assert.equal(s.blocks_apply, false, 'UAT-065: posisi berbeda di perusahaan yang sama tidak diblokir')
})

test('persetujuan pending yang sudah lewat expires_at tidak dihitung sedang menunggu; draf ready tetap dalam proses', async () => {
  const { counted } = seeded()
  const later = Date.parse('2026-12-04T18:00:00Z')
  const s = (await appliedStatusForJobs(counted, USER, [J('2')], later))[J('2')]
  assert.equal(s.in_progress?.stage, 'ready')
  assert.equal(s.in_progress?.approval_id, null)
})

test('Amartha Yogyakarta: draf siap (ready) sekaligus perusahaan pernah dilamar untuk posisi lain -> tidak diblokir', async () => {
  const { counted } = seeded()
  const s = (await appliedStatusForJobs(counted, USER, [J('8')], NOW))[J('8')]
  assert.equal(s.in_progress?.stage, 'ready')
  assert.equal(s.in_progress?.application_id, '20000000-0000-4000-8000-000000000008')
  assert.equal(s.sent?.kind, 'same_company')
  assert.equal(s.sent?.prior_title, 'Data Scientist')
  assert.equal(s.sent?.date_label, '27 November 2026')
  assert.equal(s.blocks_apply, false)
})

test('hanya draf (gitlab Greenhouse): in_progress draft, tidak diblokir', async () => {
  const { counted } = seeded()
  const s = (await appliedStatusForJobs(counted, USER, [J('9')], NOW))[J('9')]
  assert.equal(s.in_progress?.stage, 'draft')
  assert.equal(s.sent, null)
  assert.equal(s.blocks_apply, false)
})

test('lowongan sama sudah terkirim: sisa draf lama tidak ditampilkan sebagai "sedang diproses"', async () => {
  const { db, counted } = seeded()
  db.rows('ai_applications').push({ id: randomUUID(), user_id: USER, job_id: J('6'), status: 'draft', created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' })
  const s = (await appliedStatusForJobs(counted, USER, [J('6')], NOW))[J('6')]
  assert.equal(s.sent?.kind, 'same_job')
  assert.equal(s.in_progress, null)
})

// ---- selaras dengan penjaga kirim -----------------------------------------------------------------------------

test('kanal manual (LinkedIn): penanda tampil tetapi tombol tidak diblokir, karena penjaga tidak dipasang di jalur itu', async () => {
  const { counted } = seeded()
  const s = (await appliedStatusForJobs(counted, USER, [J('c')], NOW))[J('c')]
  assert.equal(s.sent?.kind, 'same_company')
  assert.equal(s.sent?.prior_company, 'GoTo Group', 'lamaran terbaru (updated_at) ke perusahaan "goto"')
  assert.equal(s.sent?.date_label, '29 November 2026', '28 Nov 19:10 UTC = 29 Nov 02:10 WIB')
  assert.equal(s.guard_applies, false)
  assert.equal(s.blocks_apply, false)
})

test('paritas penjaga (UAT-065): lowongan yang diblokir (blocks_apply=true) tepat sama dengan yang ditolak findSubmittedDuplicate', async () => {
  const { counted } = seeded()
  const out = await appliedStatusForJobs(counted, USER, allIds(), NOW)
  let checked = 0
  for (const job of fx.jobs) {
    // Lowongan privat milik pengguna lain tidak boleh dibaca pengguna ini.
    if (job.visibility === 'private' && job.created_by !== USER) continue
    const dup = await findSubmittedDuplicate(counted, USER, { jobId: job.id, company: job.company, jobTitle: job.title })
    const entry = out[job.id]
    assert.equal(Boolean(entry?.blocks_apply), Boolean(dup), `${job.company} / ${job.title}`)
    if (dup) {
      assert.equal(entry?.sent?.kind, 'same_job', `${job.company} / ${job.title}`)
      assert.equal(entry?.sent?.application_id, dup.applicationId, `${job.company} / ${job.title}`)
      assert.equal(entry?.sent?.submitted_at, dup.submittedAt, `${job.company} / ${job.title}`)
    }
    checked += 1
  }
  assert.equal(checked, fx.jobs.length - 1)
})

// ---- data per pengguna ---------------------------------------------------------------------------------------

test('data per pengguna: lamaran pengguna lain tidak menandai lowongan ini; lowongan privat orang lain tidak dibaca', async () => {
  const { counted } = seeded()
  const mine = await appliedStatusForJobs(counted, USER, [J('d'), J('e')], NOW)
  assert.deepEqual(mine, {}, 'reddit dilamar pengguna lain; J(e) privat milik pengguna lain')

  const theirs = await appliedStatusForJobs(counted, OTHER, [J('d'), J('2')], NOW)
  assert.equal(theirs[J('d')]?.sent?.kind, 'same_job')
  assert.equal(theirs[J('2')], undefined, 'draf dan persetujuan pengguna pertama tidak terlihat oleh pengguna lain')
})

test('lowongan tanpa penanda tidak ada di hasil: lamaran closed tanpa submitted_at tidak dihitung, id tak dikenal diabaikan', async () => {
  const { counted } = seeded()
  const out = await appliedStatusForJobs(counted, USER, [J('f'), J('1234'), 'bukan-uuid', randomUUID()], NOW)
  assert.deepEqual(out, {})
})

// ---- kueri dibatch ----------------------------------------------------------------------------------------------

test('tanpa N+1: jumlah kueri hanya bergantung pada jumlah potongan 100 id, bukan jumlah lowongan', async () => {
  const filler = Array.from({ length: 240 }, (_, i) => ({
    id: randomUUID(), company: `Perusahaan ${i}`, title: `Posisi ${i}`, platform_source: 'greenhouse', visibility: 'public',
    created_by: null, external_url: `https://boards.greenhouse.io/p${i}/jobs/${i}`, description: 'x',
  }))
  const small = seeded()
  await appliedStatusForJobs(small.counted, USER, allIds(), NOW)
  const big = seeded(filler)
  await appliedStatusForJobs(big.counted, USER, [...allIds(), ...filler.map((j) => j.id as string)], NOW)

  const tally = (calls: string[]) => calls.reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {})
  // 15 lowongan = 1 potongan; 255 lowongan = 3 potongan. Tiap potongan: jobs + ai_applications + approval_requests.
  // jobs di luar potongan: 1 (nama perusahaan lamaran terkirim) + 1 (deskripsi, hanya untuk lowongan bertanda terkirim).
  assert.deepEqual(tally(small.calls), { ai_applications: 2, jobs: 3, approval_requests: 1 })
  assert.deepEqual(tally(big.calls), { ai_applications: 4, jobs: 5, approval_requests: 3 })
})

test('lebih dari batas id dipotong ke MAX_APPLIED_STATUS_IDS (rute menolak dengan 400 sebelum sampai sini)', async () => {
  const { counted, calls } = seeded()
  const ids = Array.from({ length: MAX_APPLIED_STATUS_IDS + 50 }, () => randomUUID())
  assert.deepEqual(await appliedStatusForJobs(counted, USER, ids, NOW), {})
  assert.ok(calls.filter((t) => t === 'jobs').length <= 1 + Math.ceil(MAX_APPLIED_STATUS_IDS / 100))
})

test('deskripsi dibaca untuk lowongan bertanda terkirim: guard_applies ikut kanal, same_company posisi beda tidak memblokir', async () => {
  const { db, counted } = seeded()
  const row = { company: 'Cermati', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/123', visibility: 'public', created_by: null }
  db.rows('jobs').push(
    { ...row, id: J('20'), title: 'Data Engineer', description: 'Kirim CV dan portofolio ke hrd@cermati.com paling lambat Jumat.' },
    { ...row, id: J('21'), title: 'Data Analyst', description: 'Lamar lewat portal.' },
    { ...row, id: J('22'), title: 'Software Engineer In Test Automation Testing (junior- senior level)', description: 'Lamar lewat portal.' }
  )
  const out = await appliedStatusForJobs(counted, USER, [J('20'), J('21'), J('22')], NOW)
  assert.equal(out[J('20')].sent?.kind, 'same_company')
  assert.equal(out[J('20')].guard_applies, false)
  assert.equal(out[J('20')].blocks_apply, false)
  assert.equal(out[J('21')].sent?.kind, 'same_company')
  assert.equal(out[J('21')].guard_applies, true)
  assert.equal(out[J('21')].blocks_apply, false, 'beda posisi di perusahaan sama tidak memblokir')
  assert.equal(out[J('22')].sent?.kind, 'same_job', 'posisi kembar di perusahaan sama (beda job_id) tetap same_job')
  assert.equal(out[J('22')].blocks_apply, true)
})

test('guard_applies null bila tidak ada lamaran terkirim (tidak dinilai); draf saja tidak diblokir', async () => {
  const { counted } = seeded()
  const s = (await appliedStatusForJobs(counted, USER, [J('9')], NOW))[J('9')]
  assert.equal(s.sent, null)
  assert.equal(s.guard_applies, null)
  assert.equal(s.blocks_apply, false)
})

// ---- galat -------------------------------------------------------------------------------------------------------

test('galat database dilempar (rute menjawab 500), tidak pernah dijawab "tanpa penanda"', async () => {
  for (const [table, op] of [['ai_applications', 'select'], ['jobs', 'select'], ['approval_requests', 'select']] as const) {
    const { db, counted } = seeded()
    db.failOn(table, op, 'boom')
    await assert.rejects(() => appliedStatusForJobs(counted, USER, [J('2')], NOW), (e: Error) => /lookup failed/.test(e.message), `${table} gagal`)
  }
  assert.ok(DuplicateCheckError)
})
