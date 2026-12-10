// Sumber yang diuji: services/approval-regenerate.service.ts dan penjaga klaim services/claim-guards.ts. Jenis: integrasi ringan (FakeDb + generator surat palsu). Jalankan dengan `npx tsx --test` pada file ini.
// Tes integrasi: regenerasi surat lamaran pada persetujuan memakai fakta kerja dan pendidikan nyata user, tanpa mengubah status persetujuan.
// Konsep: claim guard = pemeriksa teks AI: klaim "3 tahun pengalaman" atau "sudah lulus" dikoreksi bila data profil tidak mendukung.
import { test } from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import { FakeDb } from '../helpers/fakeDb.ts'  // FakeDb: database tiruan
import { regenerateApprovalCoverLetter } from '../../services/approval-regenerate.service.ts'  // regenerateApprovalCoverLetter: tulis ulang surat pada persetujuan

// Perilaku: surat hasil tulis ulang diperbaiki sesuai data: pengalaman 1 tahun (bukan 3) dan pendidikan masih berjalan, status approval tetap pending.
// Dicegah: surat mengaku pengalaman atau gelar yang tidak dimiliki (klaim karangan).
test('UAT-064: rewritten approval uses work and education facts while preserving approval status', async () => {
  const db = new FakeDb({  // FakeDb: persetujuan pending, pengalaman kerja, pendidikan berjalan
    approval_requests: [{ id: 'a1', user_id: 'u1', status: 'pending', expires_at: '2030-01-01', job_title: 'QA', company: 'Example', cover_letter: 'Original' }],
    work_experiences: [
      { user_id: 'u1', role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { user_id: 'u1', role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
    ],
    education: [{ user_id: 'u1', degree: 'B.Sc.', is_current: true, end_year: null }],
  })
  const result = await regenerateApprovalCoverLetter(db, {  // panggil regenerasi dengan generator palsu
    async regenerateCoverLetter() {  // generator palsu: mengembalikan draf yang melebih-lebihkan
      return 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems, and I am still studying.'
    },
  }, { userId: 'u1', approvalId: 'a1', now: new Date('2026-12-04') })  // user, persetujuan, dan tanggal acuan tetap
  assert.match(result.coverLetter, /about 1 year of work experience/)  // harapan: "sekitar 1 tahun" menggantikan "3 tahun"
  assert.match(result.coverLetter, /currently pursuing a B\.Sc\./)  // harapan: gelar ditulis sedang ditempuh
  assert.doesNotMatch(result.coverLetter, /still studying/)  // harapan: frasa "masih studi" lama hilang
  assert.equal(db.rows('approval_requests')[0].status, 'pending')  // harapan: status approval tetap pending
  assert.equal(db.rows('approval_requests')[0].cover_letter, result.coverLetter)  // harapan: surat tersimpan sama dengan hasil
})

// Perilaku: regenerasi memuat IPK pendidikan sehingga IPK sah 3.79/4.00 tidak ditolak sebagai klaim tak berdasar.
test('UAT-064: regenerate loads education GPA so valid GPA 3.79/4.00 is not rejected as gpa:3.79', async () => {
  const { applyClaimGuards } = await import('../../services/claim-guards.ts')  // impor penjaga klaim secara dinamis
  const db = new FakeDb({  // FakeDb dengan IPK, skill bahasa, dan prestasi
    approval_requests: [{ id: 'a2', user_id: 'u1', status: 'pending', expires_at: '2030-01-01', job_title: 'QA Engineer', company: 'Mamikos', cover_letter: 'Original' }],
    work_experiences: [
      { user_id: 'u1', role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { user_id: 'u1', role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
    ],
    education: [{ user_id: 'u1', degree: 'B.Sc.', field_of_study: 'Information Systems', institution: 'UKDW', is_current: true, end_year: null, gpa: 3.79, max_gpa: 4.0 }],
    user_skills: [{ user_id: 'u1', name: 'English', category: 'language', proficiency_level: 3 }],
    achievements: [{ user_id: 'u1', title: 'ICIC-APTIKOM 2026', achievement_date: '2026-10-08' }],
  })
  let capturedFacts: any = null  // penampung fakta yang diterima generator
  const result = await regenerateApprovalCoverLetter(db, {  // panggil regenerasi
    async regenerateCoverLetter(params) {  // generator palsu menangkap fakta klaim
      capturedFacts = params.claimFacts
      const draft = 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems with a GPA of 3.79/4.00, and I am still studying.'  // draf berisi IPK 3.79/4.00
      const guarded = applyClaimGuards(draft, params.claimFacts)  // terapkan penjaga klaim pada draf
      assert.deepEqual(guarded.violations, [])  // harapan: tidak ada pelanggaran
      return guarded.text  // kembalikan teks terjaga
    },
  }, { userId: 'u1', approvalId: 'a2', now: new Date('2026-12-04') })  // parameter pemanggilan
  assert.ok(capturedFacts?.gpa, 'claimFacts must include education GPA')  // harapan: fakta klaim memuat IPK
  assert.match(result.coverLetter, /3\.79\/4\.00/)  // harapan: IPK 3.79/4.00 tetap ada
  assert.match(result.coverLetter, /currently pursuing a B\.Sc\./)  // harapan: gelar ditulis sedang ditempuh
  assert.match(result.coverLetter, /about 1 year of work experience/)  // harapan: pengalaman sekitar 1 tahun
})
