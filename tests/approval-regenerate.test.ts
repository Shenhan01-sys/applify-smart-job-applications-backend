// Tes unit untuk services/approval-regenerate.service.ts (regenerateApprovalCoverLetter, cleanInstructions): membuat ulang surat lamaran pada persetujuan pending lewat AI.
// Yang dijamin: AI hanya dipanggil bila persetujuan sah dan belum kedaluwarsa, keluaran model dibersihkan, angka karangan diberi peringatan, dan surat lama tidak hilang bila AI gagal.
// AI dipalsukan dengan fakeAI (stub), database dengan FakeDb. Padanan Laravel: Http::fake() atau mock service lalu assertSame. Jalankan: npx tsx --test tests/approval-regenerate.test.ts
import { test } from 'node:test'  // node:test (padanan PHPUnit)
import assert from 'node:assert/strict'  // Pengecekan strict
import { FakeDb } from './helpers/fakeDb.ts'  // Database palsu di memori
import {
  AiFailedError,  // Galat AI gagal (502)
  ApprovalExpiredError,  // Galat persetujuan kedaluwarsa (410)
  ApprovalNotFoundError,  // Galat persetujuan tidak ditemukan (404)
  DEFAULT_REGENERATE_INSTRUCTIONS,  // Instruksi bawaan bila pengguna tidak mengisi
  EmptyDraftError,  // Galat surat kosong (502)
  cleanInstructions,  // Pembersih instruksi dari pengguna
  regenerateApprovalCoverLetter,  // Fungsi utama yang dites
  type RegenerateAI,  // Tipe pengganti AI untuk tes
} from '../services/approval-regenerate.service.ts'  // Sumber impor: ../services/approval-regenerate.service.ts

const NOW = new Date('2026-11-18T10:00:00.000Z')  // Waktu acuan tetap

const seed = (over: Record<string, any> = {}) =>  // Pembuat database dengan satu persetujuan pending; over menimpa kolom
  new FakeDb({  // Database palsu
    approval_requests: [  // Tabel persetujuan
      {
        id: 'a1', user_id: 'u1', job_id: 'j1', job_title: 'Backend Engineer', company: 'Contoh PT',
        status: 'pending', expires_at: '2026-11-18T11:00:00.000Z', cover_letter: 'Surat lama yang panjang.',  // Surat lama yang akan diganti
        ...over,
      },
    ],
    jobs: [{ id: 'j1', description: 'Bangun API.' }],  // Tabel lowongan untuk deskripsi
  })

function fakeAI(reply: string | Error) {  // AI palsu (stub): membalas teks tetap atau melempar galat
  const calls: any[] = []  // Catatan panggilan
  const ai: RegenerateAI = {  // Objek AI yang dipakai service
    lastModelUsed: 'openrouter:model-uji',  // Nama model yang dilaporkan
    async regenerateCoverLetter(p) {  // Pengganti pemanggilan model sungguhan
      calls.push(p)  // Catat argumen
      if (reply instanceof Error) throw reply  // Bila diminta gagal, lempar galat
      return reply  // Kembalikan jawaban palsu
    },
  }
  return { ai, calls }  // Kembalikan AI dan catatan
}

test('regenerate memanggil pipeline AI dengan surat lama, instruksi, dan deskripsi lowongan, lalu menyimpan hasilnya', async () => {  // Tes: regenerate memanggil AI dengan surat lama, instruksi, dan deskripsi lowongan, lalu menyimpan hasil tanpa menyetujui apa pun
  const db = seed()  // Siapkan data
  const { ai, calls } = fakeAI('Surat baru yang lebih ringkas.')  // AI membalas surat baru
  const out = await regenerateApprovalCoverLetter(db, ai, {  // Panggil service
    userId: 'u1', approvalId: 'a1', instructions: '  buat lebih singkat  ', now: NOW,  // Instruksi dengan spasi, harus dirapikan
  })
  assert.equal(out.coverLetter, 'Surat baru yang lebih ringkas.')  // Surat baru dikembalikan
  assert.equal(out.model, 'openrouter:model-uji')  // Nama model ikut dilaporkan
  assert.equal(calls.length, 1)  // AI dipanggil sekali
  assert.equal(calls[0].original, 'Surat lama yang panjang.')  // Surat lama diteruskan ke AI
  assert.equal(calls[0].instructions, 'buat lebih singkat')  // Instruksi sudah dipangkas spasinya
  assert.equal(calls[0].jobTitle, 'Backend Engineer')  // Judul lowongan diteruskan
  assert.equal(calls[0].jobDescription, 'Bangun API.')  // Deskripsi lowongan diteruskan
  assert.equal(db.rows('approval_requests')[0].cover_letter, 'Surat baru yang lebih ringkas.')  // Surat baru tersimpan di DB
  assert.equal(db.rows('approval_requests')[0].status, 'pending', 'regenerate tidak menyetujui apa pun')  // Status tetap pending
})

test('pagar kode ``` dari model dibuang', async () => {  // Tes: pagar kode tiga backtick dari model dibuang
  const { ai } = fakeAI('```text\nIsi surat.\n```')  // AI membalas surat dalam pagar kode
  const out = await regenerateApprovalCoverLetter(seed(), ai, { userId: 'u1', approvalId: 'a1', now: NOW })  // Panggil service
  assert.equal(out.coverLetter, 'Isi surat.')  // Pagar hilang, isi tetap
})

test('instruksi kosong atau bukan string memakai instruksi bawaan; instruksi dibatasi 500 karakter', () => {  // Tes: instruksi kosong atau bukan string memakai instruksi bawaan; panjang dibatasi 500 karakter
  assert.equal(cleanInstructions(undefined), DEFAULT_REGENERATE_INSTRUCTIONS)  // undefined jadi bawaan
  assert.equal(cleanInstructions('   '), DEFAULT_REGENERATE_INSTRUCTIONS)  // Spasi saja jadi bawaan
  assert.equal(cleanInstructions({ x: 1 }), DEFAULT_REGENERATE_INSTRUCTIONS)  // Objek jadi bawaan
  assert.equal(cleanInstructions('a'.repeat(900)).length, 500)  // 900 karakter dipotong jadi 500
})

test('permintaan tidak ada, milik user lain, atau sudah diproses: 404 dan AI tidak dipanggil', async () => {  // Tes: persetujuan tidak ada, milik pengguna lain, atau sudah diproses menghasilkan 404 dan AI tidak dipanggil
  for (const over of [{ user_id: 'u2' }, { status: 'approved' }, { status: 'rejected' }]) {  // Tiga skenario: pengguna lain, approved, rejected
    const { ai, calls } = fakeAI('x')  // AI palsu
    await assert.rejects(  // Harus ditolak
      regenerateApprovalCoverLetter(seed(over), ai, { userId: 'u1', approvalId: 'a1', now: NOW }),  // Panggil service
      ApprovalNotFoundError  // Dengan galat tidak ditemukan
    )
    assert.equal(calls.length, 0)  // AI tidak dipanggil
  }
  const { ai } = fakeAI('x')  // AI palsu
  await assert.rejects(regenerateApprovalCoverLetter(new FakeDb(), ai, { userId: 'u1', approvalId: 'zzz', now: NOW }), ApprovalNotFoundError)  // ID tidak ada juga ditolak
})

test('permintaan kedaluwarsa: 410, AI tidak dipanggil', async () => {  // Tes: persetujuan kedaluwarsa menghasilkan 410 dan AI tidak dipanggil
  const { ai, calls } = fakeAI('x')  // AI palsu
  await assert.rejects(  // Harus ditolak
    regenerateApprovalCoverLetter(seed({ expires_at: '2026-11-18T09:00:00.000Z' }), ai, { userId: 'u1', approvalId: 'a1', now: NOW }),  // Kedaluwarsa satu jam sebelum waktu acuan
    ApprovalExpiredError  // Galat kedaluwarsa
  )
  assert.equal(calls.length, 0)  // AI tidak dipanggil
})

test('AI gagal: 502 dan surat lama tidak diubah', async () => {  // Tes: AI gagal menghasilkan 502 dan surat lama tidak berubah
  const db = seed()  // Siapkan data
  const { ai } = fakeAI(new Error('AI generation failed after 8 attempts'))  // AI melempar galat
  await assert.rejects(regenerateApprovalCoverLetter(db, ai, { userId: 'u1', approvalId: 'a1', now: NOW }), AiFailedError)  // Harus ditolak dengan AiFailedError
  assert.equal(db.rows('approval_requests')[0].cover_letter, 'Surat lama yang panjang.')  // Surat lama tetap
})

test('AI membalas kosong: ditolak, surat lama tidak ditimpa', async () => {  // Tes: AI membalas kosong ditolak; surat lama tidak ditimpa
  const db = seed()  // Siapkan data
  const { ai } = fakeAI('   ')  // AI membalas spasi saja
  await assert.rejects(regenerateApprovalCoverLetter(db, ai, { userId: 'u1', approvalId: 'a1', now: NOW }), EmptyDraftError)  // Harus ditolak dengan EmptyDraftError
  assert.equal(db.rows('approval_requests')[0].cover_letter, 'Surat lama yang panjang.')  // Surat lama tetap
})

test('blok <think>, kalimat pengantar, dan tebal markdown dari model dibuang sebelum disimpan', async () => {  // Tes: blok think, kalimat pengantar, dan huruf tebal markdown dari model dibuang sebelum disimpan
  const db = seed()  // Siapkan data
  const { ai } = fakeAI('<think>Thinking Process: ...</think>\nHere is the letter:\n**Dengan hormat**, saya melamar posisi ini.')  // AI membalas dengan sampah di sekitar surat
  const out = await regenerateApprovalCoverLetter(db, ai, { userId: 'u1', approvalId: 'a1', now: NOW })  // Panggil service
  assert.equal(out.coverLetter, 'Dengan hormat, saya melamar posisi ini.')  // Hanya surat bersih yang dikembalikan
  assert.equal(db.rows('approval_requests')[0].cover_letter, 'Dengan hormat, saya melamar posisi ini.')  // Yang tersimpan juga bersih
})

test('jawaban hanya <think> tanpa penutup = surat kosong: EmptyDraftError (502), surat lama tidak diganti', async () => {  // Tes: jawaban hanya blok think tanpa penutup dianggap kosong, EmptyDraftError 502
  const db = seed()  // Siapkan data
  const { ai } = fakeAI('<think>\nThinking Process:\n1. ...')  // AI membalas blok think tak tertutup
  await assert.rejects(  // Harus ditolak
    regenerateApprovalCoverLetter(db, ai, { userId: 'u1', approvalId: 'a1', now: NOW }),  // Panggil service
    (e: any) => e instanceof EmptyDraftError && e.statusCode === 502  // Galat surat kosong dengan status 502
  )
  assert.equal(db.rows('approval_requests')[0].cover_letter, 'Surat lama yang panjang.')  // Surat lama tetap
})

test('angka yang tidak ada di surat asli dikembalikan sebagai peringatan; tanpa angka baru = tanpa peringatan', async () => {  // Tes: angka yang tidak ada di surat asli diberi peringatan; tanpa angka baru tidak ada peringatan
  const original = 'Saya punya pengalaman 5 tahun dan menurunkan biaya sebesar 20 % di tempat kerja.'  // Surat asli dengan angka 5 tahun dan 20 persen
  const added = fakeAI('Dengan 5 tahun pengalaman saya menurunkan biaya 20 % dan menaikkan penjualan 45 %.')  // AI menambah angka 45 persen
  const out = await regenerateApprovalCoverLetter(seed({ cover_letter: original }), added.ai, { userId: 'u1', approvalId: 'a1', now: NOW })  // Panggil service
  assert.equal(out.warnings.length, 1)  // Satu peringatan
  assert.equal(out.warnings[0].kind, 'unsupported_percentage')  // Jenis peringatan: persentase tidak didukung
  assert.deepEqual(out.warnings[0].values, ['45%'])  // Nilai yang dicurigai: 45%

  const same = fakeAI('Dengan 5 tahun pengalaman saya menurunkan biaya 20 %.')  // AI tidak menambah angka baru
  const clean = await regenerateApprovalCoverLetter(seed({ cover_letter: original }), same.ai, { userId: 'u1', approvalId: 'a1', now: NOW })  // Panggil service
  assert.deepEqual(clean.warnings, [])  // Tanpa peringatan
})
