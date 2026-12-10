/*
 * =====================================================================================================
 * services/tracing.service.ts  |  PELACAKAN PANGGILAN AI KE LANGFUSE (observabilitas)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Langfuse adalah layanan pihak ketiga untuk memantau panggilan model bahasa (berapa token, berapa lama, apa model-nya). File ini membungkusnya:
 *   setiap kali Applify membuat surat lamaran atau jawaban dengan AI, satu "trace" dikirim ke Langfuse. Karena prompt dan keluaran berisi data
 *   pribadi (CV, surat), isi teks TIDAK dikirim secara bawaan: hanya hash SHA-256 dan panjang karakter. Tanpa kunci Langfuse yang sah, klien tetap
 *   dibuat tetapi nonaktif.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/ai-pipeline.service.ts (tracingService.traceAIGeneration, empat tempat) setiap pembuatan teks AI. Jadi ia ikut terpanggil lewat
 *   rute yang memakai pipeline AI (mis. api/routes/ai.ts dan pembuatan/regenerasi draf di api/routes/approval.ts). Tes: tests/tracing-redaction.test.ts.
 *   Fungsi traceApplication, traceAutomation, dan getUserStats tidak dipanggil di mana pun dalam kode backend (terlihat dari pencarian di folder api, services, mcp, scripts).
 *
 * ANALOGI LARAVEL
 *   Mirip integrasi Laravel Telescope / Sentry / Nightwatch: mencatat kejadian untuk pemantauan, bukan bagian logika bisnis.
 *
 * DAFTAR ISI
 *   realKey(), langfuse               pembuat klien dan penolakan kunci contoh
 *   SENSITIVE_META_KEY                pola nama metadata yang tidak boleh dikirim
 *   RedactedLangfuseContent, redactLangfuseText()   redaksi isi teks
 *   sanitizeTraceMetadata(), buildGenerationTracePayload()   penyusun payload aman
 *   TracingService (traceAIGeneration, traceApplication, traceAutomation, getUserStats), tracingService
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Apakah CV pengguna dikirim ke Langfuse?
 *   J: Tidak secara bawaan. redactLangfuseText hanya mengirim hash dan panjang teks, kecuali env LANGFUSE_INCLUDE_CONTENT bernilai persis "true".
 *   T: Apa yang terjadi bila kunci Langfuse tidak diisi?
 *   J: realKey mengubah nilai kosong atau nilai contoh ("pk-...", "your-...") menjadi string kosong sehingga Langfuse tetap nonaktif; tidak ada trace dikirim dengan kunci palsu.
 *   T: Mengapa pemisahan token 40%/60%?
 *   J: Dalam buildGenerationTracePayload total token dibagi 40% input dan 60% output. Alasan pastinya tidak tercatat di kode; kemungkinan perkiraan kasar karena hanya total yang diketahui (dugaan).
 */
// createHash = pembuat hash bawaan Node.js (di sini SHA-256), untuk meredaksi teks.
import { createHash } from 'node:crypto'
// Langfuse = SDK klien layanan pelacakan LLM (langfuse.com). `new Langfuse({...})` membuat klien yang mengirim trace ke server mereka.
import { Langfuse } from 'langfuse'

// Nilai contoh dari .env.example ('pk-...', 'sk-...', 'your-...') dianggap belum diisi,
// supaya Langfuse tetap nonaktif (bukan mengirim trace dengan kunci palsu lalu gagal 401).
// Mengembalikan kunci hanya bila tampak sungguhan: kosong, berakhiran "..." (`\.\.\.$`), atau berawalan "your-" (`^your-`, flag i) dianggap contoh dari .env.example -> ''.
const realKey = (v?: string) => (v && !/\.\.\.$|^your-/i.test(v) ? v : '')

// Klien tunggal untuk seluruh proses. Kunci publik/rahasia dari env LANGFUSE_PUBLIC_KEY dan LANGFUSE_SECRET_KEY; alamat dari LANGFUSE_BASE_URL (bawaan cloud.langfuse.com). `||` memakai bawaan bila kosong.
const langfuse = new Langfuse({
  publicKey: realKey(process.env.LANGFUSE_PUBLIC_KEY),  // kunci publik Langfuse dari env (kosong bila masih nilai contoh)
  secretKey: realKey(process.env.LANGFUSE_SECRET_KEY),  // kunci rahasia Langfuse dari env (kosong bila masih nilai contoh)
  baseUrl: process.env.LANGFUSE_BASE_URL || 'https://cloud.langfuse.com',  // alamat server Langfuse (bawaan cloud.langfuse.com)
})

// Regex nama kunci metadata yang dianggap sensitif (flag i): prompt, output, content, resume, cv, cover_letter / cover-letter / coverletter (`[_-]?` = pemisah opsional), email, phone, whatsapp,
// address, salary, token, secret, password. Kunci yang mengandung salah satunya dibuang oleh sanitizeTraceMetadata.
const SENSITIVE_META_KEY = /prompt|output|content|resume|cv|cover[_-]?letter|email|phone|whatsapp|address|salary|token|secret|password/i

// Bentuk pengganti isi teks: penanda redacted, hash sha256 (heksadesimal), dan jumlah karakter.
export interface RedactedLangfuseContent {
  redacted: true  // penanda bahwa isi sudah disamarkan
  sha256: string  // hash SHA-256 isi (tidak bisa dikembalikan ke teks)
  chars: number  // jumlah karakter isi asli
}

/**
 * Redaksi konten prompt/output AI sebelum dikirim ke Langfuse (47.5 U6-P2-11).
 * Bawaan: hanya hash SHA-256 + panjang karakter (tidak pernah mengirim isi CV/surat/PII ke pihak ketiga).
 * Konten mentah hanya dikirim bila `LANGFUSE_INCLUDE_CONTENT=true` diset eksplisit.
 */
export function redactLangfuseText(
  text: string,  // teks yang akan dikirim ke Langfuse
  env: Record<string, string | undefined> = process.env  // lingkungan konfigurasi (bawaan process.env)
): string | RedactedLangfuseContent {
  // Langkah: ubah ke string; bila env LANGFUSE_INCLUDE_CONTENT (trim, huruf kecil) persis "true" kembalikan isi apa adanya; selain itu kembalikan { redacted: true, sha256, chars }.
  // `createHash('sha256').update(value, 'utf8').digest('hex')` = hash satu arah (tidak bisa dikembalikan ke teks).
  // Kalau diubah: bila kondisi "true" diperlonggar, isi CV/surat pengguna ikut terkirim ke pihak ketiga.
  const value = String(text ?? '')
  // Mode isi penuh hanya bila LANGFUSE_INCLUDE_CONTENT bernilai "true".
  if ((env.LANGFUSE_INCLUDE_CONTENT ?? '').trim().toLowerCase() === 'true') {
    // Kembalikan teks asli (hanya bila mode isi diaktifkan secara eksplisit).
    return value
  }
  // Selain itu: kembalikan hanya penanda, hash, dan panjang. Contoh: "Halo dunia" menjadi { redacted: true, sha256: "...", chars: 10 }.
  return {
    redacted: true,  // penanda
    sha256: createHash('sha256').update(value, 'utf8').digest('hex'),  // hash heksadesimal
    chars: value.length,  // panjang karakter
  }
}

/**
 * Menyaring metadata trace. Parameter: metadata (tipe unknown). Nilai kembali: objek baru.
 * Langkah: bukan objek (atau array/null) -> {}. Untuk tiap pasangan [kunci, nilai] (`Object.entries`): kunci cocok SENSITIVE_META_KEY dibuang; string lebih dari 200 karakter diganti
 * { redacted: true, chars }; selain itu disalin. Kalau diubah: menghapus pengecekan kunci membuat data seperti email atau gaji ikut dikirim.
 */
export function sanitizeTraceMetadata(metadata: unknown): Record<string, unknown> {
  // Bukan objek biasa (null, larik, nilai lain): tidak ada metadata.
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  // Hasil bersih.
  const out: Record<string, unknown> = {}
  // Telusuri tiap pasangan kunci-nilai metadata.
  for (const [k, v] of Object.entries(metadata as Record<string, unknown>)) {
    // Kunci sensitif (prompt, output, email, token, dan sejenisnya): dibuang.
    if (SENSITIVE_META_KEY.test(k)) continue
    // Teks panjang (lebih dari 200 karakter): ganti dengan ringkasan jumlah karakter.
    if (typeof v === 'string' && v.length > 200) {
      // Hanya penanda dan panjang yang disimpan.
      out[k] = { redacted: true, chars: v.length }
    } else {
      // Selain itu: nilai disalin apa adanya.
      out[k] = v
    }
  }
  // Kembalikan metadata yang sudah disaring.
  return out
}

/**
 * Menyusun payload "generation" untuk Langfuse dari satu panggilan AI. Parameter: params (tipe, model, prompt, output, token, biaya, durasi, metadata) dan env.
 * Isi: name = tipe; input/output = hasil redactLangfuseText (hash, bukan isi); usage hanya bila tokensUsed ada: input = 40% (dibulatkan ke bawah `Math.floor`), output = 60%, total = tokensUsed;
 * metadata = metadata aman + cost + duration + contentRedacted (true bila isi tidak ikut dikirim). Fungsi murni (tanpa jaringan), mudah diuji.
 */
export function buildGenerationTracePayload(
  params: {
    type: string  // jenis panggilan (dipakai sebagai nama trace)
    model: string  // nama model
    prompt: string  // prompt (disamarkan sebelum dikirim)
    output: string  // keluaran model (disamarkan sebelum dikirim)
    tokensUsed?: number  // jumlah token (opsional)
    cost?: number  // biaya (opsional)
    duration?: number  // durasi (opsional)
    metadata?: unknown  // metadata (opsional; disaring)
  },
  env: Record<string, string | undefined> = process.env  // lingkungan konfigurasi (bawaan process.env)
) {
  return {
    name: params.type,  // nama generation = jenis panggilan
    model: params.model,  // model yang dipakai
    input: redactLangfuseText(params.prompt, env),  // prompt, disamarkan kecuali LANGFUSE_INCLUDE_CONTENT bernilai true
    output: redactLangfuseText(params.output, env),  // keluaran, disamarkan dengan cara yang sama
    // Rincian penggunaan token hanya bila tokensUsed ada. Pembagian 40 persen masukan dan 60 persen keluaran adalah perkiraan tetap di kode, bukan angka dari penyedia model.
    usage: params.tokensUsed
      ? {
          input: Math.floor(params.tokensUsed * 0.4),  // perkiraan 40 persen token sebagai masukan
          output: Math.floor(params.tokensUsed * 0.6),  // perkiraan 60 persen token sebagai keluaran
          total: params.tokensUsed,  // total token
        }
      : undefined,  // tanpa token: tidak ada rincian
    metadata: {
      ...sanitizeTraceMetadata(params.metadata),  // metadata aman
      cost: params.cost,  // biaya
      duration: params.duration,  // durasi
      contentRedacted: (env.LANGFUSE_INCLUDE_CONTENT ?? '').trim().toLowerCase() !== 'true',  // penanda apakah isi disamarkan
    },
  }
}

// Kelas pembungkus tiga jenis trace (panggilan AI, pengajuan lamaran, panggilan otomasi) ditambah satu stub statistik. Semua method memanggil `langfuse.trace(...)` lalu `trace.update({})`
// (memastikan data dikirim). Method mengembalikan id trace untuk keperluan korelasi. Efek samping: permintaan jaringan ke Langfuse (bila kunci sah).
export class TracingService {
  /**
   * Trace an AI generation call (cover letter, answer, etc.)
   */
  async traceAIGeneration(params: {
    userId: string  // pemilik
    type: 'cover_letter' | 'answer' | 'skill_extraction' | 'match_analysis' | 'cv_generation' | 'cv_evaluation'  // jenis panggilan AI
    model: string  // model
    prompt: string  // prompt
    output: string  // keluaran
    tokensUsed?: number  // jumlah token
    cost?: number  // biaya
    duration?: number  // durasi
    metadata?: any  // metadata
  }) {
    // Metadata trace: tipe, model, dan metadata aman (disaring sanitizeTraceMetadata). `trace.generation(...)` mencatat satu panggilan model beserta payload redaksi.
    const trace = langfuse.trace({
      name: `ai-${params.type}`,  // nama trace memuat jenis panggilan
      userId: params.userId,  // pengguna
      metadata: {  // metadata trace
        type: params.type,  // jenis panggilan
        model: params.model,  // model
        ...sanitizeTraceMetadata(params.metadata),  // metadata yang sudah disaring
      },
    })

    // Catat satu generation (panggilan model) di bawah trace itu.
    const generation = trace.generation(buildGenerationTracePayload(params))

    // Kirim pembaruan (kosong) agar data terkirim.
    await trace.update({})

    // Kembalikan id trace dan id generation untuk korelasi.
    return { traceId: trace.id, generationId: generation.id }
  }

  /**
   * Trace a job application submission
   */
  async traceApplication(params: {
    userId: string  // pemilik
    jobId: string  // id lowongan
    platform: string  // platform
    status: 'started' | 'completed' | 'failed'  // status pengajuan
    steps: Array<{  // langkah-langkah yang dilakukan
      name: string  // nama langkah
      status: 'success' | 'error'  // hasil langkah
      duration: number  // durasi langkah
      error?: string  // pesan galat (opsional)
    }>
    metadata?: any  // metadata (opsional)
  }) {
    // Tidak dipanggil di backend saat ini (tidak ada pemanggil). Metadata di sini TIDAK lewat sanitizeTraceMetadata (`...params.metadata`), jadi jangan dipakai dengan data sensitif tanpa menyaringnya.
    // Tiap langkah dicatat sebagai span.
    const trace = langfuse.trace({
      name: 'job-application',  // nama trace
      userId: params.userId,  // pengguna
      metadata: {  // metadata trace
        jobId: params.jobId,  // id lowongan
        platform: params.platform,  // platform
        status: params.status,  // status
        ...params.metadata,  // metadata tambahan (tidak disaring)
      },
    })

    // Tiap langkah dicatat sebagai span.
    for (const step of params.steps) {
      // Buat span untuk langkah ini.
      trace.span({
        name: step.name,  // nama langkah
        statusMessage: step.status === 'error' ? step.error : undefined,  // pesan galat bila langkah gagal
        input: { step: step.name },  // masukan: nama langkah
        output: { status: step.status },  // keluaran: status langkah
      })
    }

    // Kirim pembaruan agar data terkirim.
    await trace.update({})

    // Kembalikan id trace.
    return trace.id
  }

  /**
   * Trace an MCP/browser automation call
   */
  async traceAutomation(params: {
    userId: string  // pemilik
    platform: string  // platform
    action: string  // aksi
    duration: number  // durasi
    success: boolean  // berhasil atau tidak
    error?: string  // pesan galat (opsional)
    metadata?: any  // metadata (opsional)
  }) {
    // Tidak dipanggil di backend saat ini. Mencatat satu span untuk satu aksi otomasi (platform, aksi, sukses atau tidak).
    const trace = langfuse.trace({
      name: `automation-${params.platform}`,  // nama trace memuat platform
      userId: params.userId,  // pengguna
      metadata: {  // metadata trace
        platform: params.platform,  // platform
        action: params.action,  // aksi
        ...params.metadata,  // metadata tambahan
      },
    })

    // Catat satu span untuk aksi ini.
    trace.span({
      name: params.action,  // nama aksi
      statusMessage: params.error,  // pesan galat
      input: { platform: params.platform, action: params.action },  // masukan
      output: { success: params.success },  // keluaran
    })

    // Kirim pembaruan agar data terkirim.
    await trace.update({})

    // Kembalikan id trace.
    return trace.id
  }

  /**
   * Get user's AI usage stats
   */
  // Stub: mengembalikan nol semua dan belum menanyakan Langfuse (komentar TODO di dalam menyatakan belum diimplementasikan). Tidak ada pemanggil.
  async getUserStats(userId: string, startDate?: Date, endDate?: Date) {
    // This would query Langfuse API for user-specific traces
    // Implementation depends on Langfuse SDK capabilities
    // Nilai tetap (stub): belum menanyakan Langfuse.
    return {
      userId,  // pengguna
      period: { start: startDate, end: endDate },  // periode yang diminta
      totalCalls: 0,  // total panggilan (selalu 0)
      totalTokens: 0,  // total token (selalu 0)
      totalCost: 0,  // total biaya (selalu 0)
      // TODO: Implement actual querying
    }
  }
}

// Instance tunggal yang diimpor ai-pipeline.service.ts.
export const tracingService = new TracingService()
