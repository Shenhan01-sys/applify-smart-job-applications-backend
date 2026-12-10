// FILE TES: mcp/__tests__/portal-token-fallback.test.ts. Menguji mcp/shared/token-fallback.ts (fallbackTokens, searchWithTokenFallback) dan pemakaiannya di klien
// Dealls, Glints, Kalibrr, JobStreet, SmartRecruiters. Jenis: tes unit tanpa jaringan; fungsi fetch tiap klien diganti tiruan (mock).
// Cara menjalankan: `npx tsx --test mcp/__tests__/portal-token-fallback.test.ts`. Padanan Laravel: Http::fake() lalu assertSent pada tes PHPUnit/Pest.
// Bug yang dicegah: portal mencocokkan kueri sebagai satu frasa, jadi "MySQL PostgreSQL Supabase" hasilnya kosong; solusinya mencoba ulang per kata (maks. 3).
import { test } from 'node:test'  // test = pendaftar satu kasus uji bawaan Node (padanan Pest: it(...) / PHPUnit: public function test_...)
import assert from 'node:assert/strict'  // assert strict: assert.equal memakai === dan deepEqual membandingkan isi objek/array (padanan assertSame / assertEquals)
import { fallbackTokens, MAX_FALLBACK_TOKENS, searchWithTokenFallback } from '../shared/token-fallback.js'  // fungsi yang diuji: pemecah kueri jadi token dan pelaksana pencarian dengan cadangan per kata
import { DeallsMCPClient } from '../dealls/index.js'  // klien MCP Dealls asli; yang dipalsukan hanya metode fetch-nya
import { GlintsMCPClient } from '../glints/index.js'  // klien Glints asli (fetch diganti tiruan)
import { KalibrrMCPClient } from '../kalibrr/index.js'  // klien Kalibrr asli (fetch diganti tiruan)
import { JobStreetMCPClient } from '../jobstreet/index.js'  // klien JobStreet asli (fetch diganti tiruan)
import { SmartRecruitersMCPClient } from '../smartrecruiters/index.js'  // klien SmartRecruiters asli (fetch diganti tiruan)

/**
 * Portal yang mengirim kueri ke server (Dealls, Glints, Kalibrr, JobStreet) mencocokkan kueri sebagai satu frasa.
 * Kueri utuh yang kosong diulang per kata (maks. 3 permintaan tambahan) lalu digabung tanpa duplikat.
 * Semua tanpa jaringan: fetch tiap klien diganti tiruan. Data uji sintetis.
 */

// Kasus: fallbackTokens memilih maksimal 3 kata bermakna (urutan judul dulu), membuang duplikat dan stopword. Input kalimat panjang, keluaran daftar token kecil.
test('fallbackTokens: maksimal 3 token bermakna berurutan (judul dulu), tanpa duplikat; satu token tidak diulang', () => {
  assert.equal(MAX_FALLBACK_TOKENS, 3)  // batas token tambahan harus tepat 3 (mencegah banjir permintaan ke portal)
  assert.deepEqual(fallbackTokens('Security Compliance Manajemen Risiko Pemahaman Dasar ISO 27001'), ['security', 'compliance', 'manajemen'])  // kalimat panjang: hanya 3 kata pertama yang bermakna yang diambil
  assert.deepEqual(fallbackTokens('Data Analyst SQL Python Tableau'), ['data', 'analyst', 'sql'])  // 'sql' tetap lolos sebagai token karena bukan stopword
  assert.deepEqual(fallbackTokens('the Data data of Analyst'), ['data', 'analyst'])  // stopword "the/of" dan duplikat "data" dibuang
  assert.deepEqual(fallbackTokens('Prompting'), [])  // satu kata saja: tidak ada gunanya mengulang, hasil kosong
  assert.deepEqual(fallbackTokens('Engineer engineer'), [])  // kata yang sama diulang dihitung satu, jadi tidak ada token baru
  assert.deepEqual(fallbackTokens(''), [])  // string kosong menghasilkan daftar kosong
  assert.deepEqual(fallbackTokens(undefined), [])  // undefined aman, tidak melempar galat
})

// Kasus: kueri utuh yang berhasil cukup satu panggilan; kueri utuh kosong baru diulang per kata dan hasilnya digabung tanpa duplikat URL.
test('searchWithTokenFallback: kueri utuh berhasil -> satu panggilan; kosong -> per kata, gabung tanpa duplikat', async () => {
  const calls: Array<string | undefined> = []  // perekam argumen tiap panggilan fungsi pencari tiruan
  const j = (url: string) => ({ url, id: url })  // pembuat lowongan sintetis (url dan id sama) untuk fixture ringkas
  // Semua token 1 huruf: tidak ada token bermakna, jadi kueri kosong tidak memicu percobaan ulang.
  const r = await searchWithTokenFallback('a b c d', async (q) => {  // pencari tiruan dipanggil lewat searchWithTokenFallback
    calls.push(q)  // catat kueri yang diterima
    return []  // selalu kosong
  })
  assert.equal(r.mode, 'full')  // mode 'full' = kueri utuh dipakai, tidak jatuh ke mode token
  assert.deepEqual(calls, ['a b c d'])  // hanya satu panggilan terjadi

  calls.length = 0  // kosongkan rekaman panggilan untuk skenario berikutnya
  const q2: Record<string, Array<{ url: string; id: string }>> = {  // tabel jawaban tiruan per kueri: kueri utuh kosong, tiap kata punya hasil
    'aa bb cc dd': [],  // kueri utuh: kosong, memicu cadangan
    aa: [j('https://x/1')],  // kata pertama: satu lowongan
    bb: [j('https://x/1'), j('https://X/2')],  // kata kedua: satu duplikat (huruf besar beda host) dan satu baru
    cc: [j('https://x/3')],
    dd: [j('https://x/4')],
  }
  const r2 = await searchWithTokenFallback('aa bb cc dd', async (q) => {  // jalankan dengan kueri 4 kata
    calls.push(q)  // catat kueri
    return q2[q ?? ''] ?? []  // ambil jawaban dari tabel; selain itu kosong
  })
  assert.equal(r2.mode, 'tokens')  // mode 'tokens' = hasil berasal dari percobaan per kata
  assert.deepEqual(calls, ['aa bb cc dd', 'aa', 'bb', 'cc']) // paling banyak 3 kata, 'dd' tidak dicoba
  assert.deepEqual(r2.tokens, ['aa', 'bb', 'cc'])  // token yang dipakai dilaporkan apa adanya
  assert.deepEqual(r2.jobs.map((x) => x.url), ['https://x/1', 'https://X/2', 'https://x/3'])  // gabungan hasil: URL sama (x/1) hanya muncul sekali

  calls.length = 0  // reset rekaman
  const r3 = await searchWithTokenFallback('aa bb', async (q) => {  // kueri 2 kata, kali ini kueri utuh ada hasil
    calls.push(q)
    return [j('https://x/full')]
  })  // langsung mengembalikan satu lowongan
  assert.equal(r3.mode, 'full')  // tetap mode 'full'
  assert.deepEqual(calls, ['aa bb']) // kueri utuh ada hasil: tanpa permintaan tambahan
})

// Kasus galat: kegagalan satu kata diabaikan, semua kata gagal dilempar, kueri utuh yang galat tidak diulang, dan canRetry=false mematikan cadangan.
test('searchWithTokenFallback: kegagalan satu kata diabaikan, semua gagal dilempar, kueri utuh gagal tidak diulang, canRetry=false', async () => {
  const calls: Array<string | undefined> = []  // rekaman panggilan
  const ok = await searchWithTokenFallback('aa bb cc', async (q) => {  // kueri 3 kata; kata 'aa' akan gagal
    calls.push(q)
    if (q === 'aa') throw new Error('timeout')  // simulasi timeout pada satu kata
    return q === 'bb' ? [{ url: 'https://x/b', id: 'b' }] : []  // kata 'bb' memberi satu lowongan, lainnya kosong
  })
  assert.equal(ok.mode, 'tokens')  // tetap mode token meski satu kata gagal
  assert.equal(ok.jobs.length, 1)  // hasil dari kata yang berhasil tetap dipakai
  assert.deepEqual(calls, ['aa bb cc', 'aa', 'bb', 'cc'])  // semua kata tetap dicoba walau 'aa' gagal

  await assert.rejects(  // assert.rejects = harapkan promise ditolak (padanan expectException di PHPUnit)
    searchWithTokenFallback('aa bb', async (q) => {
      if (q !== 'aa bb') throw new Error(`gagal ${q}`)  // kueri utuh kosong lalu token gagal: galat token pertama dilempar
      return []
    }),
    /gagal aa/,
  )  // pesan galat harus memuat 'gagal aa'

  const fullFail: Array<string | undefined> = []  // rekaman panggilan kueri utuh yang galat
  await assert.rejects(
    searchWithTokenFallback('aa bb', async (q) => {  // kueri utuh langsung galat HTTP 500
      fullFail.push(q)
      throw new Error('HTTP 500')
    }),  // galat meneruskan pesan aslinya
    /HTTP 500/,
  )
  assert.deepEqual(fullFail, ['aa bb'])  // kueri utuh yang galat tidak diulang per kata (hemat kuota portal)

  const noRetry: Array<string | undefined> = []  // rekaman untuk kasus canRetry
  const r = await searchWithTokenFallback('aa bb', async (q) => (noRetry.push(q), []), () => false)  // argumen ketiga canRetry selalu false: cadangan per kata dilarang
  assert.equal(r.mode, 'full')  // tanpa cadangan: tetap mode 'full'
  assert.deepEqual(noRetry, ['aa bb'])  // hanya kueri utuh yang dipanggil
})

// ---- Dealls ----
// ---- Dealls ----

// Fixture Dealls: membuat dokumen lowongan sintetis dengan bentuk API Dealls asli (id, slug, role, company).
const deallsDoc = (id: string, role: string) => ({
  id,
  slug: `${role.toLowerCase().replace(/\s+/g, '-')}-${id}`,
  role,
  status: 'active',
  employmentTypes: ['fullTime'],
  workplaceType: 'onsite',
  publishedAt: '2026-11-12T00:00:00Z',
  country: { name: 'Indonesia' },
  city: { name: 'Jakarta' },
  company: { name: 'PT Uji', slug: 'pt-uji' },
})

// Pembuat klien Dealls dengan fetch palsu: mencatat parameter search/page/limit dan bisa dipaksa gagal untuk kueri tertentu (HTTP 429).
function mockDealls(byQuery: Record<string, any[]>, failOn: string[] = []) {
  const client = new DeallsMCPClient()  // klien asli, tanpa jaringan
  const calls: Array<{ search: string | null; page: string | null; limit: string | null }> = []  // rekaman parameter query tiap permintaan
  ;(client as any).fetch = async (u: string) => {  // timpa metode fetch (cast any karena properti privat)
    const q = new URL(u).searchParams  // baca query string dari URL
    const search = q.get('search')
    calls.push({ search, page: q.get('page'), limit: q.get('limit') })
    if (failOn.includes(search ?? '')) throw new Error('HTTP 429')
    const docs = byQuery[search ?? ''] ?? []  // jawaban per kueri; selain itu daftar kosong
    return { data: { docs, totalDocs: docs.length, totalPages: 1, page: 1 } }  // bentuk respons API Dealls: data.docs
  }
  return { client, calls }  // kembalikan klien dan rekaman untuk dicek tes
}

// Kasus Dealls: kueri utuh kosong diulang per kata (maks. 3); halaman dan limit ikut dalam tiap permintaan.
test('Dealls: kueri utuh kosong diulang per kata (maks. 3), digabung tanpa duplikat, halaman dan limit ikut', async () => {
  const A = deallsDoc('1', 'Database Administrator')  // dokumen A
  const B = deallsDoc('2', 'Backend Engineer')  // dokumen B
  const { client, calls } = mockDealls({ mysql: [A], postgresql: [A, B] })  // hanya kata mysql dan postgresql yang punya hasil
  const res = await client.searchJobs({ keywords: 'MySQL PostgreSQL Supabase Docker', page: 2, limit: 20 })  // cari 4 kata dengan page 2 dan limit 20
  assert.equal(res.success, true)  // pencarian sukses
  assert.deepEqual(calls.map((c) => c.search), ['MySQL PostgreSQL Supabase Docker', 'mysql', 'postgresql', 'supabase'])  // urutan: kueri utuh lalu 3 kata (kata ke-4 tidak dicoba)
  assert.ok(calls.every((c) => c.page === '2' && c.limit === '20'))  // page/limit harus sama di setiap permintaan
  assert.deepEqual(res.data.jobs.map((j: any) => j.id), ['1', '2'])  // A muncul di dua kata tetapi dihitung satu
  assert.equal(res.data.keywordMode, 'tokens')  // mode token dilaporkan
  assert.equal(res.data.totalAvailable, null)  // total tersedia tidak diketahui pada mode token
  assert.equal(res.data.total, 2)  // jumlah gabungan 2
})

// Kasus Dealls: kueri utuh ada hasil cukup satu permintaan; satu kata yang kosong tidak diulang; tanpa kata kunci, parameter search tidak dikirim.
test('Dealls: kueri utuh ada hasil -> satu permintaan; satu kata kosong -> tidak diulang; kueri kosong tanpa search', async () => {
  const A = deallsDoc('1', 'Data Analyst')
  const full = mockDealls({ 'data analyst': [A] })
  const r1 = await full.client.searchJobs({ keywords: 'data analyst' })  // cari frasa yang ada hasilnya
  assert.equal(full.calls.length, 1)  // cukup satu permintaan
  assert.equal(r1.data.keywordMode, 'full')  // mode penuh
  assert.equal(r1.data.totalAvailable, 1)  // total tersedia diketahui (1)

  const single = mockDealls({})  // klien tanpa jawaban sama sekali
  const r2 = await single.client.searchJobs({ keywords: 'Prompting' })  // kata tunggal 'Prompting'
  assert.equal(r2.success, true)  // tetap sukses (bukan galat)
  assert.equal(single.calls.length, 1)  // tidak diulang karena hanya satu token
  assert.equal(r2.data.jobs.length, 0)  // hasilnya kosong

  const none = mockDealls({})  // klien tanpa jawaban
  await none.client.searchJobs({})  // pencarian tanpa kata kunci
  assert.deepEqual(none.calls.map((c) => c.search), [null])  // parameter search bernilai null (tidak dikirim)
})

// Kasus Dealls: galat kueri utuh tidak diulang; satu kata gagal diabaikan; semua kata gagal menjadi galat berawalan 'dealls:'.
test('Dealls: galat kueri utuh tidak diulang; satu kata gagal diabaikan; semua kata gagal jadi galat', async () => {
  const failFull = mockDealls({}, ['aa bb'])  // kueri utuh 'aa bb' dipaksa gagal
  const r1 = await failFull.client.searchJobs({ keywords: 'aa bb' })
  assert.equal(r1.success, false)  // sukses=false karena galat
  assert.match(r1.error!, /^dealls: HTTP 429/)  // pesan galat diawali nama portal
  assert.equal(failFull.calls.length, 1)  // hanya satu permintaan terjadi

  const partial = mockDealls({ bb: [deallsDoc('9', 'Analyst')] }, ['aa'])  // kata 'aa' gagal tapi 'bb' punya hasil
  const r2 = await partial.client.searchJobs({ keywords: 'aa bb' })
  assert.equal(r2.success, true)  // tetap sukses
  assert.deepEqual(r2.data.jobs.map((j: any) => j.id), ['9'])  // lowongan dari kata 'bb' dipakai

  const allFail = mockDealls({}, ['aa', 'bb'])  // semua kata dan kueri utuh gagal
  const r3 = await allFail.client.searchJobs({ keywords: 'aa bb' })
  assert.equal(r3.success, false)  // sukses=false
  assert.match(r3.error!, /^dealls: /)  // pesan galat tetap berawalan 'dealls:'
})

// ---- Glints ----
// ---- Glints ----

// Fixture Glints: item lowongan sintetis berbentuk respons GraphQL searchJobsV3.
const glintsItem = (id: string, title: string) => ({
  id,
  title,
  company: { name: 'PT Uji' },
  city: { name: 'Jakarta' },
  country: { code: 'ID', name: 'Indonesia' },
  salaries: [],
  createdAt: '2026-11-20T00:00:00Z',
})
// Pembungkus respons GraphQL Glints (jobsInPage, hasMore).
const glintsPayload = (items: any[]) => ({ data: { searchJobsV3: { jobsInPage: items, hasMore: false } } })

// Kasus Glints: kueri utuh kosong diulang per SearchTerm (maks. 3); hasil digabung tanpa duplikat id.
test('Glints: kueri utuh kosong diulang per SearchTerm (maks. 3), hasil digabung tanpa duplikat', async () => {
  const client = new GlintsMCPClient()  // klien Glints asli
  const terms: string[] = []  // rekaman nilai SearchTerm tiap permintaan
  const byTerm: Record<string, any[]> = {  // jawaban tiruan per kata
    privy: [glintsItem('g1', 'Web3 Engineer')],
    wallet: [glintsItem('g1', 'Web3 Engineer'), glintsItem('g2', 'Wallet Product Manager')],
  }
  ;(client as any).fetch = async (_u: string, opts: any) => {  // fetch palsu: baca SearchTerm dari body JSON permintaan GraphQL
    const term = JSON.parse(opts.body).variables.data.SearchTerm  // ambil istilah pencarian
    terms.push(term)  // catat
    return glintsPayload(byTerm[term] ?? [])  // jawab sesuai tabel
  }
  const res = await client.searchJobs({ keywords: 'Indonesian Privy Wallet Web3', limit: 30, page: 1 })  // cari 4 kata, limit 30
  assert.equal(res.success, true)  // sukses
  assert.deepEqual(terms, ['Indonesian Privy Wallet Web3', 'indonesian', 'privy', 'wallet'])  // urutan SearchTerm: kueri utuh lalu 3 kata
  assert.deepEqual(res.data.jobs.map((j: any) => j.id), ['g1', 'g2']) // g1 muncul dua kali, dihitung sekali
  assert.equal(res.data.keywordMode, 'tokens')  // mode token
  assert.equal(res.data.via, 'fetch')  // jalur fetch biasa (bukan browser)
  assert.equal(res.data.hasMore, null)  // hasMore tidak diketahui pada mode token
})

// Kasus Glints: kueri utuh ada hasil cukup satu permintaan, dan bentuk respons lama (hasMore, via) tidak berubah.
test('Glints: kueri utuh ada hasil -> satu permintaan, bentuk respons lama (hasMore, via) tetap', async () => {
  const client = new GlintsMCPClient()  // klien Glints asli
  let n = 0  // penghitung panggilan
  ;(client as any).fetch = async () => (n++, glintsPayload([glintsItem('g1', 'Data Analyst')]))  // fetch palsu: hitung panggilan dan kembalikan satu item
  const res = await client.searchJobs({ keywords: 'data analyst' })  // cari frasa 'data analyst'
  assert.equal(n, 1)  // satu panggilan saja
  assert.equal(res.data.keywordMode, 'full')  // mode penuh
  assert.equal(res.data.hasMore, false)  // hasMore ikut dari API (false)
  assert.equal(res.data.via, 'fetch')  // via fetch
  assert.equal(res.data.jobs[0].work_type, 'on-site') // nilai enum DB tetap bawaan
  assert.equal(res.data.jobs[0].work_type_known, false)  // jenis kerja belum diketahui dari data portal
})

// Kasus Glints: jalur browser (mahal) tidak diulang per kata; galat tetap berawalan 'glints:' bila fetch dan browser dimatikan.
test('Glints: jalur browser (mahal) tidak diulang per kata; galat tetap berawalan "glints:"', async () => {
  const saved = process.env.GLINTS_BROWSER_FALLBACK  // simpan nilai env lama agar tes tidak mengotori tes lain
  delete process.env.GLINTS_BROWSER_FALLBACK  // buang env cadangan browser supaya jalur browser aktif
  try {  // try/finally agar env dipulihkan walau assert gagal
    let browserRuns = 0  // penghitung jalankan browser
    const client = new GlintsMCPClient({ browserRunner: async () => (browserRuns++, glintsPayload([])) })  // klien dengan browserRunner tiruan (tanpa Chromium sungguhan)
    ;(client as any).fetch = async () => {  // fetch biasa selalu ditolak 403
      throw new Error('HTTP 403')  // simulasi diblokir portal
    }
    const res = await client.searchJobs({ keywords: 'aa bb cc' })  // cari 3 kata
    assert.equal(res.success, true)  // sukses lewat jalur browser
    assert.equal(browserRuns, 1)  // browser hanya dijalankan sekali, tidak per kata
    assert.equal(res.data.via, 'browser')  // via browser
    assert.equal(res.data.keywordMode, 'full')  // mode penuh

    process.env.GLINTS_BROWSER_FALLBACK = 'false'  // matikan cadangan browser lewat env
    const failing = new GlintsMCPClient()  // klien baru tanpa browser runner
    ;(failing as any).fetch = async () => {  // fetch ditolak 403
      throw new Error('HTTP 403')  // simulasi diblokir
    }
    const bad = await failing.searchJobs({ keywords: 'aa bb' })  // cari 2 kata
    assert.deepEqual(bad, { success: false, error: 'glints: HTTP 403' })  // galat memakai awalan portal: 'glints: HTTP 403'

    const odd = new GlintsMCPClient()  // klien ketiga
    ;(odd as any).fetch = async () => ({ errors: [{ message: 'rate limited' }] })  // respons berisi errors GraphQL, bukan data
    const r = await odd.searchJobs({ keywords: 'aa' })  // cari satu kata
    assert.deepEqual(r, { success: false, error: 'glints: respons tidak terduga — rate limited' })  // pesan galat menyertakan alasan dari server
  } finally {
    if (saved === undefined) delete process.env.GLINTS_BROWSER_FALLBACK  // pulihkan env: hapus bila semula tidak ada
    else process.env.GLINTS_BROWSER_FALLBACK = saved  // atau kembalikan nilai lama
  }
})

// ---- Kalibrr dan JobStreet ----
// ---- Kalibrr dan JobStreet ----

// Kasus Kalibrr: kueri utuh kosong diulang per kata lewat parameter text; offset (halaman 2 x limit 50) dan country tetap sama.
test('Kalibrr: kueri utuh kosong diulang per kata lewat parameter text; offset dan country tetap', async () => {
  const client = new KalibrrMCPClient()  // klien Kalibrr asli
  const texts: Array<string | null> = []  // rekaman parameter text
  ;(client as any).fetch = async (u: string) => {  // fetch palsu membaca query string
    const q = new URL(u).searchParams  // ambil searchParams
    texts.push(q.get('text'))  // catat text
    assert.equal(q.get('country'), 'Indonesia')  // country harus Indonesia di setiap permintaan
    assert.equal(q.get('offset'), '50')  // offset 50 = (page 2 - 1) x limit 50
    const jobs = q.get('text') === 'mysql' ? [{ id: 1, name: 'DBA', slug: 'dba', company: { name: 'PT Uji', code: 'ptuji' }, description: 'MySQL', google_location: { address_components: { city: 'Jakarta', country: 'Indonesia' } } }] : []  // hanya kata 'mysql' punya satu lowongan sintetis
    return { jobs, count: jobs.length }  // bentuk respons Kalibrr: jobs dan count
  }
  const res = await client.searchJobs({ keywords: 'MySQL PostgreSQL Supabase', limit: 50, page: 2 })  // cari 3 kata, page 2, limit 50
  assert.deepEqual(texts, ['MySQL PostgreSQL Supabase', 'mysql', 'postgresql', 'supabase'])  // urutan text: utuh lalu 3 kata
  assert.equal(res.data.jobs.length, 1)  // satu lowongan hasil
  assert.equal(res.data.keywordMode, 'tokens')  // mode token
})

// Kasus JobStreet: kueri utuh kosong diulang per kata; parameter where dikirim hanya untuk satu lokasi, bukan untuk daftar kota atau 'Indonesia'.
test('JobStreet: kueri utuh kosong diulang per kata; where hanya untuk satu lokasi, tidak untuk daftar kota atau "Indonesia"', async () => {
  const item = (id: string) => ({ id, title: 'Data Analyst', advertiser: { description: 'PT Uji' }, locations: [{ label: 'Jakarta' }], teaser: 'x', workTypes: ['Full time'], listingDate: '2026-11-01T00:00:00Z' })  // pembuat item lowongan JobStreet sintetis
  const run = async (location: string | undefined, keywords = 'aa bb') => {  // fungsi bantu: jalankan pencarian dengan lokasi tertentu dan kembalikan hasil plus parameter yang terlihat
    const client = new JobStreetMCPClient()  // klien JobStreet baru per skenario
    const seen: Array<{ keywords: string | null; where: string | null }> = []  // rekaman keywords dan where
    ;(client as any).fetch = async (u: string) => {  // fetch palsu
      const q = new URL(u).searchParams  // baca query
      seen.push({ keywords: q.get('keywords'), where: q.get('where') })  // catat keywords dan where
      return { data: q.get('keywords') === 'bb' ? [item('1')] : [], totalCount: 0 }  // hanya kata 'bb' punya satu lowongan
    }
    const res = await client.searchJobs({ keywords, location })  // jalankan pencarian
    return { res, seen }  // kembalikan untuk dicek
  }

  const single = await run('Jakarta')  // satu lokasi 'Jakarta'
  assert.deepEqual(single.seen.map((s) => s.keywords), ['aa bb', 'aa', 'bb'])  // urutan keywords: utuh lalu dua kata
  assert.ok(single.seen.every((s) => s.where === 'Jakarta'))  // where = 'Jakarta' di semua permintaan
  assert.equal(single.res.data.jobs.length, 1)  // satu lowongan hasil
  assert.equal(single.res.data.keywordMode, 'tokens')  // mode token

  const multi = await run('Yogyakarta, Jakarta, Medan')  // daftar tiga kota
  assert.ok(multi.seen.every((s) => s.where === null), 'daftar beberapa kota tidak dikirim sebagai where')  // where harus null: daftar kota tidak dipahami portal sebagai satu lokasi
  const country = await run('Indonesia')  // lokasi hanya nama negara
  assert.ok(country.seen.every((s) => s.where === null))  // where null juga: 'Indonesia' berarti seluruh negara
  const qualified = await run('Jakarta, Indonesia') // satu kota dengan keterangan negara: perilaku lama
  assert.ok(qualified.seen.every((s) => s.where === 'Jakarta, Indonesia'))  // where diteruskan apa adanya (perilaku lama dipertahankan)
})

// ---- SmartRecruiters ----
// ---- SmartRecruiters ----

// Fixture SmartRecruiters: posting sintetis (id, nama, kota, negara) berbentuk respons API publik.
const srPosting = (id: string, name: string, city: string, country: string) => ({
  id,
  name,
  company: { identifier: 'acme', name: 'Acme' },
  location: { city, country, fullLocation: `${city}, ${country}`, remote: false },
  releasedDate: '2026-11-01T00:00:00Z',
  typeOfEmployment: { label: 'Full-time' },
  department: { label: 'Tech' },
})

// Kasus SmartRecruiters: lowongan difilter lokasi dan diurutkan skor kata kunci DULU, baru dipotong N teratas, bukan N pertama dari API.
test('SmartRecruiters: filter lokasi dan urut skor dulu, baru dipotong ke N teratas (bukan N pertama dari API)', async () => {
  const client = new SmartRecruitersMCPClient()  // klien asli
  ;(client as any).fetch = async (u: string) => {  // fetch palsu: daftar posting dan detail
    if (u.includes('/postings?')) {  // permintaan daftar posting
      return {  // bentuk respons daftar
        content: [
          srPosting('s1', 'Data Analyst', 'Singapore', 'Singapore'),  // tiga posting Singapura (muncul duluan menurut urutan API)
          srPosting('s2', 'Data Analyst', 'Singapore', 'Singapore'),
          srPosting('s3', 'Data Scientist', 'Singapore', 'Singapore'),
          srPosting('j1', 'Accountant', 'Jakarta', 'Indonesia'),  // empat posting Jakarta (yang benar-benar cocok lokasi)
          srPosting('j2', 'SQL Developer', 'Jakarta', 'Indonesia'),
          srPosting('j3', 'Data Analyst', 'Jakarta', 'Indonesia'),
          srPosting('j4', 'Data Analyst SQL', 'Jakarta', 'Indonesia'),
        ],
      }
    }
    return {} // detail: tanpa jobAd, deskripsi ringkasan judul dibiarkan
  }
  const res = await client.searchJobs({ company: 'acme', keywords: 'Data Analyst SQL Tableau', location: 'Indonesia', limit: 2 })  // cari di perusahaan acme, lokasi Indonesia, limit 2
  assert.equal(res.success, true)  // sukses
  // Dulu: 2 pertama cocok kata kunci menurut urutan API = s1, s2 (Singapore) -> dibuang aggregator -> 0 hasil.
  assert.deepEqual(res.data.jobs.map((j: any) => j.id), ['j4', 'j3'])  // hasil: j4 (skor tertinggi) lalu j3, keduanya Jakarta
  assert.equal(res.data.totalOnBoard, 7)  // total di papan = 7 posting

  // Tanpa lokasi: Singapore ikut dan urutan murni menurut skor kata kunci (stabil untuk skor sama).
  const anywhere = await client.searchJobs({ company: 'acme', keywords: 'Data Analyst SQL Tableau', limit: 3 })  // tanpa lokasi, limit 3
  assert.deepEqual(anywhere.data.jobs.map((j: any) => j.id), ['j4', 's1', 's2'])  // Singapura ikut; urutan murni skor, stabil untuk skor sama
})
