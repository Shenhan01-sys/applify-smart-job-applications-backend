import test from 'node:test'
import assert from 'node:assert/strict'
import { matchOptionForQuestion, stripQuestionPrefix } from '../services/option-match.js'

const Q_FRIEND = 'Are you a friend or family of a current employee of the company?'
const Q_DIRECTOR = 'Do you current hold any directorships or running any side businesses?'
const Q_VISA = 'Will you now or in the future require sponsorship for employment visa status to work in the country?'

test('stripQuestionPrefix: membuang awalan pertanyaan pada batas kata, huruf dan tanda baca tidak berpengaruh', () => {
  assert.equal(stripQuestionPrefix(`${Q_FRIEND} No`, [Q_FRIEND]), 'no')
  assert.equal(stripQuestionPrefix(`${Q_FRIEND}No`, [Q_FRIEND]), 'no')
  assert.equal(stripQuestionPrefix(`${Q_FRIEND.toUpperCase()}  YES`, [Q_FRIEND]), 'yes')
  assert.equal(stripQuestionPrefix(`${Q_FRIEND.replace('?', '')}: No, thanks`, [Q_FRIEND]), 'no thanks')
  assert.equal(stripQuestionPrefix('No', [Q_FRIEND]), 'No', 'tanpa awalan: apa adanya')
  assert.equal(stripQuestionPrefix(Q_FRIEND, [Q_FRIEND]), Q_FRIEND, 'tanpa sisa: apa adanya')
  assert.equal(stripQuestionPrefix(`${Q_VISA} No`, [Q_FRIEND]), `${Q_VISA} No`, 'pertanyaan lain: apa adanya')
  assert.equal(stripQuestionPrefix(`${Q_FRIEND.replace('?', '')}s No`, [Q_FRIEND]), `${Q_FRIEND.replace('?', '')}s No`, 'bukan batas kata')
})

test('matchOptionForQuestion: tiga pertanyaan Workable dari UAT memilih pilihan yang dijawab', () => {
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Yes', 'No'], [Q_FRIEND]), 'No')
  assert.equal(matchOptionForQuestion(`${Q_DIRECTOR} YES`, ['YES', 'NO'], [Q_DIRECTOR]), 'YES')
  assert.equal(matchOptionForQuestion(`${Q_VISA} NO`, ['YES', 'NO'], [Q_VISA]), 'NO')
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`], [Q_FRIEND]), `${Q_FRIEND} No`)
  assert.equal(matchOptionForQuestion('No', [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`], [Q_FRIEND]), `${Q_FRIEND} No`)
})

test('matchOptionForQuestion: Yes/No persis pada token pilihan, tidak pernah tertukar', () => {
  const qs = [Q_FRIEND]
  for (const options of [['Yes', 'No'], ['No', 'Yes'], ['YES', 'NO'], [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`]]) {
    const no = options.find((o) => /no$/i.test(o))
    const yes = options.find((o) => /yes$/i.test(o))
    assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, options, qs), no, options.join('|'))
    assert.equal(matchOptionForQuestion(`${Q_FRIEND} NO`, options, qs), no, options.join('|'))
    assert.equal(matchOptionForQuestion(`${Q_FRIEND} Yes`, options, qs), yes, options.join('|'))
    assert.equal(matchOptionForQuestion('no', options, qs), no, options.join('|'))
  }
  // Kata penyangkal tidak pernah jatuh sebagai kata henti: "Not willing" bukan "Willing", "Tidak" bukan "Ya".
  assert.equal(matchOptionForQuestion('Not willing', ['Willing', 'Not willing'], []), 'Not willing')
  assert.equal(matchOptionForQuestion(`${Q_VISA} Tidak`, ['Ya', 'Tidak'], [Q_VISA]), 'Tidak')
  assert.equal(matchOptionForQuestion(`${Q_VISA} Ya`, ['Ya', 'Tidak'], [Q_VISA]), 'Ya')
  assert.equal(matchOptionForQuestion(`${Q_VISA} No`, ['Ya', 'Tidak'], [Q_VISA]), 'Tidak', 'padanan ID-EN tetap berlaku sesudah awalan dibuang')
})

test('matchOptionForQuestion: tanpa padanan atau ambigu menghasilkan null (tidak menebak)', () => {
  const qs = [Q_FRIEND]
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Maybe', 'Perhaps'], qs), null)
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Yes', 'Maybe'], qs), null, 'No tidak jatuh ke Yes')
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['No', 'No'], qs), null)
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, [`${Q_FRIEND}: no`, `${Q_FRIEND} - no`], qs), null)
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['No thanks', 'No way'], qs), null, 'dua pilihan berawalan jawaban')
  assert.equal(matchOptionForQuestion(`${Q_VISA} No`, ['Yes', 'No'], qs), null, 'awalan pertanyaan lain tidak dibuang')
  assert.equal(matchOptionForQuestion('', ['Yes', 'No'], qs), null)
  assert.equal(matchOptionForQuestion(`${Q_FRIEND} No`, ['Yes', 'No'], []), null, 'tanpa judul pertanyaan tidak ada yang dibuang')
})
