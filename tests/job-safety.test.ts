// Tes unit untuk services/job-safety.service.ts: fungsi `assessJobSafety` menilai risiko penipuan lowongan
// dan kesegaran tanggal posting. Jenis tes: unit murni (tanpa database dan tanpa jaringan).
// Jalankan: `npx tsx --test tests/job-safety.test.ts` dari folder backend.
// Padanan Laravel: unit test untuk sebuah service class, seperti `$this->assertEquals('high', $service->assess($job)->riskLevel)`.
import test from 'node:test'  // Runner tes bawaan Node; `test(nama, fungsi)` setara `it()` di Pest
import assert from 'node:assert/strict'  // Assertion strict: `assert.equal` memakai ===, `assert.ok` memastikan nilai truthy
import { assessJobSafety } from '../services/job-safety.service.js'  // Fungsi yang diuji

// Tanggal acuan tetap supaya hitungan umur posting tidak berubah seiring waktu (tes harus deterministik).
const NOW = new Date('2026-11-26T00:00:00Z')

// Perilaku: kalimat yang meminta pembayaran (biaya administrasi, uang seragam) ditandai risiko tinggi,
// tetapi kalimat sanggahan resmi "tidak dipungut biaya" tidak boleh ikut dituduh.
// Kenapa penting: penipuan lowongan bermodus biaya sering terjadi, tetapi perusahaan sah juga menulis peringatan serupa.
test('P1-05: menandai pungutan biaya sebagai risiko tinggi, tetapi mengabaikan sanggahan resmi tidak dipungut biaya', () => {
  const scam = assessJobSafety(  // Lowongan penipuan: deskripsi meminta pelamar membayar
    {  // Argumen pertama: data lowongan (judul, perusahaan, deskripsi, tanggal)
      title: 'Admin Gudang',  // Judul lowongan
      company: 'CV Maju',  // Nama perusahaan
      description: 'Kandidat lolos wajib membayar biaya administrasi Rp 250.000 dan transfer uang seragam sebelum kerja.',  // Kalimat pungutan biaya yang jadi pemicu
      posted_at: '2026-11-24T00:00:00Z',  // Diposting dua hari sebelum tanggal acuan
    },
    NOW,  // Argumen kedua: tanggal acuan tetap
  )
  assert.equal(scam.riskLevel, 'high')  // Risiko tinggi
  assert.ok(scam.flags.some((f) => f.code === 'fee_requested'))  // Ada penanda `fee_requested`

  const legit = assessJobSafety(  // Lowongan sah dengan kalimat "tidak dipungut biaya"
    {  // Data lowongan sah
      title: 'Backend Engineer',  // Judul lowongan
      company: 'PT Teknologi Nusantara',
      description: 'Kualifikasi: Node.js, PostgreSQL. Waspada penipuan: seluruh proses rekrutmen tidak dipungut biaya apapun.',  // Kalimat sanggahan resmi yang tidak boleh dituduh pungutan
      external_url: 'https://boards.greenhouse.io/nusantara/jobs/1',  // Memakai alamat ATS resmi (Greenhouse)
      posted_at: '2026-11-20T00:00:00Z',  // Diposting enam hari sebelum acuan
    },
    NOW,  // Tanggal acuan tetap
  )
  assert.equal(legit.riskLevel, 'low')  // Risiko rendah
  assert.equal(legit.flags.length, 0)  // Tidak ada penanda sama sekali
})

// Perilaku: MLM atau janji tidak masuk akal berisiko tinggi; freemail HR dan shortlink/wa.me berisiko waspada (`caution`).
test('P1-05: menandai MLM, freemail HR, dan shortlink/wa.me sesuai tingkat risiko', () => {
  const mlm = assessJobSafety(  // Lowongan bisnis online berbau MLM
    {  // Data lowongan MLM
      title: 'Bisnis Online',  // Judul lowongan
      description: 'Tanpa ijazah gaji 20 jt per bulan, cukup rekrut downline dan modal awal Rp 500.000.',  // Janji gaji 20 juta tanpa ijazah dan kata downline
      posted_at: '2026-11-25T00:00:00Z',  // Tanggal posting segar
    },
    NOW,  // Tanggal acuan tetap
  )
  assert.equal(mlm.riskLevel, 'high')  // Risiko tinggi
  assert.ok(mlm.flags.some((f) => f.code === 'mlm_or_unrealistic'))  // Penanda `mlm_or_unrealistic`

  const freemail = assessJobSafety(  // Lowongan dengan email gratisan dan tautan pendek
    {  // Data lowongan dengan freemail dan shortlink
      title: 'Kasir Cafe',  // Judul lowongan
      description: 'Kirim CV ke hrd.kopilokal@gmail.com atau daftar lewat https://bit.ly/loker-kopi',  // Email gmail untuk HR dan tautan bit.ly
      posted_at: '2026-11-25T00:00:00Z',  // Tanggal posting segar
    },
    NOW,  // Tanggal acuan tetap
  )
  assert.equal(freemail.riskLevel, 'caution')  // Risiko waspada, bukan tinggi
  assert.ok(freemail.flags.some((f) => f.code === 'freemail_recruiter'))  // Penanda email gratisan untuk perekrut
  assert.ok(freemail.flags.some((f) => f.code === 'shortlink_or_messaging'))  // Penanda shortlink atau pesan instan
})

// Perilaku: lowongan lebih dari 30 hari ditandai basi (`stale`); tanggal posting kosong ditandai info `unknown`.
// Kenapa penting: pengguna diberi tahu bila lowongan mungkin sudah tidak aktif, tanpa dianggap berbahaya.
test('P2-05: menandai lowongan lama (>30 hari) sebagai stale dan posted_at kosong sebagai info unknown', () => {
  const stale = assessJobSafety(  // Lowongan Oktober, lebih dari 30 hari dari tanggal acuan
    {  // Data lowongan lama
      title: 'Product Designer',  // Judul lowongan
      description: 'Desain UI/UX aplikasi mobile.',  // Deskripsi biasa tanpa pemicu risiko
      posted_at: '2026-10-01T00:00:00Z',  // Tanggal posting lama
    },
    NOW,  // Tanggal acuan tetap
  )
  assert.equal(stale.freshness.status, 'stale')  // Status kesegaran `stale`
  assert.equal(stale.riskLevel, 'caution')  // Risiko naik ke waspada
  assert.ok(stale.flags.some((f) => f.code === 'stale_posting'))  // Penanda `stale_posting`

  const unknown = assessJobSafety(  // Lowongan tanpa tanggal posting
    {  // Data lowongan tanpa tanggal
      title: 'Staff Finance',  // Judul lowongan
      description: 'Pembukuan harian perusahaan.',  // Deskripsi biasa
      posted_at: null,  // posted_at null
    },
    NOW,  // Tanggal acuan tetap
  )
  assert.equal(unknown.freshness.status, 'unknown')  // Status kesegaran `unknown`
  assert.equal(unknown.riskLevel, 'low')  // Risiko tetap rendah karena hanya info
  assert.ok(unknown.flags.some((f) => f.code === 'missing_posted_date'))  // Penanda `missing_posted_date`
})
