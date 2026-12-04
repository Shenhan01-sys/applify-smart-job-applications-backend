import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * Integrasi UAT-023 / REQ-038: POST /api/jobs/applied-status pada server backend sungguhan (authMiddleware, rute, klien
 * supabase-js) terhadap Supabase tiruan strik. Data = baris production yang disamarkan (fixtures/uat023-applied-status.json).
 * Yang dibuktikan: butuh token, hanya data pengguna itu, kueri tidak ditolak skema, penanda sama dengan aturan penjaga
 * (409 already_applied pada Setujui), dan penjaga tetap menolak untuk lowongan yang sama.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, USER_B, future } = h

const fx = JSON.parse(readFileSync(new URL('../fixtures/uat023-applied-status.json', import.meta.url), 'utf8')) as {
  user_id: string
  other_user_id: string
  jobs: Array<Record<string, any>>
  ai_applications: Array<Record<string, any>>
  approval_requests: Array<Record<string, any>>
}
const J = (n: string) => `10000000-0000-4000-8000-${n.padStart(12, '0')}`
/** Id fixture diganti id pengguna uji harness; selebihnya apa adanya. */
const swapUser = (id: unknown) => (id === fx.user_id ? USER_A.id : id === fx.other_user_id ? USER_B.id : id)

function seedAll() {
  // `visibility` dan `created_by` belum ada di skema SQL non-DRAFT yang dibaca Supabase tiruan: kode produksi harus
  // jatuh ke kueri tanpa kolom itu (isMissingVisibilityColumnError), seperti sebelum migrasi privat dijalankan.
  for (const { _sintetis, visibility, created_by, ...job } of fx.jobs) fake.seed('jobs', job)
  for (const a of fx.ai_applications) fake.seed('ai_applications', { ...a, user_id: swapUser(a.user_id), cover_letter: 'Surat uji' })
  for (const r of fx.approval_requests) {
    fake.seed('approval_requests', {
      id: r.id, user_id: swapUser(r.user_id), job_id: r.job_id, application_id: r.application_id, job_title: 'Senior Product Owner',
      company: r.company, platform: 'lever', cover_letter: 'Surat uji', status: 'pending', expires_at: future(),
    })
  }
}

beforeEach(() => {
  fake.reset()
  seedAll()
})
after(async () => {
  await fake.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()
})

const status = (ids: unknown, user: { token: string } | null = USER_A) =>
  api('POST', '/api/jobs/applied-status', { user, body: { job_ids: ids } })

test('tanpa token atau token palsu: 401', async () => {
  assert.equal((await status([J('6')], null)).status, 401)
  assert.equal((await status([J('6')], { token: 'token-palsu' })).status, 401)
})

test('masukan salah: job_ids bukan daftar = 400, lebih dari 300 = 400, daftar kosong = 200 kosong', async () => {
  const bad = await api('POST', '/api/jobs/applied-status', { body: { job_ids: 'x' } })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.code, 'invalid_job_ids')
  const none = await api('POST', '/api/jobs/applied-status', { body: {} })
  assert.equal(none.status, 400)
  const many = await status(Array.from({ length: 301 }, (_, i) => J(i.toString(16))))
  assert.equal(many.status, 400)
  assert.equal(many.body.code, 'too_many_job_ids')
  const empty = await status([])
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body, { statuses: {} })
})

test('satu panggilan untuk seluruh daftar: penanda sama dengan data production yang disamarkan', async () => {
  const ids = fx.jobs.map((j) => j.id as string)
  const res = await status(ids)
  assert.equal(res.status, 200, res.text)
  const s = res.body.statuses as Record<string, any>

  assert.equal(s[J('6')].sent.kind, 'same_job', 'Insider One terkirim 3 Des')
  assert.equal(s[J('6')].sent.date_label, '3 Desember 2026')
  assert.equal(s[J('6')].blocks_apply, true)

  assert.equal(s[J('5')].sent.kind, 'same_company', 'Cermati vs Cermati.com')
  assert.equal(s[J('5')].sent.prior_company, 'Cermati.com')
  assert.equal(s[J('5')].sent.date_label, '4 Desember 2026')

  assert.equal(s[J('2')].in_progress.stage, 'pending_approval', 'persetujuan amarbank menunggu di /approvals')
  assert.equal(s[J('2')].in_progress.approval_id, '30000000-0000-4000-8000-000000000002')
  assert.equal(s[J('9')].in_progress.stage, 'draft')
  assert.equal(s[J('8')].in_progress.stage, 'ready')
  assert.equal(s[J('8')].sent.kind, 'same_company')

  assert.equal(s[J('c')].blocks_apply, false, 'LinkedIn: kanal manual, penjaga tidak dipasang')
  assert.equal(s[J('c')].guard_applies, false)
  assert.equal(s[J('f')], undefined, 'closed tanpa submitted_at tidak terhitung')
  assert.equal(s[J('d')], undefined, 'reddit dilamar pengguna lain')
})

test('data per pengguna: pengguna B tidak melihat lamaran, draf, atau persetujuan pengguna A, dan sebaliknya', async () => {
  const a = await status([J('6'), J('2'), J('d')], USER_A)
  assert.deepEqual(Object.keys(a.body.statuses).sort(), [J('2'), J('6')].sort())
  const b = await status([J('6'), J('2'), J('d')], USER_B)
  assert.deepEqual(Object.keys(b.body.statuses), [J('d')])
  assert.equal(b.body.statuses[J('d')].sent.kind, 'same_job')
})

test('penanda dan penjaga searah (UAT-065): beda posisi di perusahaan sama (amarbank) tidak diblokir dan Setujui berhasil; posisi sama tetap 409', async () => {
  // amarbank (Senior Product Owner) berbeda posisi dari Amar Bank yang pernah dilamar -> tidak diblokir, Setujui 200.
  const marked = (await status([J('2')])).body.statuses[J('2')]
  assert.equal(marked.sent.kind, 'same_company')
  assert.equal(marked.blocks_apply, false)
  const approveDiff = await api('POST', `/api/approvals/${marked.in_progress.approval_id}/approve`, { body: {} })
  assert.equal(approveDiff.status, 200, approveDiff.text)
  assert.equal(fake.rows('automation_queue').length, 1)

  // Lowongan yang sama (Insider One J('6')) tetap diblokir 409 already_applied saat Setujui.
  const sameApprovalId = '30000000-0000-4000-8000-000000000066'
  fake.seed('approval_requests', {
    id: sameApprovalId, user_id: USER_A.id, job_id: J('6'), application_id: '20000000-0000-4000-8000-000000000066',
    job_title: 'Software Engineer - (AI Native)', company: 'Insider One', platform: 'lever',
    cover_letter: 'Surat uji', status: 'pending', expires_at: future(),
  })
  const markedSame = (await status([J('6')])).body.statuses[J('6')]
  assert.equal(markedSame.blocks_apply, true)
  const approveSame = await api('POST', `/api/approvals/${sameApprovalId}/approve`, { body: {} })
  assert.equal(approveSame.status, 409, approveSame.text)
  assert.equal(approveSame.body.code, 'already_applied')
  assert.equal(fake.rows('automation_queue').length, 1)
})

test('kueri dibatch di HTTP sungguhan: 200 lowongan tetap hanya segelintir kueri, tanpa satu pun yang ditolak skema', async () => {
  const filler = Array.from({ length: 185 }, (_, i) => ({
    id: `40000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, company: `Perusahaan ${i}`, title: `Posisi ${i}`,
    platform_source: 'greenhouse', external_url: `https://boards.greenhouse.io/p${i}/jobs/${i}`, description: 'x',
  }))
  fake.seed('jobs', filler)
  fake.requests.length = 0
  const ids = [...fx.jobs.map((j) => j.id as string), ...filler.map((j) => j.id)]
  assert.equal(ids.length, 200)
  const res = await status(ids)
  assert.equal(res.status, 200, res.text)

  const rest = fake.requests.filter((r) => r.table && r.op === 'select' && r.table !== 'users')
  const perTable = rest.reduce<Record<string, number>>((m, r) => ((m[r.table!] = (m[r.table!] ?? 0) + 1), m), {})
  // 200 id = 2 potongan. jobs: 2 (diminta) + 2 percobaan ulang tanpa kolom visibility (skema tiruan belum memuat kolom privat)
  // + 1 (nama perusahaan lamaran terkirim) + 1 (deskripsi lowongan bertanda terkirim); ai_applications: 1 (terkirim) + 2 (draf);
  // approval_requests: 2. Di production kolom visibility ada, jadi tanpa percobaan ulang.
  assert.ok((perTable.ai_applications ?? 0) <= 3, JSON.stringify(perTable))
  assert.ok((perTable.approval_requests ?? 0) <= 2, JSON.stringify(perTable))
  assert.ok((perTable.jobs ?? 0) <= 6, JSON.stringify(perTable))
  assert.ok(rest.length <= 11, `${rest.length} kueri untuk 200 lowongan`)
  assert.ok(fake.requests.every((r) => r.status < 400 || r.op === 'select'), 'tidak ada kueri tulis yang gagal')
})
