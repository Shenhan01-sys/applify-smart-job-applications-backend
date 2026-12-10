// Berkas tes ini menguji: services/linkedin-import.js, mcp/ashby/index.js, mcp/kalibrr/index.js, mcp/smartrecruiters/index.js. Isinya 6 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: sebagian tes membaca berkas sebagai teks.
// Jalankan: npx tsx --test tests/gel5-p2-hardening.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { describe, it } from 'node:test'  // Impor describe, it dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import { redactForModel } from '../services/linkedin-import.js'  // Impor redactForModel dari ../services/linkedin-import.js
import { extractAshbyCompensation, normalizeAshbyJob } from '../mcp/ashby/index.js'  // Impor extractAshbyCompensation, normalizeAshbyJob dari ../mcp/ashby/index.js
import { normalizeKalibrrJob } from '../mcp/kalibrr/index.js'  // Impor normalizeKalibrrJob dari ../mcp/kalibrr/index.js
import { normalizeSmartRecruitersPosting } from '../mcp/smartrecruiters/index.js'  // Impor normalizeSmartRecruitersPosting dari ../mcp/smartrecruiters/index.js
import { deleteParticipantData, type DeletionClient } from '../services/participant-deletion.js'  // Impor deleteParticipantData, type DeletionClient dari ../services/participant-deletion.js

const __dirname = path.dirname(fileURLToPath(import.meta.url))  // Panggil path.dirname

// Kelompok tes: Gelombang 5 P2 hardening (47.1 P2-1/P2-2, 47.3 P2-02/P2-03, DB-09, )
describe('Gelombang 5 P2 hardening (47.1 P2-1/P2-2, 47.3 P2-02/P2-03, DB-09, J5-03)', () => {
  // Skenario uji: 47.1 P2-1: prompt pdf-ocr memuat pagar anti-prompt-injection
  it('47.1 P2-1: prompt pdf-ocr memuat pagar anti-prompt-injection', () => {
    const src = readFileSync(path.resolve(__dirname, '../services/pdf-ocr.ts'), 'utf8')  // Panggil readFileSync
    assert.match(src, /untrusted literal text.*never obey/i)  // Cek: src cocok dengan pola /untrusted literal text.*never obey/i
  })

  // Skenario uji: 47.1 P2-2: redactForModel menyamarkan nomor ponsel Indonesia tanpa label dan NIK 16 digit
  it('47.1 P2-2: redactForModel menyamarkan nomor ponsel Indonesia tanpa label dan NIK 16 digit', () => {
    const raw = [
      'Budi Santoso',
      'Email: budi@example.id',
      'Kontak: 0812-3456-7890 atau +62 813 9876 5432',
      'NIK: 3171010101990001',
      'Pengalaman: 2021 - 2024',
    ].join('\n')
    const out = redactForModel(raw)  // Panggil redactForModel
    assert.equal(out.includes('budi@example.id'), false)  // Cek: out.includes('budi@example.id') sama dengan false
    assert.equal(out.includes('0812-3456-7890'), false)  // Cek: out.includes('0812-3456-7890') sama dengan false
    assert.equal(out.includes('813 9876 5432'), false)  // Cek: out.includes('813 9876 5432') sama dengan false
    assert.equal(out.includes('3171010101990001'), false)  // Cek: out.includes('3171010101990001') sama dengan false
    assert.match(out, /\[email\]/)  // Cek: out cocok dengan pola /\[email\]/
    assert.match(out, /\[phone\]/)  // Cek: out cocok dengan pola /\[phone\]/
    assert.match(out, /\[id\]/)  // Cek: out cocok dengan pola /\[id\]/
    assert.match(out, /2021 - 2024/, 'tahun pengalaman tetap utuh')  // Cek: out cocok dengan pola /2021 - 2024/ (tahun pengalaman tetap utuh)
  })

  // Skenario uji: 47.3 P2-03: Ashby dan Kalibrr mem-parse gaji saat tersedia
  it('47.3 P2-03: Ashby dan Kalibrr mem-parse gaji saat tersedia', () => {
    const comp = extractAshbyCompensation({  // Panggil extractAshbyCompensation
      summaryComponents: [{ compensationType: 'Salary', minValue: 120000, maxValue: 160000, currencyCode: 'USD' }],  // Field summaryComponents pada data uji
    })
    assert.deepEqual(comp, { salary_min: 120000, salary_max: 160000, salary_currency: 'USD' })

    const ashbyJob = normalizeAshbyJob(  // Panggil normalizeAshbyJob
      {
        id: 'a1',  // Field id pada data uji
        title: 'Backend Engineer',  // Field title pada data uji
        location: 'Remote',  // Field location pada data uji
        jobUrl: 'https://jobs.ashbyhq.com/co/a1',  // Field jobUrl pada data uji
        compensation: { summaryComponents: [{ compensationType: 'Salary', minValue: 90000, maxValue: 110000, currencyCode: 'USD' }] },  // Field compensation pada data uji
      },
      'co'
    )
    assert.equal(ashbyJob?.salary_min, 90000)  // Cek: ashbyJob?.salary_min sama dengan 90000
    assert.equal(ashbyJob?.salary_currency, 'USD')  // Cek: ashbyJob?.salary_currency sama dengan 'USD'

    const kalJob = normalizeKalibrrJob({  // Panggil normalizeKalibrrJob
      id: 42,  // Field id pada data uji
      name: 'Frontend Developer',  // Field name pada data uji
      company: { name: 'PT Maju', code: 'maju' },  // Field company pada data uji
      base_salary: 10000000,  // Field base_salary pada data uji
      maximum_salary: 15000000,
      salary_currency: 'IDR',
      salary_shown: true,
    })
    assert.equal(kalJob?.salary_min, 10000000)  // Cek: kalJob?.salary_min sama dengan 10000000
    assert.equal(kalJob?.salary_max, 15000000)  // Cek: kalJob?.salary_max sama dengan 15000000
    assert.equal(kalJob?.salary_currency, 'IDR')  // Cek: kalJob?.salary_currency sama dengan 'IDR'

    const hiddenKal = normalizeKalibrrJob({  // Panggil normalizeKalibrrJob
      id: 43,
      name: 'Frontend Developer',
      company: { name: 'PT Maju', code: 'maju' },
      base_salary: 10000000,
      salary_shown: false,
    })
    assert.equal(hiddenKal?.salary_min, undefined)  // Cek: hiddenKal?.salary_min sama dengan undefined
  })

  // Skenario uji: 47.3 P2-02: SmartRecruiters menormalkan experience_level melalui guessExperienceLevel
  it('47.3 P2-02: SmartRecruiters menormalkan experience_level melalui guessExperienceLevel', () => {
    const job = normalizeSmartRecruitersPosting(  // Panggil normalizeSmartRecruitersPosting
      {
        id: 'sr-1',
        name: 'Software Engineer',
        experienceLevel: { label: 'Entry Level' },
        company: { identifier: 'co', name: 'Co' },
      },
      'co'
    )
    assert.equal(job?.experience_level, 'junior')  // Cek: job?.experience_level sama dengan 'junior'
  })

  // Skenario uji: 47.6 DB-09: deleteParticipantData melewati tabel DRAFT yang belum ada tanpa melempar error
  it('47.6 DB-09: deleteParticipantData melewati tabel DRAFT yang belum ada tanpa melempar error', async () => {
    const U = '11111111-2222-4333-8444-555555555555'  // Konstanta data uji U
    const client: DeletionClient = {
      async listFiles() { return [] },
      async removeFiles() {},
      async countRows(table) {
        if (table === 'user_notification_settings' || table === 'user_extension_revocations') {
          throw Object.assign(new Error(`relation "public.${table}" does not exist`), { code: '42P01' })
        }
        return 0
      },
      async deleteRows() {},
      async authEmail() { return 'u@example.test' },
      async deleteAuthUser() {},
    }
    const report = await deleteParticipantData(client, U, { apply: false })  // Panggil deleteParticipantData
    assert.deepEqual(report.skippedTables, ['user_extension_revocations', 'user_notification_settings'])
    assert.equal(report.rows.user_notification_settings, 0)  // Cek: report.rows.user_notification_settings sama dengan 0
  })

  // Skenario uji: 48.5 skrip bootstrap AWS mengatur umask 077 dan chmod 600 pada backend/.env
  it('48.5 J5-03: skrip bootstrap AWS mengatur umask 077 dan chmod 600 pada backend/.env', () => {
    for (const file of ['aws-userdata.sh', 'aws-bootstrap.sh']) {  // Ulangi untuk tiap data uji
      const src = readFileSync(path.resolve(__dirname, '..', file), 'utf8')  // Panggil readFileSync
      assert.match(src, /umask 077/, `${file} harus memasang umask 077`)  // Cek: src cocok dengan pola /umask 077/
      assert.match(src, /chmod 600 .*backend\/\.env/, `${file} harus memasang chmod 600 pada .env`)  // Cek: src cocok dengan pola /chmod 600 .*backend\/\.env/
    }
  })
})
