// Tes unit untuk services/contact-tokens (fillContactTokens, maskContact, contactPromptValue): data kontak diganti token sebelum dikirim ke AI dan diisi lagi sesudahnya.
// Alasan: email dan telepon pelamar tidak boleh bocor ke penyedia AI. Fungsi murni tanpa mock. Padanan Laravel: unit test helper teks. Jalankan: npx tsx --test tests/contact-tokens.test.ts
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { fillContactTokens, maskContact, contactPromptValue, EMAIL_TOKEN } from '../services/contact-tokens.js'  // Impor fillContactTokens, maskContact, contactPromptValue, EMAIL... dari ../services/contact-tokens.js

// Tes: token kontak diganti nilai asli
test('token kontak diganti nilai asli', () => {
  assert.equal(fillContactTokens('Siti\n{{email}} | {{phone}} | Bogor', { email: 'a@b.test', phone: '0811' }), 'Siti\na@b.test | 0811 | Bogor')
})

// Tes: token tanpa nilai dibuang beserta pemisah yang menggantung
test('token tanpa nilai dibuang beserta pemisah yang menggantung', () => {
  assert.equal(fillContactTokens('{{email}} | {{phone}} | Bogor', { email: 'a@b.test' }), 'a@b.test | Bogor')
  assert.equal(fillContactTokens('{{email}} | {{ phone }}', { email: 'a@b.test' }), 'a@b.test')  // Cek: fillContactTokens('{{email}} | {{ phone }}', { email: 'a@b.test' }) sama dengan 'a@b.test'
  assert.equal(fillContactTokens('Email: {{email}} | Phone: {{phone}}', { email: 'a@b.test' }), 'Email: a@b.test')
})

// Tes: teks tanpa token tidak diubah sama sekali
test('teks tanpa token tidak diubah sama sekali', () => {
  const t = 'Siti\n  - Membangun | fitur ,\n'
  assert.equal(fillContactTokens(t, { email: 'a@b.test' }), t)  // Cek: fillContactTokens(t, { email: 'a@b.test' }) sama dengan t
})

// Tes: penyamaran tidak menyentuh rentang tahun atau angka biasa
test('penyamaran tidak menyentuh rentang tahun atau angka biasa', () => {
  const out = maskContact('a.b+c@mail.co.id | 0812 3456 7890 | +62 (21) 555-1234\n2019 - 2023, 11 tahun, Rp 10.000.000')  // Panggil maskContact
  assert.equal(out, '[email] | [telepon] | [telepon]\n2019 - 2023, 11 tahun, Rp 10.000.000')  // Cek: out sama dengan '[email] | [telepon] | [telepon]\n2019 - 2023, 11 tahun, Rp 10.000.000'
})

// Tes: nilai kosong ditulis (not provided), nilai ada ditulis sebagai token
test('nilai kosong ditulis (not provided), nilai ada ditulis sebagai token', () => {
  assert.equal(contactPromptValue('', EMAIL_TOKEN), '(not provided)')  // Cek: contactPromptValue('', EMAIL_TOKEN) sama dengan '(not provided)'
  assert.match(contactPromptValue('a@b.test', EMAIL_TOKEN), /^\{\{email\}\} /)  // Cek: contactPromptValue('a@b.test', EMAIL_TOKEN) cocok dengan pola /^\{\{email\}\} /
  assert.doesNotMatch(contactPromptValue('a@b.test', EMAIL_TOKEN), /a@b\.test/)  // Cek: contactPromptValue('a@b.test', EMAIL_TOKEN) tidak cocok dengan pola /a@b\.test/
})
