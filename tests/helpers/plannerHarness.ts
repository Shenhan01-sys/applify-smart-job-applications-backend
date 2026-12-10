// Helper (bukan tes): menjalankan satu panggilan `planForm` pada perencana ekstensi (services/extension-planner.ts) terhadap database tiruan, dengan data profil yang bisa diatur per tes.
// Model AI diganti jawaban tetap (mock) dan semua permintaan ke model dicatat, jadi tes bisa memeriksa prompt dan hasilnya tanpa AI sungguhan.
// Dipakai oleh tes perencana ekstensi. Analogi Laravel: seperti factory + Http::fake yang dibungkus satu fungsi bantu.
import { ExtensionPlanner, invalidatePlannerContextCache, type CompleteJsonRequest, type PlanExtensionResult } from '../../services/extension-planner.js'  // ExtensionPlanner: kelas yang meminta AI memetakan isian formulir; invalidatePlannerContextCache menghapus cache konteks
import { makeExtensionTestDb, USER_ID } from '../extension-test-db.js'  // makeExtensionTestDb: DB tiruan siap pakai; USER_ID: id user uji

/**
 * Pembantu uji perencana ekstensi (bukan berkas `*.test.ts`): satu panggilan `planForm` terhadap DB tiruan dengan data
 * profil yang bisa diatur per uji. Model tiruan menjawab `ai` (objek JSON, atau fungsi) dan mencatat semua permintaan.
 */
// Opsi satu kali jalan: kontrol formulir yang ditemukan ekstensi plus data profil user.
export interface PlannerRunOptions {
  controls: unknown[]  // kontrol (input/select/textarea) dari halaman
  skills?: string[]  // nama skill user
  /** Baris user_skills lengkap (name, category, proficiency_level), ditambahkan setelah `skills`. */
  skillRows?: Array<Record<string, unknown>>  // baris user_skills lengkap
  work?: any[]  // pengalaman kerja
  education?: any[]  // pendidikan
  achievements?: any[]  // prestasi
  profile?: Record<string, unknown>  // data profil
  settings?: Record<string, unknown>  // pengaturan otomasi
  answers?: Array<{ question_key: string; question_label?: string; answer: string }>  // jawaban tersimpan
  job?: Record<string, unknown>  // data lowongan
  pageUrl?: string  // URL halaman formulir
  /** Jawaban model tiruan: objek `{ actions: [...] }` atau fungsi yang membuat teks mentah. */
  ai?: unknown | ((req: CompleteJsonRequest) => Promise<{ text: string; model: string }>)  // jawaban model tiruan: objek atau fungsi
  planner?: ExtensionPlanner  // perencana siap pakai bila tes ingin memakai sendiri
  extra?: Record<string, unknown>  // opsi tambahan untuk planForm
}

let jobSeq = 0  // penghitung agar id lowongan unik

// runPlanner: siapkan DB tiruan dan model tiruan, jalankan planForm, kembalikan hasil, peta per kontrol, pertanyaan yang diajukan, dan permintaan ke model.
export async function runPlanner(opts: PlannerRunOptions): Promise<{
  res: PlanExtensionResult
  byId: Record<string, any>
  asked: string[]
  requests: CompleteJsonRequest[]
}> {
  invalidatePlannerContextCache()  // kosongkan cache konteks agar tes tidak saling mempengaruhi
  const jobId = `job-harness-${++jobSeq}`  // id lowongan unik
  const requests: CompleteJsonRequest[] = []  // catatan permintaan ke model
  const planner =  // pakai perencana dari tes, atau buat baru dengan model tiruan
    opts.planner ??
    new ExtensionPlanner(async (req) => {  // model tiruan: catat permintaan
      requests.push(req)  // simpan permintaan
      if (typeof opts.ai === 'function') return (opts.ai as (r: CompleteJsonRequest) => Promise<{ text: string; model: string }>)(req)  // ai berupa fungsi: panggil
      return { model: 'mock:test', text: JSON.stringify(opts.ai ?? { actions: [] }) }  // ai berupa objek: jadikan teks JSON seperti jawaban model asli
    })
  const store = makeExtensionTestDb({  // DB tiruan berisi lowongan, profil, pengaturan, skill, pengalaman, pendidikan, prestasi, dan jawaban tersimpan
    jobs: [{ id: jobId, title: 'Software Engineer', company: 'Acme', description: '', location: 'Remote', ...(opts.job ?? {}) }],  // lowongan
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta, Indonesia', ...(opts.profile ?? {}) }],  // profil user
    user_automation_settings: opts.settings ? [{ user_id: USER_ID, ...opts.settings }] : [],  // pengaturan otomasi bila ada
    user_skills: [...(opts.skills ?? []).map((name) => ({ user_id: USER_ID, name })), ...(opts.skillRows ?? []).map((r) => ({ user_id: USER_ID, ...r }))],  // skill dari dua sumber
    work_experiences: (opts.work ?? []).map((w) => ({ user_id: USER_ID, ...w })),  // pengalaman kerja
    education: (opts.education ?? []).map((e) => ({ user_id: USER_ID, ...e })),  // pendidikan
    achievements: (opts.achievements ?? []).map((a) => ({ user_id: USER_ID, ...a })),  // prestasi
    user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, question_label: a.question_label ?? a.question_key, ...a })),  // jawaban tersimpan
  })
  const res = await planner.planForm({  // jalankan perencana pada kontrol yang diberikan
    db: store.db,  // DB tiruan
    userId: USER_ID,  // user
    jobId,  // lowongan
    pageUrl: opts.pageUrl ?? 'https://job-boards.greenhouse.io/acme/jobs/1',  // URL halaman (default Greenhouse)
    rawControls: opts.controls,  // kontrol mentah
    ...(opts.extra ?? {}),  // opsi tambahan
  })
  return {  // bentuk hasil
    res,  // hasil perencana
    byId: Object.fromEntries(res.actions.map((a) => [a.controlId, a])),  // aksi diindeks per id kontrol
    asked: res.pendingQuestions.map((q) => q.label),  // label pertanyaan yang diajukan ke user
    requests,  // permintaan yang dikirim ke model
  }
}
