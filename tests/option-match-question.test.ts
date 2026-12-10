// Tes unit untuk services/option-match.ts (stripQuestionPrefix, matchOptionForQuestion): pilihan formulir yang teksnya diawali judul pertanyaan.
// Jenis: unit murni. Jalankan: npx tsx --test tests/option-match-question.test.ts
// Latar: sebagian portal (Workable) menempelkan pertanyaan di depan jawaban, mis. "Are you ... employee? No". Tes memastikan Yes/No tidak tertukar.
// Padanan Laravel: tes pada helper normalisasi string dengan data provider (loop beberapa kasus).
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { matchOptionForQuestion, stripQuestionPrefix } from '../services/option-match.js'  // stripQuestionPrefix: buang awalan pertanyaan; matchOptionForQuestion: cocokkan jawaban ke pilihan sesudah awalan dibuang

const Q_FRIEND = 'Are you a friend or family of a current employee of the company?'  // tiga pertanyaan contoh dari portal asli
const Q_DIRECTOR = 'Do you current hold any directorships or running any side businesses?'
const Q_VISA = 'Will you now or in the future require sponsorship for employment visa status to work in the country?'

// Perilaku: awalan dibuang hanya pada batas kata; huruf besar kecil dan tanda baca tidak berpengaruh.
test('stripQuestionPrefix: membuang awalan pertanyaan pada batas kata, huruf dan tanda baca tidak berpengaruh', () => {
  assert.equal(stripQuestionPrefix(`${Q_FRIEND} No`, [Q_FRIEND]), 'no')  // awalan dibuang, sisa "no"
  assert.equal(stripQuestionPrefix(`${Q_FRIEND}No`, [Q_FRIEND]), 'no')  // tanpa spasi tetap berhasil
  assert.equal(stripQuestionPrefix(`${Q_FRIEND.toUpperCase()}  YES`, [Q_FRIEND]), 'yes')  // huruf besar semua tetap berhasil
  assert.equal(stripQuestionPrefix(`${Q_FRIEND.replace('?', '')}: No, thanks`, [Q_FRIEND]), 'no thanks')  // tanpa tanda tanya, ada titik dua dan koma: sisa "no thanks"
  assert.equal(stripQuestionPrefix('No', [Q_FRIEND]), 'No', 'tanpa awalan: apa adanya')  // tanpa awalan: teks apa adanya
  assert.equal(stripQuestionPrefix(Q_FRIEND, [Q_FRIEND]), Q_FRIEND, 'tanpa sisa: apa adanya')  // tanpa sisa jawaban: apa adanya
  assert.equal(stripQuestionPrefix(`${Q_VISA} No`, [Q_FRIEND]), `${Q_VISA} No`, 'pertanyaan lain: apa adanya')  // awalan milik pertanyaan lain: tidak dibuang
  assert.equal(stripQuestionPrefix(`${Q_FRIEND.replace('?', '')}s No`, [Q_FRIEND]), `${Q_FRIEND.replace('?', '')}s No`, 'bukan batas kata')  // "employees" bukan batas kata: tidak dibuang
})

// Perilaku: tiga pertanyaan Workable dari uji nyata memilih pilihan yang benar.
test('matchOptionForQuestion: tiga pertanyaan Workable dari UAT memilih pilihan yang dijawab', () => {
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Yes', 'No'], [Q_FRIEND]), 'No')  // No -> pilihan No
  assert.equal(matchOptionForQuestion(`${Q_DIRECTOR} YES`, ['YES', 'NO'], [Q_DIRECTOR]), 'YES')  // YES -> pilihan YES
  assert.equal(matchOptionForQuestion(`${Q_VISA} NO`, ['YES', 'NO'], [Q_VISA]), 'NO')  // NO -> pilihan NO
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`], [Q_FRIEND]), `${Q_FRIEND} No`)  // pilihan yang juga berawalan pertanyaan tetap cocok
  assert.equal(matchOptionForQuestion('No', [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`], [Q_FRIEND]), `${Q_FRIEND} No`)  // jawaban pendek cocok ke pilihan berawalan
})

// Perilaku: Yes dan No tidak pernah tertukar pada urutan atau huruf apa pun.
test('matchOptionForQuestion: Yes/No persis pada token pilihan, tidak pernah tertukar', () => {
  const qs = [Q_FRIEND]
  for (const options of [['Yes', 'No'], ['No', 'Yes'], ['YES', 'NO'], [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`]]) {  // empat susunan pilihan berbeda
    const no = options.find((o) => /no$/i.test(o))  // token "no" di akhir pilihan
    const yes = options.find((o) => /yes$/i.test(o))  // token "yes" di akhir pilihan
    assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, options, qs), no, options.join('|'))  // jawaban No harus ke pilihan no
    assert.equal(matchOptionForQuestion(`${Q_FRIEND} NO`, options, qs), no, options.join('|'))  // huruf besar tetap
    assert.equal(matchOptionForQuestion(`${Q_FRIEND} Yes`, options, qs), yes, options.join('|'))  // jawaban Yes harus ke pilihan yes
    assert.equal(matchOptionForQuestion('no', options, qs), no, options.join('|'))  // jawaban tanpa awalan juga
  }
  // Kata penyangkal tidak boleh dianggap kata henti.
  // Kata penyangkal tidak pernah jatuh sebagai kata henti: "Not willing" bukan "Willing", "Tidak" bukan "Ya".
  assert.equal(matchOptionForQuestion('Not willing', ['Willing', 'Not willing'], []), 'Not willing')  // "Not willing" tetap Not willing
  assert.equal(matchOptionForQuestion(`${Q_VISA} Tidak`, ['Ya', 'Tidak'], [Q_VISA]), 'Tidak')  // Tidak -> Tidak
  assert.equal(matchOptionForQuestion(`${Q_VISA} Ya`, ['Ya', 'Tidak'], [Q_VISA]), 'Ya')  // Ya -> Ya
  assert.equal(matchOptionForQuestion(`${Q_VISA} No`, ['Ya', 'Tidak'], [Q_VISA]), 'Tidak', 'padanan ID-EN tetap berlaku sesudah awalan dibuang')  // No -> Tidak lewat padanan ID-EN
})

// Perilaku: tanpa padanan atau bila ambigu hasilnya null, tidak menebak.
test('matchOptionForQuestion: tanpa padanan atau ambigu menghasilkan null (tidak menebak)', () => {
  const qs = [Q_FRIEND]
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Maybe', 'Perhaps'], qs), null)  // pilihan tidak relevan
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Yes', 'Maybe'], qs), null, 'No tidak jatuh ke Yes')  // No tidak jatuh ke Yes
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['No', 'No'], qs), null)  // dua pilihan sama
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, [`${Q_FRIEND}: no`, `${Q_FRIEND} - no`], qs), null)  // dua pilihan setelah awalan dibuang sama-sama "no"
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['No thanks', 'No way'], qs), null, 'dua pilihan berawalan jawaban')  // dua pilihan berawalan jawaban
  assert.equal(matchOptionForQuestion(`${Q_VISA} No`, ['Yes', 'No'], qs), null, 'awalan pertanyaan lain tidak dibuang')  // awalan milik pertanyaan lain
  assert.equal(matchOptionForQuestion('', ['Yes', 'No'], qs), null)  // jawaban kosong
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Yes', 'No'], []), null, 'tanpa judul pertanyaan tidak ada yang dibuang')  // tanpa daftar judul pertanyaan, tidak ada yang dibuang
})
