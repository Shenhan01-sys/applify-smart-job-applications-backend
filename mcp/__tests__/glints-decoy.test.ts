// FILE TES: mcp/__tests__/glints-decoy.test.ts. Menguji klien Glints (mcp/glints/index.ts): deteksi balasan umpan dan jalur cadangan lewat browser.
// Jenis: tes unit tanpa jaringan; fetch dan browser dipalsukan. Cara menjalankan: `npx tsx --test mcp/__tests__/glints-decoy.test.ts`.
// Masalah yang dicegah: Glints membalas HTTP 200 berisi lowongan umpan yang sama untuk kata kunci apa pun, sehingga pengguna melihat hasil salah.
import test from 'node:test'  // test default export (bentuk lain impor node:test)
import assert from 'node:assert/strict'  // assert strict
import { GlintsMCPClient, isGlintsDecoy } from '../glints/index.js'  // klien Glints dan fungsi pendeteksi umpan

// Uji 1 Des 2026: fetch server-ke-server ke GraphQL Glints mendapat 200, tetapi `SearchTerm` diabaikan. Untuk kueri apa pun
// ("Data Analyst", "MySQL", "Prompting") balasannya empat lowongan umpan yang sama. Dari halaman glints.com hasilnya benar.

// Pabrik: satu lowongan palsu berbentuk respons GraphQL Glints.
const item = (id: string, title: string) => ({
  id,
  title,
  company: { name: 'PT Contoh', brandName: null },
  city: { name: 'Jakarta' },
  country: { code: 'ID', name: 'Indonesia' },
  salaries: [],
  createdAt: '2026-11-30T00:00:00Z',
})
// Dua lowongan umpan (tidak berkaitan dengan kueri) dan dua lowongan relevan untuk kueri "Data Analyst".
const DECOY = [item('d1', 'DESK COLLECTION BANK MANDIRI PENEMPATAN JAKARTA PUSAT'), item('d2', 'CALL CENTER PENEMPATAN YOGYAKARTA (INTERNSHIP)')]
const RELEVANT = [item('r1', 'Data Analyst'), item('r2', 'Senior Data Analyst')]
// Pembungkus respons GraphQL: data.searchJobsV3.jobsInPage berisi daftar lowongan.
const gql = (list: unknown[]) => ({ data: { searchJobsV3: { jobsInPage: list, hasMore: false } } })

// TES: isGlintsDecoy benar hanya bila ada kata kunci dan lowongan tetapi tidak satu pun judul memuat token kata kunci.
test('isGlintsDecoy: ada kata kunci dan lowongan, tetapi tidak satu pun judul memuat tokennya', () => {
  const asJobs = (list: ReturnType<typeof item>[]) => list.map((x) => ({ title: x.title }) as any)  // ubah daftar jadi objek ber-judul saja
  assert.equal(isGlintsDecoy(asJobs(DECOY), 'Data Analyst'), true)  // lowongan umpan: terdeteksi umpan
  assert.equal(isGlintsDecoy(asJobs(RELEVANT), 'Data Analyst'), false)  // lowongan relevan: bukan umpan
  // Satu token cocok sudah cukup (kueri profil multi-kata).
  assert.equal(isGlintsDecoy(asJobs(RELEVANT), 'Data Python Tableau'), false)  // cukup satu token cocok (kueri profil multi-kata)
  assert.equal(isGlintsDecoy(asJobs(DECOY), ''), false, 'tanpa kata kunci bukan umpan')  // tanpa kata kunci tidak bisa dibilang umpan
  assert.equal(isGlintsDecoy([], 'Data Analyst'), false, 'hasil kosong bukan umpan')  // hasil kosong bukan umpan
})

// TES: bila fetch memberi umpan, klien memakai jalur browser dan mengembalikan hasilnya.
test('Glints: balasan fetch umpan -> jalur browser dipakai dan hasilnya dikembalikan', async () => {
  let browserCalls = 0  // penghitung pemanggilan browser
  const client = new GlintsMCPClient({  // klien dengan browserRunner palsu (menggantikan Chromium sungguhan)
    browserRunner: async () => {
      browserCalls++  // catat pemanggilan
      return gql(RELEVANT)  // browser memberi lowongan relevan
    },
  })
  ;(client as any).fetch = async () => gql(DECOY)  // ganti fetch klien (tipe any karena field protected) agar memberi umpan
  const res = await client.searchJobs({ keywords: 'Data Analyst' })  // cari "Data Analyst"
  assert.equal(res.success, true)  // sukses
  assert.equal(browserCalls, 1)  // browser dipanggil tepat sekali
  assert.equal(res.data.via, 'browser')  // sumber hasil ditandai 'browser'
  assert.deepEqual(  // judul hasil adalah dua lowongan relevan
    res.data.jobs.map((j: any) => j.title),
    ['Data Analyst', 'Senior Data Analyst'],
  )
})

// TES: balasan fetch yang relevan tidak memicu browser (hemat sumber daya).
test('Glints: balasan fetch yang relevan tidak memicu browser', async () => {
  let browserCalls = 0  // penghitung pemanggilan
  const client = new GlintsMCPClient({  // klien dengan browser palsu
    browserRunner: async () => {
      browserCalls++
      return gql([])
    },
  })
  ;(client as any).fetch = async () => gql(RELEVANT)  // fetch memberi lowongan relevan
  const res = await client.searchJobs({ keywords: 'Data Analyst' })  // cari
  assert.equal(browserCalls, 0)  // browser tidak dipanggil
  assert.equal(res.data.via, 'fetch')  // sumber hasil 'fetch'
  assert.equal(res.data.jobs.length, 2)  // dua lowongan
})

// TES: bila browser gagal saat balasan umpan, hasil fetch tetap dikembalikan (agregator yang menyaringnya).
test('Glints: browser gagal saat balasan umpan -> hasil fetch tetap dikembalikan (filter agregator membuangnya)', async () => {
  const client = new GlintsMCPClient({  // klien dengan browser yang melempar error
    browserRunner: async () => {
      throw new Error('chromium tidak ada')  // meniru Chromium tidak terpasang
    },
  })
  ;(client as any).fetch = async () => gql(DECOY)  // fetch memberi umpan
  const res = await client.searchJobs({ keywords: 'Data Analyst' })  // cari
  assert.equal(res.success, true)  // tetap sukses
  assert.equal(res.data.via, 'fetch')  // sumber hasil 'fetch'
  assert.equal(res.data.jobs.length, 2)  // umpan dikembalikan apa adanya
})

// TES: GLINTS_BROWSER_FALLBACK=false mematikan jalur browser untuk balasan umpan.
test('Glints: GLINTS_BROWSER_FALLBACK=false mematikan jalur browser untuk balasan umpan', async () => {
  const prev = process.env.GLINTS_BROWSER_FALLBACK  // simpan nilai env lama untuk dipulihkan
  process.env.GLINTS_BROWSER_FALLBACK = 'false'  // matikan fallback lewat env
  try {  // try/finally memastikan env dipulihkan walau tes gagal
    let browserCalls = 0  // penghitung
    const client = new GlintsMCPClient({  // klien dengan browser palsu
      browserRunner: async () => {
        browserCalls++
        return gql(RELEVANT)
      },
    })
    ;(client as any).fetch = async () => gql(DECOY)  // fetch memberi umpan
    await client.searchJobs({ keywords: 'Data Analyst' })  // cari
    assert.equal(browserCalls, 0)  // browser tidak boleh dipanggil
  } finally {  // pulihkan env
    if (prev === undefined) delete process.env.GLINTS_BROWSER_FALLBACK  // jika dulu tidak ada: hapus
    else process.env.GLINTS_BROWSER_FALLBACK = prev  // jika dulu ada: kembalikan
  }
})
