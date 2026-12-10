// Tes unit untuk services/option-match.ts: padanan alias Indonesia-Inggris saat mencocokkan jawaban profil ke pilihan dropdown situs.
// Jenis: unit murni. Jalankan: npx tsx --test tests/option-match-alias.test.ts
// Padanan Laravel: tes helper pencocok string (assertSame/assertNull). null = tidak ada padanan pasti, jadi worker bertanya ke pengguna.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { matchOptionStrict, optionAliases } from '../services/option-match.ts'  // matchOptionStrict: cocokkan satu jawaban ke satu pilihan, null bila tidak pasti

// Padanan Indonesia-Inggris (uji JobStreet dan Dealls 25 November 2026): jawaban profil dan pilihan situs beda bahasa.

// Perilaku: Ya/Yes, Tidak/No, jenis kelamin, dan bulan dipetakan lintas bahasa.
test('padanan ID-EN: Ya/Yes, Tidak/No, jenis kelamin, bulan', () => {
  assert.equal(matchOptionStrict('Ya', ['Yes', 'No']), 'Yes')  // Ya -> Yes
  assert.equal(matchOptionStrict('No', ['Ya', 'Tidak']), 'Tidak')  // No -> Tidak
  assert.equal(matchOptionStrict('Pria', ['Male', 'Female', 'Prefer not to say']), 'Male')  // Pria -> Male
  assert.equal(matchOptionStrict('Female', ['Laki-laki', 'Perempuan']), 'Perempuan')  // Female -> Perempuan
  assert.equal(matchOptionStrict('Agustus', ['Jan', 'Feb', 'Aug', 'Sep']), 'Aug')  // Agustus -> Aug (singkatan bulan)
  assert.equal(matchOptionStrict('October', ['Januari', 'Oktober', 'November']), 'Oktober')  // October -> Oktober
  assert.equal(matchOptionStrict('Mei', ['April', 'May', 'June']), 'May')  // Mei -> May
})

// Perilaku: alias tetap patuh batas kata; "No" tidak boleh menempel ke "None" atau "Non-binary".
test('padanan tetap mengikuti batas kata: Yes cocok dengan "Yes, I am authorized", No tidak cocok dengan None', () => {
  assert.equal(matchOptionStrict('Ya', ['Yes, I am authorized', 'No, I need sponsorship']), 'Yes, I am authorized')  // Yes cocok dengan kalimat yang diawali Yes
  assert.equal(matchOptionStrict('Tidak', ['None', 'Non-binary']), null)  // Tidak tidak cocok dengan None/Non-binary, hasil null
})

// Perilaku: kecocokan langsung didahulukan; bila alias menunjuk dua pilihan sekaligus hasilnya null (ambigu, jangan menebak).
test('cocok langsung didahulukan; padanan yang menunjuk dua pilihan berbeda ditolak (ambigu)', () => {
  assert.equal(matchOptionStrict('Ya', ['Ya', 'Yes']), 'Ya')  // teks sama persis menang
  assert.equal(matchOptionStrict('Sekarang', ['Present', 'Current']), null)  // Present dan Current sama-sama cocok: ambigu, null
  assert.equal(matchOptionStrict('Ya', ['Yes', 'Yes']), null)  // dua pilihan identik: null
})

// Perilaku: tanpa padanan pasti tetap null, tidak ada sinonim longgar.
test('tanpa padanan yang pasti, tetap null (tidak ada sinonim longgar)', () => {
  assert.equal(matchOptionStrict('Mungkin', ['Yes', 'No']), null)  // Mungkin bukan Yes/No
  assert.equal(matchOptionStrict('Jakarta', ['Bandung', 'Surabaya']), null)  // Jakarta bukan Bandung/Surabaya
  assert.deepEqual(optionAliases('Jakarta'), [])  // optionAliases: daftar alias; kata tanpa alias menghasilkan daftar kosong
  assert.ok(optionAliases('YA').includes('yes'))  // alias dicari tanpa membedakan huruf besar kecil
})
