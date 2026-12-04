// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from './helpers/fakeDb.ts'
import { enrichJob, hasRealRequirements, isDetailComplete, parseJobPage, requirementsList } from '../services/job-detail.service.ts'
import { BITHEALTH_ANALYST_KEY, BITHEALTH_AI_KEY, DEXA_KEY, fakePortalFetch, pageHtml, prodRows, withState } from './helpers/deallsBl005.ts'

/**
 * BL-005 dan BL-022: enrichJob dengan halaman Dealls ASLI (diambil 4 Des 2026) dan baris jobs production asli.
 *  - Halaman nyata memberi syarat dan deskripsi panjang untuk lowongan yang di production hanya berisi ringkasan.
 *  - Penanda jobs.detail_state hanya ditulis bila kolomnya ada di baris (sesudah migrasi); sebelumnya tidak pernah.
 */

const [DEXA, ANALYST, SENIOR_AI] = prodRows

const run = async (row: Record<string, any>, portal = fakePortalFetch(), db = new FakeDb({ jobs: [row] })) => {
  const res = await enrichJob(db as any, row.id, { fetchImpl: portal.impl })
  return { res, db, portal, stored: db.rows('jobs')[0] }
}

test('halaman nyata Dexa: syarat dibaca dari halaman, bukan tag "QA Automation"; deskripsi melewati 600 karakter', async () => {
  // Production: description 68 karakter, requirements ["QA Automation"] (tag dari hasil pencarian).
  assert.equal(DEXA.description.length, 68)
  assert.equal(isDetailComplete(DEXA), false)
  const { res, stored } = await run(withState(DEXA, 'pending'))
  assert.equal(res.enriched, true)
  assert.equal(res.reason, 'detail lowongan diperbarui')
  const reqs = requirementsList(stored.requirements)
  assert.equal(reqs.length, 7)
  assert.ok(!reqs.includes('QA Automation'))
  assert.ok(reqs.includes('Strong knowledge with programming language and algorithm (PHP, CSS, Javascript, MySQL database, Java)'))
  assert.ok(stored.description.length >= 600, `deskripsi ${stored.description.length}`)
  assert.match(stored.description, /Kualifikasi\n/)
  assert.equal(hasRealRequirements(reqs), true)
  assert.equal(isDetailComplete(stored), true)
  assert.equal(stored.detail_state, 'complete')
})

test('BL-022: BitHealth Associate Data Analyst (skills kosong di pencarian, requirements []) mendapat 5 syarat dari halaman', async () => {
  assert.deepEqual(ANALYST.requirements, [])
  const { res, stored } = await run(withState(ANALYST, 'pending'), fakePortalFetch())
  assert.equal(res.enriched, true)
  const reqs = requirementsList(stored.requirements)
  assert.equal(reqs.length, 5)
  assert.ok(reqs.includes('Proficiency in SQL (BigQuery, PostgreSQL, SQLServer).'))
  assert.ok(reqs.includes('Experience with data visualization tools (Power BI, Looker, Super Set).'))
  assert.ok(stored.description.length >= 600)
  assert.equal(stored.detail_state, 'complete')
})

test('BitHealth Senior AI Engineer: tag "Business Analyst" diganti 7 syarat nyata (Python, TensorFlow, PyTorch, AWS, ...)', async () => {
  const { stored } = await run(withState(SENIOR_AI, 'pending'))
  const reqs = requirementsList(stored.requirements)
  assert.equal(reqs.length, 7)
  assert.ok(!reqs.includes('Business Analyst'))
  assert.match(reqs.join('\n'), /Python and ML frameworks \(e\.g\., TensorFlow, PyTorch, Scikit-learn\)/)
  assert.ok(stored.description.length >= 1000)
})

test('skema sebelum migrasi (baris tanpa kolom detail_state): isi lowongan diperbarui, kolom detail_state TIDAK ditulis', async () => {
  assert.ok(!('detail_state' in DEXA), 'baris production asli belum punya kolomnya')
  const { res, db, stored } = await run(DEXA)
  assert.equal(res.enriched, true)
  assert.equal(db.writes.length, 1)
  assert.ok(!('detail_state' in (db.writes[0].payload as object)), 'kolom yang belum ada tidak boleh ikut dikirim')
  assert.ok(!('detail_state' in stored))
  assert.equal(stored.requirements.length, 7)
})

test('cache schema lama menolak detail_state: isi dan penutupan tetap tersimpan setelah mengulang tanpa penanda', async () => {
  for (const status of [200, 404]) {
    const row = withState(DEXA, 'pending')
    const db = new FakeDb({ jobs: [row] })
    const rejected: unknown[] = []
    const client = {
      from(table: string) {
        const query = db.from(table)
        return {
          select: query.select.bind(query),
          update(patch: Record<string, unknown>) {
            if (!('detail_state' in patch)) return query.update(patch)
            rejected.push(patch.detail_state)
            const error = { code: 'PGRST204', message: "Could not find the 'detail_state' column of 'jobs' in the schema cache" }
            return { eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error }) }) }) }
          },
        }
      },
    }
    const portal = fakePortalFetch({ status: { [DEXA_KEY]: status } })
    const res = await enrichJob(client as any, row.id, { fetchImpl: portal.impl })
    const stored = db.rows('jobs')[0]
    assert.deepEqual(rejected, [status === 200 ? 'complete' : 'unavailable'])
    assert.equal(db.writes.length, 1)
    assert.ok(!('detail_state' in (db.writes[0].payload as object)))
    assert.equal(stored.detail_state, 'pending')
    if (status === 200) {
      assert.equal(res.enriched, true)
      assert.equal(stored.requirements.length, 7)
    } else {
      assert.equal(stored.status, 'closed')
    }
  }
})

test('gagal sementara (HTTP 500): tidak ada tulisan sama sekali dan penanda tetap pending, dicoba lagi lain kali', async () => {
  const portal = fakePortalFetch({ status: { [DEXA_KEY]: 500 } })
  const { res, db, stored } = await run(withState(DEXA, 'pending'), portal)
  assert.equal(res.enriched, false)
  assert.equal(res.reason, 'gagal mengambil detail')
  assert.equal(db.writes.length, 0)
  assert.equal(stored.detail_state, 'pending')
  assert.deepEqual(stored.requirements, ['QA Automation'])
})

test('halaman 404: lowongan ditutup dan ditandai unavailable dalam SATU tulisan; tanpa kolom, tulisan tetap hanya status', async () => {
  const withCol = await run(withState(DEXA, 'pending'), fakePortalFetch({ status: { [DEXA_KEY]: 404 } }))
  assert.equal(withCol.res.reason, 'lowongan sudah ditutup di situs asal')
  assert.equal(withCol.stored.status, 'closed')
  assert.equal(withCol.stored.detail_state, 'unavailable')
  assert.equal(withCol.db.writes.length, 1)

  const noCol = await run(DEXA, fakePortalFetch({ status: { [DEXA_KEY]: 404 } }))
  assert.equal(noCol.stored.status, 'closed')
  assert.ok(!('detail_state' in (noCol.db.writes[0].payload as object)))
})

test('halaman terbaca tetapi bukan lowongan yang dikenali: unavailable (tulisan penanda saja), isi lowongan tidak berubah', async () => {
  const portal = fakePortalFetch({ html: { [BITHEALTH_ANALYST_KEY]: '<html><head></head><body>Tidak ada data lowongan</body></html>' } })
  const { res, db, stored } = await run(withState(ANALYST, 'pending'), portal)
  assert.equal(res.enriched, false)
  assert.equal(res.reason, 'detail tidak ditemukan')
  assert.equal(stored.detail_state, 'unavailable')
  assert.deepEqual(db.writes.map((w) => w.payload), [{ detail_state: 'unavailable' }])
  assert.equal(stored.description, ANALYST.description)
})

test('baris sudah lengkap tetapi masih pending: halaman dibaca sekali, penanda jadi complete; sesudah itu tidak ada tulisan lagi', async () => {
  const done = (await run(withState(DEXA, 'pending'))).stored
  const db = new FakeDb({ jobs: [withState({ ...done }, 'pending')] })
  const portal = fakePortalFetch()
  const first = await enrichJob(db as any, done.id, { fetchImpl: portal.impl })
  assert.equal(first.enriched, false)
  assert.equal(first.reason, 'sudah lengkap')
  assert.equal(db.rows('jobs')[0].detail_state, 'complete')
  assert.equal(db.writes.length, 1)
  const second = await enrichJob(db as any, done.id, { fetchImpl: portal.impl })
  assert.equal(second.reason, 'sudah lengkap')
  assert.equal(db.writes.length, 1, 'sudah complete: tanpa tulisan')
})

test('halaman tanpa bagian syarat (syarat memang kosong): complete, bukan dicoba terus. Bentuk asli, requirements dikosongkan', async () => {
  const noReq = pageHtml(BITHEALTH_AI_KEY, (nd) => {
    const job = nd.props.pageProps.dehydratedState.queries[0].state.data
    job.requirements = null
  })
  const portal = fakePortalFetch({ html: { [BITHEALTH_AI_KEY]: noReq } })
  const first = await run(withState(SENIOR_AI, 'pending'), portal)
  // Deskripsi dari tanggung jawab terisi; syarat tag lama dibiarkan karena halaman tidak punya penggantinya.
  assert.equal(first.res.enriched, true)
  assert.ok(first.stored.description.length >= 600)
  assert.equal(first.stored.detail_state, 'complete')
  assert.deepEqual(first.stored.requirements, ['Business Analyst'])
  // Panggilan kedua: tidak ada yang baru, penanda sudah complete, tanpa tulisan.
  const before = first.db.writes.length
  const again = await enrichJob(first.db as any, SENIOR_AI.id, { fetchImpl: portal.impl })
  assert.equal(again.enriched, false)
  assert.equal(again.reason, 'tidak ada data baru')
  assert.equal(first.db.writes.length, before)
})

test('gagal menyimpan penanda (galat update) tidak melempar dan tidak mengubah hasil', async () => {
  const done = (await run(withState(DEXA, 'pending'))).stored
  const db = new FakeDb({ jobs: [withState({ ...done }, 'pending')] })
  db.failOn('jobs', 'update', 'boom')
  const res = await enrichJob(db as any, done.id, { fetchImpl: fakePortalFetch().impl })
  assert.equal(res.status, 'ok')
  assert.equal(res.enriched, false)
  assert.equal(res.reason, 'sudah lengkap')
  assert.equal(db.rows('jobs')[0].detail_state, 'pending')
})

test('parseJobPage dengan halaman nyata: tiga lowongan menghasilkan syarat bukan kosong (data masukan skor di kartu)', () => {
  for (const [key, n] of [[DEXA_KEY, 7], [BITHEALTH_ANALYST_KEY, 5], [BITHEALTH_AI_KEY, 7]] as const) {
    const d = parseJobPage('dealls', pageHtml(key))
    assert.ok(d, key)
    assert.equal(d!.requirements.length, n, key)
    assert.ok(d!.descriptionText.length >= 600, key)
  }
})
