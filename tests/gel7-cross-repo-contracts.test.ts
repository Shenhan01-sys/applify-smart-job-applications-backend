// Tes kontrak lintas repo: pembaca teks (regex) yang memastikan konstanta yang harus sama di backend, worker, frontend, dan database memang sama.
// Sumber yang dibaca: services/linkedin-pdf.ts, api/routes/profile-import.ts, migrasi Storage, kode worker dan frontend (bila repo itu ada di samping backend).
// Jenis: pembaca teks. Jalan: `npx tsx --test tests/gel7-cross-repo-contracts.test.ts`. Tes dilewati bagi folder yang tidak ada (existsSync).
// Konsep: tes ini tidak menjalankan kode; ia membaca file sebagai string lalu mencocokkan dengan regex, cocok untuk menjaga angka yang diulang di banyak repo.
import { test } from 'node:test'  // test (node:test)
import assert from 'node:assert/strict'  // assert strict; match = teks harus cocok dengan regex
import { existsSync, readFileSync } from 'node:fs'  // existsSync: cek file ada; readFileSync: baca isi file
import path from 'node:path'  // path.join/resolve untuk menyusun path file

const ROOT = path.resolve(import.meta.dirname, '../..')  // folder induk yang berisi backend/, worker/, database/, dan frontend
const FIVE_MB = 5 * 1024 * 1024  // batas 5 MB dalam byte (5242880)

// Perilaku: batas ukuran dokumen 5 MB sama di backend, worker, frontend, dan migrasi bucket Storage.
// Dicegah: frontend mengizinkan 10 MB, tetapi backend menolak 5 MB, sehingga pengguna melihat error aneh setelah upload.
test('47.1 P3-3: batas ukuran dokumen 5 MB (5242880 byte) konsisten lintas backend, worker, frontend, dan migrasi Storage', () => {
  const backendPdf = readFileSync(path.join(ROOT, 'backend/services/linkedin-pdf.ts'), 'utf8')  // baca kode PDF di backend
  assert.match(backendPdf, /export const PDF_MAX_BYTES = 5 \* 1024 \* 1024/)  // harapan: PDF_MAX_BYTES = 5 * 1024 * 1024

  const backendRoute = readFileSync(path.join(ROOT, 'backend/api/routes/profile-import.ts'), 'utf8')  // baca rute impor profil
  assert.match(backendRoute, /const BODY_LIMIT = PDF_MAX_BYTES \+ 1/)  // harapan: batas body = batas PDF + 1 byte

  const migrationPath = path.join(ROOT, 'database/migrations/2026-11-20_resume_storage.sql')  // path migrasi bucket resume
  if (existsSync(migrationPath)) {  // hanya dicek bila repo database ada
    assert.match(readFileSync(migrationPath, 'utf8'), new RegExp(`file_size_limit[\\s\\S]{0,80}${FIVE_MB}`))  // harapan: file_size_limit pada migrasi berisi 5242880
  }

  const workerResume = path.join(ROOT, 'worker/src/lib/resumeFile.ts')  // kode worker untuk file resume
  if (existsSync(workerResume)) {  // dicek bila ada
    assert.match(readFileSync(workerResume, 'utf8'), /5 \* 1024 \* 1024/)  // harapan: worker memakai 5 MB juga
  }
  const workerDocs = path.join(ROOT, 'worker/src/lib/profileDocuments.ts')  // kode dokumen profil di worker
  if (existsSync(workerDocs)) {
    assert.match(readFileSync(workerDocs, 'utf8'), /DOCUMENT_MAX_BYTES = 5 \* 1024 \* 1024/)  // harapan: DOCUMENT_MAX_BYTES = 5 MB
  }

  const feResume = path.join(ROOT, 'applify-smart-job-applications/src/lib/resumeUpload.ts')  // kode unggah resume di frontend
  if (existsSync(feResume)) {
    assert.match(readFileSync(feResume, 'utf8'), /5 \* 1024 \* 1024/)  // harapan: frontend memakai 5 MB juga
  }
  const feDocs = path.join(ROOT, 'applify-smart-job-applications/src/lib/profileDocuments.ts')  // kode dokumen profil di frontend
  if (existsSync(feDocs)) {
    assert.match(readFileSync(feDocs, 'utf8'), /5 \* 1024 \* 1024/)  // harapan: frontend dokumen profil memakai 5 MB
  }
})

// Perilaku: tiga file migrasi DRAFT di backend identik byte-per-byte dengan versi kanonik di folder database.
// Dicegah: salinan di backend berbeda dari migrasi yang benar sehingga orang menjalankan SQL yang salah.
test('48.3 BS-10: berkas DRAFT SQL di backend/docs dan backend/migrations identik byte-for-byte dengan database/migrations', (t) => {
  const dbDir = path.join(ROOT, 'database/migrations')  // folder migrasi database
  if (!existsSync(dbDir)) return t.skip('folder database/migrations tidak tersedia di samping backend')  // lewati tes bila folder database tidak tersedia (t.skip)

  // Pasangan [salinan, kanonik].
  const pairs: Array<[string, string]> = [
    ['backend/docs/DRAFT_2026-11-23_jobs_apply_channel.sql', 'database/migrations/DRAFT_2026-11-23_jobs_apply_channel.sql'],  // DRAFT kanal lamaran lowongan
    ['backend/migrations/DRAFT_2026-11-24_ai_applications_one_active_per_job.sql', 'database/migrations/DRAFT_2026-11-24_ai_applications_one_active_per_job.sql'],  // DRAFT satu lamaran aktif per lowongan
    ['backend/migrations/DRAFT_2026-11-24_jobs_read_own_applied.sql', 'database/migrations/DRAFT_2026-11-24_jobs_read_own_applied.sql'],  // DRAFT baca lowongan yang sudah dilamar sendiri
  ]
  for (const [copyRel, canonRel] of pairs) {  // loop atas semua pasangan
    assert.equal(  // assert.equal membandingkan isi teks kedua file sepenuhnya
      readFileSync(path.join(ROOT, copyRel), 'utf8'),  // isi salinan di backend
      readFileSync(path.join(ROOT, canonRel), 'utf8'),  // isi versi kanonik
      `${copyRel} harus identik dengan ${canonRel}`  // pesan yang tampil bila berbeda
    )
  }
})

// Perilaku: log error di service backend tidak membuang objek Error mentah ke console.error.
// Dicegah: objek Error mentah dapat membawa header atau token ke log (pembocoran rahasia).
test('48.5 H-14: log galat service backend tidak membuang objek Error mentah langsung ke console.error', () => {
  for (const rel of [  // tiga service yang diperiksa
    'backend/services/session-manager.service.ts',
    'backend/services/form-autofill.service.ts',
    'backend/services/automation.service.ts',
  ]) {
    const src = readFileSync(path.join(ROOT, rel), 'utf8')  // baca source service sebagai teks
    assert.doesNotMatch(src, /console\.error\([^)]*,\s*error\s*\)/, rel)  // harapan: tidak ada pola `console.error(..., error)` dengan objek error mentah (doesNotMatch)
  }
})
