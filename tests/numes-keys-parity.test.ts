// Tes paritas file: numes-keys.ts harus sama persis di backend, worker, dan Edge Function Supabase.
// Jenis: tes pembanding teks (membaca source sebagai string) + unit untuk matchOptionStrict. Jalankan: npx tsx --test tests/numes-keys-parity.test.ts
// Padanan Laravel: seperti tes yang membandingkan dua file config/stub agar tidak menyimpang (assertFileEquals / assertSame pada isi file).
// Fixture: tidak ada; yang dibaca adalah file source asli di repo saudara.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { existsSync, readFileSync } from 'node:fs'  // existsSync: cek file ada; readFileSync: baca isi file sebagai teks
import { matchOptionStrict } from '../services/option-match.js'  // fungsi pencocok pilihan dropdown yang diuji pada tes kedua

const workerUrl = new URL('../../worker/src/lib/numes-keys.ts', import.meta.url)  // lokasi salinan di repo worker (relatif terhadap file tes ini)
const edgeUrl = new URL('../../applify-smart-job-applications/supabase/functions/_shared/numes-keys.ts', import.meta.url)  // lokasi salinan di Edge Function frontend
// Repo saudara hanya ada pada tata letak monorepo/worktree; pada checkout backend sendirian (CI, Railway) tes dilewati.
const siblingsPresent = existsSync(workerUrl) && existsSync(edgeUrl)  // true bila kedua repo saudara ada; bila tidak (CI backend saja) tes dilewati

// Perilaku: tiga salinan identik. Bila satu diubah tanpa yang lain, kunci pencocokan bisa beda antar komponen dan jawaban formulir salah.
// Opsi skip: tes ditandai dilewati (bukan gagal) bila repo saudara tidak ada.
test('J5-07: numes-keys.ts identik byte-for-byte antara backend, worker, dan Edge Function', { skip: !siblingsPresent && 'repo worker/frontend tidak ada di sebelah backend' }, () => {
  const backendCopy = readFileSync(new URL('../services/numes-keys.ts', import.meta.url), 'utf8')  // salinan backend dijadikan acuan
  const workerCopy = readFileSync(workerUrl, 'utf8')  // salinan worker
  const edgeCopy = readFileSync(edgeUrl, 'utf8')  // salinan Edge Function
  assert.equal(workerCopy, backendCopy, 'worker/src/lib/numes-keys.ts menyimpang dari backend')  // harus sama persis dengan backend (pesan gagal ikut disertakan)
  assert.equal(edgeCopy, backendCopy, 'supabase/functions/_shared/numes-keys.ts menyimpang dari backend')  // sama untuk Edge Function
})

// Perilaku: pencocok pilihan strict memahami alias Indonesia-Inggris (pendidikan, tipe kerja, lokasi kerja, waktu mulai).
test('U2B-10 (sisi backend): option-match mendukung alias ID-EN pendidikan, tipe kerja, lokasi kerja, dan waktu mulai', () => {
  assert.equal(matchOptionStrict('S1', ["High School", "Bachelor's Degree", "Master's Degree"]), "Bachelor's Degree")  // S1 cocok dengan Bachelor's Degree
  assert.equal(matchOptionStrict('Sarjana', ['Diploma', 'Bachelor', 'Master']), 'Bachelor')  // Sarjana cocok dengan Bachelor
  assert.equal(matchOptionStrict('Magang', ['Full-time', 'Internship', 'Contract']), 'Internship')  // Magang cocok dengan Internship
  assert.equal(matchOptionStrict('Jarak jauh', ['Onsite', 'Hybrid', 'Remote']), 'Remote')  // Jarak jauh cocok dengan Remote
  assert.equal(matchOptionStrict('Segera', ['Immediately', '30 days']), 'Immediately')  // Segera cocok dengan Immediately
})
