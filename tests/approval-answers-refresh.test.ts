// Tes integrasi untuk GET /api/approvals/pending dan GET /api/approvals/:id (api/routes/approval.ts) dan fungsi refreshApprovalAnswers (services/approval-answers.service.ts).
// Yang dijamin: kartu jawaban yang tersimpan disegarkan dari data pengguna terbaru saat dibaca, tanpa memanggil model AI dan tanpa merusak kartu lain.
// Basis data dipalsukan dengan FakeDb (tabel di memori), jadi tidak menyentuh Supabase asli. Padanan Laravel: Pest/PHPUnit feature test dengan RefreshDatabase dan factory.
// Jalankan: npx tsx --test tests/approval-answers-refresh.test.ts
import { test, beforeEach } from 'node:test'  // node:test: test runner bawaan Node (padanan PHPUnit); beforeEach jalan sebelum tiap tes
import assert from 'node:assert/strict'  // assert/strict: assert.equal memakai === (padanan assertSame di PHPUnit)
import Fastify from 'fastify'  // Fastify: framework HTTP backend; di tes dipakai lewat app.inject (permintaan palsu tanpa jaringan)
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: tabel Supabase palsu di memori (padanan database sqlite in-memory)
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // Layanan AI diimpor supaya fungsi generateAnswer bisa diganti dengan penjaga
import { formAutofillService } from '../services/form-autofill.service.ts'  // Layanan pengisi formulir, diimpor untuk konsistensi dengan modul yang dites
import { approvalRoutes } from '../api/routes/approval.ts'  // Plugin route persetujuan yang dites
import {
  EXPERIENCE_QUESTION,  // Teks pertanyaan kartu pengalaman
  buildApprovalAnswers,  // Membuat kartu jawaban awal saat persetujuan dibuat
  flagExperienceMismatch,  // Menandai kartu pengalaman bila surat lamaran menyebut angka berbeda dari profil
  refreshApprovalAnswers,  // Menyegarkan kartu lama dengan data terbaru
  sameAnswers,  // Membandingkan dua daftar kartu tanpa peduli urutan kunci
  type ApprovalAnswer,  // Tipe satu kartu jawaban
} from '../services/approval-answers.service.ts'  // Sumber impor: ../services/approval-answers.service.ts

/**
 * UAT-050 (3 Desember 2026, jalan buntu): pengguna menyimpan desired_salary 10000000 di /profile, membuka lagi persetujuan
 * pending, dan kartu "Ekspektasi gaji" masih kosong, karena GET /api/approvals/pending dan GET /api/approvals/:id
 * mengembalikan salinan yang disimpan saat persetujuan dibuat. Bentuk data di bawah dari baris production: pengaturan
 * {desired_salary: 10000000, notice_period: null, require_visa: 'No'} dan kartu tersimpan dengan jawaban kosong
 * {answer: '', source: 'default', confidence: 0, needs_review: true}.
 */

// Model tidak boleh dipanggil saat persetujuan dibaca: setiap panggilan dihitung dan menggagalkan tes yang memeriksanya.
let aiCalls = 0  // Penghitung panggilan AI; tes memastikan nilainya tetap 0
beforeEach(() => {  // Sebelum setiap tes: reset penghitung dan ganti generateAnswer
  aiCalls = 0
  ;(aiPipelineService as any).generateAnswer = async () => {  // Mengganti fungsi AI asli dengan penjaga (mock): bila dipanggil, tes gagal
    aiCalls++  // Setiap panggilan dihitung
    throw new Error('real AI call blocked in tests')  // Melempar galat supaya panggilan AI tidak diam-diam lolos
  }
})

const U1 = '11111111-1111-4111-8111-111111111111'  // ID pengguna uji pertama (UUID tetap)
const U2 = '99999999-9999-4999-8999-999999999999'  // ID pengguna lain, untuk tes isolasi data
const AP1 = '22222222-2222-4222-8222-222222222222'  // ID persetujuan pertama
const AP2 = '33333333-3333-4333-8333-333333333333'  // ID persetujuan kedua
const AP3 = '44444444-4444-4444-8444-444444444444'  // ID persetujuan ketiga
const EMAIL = 'hans@example.id'  // Email uji
const COMPANY = 'PT Artra Intra Teknologi'  // Nama perusahaan di kartu AI
const AI_QUESTION = `Mengapa tertarik pada posisi ini di ${COMPANY}?`  // Pertanyaan esai yang dijawab AI
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()  // Waktu kedaluwarsa di masa depan
const PAST = new Date(Date.now() - 3_600_000).toISOString()  // Waktu kedaluwarsa yang sudah lewat

const SETTINGS_ROW = { id: 's1', user_id: U1, desired_salary: 10000000, notice_period: null, require_visa: 'No' }  // Baris pengaturan otomasi: gaji 10 juta, notice period kosong, tanpa visa
const PROFILE_ROW = {  // Baris profil pengguna uji (fixture)
  id: U1,
  full_name: 'Hans Gunawan',  // Nama lengkap
  phone: '+6281234567890',  // Nomor telepon
  location: 'Yogyakarta, Indonesia',  // Lokasi domisili
  linkedin_url: 'https://linkedin.example/in/hans',  // URL LinkedIn
  experience_years: 3,  // Pengalaman 3 tahun
}

const emptyCard = (question: string): ApprovalAnswer => ({ question, answer: '', confidence: 0, needs_review: true, source: 'default' })  // Pembuat kartu kosong: jawaban '', keyakinan 0, wajib dicek (bentuk data production)
const AI_CARD: ApprovalAnswer = {  // Kartu AI yang harus tetap utuh setelah penyegaran
  question: AI_QUESTION,
  answer: 'Saya ingin menguji produk nyata bersama tim yang berpengalaman dan terus belajar.',  // Jawaban hasil model
  confidence: 0.75,  // Keyakinan sedang
  needs_review: true,  // Wajib dicek manusia
  source: 'ai',  // Sumber 'ai' = ditulis model
}

/** Kartu seperti yang tersimpan saat Hans membuat persetujuan dengan Profil dan pengaturan masih kosong. */
const staleCards = (): ApprovalAnswer[] => [
  emptyCard('Nama lengkap'),  // Kartu kosong untuk nama
  emptyCard('Email'),
  emptyCard('Nomor telepon'),
  emptyCard('Kota domisili'),  // Kartu kosong untuk kota
  emptyCard('Negara'),
  emptyCard(EXPERIENCE_QUESTION),
  emptyCard('Ekspektasi gaji'),  // Kartu gaji kosong: ini yang harus terisi setelah penyegaran
  emptyCard('Masa pemberitahuan (notice period)'),  // Kartu notice period kosong
  emptyCard('Butuh sponsor visa?'),
  emptyCard('Profil LinkedIn'),
  { ...AI_CARD },  // Kartu AI di indeks 10, tidak boleh berubah
]

const approvalRow = (over: Record<string, unknown> = {}) => ({  // Pembuat baris approval_requests; over menimpa field tertentu
  id: AP1,  // ID persetujuan default
  user_id: U1,  // Pemilik persetujuan
  job_id: 'j1',
  job_title: 'QA Engineer',  // Judul lowongan
  company: COMPANY,
  status: 'pending',  // Status pending: boleh disegarkan
  expires_at: FUTURE,  // Belum kedaluwarsa
  created_at: new Date().toISOString(),
  cover_letter: 'Dear Hiring Team,\n\nI am applying for the QA Engineer role.',  // Isi surat lamaran
  answers: staleCards(),  // Kartu tersimpan yang usang
  ...over,  // Timpa dengan override dari tes
})

const seed = (extra: Record<string, any[]> = {}) =>  // Mengisi FakeDb dengan data awal; extra menambah tabel
  new FakeDb({  // Buat database palsu
    approval_requests: [approvalRow()],  // Tabel persetujuan
    user_automation_settings: [{ ...SETTINGS_ROW }],  // Tabel pengaturan otomasi
    profiles: [{ ...PROFILE_ROW }],  // Tabel profil
    work_experiences: [],  // Riwayat kerja kosong
    ...extra,  // Tabel tambahan dari tes
  })

/** Hitung pembacaan per tabel dan catat filter .eq pada tulisan ke approval_requests. */
function spyOn(db: FakeDb) {
  const reads: Record<string, number> = {}  // Penghitung pembacaan per tabel (spy)
  const updateFilters: Array<Array<[string, unknown]>> = []  // Daftar filter yang dipakai saat update approval_requests
  const original = db.from.bind(db)  // Simpan from() asli supaya bisa dibungkus
  ;(db as any).from = (table: string) => {  // Bungkus from(): setiap akses tabel dihitung (spy, bukan mock karena perilaku asli tetap jalan)
    reads[table] = (reads[table] ?? 0) + 1  // Tambah hitungan baca untuk tabel itu
    const q: any = original(table)  // Ambil query builder asli
    if (table === 'approval_requests') {  // Khusus tabel approval_requests, rekam filter update
      const update = q.update.bind(q)  // Simpan update asli
      q.update = (payload: any) => {  // Update palsu yang merekam filter
        const filters: Array<[string, unknown]> = []
        updateFilters.push(filters)  // Daftarkan filter ke daftar rekaman
        const uq: any = update(payload)  // Jalankan update asli
        const eq = uq.eq.bind(uq)  // Simpan eq asli
        uq.eq = (c: string, v: unknown) => {  // eq yang merekam pasangan kolom dan nilai
          filters.push([c, v])  // Catat filter
          return eq(c, v)  // Teruskan ke eq asli
        }
        return uq  // Kembalikan query builder yang sudah dibungkus
      }
    }
    return q  // Tabel lain dikembalikan apa adanya
  }
  return { reads, updateFilters }  // Kembalikan penghitung untuk diperiksa tes
}

async function buildApp(db: FakeDb, userId = U1) {  // Membangun aplikasi Fastify uji dengan pengguna terautentikasi palsu
  const app = Fastify({ logger: false })  // Instance Fastify tanpa log
  app.addHook('preHandler', async (req: any) => {  // Hook preHandler menggantikan middleware auth: langsung isi req.user (padanan actingAs di Laravel)
    req.user = { id: userId, email: EMAIL }  // Pengguna uji tanpa verifikasi token
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route persetujuan dengan db palsu, antrean kosong, dan pembatas laju yang selalu lolos
  return app  // Kembalikan app untuk dipakai inject
}

const card = (answers: ApprovalAnswer[], part: string) => {  // Pencari kartu berdasarkan potongan teks pertanyaan
  const c = answers.find((a) => a.question.includes(part))  // Cari kartu yang pertanyaannya memuat potongan itu
  assert.ok(c, `kartu "${part}" tidak ditemukan`)  // Gagal dengan pesan jelas bila kartu tidak ada
  return c!  // Kembalikan kartu (tanda ! = pasti ada)
}
const approvalWrites = (db: FakeDb) => db.writes.filter((w) => w.table === 'approval_requests' && w.op === 'update')  // Ambil semua tulisan update ke approval_requests dari log FakeDb

test('GET /pending: kartu "Ekspektasi gaji" yang kosong terisi 10000000 dari pengaturan sekarang; kartu AI tidak berubah', async () => {  // Tes: kartu gaji yang kosong terisi dari pengaturan terbaru, kartu AI tidak berubah. Mencegah kartu lama basi yang menampilkan gaji kosong padahal profil sudah diisi.
  const db = seed()  // Data awal standar
  const app = await buildApp(db)  // Aplikasi dengan pengguna U1

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Permintaan GET palsu ke daftar pending

  assert.equal(res.statusCode, 200)  // Status HTTP 200
  const [row] = res.json()  // Ambil baris pertama dari respons
  const salary = card(row.answers, 'Ekspektasi gaji')  // Cari kartu gaji
  assert.equal(salary.answer, '10000000')  // Gaji terisi dari pengaturan sebagai teks
  assert.equal(salary.source, 'rule')  // Sumber 'rule' = dari aturan, bukan AI
  assert.equal(salary.confidence, 0.9)  // Keyakinan 0,9
  assert.equal(salary.needs_review, false)  // Tidak perlu dicek lagi
  // Jawaban dari Profil dan akun ikut terisi lewat jalur yang sama dengan pembuatan persetujuan.
  assert.equal(card(row.answers, 'Nama lengkap').answer, 'Hans Gunawan')
  assert.equal(card(row.answers, 'Nama lengkap').source, 'profile')  // Nama berasal dari profil
  assert.equal(card(row.answers, 'Email').answer, EMAIL)  // Email terisi dari akun
  assert.equal(card(row.answers, 'Nomor telepon').answer, '+6281234567890')  // Telepon terisi dari profil
  assert.equal(card(row.answers, EXPERIENCE_QUESTION).answer, '3')  // Pengalaman 3 tahun dari profil
  // masa pemberitahuan null tetap kosong; "No" persis adalah nilai bawaan kolom: tampil, tetapi bukan jawaban yakin.
  const notice = card(row.answers, 'notice period')
  assert.deepEqual([notice.answer, notice.confidence, notice.needs_review, notice.source], ['', 0, true, 'default'])  // Notice period tetap kosong dan wajib dicek karena pengaturannya null
  const visa = card(row.answers, 'Butuh sponsor visa')  // Kartu visa
  assert.equal(visa.answer, 'No')  // Jawaban 'No' dari pengaturan
  assert.equal(visa.source, 'default')  // Sumber default (bukan isian pengguna)
  assert.equal(visa.needs_review, true)  // Tetap wajib dicek
  // Kartu AI persis seperti tersimpan, urutan kartu sama, dan model tidak dipanggil.
  assert.equal(row.answers.length, 11)
  assert.deepEqual(row.answers[10], AI_CARD)  // Kartu AI identik dengan aslinya
  assert.deepEqual(row.answers.map((a: ApprovalAnswer) => a.question), staleCards().map((a) => a.question))  // Urutan dan jumlah pertanyaan tidak berubah
  assert.equal(aiCalls, 0)  // Tidak ada panggilan AI sama sekali
})

test('GET /pending: kartu segar ditulis ke approval_requests.answers, terkunci user_id dan status pending, tanpa mengubah kolom lain', async () => {  // Tes: hasil penyegaran ditulis ke kolom answers saja, dikunci user_id dan status pending (UPDATE ... WHERE id AND user_id AND status). Mencegah menimpa persetujuan milik orang lain atau yang sudah diproses.
  const db = seed()  // Data awal
  const spy = spyOn(db)  // Pasang spy untuk merekam filter
  const app = await buildApp(db)  // Bangun app

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Baca daftar pending
  const [row] = res.json()  // Ambil baris respons

  const writes = approvalWrites(db)  // Ambil tulisan ke tabel
  assert.equal(writes.length, 1)  // Tepat satu kali menulis
  assert.deepEqual(Object.keys(writes[0].payload), ['answers'])  // Hanya kolom answers yang berubah
  assert.deepEqual(spy.updateFilters[0], [['id', AP1], ['user_id', U1], ['status', 'pending']])  // Filter update: id, user_id, status pending
  const stored = db.rows('approval_requests')[0]  // Baris tersimpan di FakeDb
  assert.equal(card(stored.answers, 'Ekspektasi gaji').answer, '10000000')  // Kartu gaji tersimpan sudah terisi
  assert.ok(sameAnswers(stored.answers, row.answers), 'yang tersimpan sama dengan yang dikirim ke layar')  // Salinan tersimpan sama dengan yang dikirim ke layar
  assert.equal(stored.cover_letter, approvalRow().cover_letter)  // Surat lamaran tidak tersentuh
  assert.equal(stored.status, 'pending')  // Status tetap pending
})

test('GET /pending: dibaca dua kali, tulisan hanya sekali (kartu yang sudah segar tidak ditulis ulang)', async () => {  // Tes: pembacaan kedua tidak menulis ulang, karena kartu sudah segar (menghemat tulisan DB)
  const db = seed()  // Data awal
  const app = await buildApp(db)  // Bangun app
  await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Pembacaan pertama menulis kartu segar
  assert.equal(approvalWrites(db).length, 1)  // Tepat satu tulisan setelah baca pertama

  const second = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Pembacaan kedua

  assert.equal(second.statusCode, 200)  // Masih sukses
  assert.equal(approvalWrites(db).length, 1, 'tidak ada tulisan kedua')  // Tulisan tidak bertambah
  assert.equal(card(second.json()[0].answers, 'Ekspektasi gaji').answer, '10000000')  // Isi tetap benar
})

test('GET /pending: pengaturan, profil, dan riwayat kerja dibaca sekali per permintaan, bukan sekali per persetujuan', async () => {  // Tes: data pengaturan, profil, dan riwayat kerja dibaca sekali per permintaan walau ada banyak persetujuan (mencegah N+1 query). Padanan Laravel: eager loading with().
  const db = seed({  // Tiga persetujuan sekaligus
    approval_requests: [  // Daftar baris persetujuan
      approvalRow({ id: AP1, job_id: 'j1' }),  // Persetujuan pertama
      approvalRow({ id: AP2, job_id: 'j2', company: 'PT Kedua' }),  // Persetujuan kedua, perusahaan lain
      approvalRow({ id: AP3, job_id: 'j3', company: 'PT Ketiga' }),  // Persetujuan ketiga
    ],
  })
  const spy = spyOn(db)  // Pasang spy
  const app = await buildApp(db)  // Bangun app

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Baca daftar pending

  assert.equal(res.json().length, 3)  // Ketiga persetujuan kembali
  for (const row of res.json()) assert.equal(card(row.answers, 'Ekspektasi gaji').answer, '10000000')  // Setiap kartu gaji terisi
  assert.equal(spy.reads.user_automation_settings, 1)  // Pengaturan dibaca satu kali
  assert.equal(spy.reads.profiles, 1)  // Profil dibaca satu kali
  assert.equal(spy.reads.work_experiences, 1)  // Riwayat kerja dibaca satu kali
  assert.equal(approvalWrites(db).length, 3)  // Tiga tulisan, satu per persetujuan
})

test('GET /:id: persetujuan pending disegarkan dan disimpan; hasilnya sama dengan daftar pending', async () => {  // Tes: GET satu persetujuan juga menyegarkan kartu, hasilnya sama dengan daftar pending
  const db = seed()  // Data awal
  const app = await buildApp(db)  // Bangun app

  const res = await app.inject({ method: 'GET', url: `/api/approvals/${AP1}` })  // Ambil persetujuan AP1

  assert.equal(res.statusCode, 200)  // Status 200
  assert.equal(card(res.json().answers, 'Ekspektasi gaji').answer, '10000000')  // Gaji terisi
  assert.deepEqual(res.json().answers[10], AI_CARD)  // Kartu AI tetap utuh
  assert.equal(card(db.rows('approval_requests')[0].answers, 'Ekspektasi gaji').answer, '10000000')  // Salinan di DB ikut diperbarui
  assert.equal(aiCalls, 0)  // Tidak ada panggilan AI
})

test('GET /:id: persetujuan yang sudah diproses atau kedaluwarsa dikembalikan apa adanya dan tidak ditulis', async () => {  // Tes: persetujuan yang sudah approved atau kedaluwarsa dikembalikan apa adanya dan tidak ditulis (riwayat tidak boleh berubah)
  const db = seed({  // Dua persetujuan
    approval_requests: [  // Daftar baris
      approvalRow({ id: AP1, status: 'approved' }),  // Sudah disetujui
      approvalRow({ id: AP2, job_id: 'j2', status: 'pending', expires_at: PAST }),  // Pending tetapi sudah kedaluwarsa
    ],
  })
  const spy = spyOn(db)  // Spy
  const app = await buildApp(db)  // Bangun app

  for (const id of [AP1, AP2]) {  // Ulangi untuk kedua ID
    const res = await app.inject({ method: 'GET', url: `/api/approvals/${id}` })  // Baca satu persetujuan
    assert.equal(res.statusCode, 200)  // Status 200
    assert.equal(card(res.json().answers, 'Ekspektasi gaji').answer, '', `${id} tetap kosong`)  // Kartu gaji tetap kosong
  }
  assert.equal(approvalWrites(db).length, 0)  // Tidak ada tulisan sama sekali
  assert.equal(spy.reads.user_automation_settings, undefined, 'pengaturan bahkan tidak dibaca')  // Tabel pengaturan bahkan tidak dibaca
})

test('GET: persetujuan pengguna lain tidak terbaca dan tidak disentuh', async () => {  // Tes isolasi: persetujuan milik pengguna lain tidak terbaca dan tidak disentuh (setara where user_id di Eloquent)
  const db = seed({ approval_requests: [approvalRow({ id: AP1, user_id: U2 })] })  // Baris milik U2, bukan U1
  const app = await buildApp(db)  // Bangun app untuk U1

  const pending = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Daftar pending untuk U1
  const single = await app.inject({ method: 'GET', url: `/api/approvals/${AP1}` })  // Ambil langsung lewat ID

  assert.deepEqual(pending.json(), [])  // Daftar kosong
  assert.equal(single.statusCode, 404)  // Ambil langsung: 404 tidak ditemukan
  assert.equal(approvalWrites(db).length, 0)  // Tidak ada tulisan
})

test('GET /pending: gagal menulis kartu segar tidak memecahkan GET; nilai segar tetap dikirim', async () => {  // Tes ketahanan: bila penulisan DB gagal, GET tetap sukses dan mengirim nilai segar
  const db = seed()  // Data awal
  db.failOn('approval_requests', 'update', 'permission denied')  // Paksa update approval_requests gagal dengan pesan permission denied (fault injection)
  const app = await buildApp(db)  // Bangun app

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Baca daftar pending

  assert.equal(res.statusCode, 200)  // Tetap 200 walau tulis gagal
  assert.equal(card(res.json()[0].answers, 'Ekspektasi gaji').answer, '10000000')  // Nilai segar tetap dikirim ke layar
  assert.equal(card(db.rows('approval_requests')[0].answers, 'Ekspektasi gaji').answer, '', 'tulisan gagal, salinan lama tetap')  // Salinan di DB tetap kosong karena tulisan gagal
})

test('GET /pending: pengaturan atau profil gagal dibaca, kartu tersimpan dikirim apa adanya dan tidak ditimpa kosong', async () => {  // Tes ketahanan: bila baca pengaturan, profil, atau riwayat kerja gagal, kartu tersimpan dikirim apa adanya (bukan ditimpa kosong)
  for (const table of ['user_automation_settings', 'profiles', 'work_experiences']) {  // Ulangi untuk tiga tabel sumber
    const stored = staleCards().map((a) => (a.question === 'Ekspektasi gaji' ? { ...a, answer: '7000000', source: 'rule' as const, confidence: 0.9, needs_review: false } : a))  // Kartu gaji tersimpan sudah berisi 7000000
    const db = seed({ approval_requests: [approvalRow({ answers: stored })] })  // Data awal dengan kartu tersimpan itu
    db.failOn(table, 'select', 'connection reset')  // Paksa select di tabel itu gagal
    const app = await buildApp(db)  // Bangun app

    const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Baca daftar pending

    assert.equal(res.statusCode, 200, table)  // Tetap 200
    assert.equal(card(res.json()[0].answers, 'Ekspektasi gaji').answer, '7000000', `${table}: kartu lama dipertahankan`)  // Kartu lama dipertahankan
    assert.equal(approvalWrites(db).length, 0, table)  // Tidak ada tulisan
  }
})

test('GET /pending: persetujuan tanpa kartu tersimpan tidak dibuatkan kartu dan tidak memicu pembacaan data pengguna', async () => {  // Tes: persetujuan tanpa kartu (kosong atau null) tidak dibuatkan kartu dan tidak memicu pembacaan data pengguna
  const db = seed({ approval_requests: [approvalRow({ id: AP1, answers: [] }), approvalRow({ id: AP2, job_id: 'j2', answers: null })] })  // Dua persetujuan: answers [] dan answers null
  const spy = spyOn(db)  // Spy
  const app = await buildApp(db)  // Bangun app

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Baca daftar pending

  assert.equal(res.statusCode, 200)  // Status 200
  assert.deepEqual(res.json().map((r: any) => r.answers), [[], null])  // Jawaban tetap [] dan null
  assert.equal(spy.reads.user_automation_settings, undefined)  // Pengaturan tidak dibaca
  assert.equal(approvalWrites(db).length, 0)  // Tidak ada tulisan
})

test('data pengguna berubah: nilai baru menggantikan yang lama, dan mengosongkan pengaturan mengosongkan kartunya lagi', async () => {  // Tes: data pengguna berubah, nilai baru menggantikan yang lama; mengosongkan pengaturan mengosongkan kartunya lagi
  const db = seed()  // Data awal
  const app = await buildApp(db)  // Bangun app
  await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Pembacaan awal

  // Hans menaikkan gaji, mengisi masa pemberitahuan 0 (bisa langsung), lalu mengosongkan gaji.
  db.rows('user_automation_settings')[0].desired_salary = 12500000
  db.rows('user_automation_settings')[0].notice_period = 0  // Ubah notice period menjadi 0 (langsung)
  const raised = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers  // Baca lagi setelah perubahan
  assert.equal(card(raised, 'Ekspektasi gaji').answer, '12500000')  // Gaji sudah angka baru
  assert.equal(card(raised, 'notice period').answer, 'Immediately')  // Notice period 0 diartikan Immediately
  assert.equal(card(raised, 'notice period').needs_review, false)  // Tidak perlu dicek

  db.rows('user_automation_settings')[0].desired_salary = null  // Kosongkan gaji
  const cleared = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers  // Baca lagi
  assert.equal(card(cleared, 'Ekspektasi gaji').answer, '')  // Kartu gaji kembali kosong
  assert.equal(card(cleared, 'Ekspektasi gaji').needs_review, true)  // Wajib dicek lagi
})

test('refreshApprovalAnswers memakai jalur yang sama dengan buildApprovalAnswers: hasilnya sama untuk data yang sama', async () => {  // Tes: refreshApprovalAnswers memakai logika yang sama dengan buildApprovalAnswers (satu sumber kebenaran, tidak ada dua versi aturan)
  const sources = { settings: { ...SETTINGS_ROW }, profileRow: { ...PROFILE_ROW }, workExperiences: [] }  // Sumber data bersama untuk dua fungsi
  const created = await buildApprovalAnswers(  // Kartu hasil pembuatan awal
    {  // Argumen berupa objek sumber data
      settings: sources.settings,  // Pengaturan
      profileRow: sources.profileRow,  // Profil
      workExperiences: [],  // Riwayat kerja kosong
      profile: { email: EMAIL, skills: [] },  // Profil singkat berisi email dan keahlian
      job: { title: 'QA Engineer', company: COMPANY, description: '' },  // Data lowongan
    },
    // Filler sama dengan penyegaran: aturan saja, tanpa AI.
    (f, c) => formAutofillService.fillField(f, { ...c, userSettings: { ...c.userSettings, use_ai: false } })
  )
  const refreshed = await refreshApprovalAnswers(staleCards(), sources, { email: EMAIL, company: COMPANY, jobTitle: 'QA Engineer' })  // Kartu hasil penyegaran dari kartu usang

  assert.ok(refreshed)  // Penyegaran menghasilkan nilai (bukan null)
  for (const q of created) {  // Bandingkan tiap kartu hasil pembuatan
    if (q.question === AI_QUESTION) continue  // Lewati kartu AI karena AI tidak dipanggil saat penyegaran
    assert.deepEqual(refreshed!.find((a) => a.question === q.question), q, q.question)  // Kartu hasil segar harus sama dengan hasil pembuatan
  }
})

test('refreshApprovalAnswers: bukan larik atau larik kosong = null (tidak ada yang ditulis)', async () => {  // Tes: masukan bukan larik atau larik kosong menghasilkan null (tidak ada yang perlu ditulis)
  const sources = { settings: {}, profileRow: null, workExperiences: [] }  // Sumber data kosong
  for (const stored of [null, undefined, [], 'x', {}]) {  // Variasi masukan tidak valid
    assert.equal(await refreshApprovalAnswers(stored, sources, { company: COMPANY }), null)  // Hasilnya null
  }
})

// ───────────────────────────────────────────── catatan angka pengalaman (BL-017) tetap konsisten

const LETTER_16_MONTHS = [  // Surat lamaran uji yang menyebut 16 bulan pengalaman
  'Dear Hiring Team at PT Artra Intra Teknologi,',  // Salam pembuka
  'I am applying for the QA Engineer internship. I currently work as a Web 3 Developer, with 16 months (1 year 4 months) of technical experience.',  // Isi surat menyebut 16 bulan, bertentangan dengan profil 3 tahun
  'Sincerely,\nHans Gunawan',  // Penutup
].join('\n\n')  // Gabung menjadi satu teks
const LETTER_3_YEARS = LETTER_16_MONTHS.replace('16 months (1 year 4 months)', '3 years')  // Versi surat yang menyebut 3 tahun, sesuai profil

test('catatan BL-017: surat menyebut 16 bulan, profil 3 tahun: kartu pengalaman yang disegarkan membawa catatan dan wajib dicek', async () => {  // Tes: surat menyebut 16 bulan sedangkan profil 3 tahun, maka kartu pengalaman diberi catatan dan wajib dicek (mencegah angka karangan lolos)
  const db = seed({ approval_requests: [approvalRow({ cover_letter: LETTER_16_MONTHS })] })  // Persetujuan dengan surat 16 bulan
  const app = await buildApp(db)  // Bangun app

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Baca daftar pending

  const years = card(res.json()[0].answers, EXPERIENCE_QUESTION)  // Ambil kartu pengalaman
  assert.equal(years.answer, '3')  // Jawaban tetap 3 dari profil
  assert.match(years.note ?? '', /Surat lamaran menyebut lama pengalaman "16 months"/)  // Catatan menyebut angka di surat
  assert.match(years.note ?? '', /profilmu mencatat 3 tahun/)  // Catatan menyebut angka profil
  assert.equal(years.needs_review, true)  // Wajib dicek manusia

  // Dibaca lagi: catatan tidak berlipat dua dan tidak ada tulisan baru.
  const writesBefore = approvalWrites(db).length
  const again = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers  // Baca lagi (kedua)
  assert.equal(card(again, EXPERIENCE_QUESTION).note, years.note)  // Catatan sama persis, tidak berganda
  assert.equal(approvalWrites(db).length, writesBefore)  // Tidak ada tulisan tambahan
})

test('catatan BL-017: surat sudah menyebut 3 tahun: tidak ada catatan pada kartu pengalaman', async () => {  // Tes: surat sudah menyebut 3 tahun, jadi tidak ada catatan pada kartu pengalaman
  const db = seed({ approval_requests: [approvalRow({ cover_letter: LETTER_3_YEARS })] })  // Persetujuan dengan surat 3 tahun
  const app = await buildApp(db)  // Bangun app

  const years = card((await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers, EXPERIENCE_QUESTION)  // Ambil kartu pengalaman setelah baca daftar pending

  assert.equal(years.note, undefined)  // Tanpa catatan
  assert.equal(years.needs_review, false)  // Tidak perlu dicek
})

test('catatan BL-017: catatan surat lama pada kartu tersimpan hilang bila surat sekarang cocok dengan profil', async () => {  // Tes: catatan lama hilang bila surat sekarang cocok dengan profil
  const flagged = flagExperienceMismatch(  // Buat kartu yang sudah bercatatan dari surat 16 bulan
    staleCards().map((a) => (a.question === EXPERIENCE_QUESTION ? { ...a, answer: '3', source: 'profile' as const, confidence: 0.85, needs_review: false } : a)),  // Kartu pengalaman dengan jawaban 3 dari profil
    { coverLetter: LETTER_16_MONTHS }  // Surat yang dijadikan acuan
  )
  assert.match(card(flagged, EXPERIENCE_QUESTION).note ?? '', /16 months/)  // Catatan memuat 16 months
  const db = seed({ approval_requests: [approvalRow({ answers: flagged, cover_letter: LETTER_3_YEARS })] })  // Persetujuan dengan kartu bercatatan tetapi surat 3 tahun
  const app = await buildApp(db)  // Bangun app

  const years = card((await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers, EXPERIENCE_QUESTION)  // Ambil kartu pengalaman setelah penyegaran

  assert.equal(years.note, undefined)  // Catatan hilang
  assert.equal(years.needs_review, false)  // Tidak wajib dicek lagi
})

test('catatan BL-017: angka pengalaman di Profil berubah, catatan lama pada kartu AI dihitung ulang terhadap angka terbaru', async () => {  // Tes: angka profil berubah, catatan lama pada kartu AI dihitung ulang terhadap angka terbaru
  // Jawaban AI menyebut 5 tahun sementara profil mencatat 3 tahun: kartu AI bercatatan "profilmu mencatat 3 tahun".
  const aiFiveYears: ApprovalAnswer = { ...AI_CARD, answer: 'I have about 5 years of experience building and testing software.' }
  const withProfile3 = flagExperienceMismatch(  // Kartu yang sudah diberi catatan untuk angka 3
    staleCards().map((a) =>  // Ubah kartu pengalaman menjadi profil 3 tahun
      a.question === EXPERIENCE_QUESTION ? { ...a, answer: '3', source: 'profile' as const, confidence: 0.85, needs_review: false } : a.question === AI_QUESTION ? aiFiveYears : a  // Kartu lain dibiarkan
    ),
    { figureYears: 3 }  // Acuan angka 3 tahun
  )
  assert.match(card(withProfile3, 'Mengapa tertarik').note ?? '', /profilmu mencatat 3 tahun/)  // Catatan kartu AI menyebut 3 tahun

  // Hans memperbarui Profil menjadi 5 tahun: kartu pengalaman menjadi 5 dan catatan basi pada kartu AI hilang.
  const db = seed({ approval_requests: [approvalRow({ answers: withProfile3 })], profiles: [{ ...PROFILE_ROW, experience_years: 5 }] })
  const app = await buildApp(db)  // Bangun app
  const five = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers  // Baca daftar pending
  assert.equal(card(five, EXPERIENCE_QUESTION).answer, '5')  // Kartu pengalaman menjadi 5
  assert.equal(card(five, 'Mengapa tertarik').note, undefined, 'catatan 3 tahun basi dihapus')  // Catatan basi 3 tahun dihapus
  assert.equal(card(five, 'Mengapa tertarik').needs_review, true, 'kartu AI tetap wajib dicek')  // Kartu AI tetap wajib dicek
  assert.equal(card(five, 'Mengapa tertarik').answer, aiFiveYears.answer, 'isi jawaban AI tidak disentuh')  // Isi jawaban AI tidak disentuh

  // Profil tetap 3 tahun: catatan pada kartu AI dipertahankan dan tidak berlipat dua.
  const db3 = seed({ approval_requests: [approvalRow({ answers: withProfile3 })] })
  const app3 = await buildApp(db3)  // Bangun app untuk database ketiga
  const three = (await app3.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers  // Baca daftar pending
  assert.equal(card(three, 'Mengapa tertarik').note, card(withProfile3, 'Mengapa tertarik').note)  // Catatan sama dengan yang dihitung langsung dari angka 3
})

test('sameAnswers: urutan kunci tidak berpengaruh (jsonb Postgres menata ulang kunci), isi berbeda terdeteksi', () => {  // Tes: sameAnswers tidak peduli urutan kunci (jsonb Postgres menata ulang kunci), tetapi isi berbeda terdeteksi
  const a = [{ question: 'Q', answer: 'x', confidence: 0.9, needs_review: false, source: 'rule' }]  // Daftar kartu pembanding
  const reordered = [{ source: 'rule', needs_review: false, confidence: 0.9, answer: 'x', question: 'Q' }]  // Kartu sama dengan urutan kunci berbeda
  assert.ok(sameAnswers(a, reordered))  // Urutan kunci berbeda dianggap sama
  assert.ok(sameAnswers(a, [{ ...a[0], note: undefined }]))  // Properti undefined dianggap sama
  assert.ok(!sameAnswers(a, [{ ...a[0], answer: 'y' }]))  // Jawaban berbeda terdeteksi
  assert.ok(!sameAnswers(a, [{ ...a[0], note: 'n' }]))  // Catatan berbeda terdeteksi
  assert.ok(!sameAnswers(a, []))  // Panjang berbeda terdeteksi
})
