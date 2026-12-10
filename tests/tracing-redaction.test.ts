// Tes unit untuk services/tracing.service.ts: pengiriman jejak (trace) ke Langfuse tanpa membocorkan data pribadi.
// Jenis: unit murni dengan data sintetis. Jalankan: npx tsx --test tests/tracing-redaction.test.ts
// Padanan Laravel: tes pada logger/observer (misal Telescope) yang memastikan data sensitif disaring sebelum disimpan.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import {  // tiga fungsi: bangun payload trace, samarkan teks, bersihkan metadata
  buildGenerationTracePayload,
  redactLangfuseText,
  sanitizeTraceMetadata,
} from '../services/tracing.service.js'

// Perilaku: bawaannya hanya hash SHA-256 dan panjang teks yang dikirim; prompt/output asli (yang memuat PII) tidak pernah keluar.
test('U6-P2-11 Langfuse redaction: bawaan hanya mengirim hash SHA-256 + panjang, tidak pernah teks prompt/output PII', () => {
  const secretPrompt = 'Nama: Budi Santoso, Email: budi@gmail.com, HP: +6281234567890, Gaji: Rp 15.000.000'  // prompt fiktif memuat nama, email, HP, gaji
  const secretOutput = 'Kepada HRD PT Contoh, saya Budi Santoso ingin melamar...'  // output fiktif berupa surat lamaran

  const payload = buildGenerationTracePayload(  // bangun payload seperti yang akan dikirim ke Langfuse
    {
      type: 'cover_letter',  // jenis generasi: surat lamaran
      model: 'gemini-3.5-flash',  // nama model (fiktif untuk tes)
      prompt: secretPrompt,  // prompt mentah (harus disamarkan)
      output: secretOutput,  // output mentah (harus disamarkan)
      tokensUsed: 500,  // jumlah token ikut dicatat
      metadata: {  // metadata uji: ada yang aman dan ada yang sensitif
        jobId: 'job-1',
        email: 'budi@gmail.com',  // email: harus dibuang
        rawPrompt: secretPrompt,  // rawPrompt: harus dibuang
        longText: 'x'.repeat(250),  // teks panjang: harus diganti ringkasan
      },
    },
    {}  // objek kosong = tanpa env LANGFUSE_INCLUDE_CONTENT
  )

  const serialized = JSON.stringify(payload)  // ubah payload jadi string untuk dicari
  assert.equal(serialized.includes('Budi Santoso'), false)  // nama tidak boleh ada di mana pun
  assert.equal(serialized.includes('budi@gmail.com'), false)  // email tidak boleh ada
  assert.equal(serialized.includes('+6281234567890'), false)  // nomor HP tidak boleh ada
  assert.equal(typeof payload.input, 'object')  // input bukan string mentah, melainkan objek ringkasan
  assert.equal((payload.input as any).redacted, true)  // penanda redacted = true
  assert.equal((payload.input as any).chars, secretPrompt.length)  // panjang karakter dicatat
  assert.match((payload.input as any).sha256, /^[a-f0-9]{64}$/)  // hash SHA-256 berupa 64 karakter heksadesimal
  assert.equal((payload.output as any).redacted, true)  // output juga ditandai redacted
  assert.equal((payload.output as any).chars, secretOutput.length)  // panjang output dicatat
  assert.equal(payload.metadata.contentRedacted, true)  // metadata menandai konten disamarkan
  assert.equal((payload.metadata as any).email, undefined)  // email di metadata dibuang
  assert.equal((payload.metadata as any).rawPrompt, undefined)  // rawPrompt di metadata dibuang
  assert.equal((payload.metadata as any).jobId, 'job-1')  // jobId aman dan tetap ada
  assert.deepEqual((payload.metadata as any).longText, { redacted: true, chars: 250 })  // teks panjang diganti objek {redacted, chars}
})

// Perilaku: konten mentah hanya diizinkan bila LANGFUSE_INCLUDE_CONTENT=true (opt-in sadar risiko).
test('U6-P2-11 Langfuse redaction: konten mentah hanya diizinkan bila LANGFUSE_INCLUDE_CONTENT=true', () => {
  assert.equal(redactLangfuseText('halo', { LANGFUSE_INCLUDE_CONTENT: 'true' }), 'halo')  // dengan opt-in teks apa adanya
  assert.notEqual(redactLangfuseText('halo', { LANGFUSE_INCLUDE_CONTENT: 'false' }), 'halo')  // dengan false teks berubah
  assert.deepEqual(sanitizeTraceMetadata({ ok: 1, phone: '0812', cvText: 'abc' }), { ok: 1 })  // sanitizeTraceMetadata membuang kunci sensitif (phone, cvText) dan menyisakan ok
})
