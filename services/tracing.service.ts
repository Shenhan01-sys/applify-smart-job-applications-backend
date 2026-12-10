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
  publicKey: realKey(process.env.LANGFUSE_PUBLIC_KEY),
  secretKey: realKey(process.env.LANGFUSE_SECRET_KEY),
  baseUrl: process.env.LANGFUSE_BASE_URL || 'https://cloud.langfuse.com',
})

// Regex nama kunci metadata yang dianggap sensitif (flag i): prompt, output, content, resume, cv, cover_letter / cover-letter / coverletter (`[_-]?` = pemisah opsional), email, phone, whatsapp,
// address, salary, token, secret, password. Kunci yang mengandung salah satunya dibuang oleh sanitizeTraceMetadata.
const SENSITIVE_META_KEY = /prompt|output|content|resume|cv|cover[_-]?letter|email|phone|whatsapp|address|salary|token|secret|password/i

// Bentuk pengganti isi teks: penanda redacted, hash sha256 (heksadesimal), dan jumlah karakter.
export interface RedactedLangfuseContent {
  redacted: true
  sha256: string
  chars: number
}

/**
 * Redaksi konten prompt/output AI sebelum dikirim ke Langfuse (47.5 U6-P2-11).
 * Bawaan: hanya hash SHA-256 + panjang karakter (tidak pernah mengirim isi CV/surat/PII ke pihak ketiga).
 * Konten mentah hanya dikirim bila `LANGFUSE_INCLUDE_CONTENT=true` diset eksplisit.
 */
export function redactLangfuseText(
  text: string,
  env: Record<string, string | undefined> = process.env
): string | RedactedLangfuseContent {
  // Langkah: ubah ke string; bila env LANGFUSE_INCLUDE_CONTENT (trim, huruf kecil) persis "true" kembalikan isi apa adanya; selain itu kembalikan { redacted: true, sha256, chars }.
  // `createHash('sha256').update(value, 'utf8').digest('hex')` = hash satu arah (tidak bisa dikembalikan ke teks).
  // Kalau diubah: bila kondisi "true" diperlonggar, isi CV/surat pengguna ikut terkirim ke pihak ketiga.
  const value = String(text ?? '')
  if ((env.LANGFUSE_INCLUDE_CONTENT ?? '').trim().toLowerCase() === 'true') {
    return value
  }
  return {
    redacted: true,
    sha256: createHash('sha256').update(value, 'utf8').digest('hex'),
    chars: value.length,
  }
}

/**
 * Menyaring metadata trace. Parameter: metadata (tipe unknown). Nilai kembali: objek baru.
 * Langkah: bukan objek (atau array/null) -> {}. Untuk tiap pasangan [kunci, nilai] (`Object.entries`): kunci cocok SENSITIVE_META_KEY dibuang; string lebih dari 200 karakter diganti
 * { redacted: true, chars }; selain itu disalin. Kalau diubah: menghapus pengecekan kunci membuat data seperti email atau gaji ikut dikirim.
 */
export function sanitizeTraceMetadata(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(metadata as Record<string, unknown>)) {
    if (SENSITIVE_META_KEY.test(k)) continue
    if (typeof v === 'string' && v.length > 200) {
      out[k] = { redacted: true, chars: v.length }
    } else {
      out[k] = v
    }
  }
  return out
}

/**
 * Menyusun payload "generation" untuk Langfuse dari satu panggilan AI. Parameter: params (tipe, model, prompt, output, token, biaya, durasi, metadata) dan env.
 * Isi: name = tipe; input/output = hasil redactLangfuseText (hash, bukan isi); usage hanya bila tokensUsed ada: input = 40% (dibulatkan ke bawah `Math.floor`), output = 60%, total = tokensUsed;
 * metadata = metadata aman + cost + duration + contentRedacted (true bila isi tidak ikut dikirim). Fungsi murni (tanpa jaringan), mudah diuji.
 */
export function buildGenerationTracePayload(
  params: {
    type: string
    model: string
    prompt: string
    output: string
    tokensUsed?: number
    cost?: number
    duration?: number
    metadata?: unknown
  },
  env: Record<string, string | undefined> = process.env
) {
  return {
    name: params.type,
    model: params.model,
    input: redactLangfuseText(params.prompt, env),
    output: redactLangfuseText(params.output, env),
    usage: params.tokensUsed
      ? {
          input: Math.floor(params.tokensUsed * 0.4),
          output: Math.floor(params.tokensUsed * 0.6),
          total: params.tokensUsed,
        }
      : undefined,
    metadata: {
      ...sanitizeTraceMetadata(params.metadata),
      cost: params.cost,
      duration: params.duration,
      contentRedacted: (env.LANGFUSE_INCLUDE_CONTENT ?? '').trim().toLowerCase() !== 'true',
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
    userId: string
    type: 'cover_letter' | 'answer' | 'skill_extraction' | 'match_analysis' | 'cv_generation' | 'cv_evaluation'
    model: string
    prompt: string
    output: string
    tokensUsed?: number
    cost?: number
    duration?: number
    metadata?: any
  }) {
    // Metadata trace: tipe, model, dan metadata aman (disaring sanitizeTraceMetadata). `trace.generation(...)` mencatat satu panggilan model beserta payload redaksi.
    const trace = langfuse.trace({
      name: `ai-${params.type}`,
      userId: params.userId,
      metadata: {
        type: params.type,
        model: params.model,
        ...sanitizeTraceMetadata(params.metadata),
      },
    })

    const generation = trace.generation(buildGenerationTracePayload(params))

    await trace.update({})

    return { traceId: trace.id, generationId: generation.id }
  }

  /**
   * Trace a job application submission
   */
  async traceApplication(params: {
    userId: string
    jobId: string
    platform: string
    status: 'started' | 'completed' | 'failed'
    steps: Array<{
      name: string
      status: 'success' | 'error'
      duration: number
      error?: string
    }>
    metadata?: any
  }) {
    // Tidak dipanggil di backend saat ini (tidak ada pemanggil). Metadata di sini TIDAK lewat sanitizeTraceMetadata (`...params.metadata`), jadi jangan dipakai dengan data sensitif tanpa menyaringnya.
    // Tiap langkah dicatat sebagai span.
    const trace = langfuse.trace({
      name: 'job-application',
      userId: params.userId,
      metadata: {
        jobId: params.jobId,
        platform: params.platform,
        status: params.status,
        ...params.metadata,
      },
    })

    for (const step of params.steps) {
      trace.span({
        name: step.name,
        statusMessage: step.status === 'error' ? step.error : undefined,
        input: { step: step.name },
        output: { status: step.status },
      })
    }

    await trace.update({})

    return trace.id
  }

  /**
   * Trace an MCP/browser automation call
   */
  async traceAutomation(params: {
    userId: string
    platform: string
    action: string
    duration: number
    success: boolean
    error?: string
    metadata?: any
  }) {
    // Tidak dipanggil di backend saat ini. Mencatat satu span untuk satu aksi otomasi (platform, aksi, sukses atau tidak).
    const trace = langfuse.trace({
      name: `automation-${params.platform}`,
      userId: params.userId,
      metadata: {
        platform: params.platform,
        action: params.action,
        ...params.metadata,
      },
    })

    trace.span({
      name: params.action,
      statusMessage: params.error,
      input: { platform: params.platform, action: params.action },
      output: { success: params.success },
    })

    await trace.update({})

    return trace.id
  }

  /**
   * Get user's AI usage stats
   */
  // Stub: mengembalikan nol semua dan belum menanyakan Langfuse (komentar TODO di dalam menyatakan belum diimplementasikan). Tidak ada pemanggil.
  async getUserStats(userId: string, startDate?: Date, endDate?: Date) {
    // This would query Langfuse API for user-specific traces
    // Implementation depends on Langfuse SDK capabilities
    return {
      userId,
      period: { start: startDate, end: endDate },
      totalCalls: 0,
      totalTokens: 0,
      totalCost: 0,
      // TODO: Implement actual querying
    }
  }
}

// Instance tunggal yang diimpor ai-pipeline.service.ts.
export const tracingService = new TracingService()
