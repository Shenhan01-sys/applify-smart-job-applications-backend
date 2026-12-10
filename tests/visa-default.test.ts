// Tes unit untuk services/approval-answers.service.ts, form-autofill.service.ts, dan applicant-fallbacks: jawaban sponsor visa bawaan "No".
// Jenis: unit dengan layanan AI dipalsukan. Jalankan: npx tsx --test tests/visa-default.test.ts
// Latar: "No" bawaan kolom database belum tentu pilihan pengguna, jadi kartu persetujuan harus menandainya kurang yakin dan perlu dicek.
// Padanan Laravel: tes service jawaban formulir dengan default model attribute yang dibedakan dari input pengguna.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // layanan AI (akan dipalsukan)
import { formAutofillService } from '../services/form-autofill.service.ts'  // layanan isi formulir di server
import { UNCONFIRMED_DEFAULT_CONFIDENCE, isUnconfirmedVisaDefault } from '../services/applicant-fallbacks.ts'  // penanda "bawaan belum dikonfirmasi" dan tingkat keyakinannya
import { buildApprovalAnswers, confidenceLevel } from '../services/approval-answers.service.ts'  // pembuat baris jawaban kartu persetujuan dan pengelompok keyakinan

// Mock: jawaban AI diganti teks tetap supaya tidak memanggil model sungguhan; dipulihkan sesudah tiap tes (afterEach).
// Semua data di berkas ini sintetis. AI selalu diganti: tidak ada permintaan jaringan.
;(aiPipelineService as any).generateAnswer = async () => 'Jawaban AI uji.'  // generateAnswer palsu
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = async () => 'Jawaban AI uji.'
})

// Lowongan di luar negara pelamar supaya kartu sponsor visa ikut (UAT-049); lowongan lokal diuji di tests/country-bound-cards.test.ts.
const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.', location: 'Singapore' }  // data lowongan fiktif
const profile = { email: 'budi@contoh.test', skills: ['TypeScript'] }  // profil fiktif
// Pembantu: ambil satu baris jawaban yang pertanyaannya memuat potongan teks tertentu.
const row = (rows: Awaited<ReturnType<typeof buildApprovalAnswers>>, part: string) => {
  const r = rows.find((x) => x.question.includes(part))
  assert.ok(r, `pertanyaan "${part}" tidak ditemukan`)  // gagal bila pertanyaan tidak ada
  return r!
}

// Temuan 15 uji klik produksi 20 November 2026: sponsor visa "No" bawaan database tampil 95% tanpa "Perlu dicek".

// Perilaku: hanya "No" persis (bawaan database) yang dianggap belum dikonfirmasi; huruf kecil atau nilai lain berarti pilihan pengguna.
test('isUnconfirmedVisaDefault: hanya "No" persis (nilai bawaan database); pilihan pengguna huruf kecil dan kosong bukan', () => {
  assert.equal(isUnconfirmedVisaDefault('No'), true)  // "No" persis: bawaan
  assert.equal(isUnconfirmedVisaDefault(' No '), true)  // spasi dipangkas: tetap bawaan
  for (const v of ['no', 'yes', 'Yes', 'NO', '', null, undefined, 0, false]) assert.equal(isUnconfirmedVisaDefault(v), false, String(v))  // semua nilai lain: bukan bawaan
})

// Perilaku: visa bernilai bawaan "No": jawaban tampil, tetapi keyakinan sedang, sumber "default", dan perlu dicek.
test('sponsor visa bernilai bawaan "No": jawaban tetap tampil tetapi keyakinan sedang, sumber "default", wajib dicek', async () => {
  const rows = await buildApprovalAnswers({ settings: { require_visa: 'No' }, profile, job })  // baris jawaban untuk pengaturan require_visa = No
  const v = row(rows, 'sponsor visa')
  assert.equal(v.answer, 'No')  // jawaban No
  assert.equal(v.source, 'default')  // sumber default
  assert.equal(v.confidence, UNCONFIRMED_DEFAULT_CONFIDENCE)  // keyakinan rendah-sedang
  assert.equal(confidenceLevel(v.confidence), 'medium')  // tingkat medium
  assert.equal(v.needs_review, true)  // perlu ditinjau pengguna
})

// Perilaku: pilihan pengguna ("no" atau "yes" huruf kecil) keyakinan tinggi, bersumber Pengaturan, tanpa perlu dicek.
test('sponsor visa pilihan pengguna ("no" atau "yes" huruf kecil): keyakinan tinggi, bersumber Pengaturan, tidak ditandai', async () => {
  for (const [stored, shown] of [['no', 'No'], ['yes', 'Yes']] as const) {
    const rows = await buildApprovalAnswers({ settings: { require_visa: stored }, profile, job })
    const v = row(rows, 'sponsor visa')
    assert.equal(v.answer, shown)
    assert.equal(v.source, 'rule')  // sumber rule (aturan dari pengaturan)
    assert.equal(v.confidence, 0.95)  // keyakinan 0,95
    assert.equal(v.needs_review, false)
  }
})

// Perilaku: kosong tetap kosong, keyakinan 0, wajib dicek (tidak diada-adakan "No").
test('sponsor visa kosong: tetap kosong, keyakinan 0, wajib dicek (tidak diada-adakan "No")', async () => {
  const rows = await buildApprovalAnswers({ settings: { require_visa: '' }, profile, job })
  const v = row(rows, 'sponsor visa')
  assert.deepEqual([v.answer, v.confidence, v.needs_review], ['', 0, true])  // [jawaban, keyakinan, perlu ditinjau]
})

// Perilaku: jalur isi formulir server dengan label visa memberi hasil yang sama: kosong, bawaan tidak yakin, pilihan pengguna yakin.
test('FormAutofillService, label visa: kosong tidak diada-adakan, bawaan database tidak yakin, pilihan pengguna yakin', async () => {
  const ask = (settings: Record<string, unknown>) =>  // pembantu: isi satu radio visa dengan pengaturan tertentu
    formAutofillService.fillField(
      { type: 'radio', label: 'Do you require visa sponsorship?', options: ['Yes', 'No'] },
      { jobTitle: 'X', company: 'Y', jobDescription: '', userSettings: settings, userProfile: {} }
    )
  const blank = await ask({})  // pengaturan kosong
  assert.deepEqual([blank.value, blank.confidence], ['', 0])  // nilai kosong, keyakinan 0
  const dbDefault = await ask({ require_visa: 'No' })
  assert.deepEqual([dbDefault.value, dbDefault.confidence], ['No', UNCONFIRMED_DEFAULT_CONFIDENCE])  // bawaan No: keyakinan rendah
  const chosen = await ask({ require_visa: 'no' })
  assert.deepEqual([chosen.value, chosen.confidence], ['No', 0.95])  // pilihan "no": 0,95
  const yes = await ask({ require_visa: 'yes' })
  assert.deepEqual([yes.value, yes.confidence], ['Yes', 0.95])  // pilihan "yes": 0,95
})
