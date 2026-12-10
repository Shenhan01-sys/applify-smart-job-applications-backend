// Tes unit untuk services/extension-planner.ts (ExtensionPlanner, sanitizeExtensionControls): perencana isian formulir untuk ekstensi.
// Jenis: unit dengan database dan model AI palsu (tidak ada panggilan jaringan). Jalankan: npx tsx --test tests/u2-switch-and-context.test.ts
// Padanan Laravel: tes service dengan repository/Eloquent di-mock (Mockery) dan klien LLM di-fake.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { ExtensionPlanner, sanitizeExtensionControls } from '../services/extension-planner.js'  // perencana isian formulir dan pembersih daftar kontrol dari ekstensi
import type { GuardDb } from '../services/queue-guard.js'  // tipe database yang dipakai penjaga antrean

// Mock: database palsu berbentuk rantai select().eq().limit() yang mengembalikan data sesuai nama tabel.
function fakePlannerDb(opts: {
  workRows?: any[]  // riwayat kerja palsu (opsional)
  profile?: any  // profil palsu (opsional)
  answers?: Array<{ question_key: string; question_label: string; answer: string }>
} = {}): GuardDb {
  return {  // mengembalikan klien palsu
    from(table: string) {  // objek klien palsu
      const chain: any = {  // rantai query palsu: tiap metode mengembalikan dirinya
        select() { return chain },  // select dan metode lain hanya meneruskan rantai
        eq() { return chain },
        in() { return chain },
        order() { return chain },
        limit() {  // limit: akhir rantai untuk tabel daftar
          if (table === 'user_form_answers') return Promise.resolve({ data: opts.answers ?? [], error: null })  // jawaban tersimpan pengguna
          if (table === 'work_experiences') return Promise.resolve({ data: opts.workRows ?? [], error: null })  // riwayat kerja
          if (table === 'user_skills') return Promise.resolve({ data: [], error: null })  // skill kosong
          if (table === 'user_achievements') return Promise.resolve({ data: [], error: null })  // capaian kosong
          return Promise.resolve({ data: [], error: null })
        },
        maybeSingle() {  // maybeSingle: akhir rantai untuk satu baris
          if (table === 'jobs') return Promise.resolve({ data: { id: 'job-1', title: 'Engineer', company: 'Acme', location: 'Jakarta' }, error: null })  // lowongan fiktif
          if (table === 'profiles') return Promise.resolve({ data: opts.profile ?? { full_name: 'Budi', experience_years: 2 }, error: null })  // profil fiktif
          if (table === 'user_automation_settings') return Promise.resolve({ data: { use_ai: true }, error: null })  // pengaturan: AI dipakai
          return Promise.resolve({ data: null, error: null })
        },
      }
      return chain  // kembalikan rantai
    },
  }
}

// Perilaku: toggle/checkbox yang menyala dapat dimatikan lewat fakta profil, jawaban tersimpan, atau AI.
test('U2-01: ExtensionPlanner dapat mematikan toggle/checkbox yang menyala lewat fact, saved, maupun AI', async () => {
  const planner = new ExtensionPlanner(async () => ({  // model AI palsu mengembalikan aksi mematikan c-ai-off
    model: 'fake-model',  // nama model palsu
    text: JSON.stringify({
      actions: [{ controlId: 'c-ai-off', value: false }],  // aksi dari AI: matikan c-ai-off
    }),
  }))

  const db = fakePlannerDb({  // database palsu dengan profil, riwayat kerja, dan jawaban tersimpan
    workRows: [{ role: 'Developer', company: 'PT Maju' }],  // satu riwayat kerja
    profile: { full_name: 'Budi', experience_years: 3 },  // profil dengan 3 tahun pengalaman
    answers: [{ question_key: 'butuh sponsor visa', question_label: 'Butuh sponsor visa', answer: 'Tidak' }],  // jawaban tersimpan: tidak butuh sponsor visa
  })

  const res = await planner.planForm({  // rencanakan isian untuk halaman JobStreet palsu
    db,  // database palsu
    userId: 'u-1',
    jobId: 'job-1',
    pageUrl: 'https://id.jobstreet.com/id/job/123/apply',  // halaman JobStreet palsu
    rawControls: [  // tiga saklar di halaman
      { controlId: 'c-fresh', kind: 'checkbox', role: 'switch', label: 'Saya baru masuk dunia kerja', checked: true, required: false },  // "baru masuk dunia kerja": diputuskan dari fakta profil
      { controlId: 'c-saved-off', kind: 'checkbox', role: 'switch', label: 'Butuh sponsor visa', checked: true, required: false },  // saklar yang diputuskan dari jawaban tersimpan
      { controlId: 'c-ai-off', kind: 'checkbox', role: 'switch', label: 'Masih bekerja di perusahaan sebelumnya', checked: true, required: false },  // saklar yang diputuskan oleh AI
    ],
  })

  const byId = new Map(res.actions.map((a) => [a.controlId, a]))  // peta aksi menurut controlId
  assert.equal(byId.get('c-fresh')?.value, false)  // dimatikan
  assert.equal(byId.get('c-fresh')?.source, 'fact')  // sumber fact (fakta)
  assert.equal(byId.get('c-saved-off')?.value, false)  // dimatikan
  assert.equal(byId.get('c-saved-off')?.source, 'saved')  // sumber saved (jawaban tersimpan)
  assert.equal(byId.get('c-ai-off')?.value, false)  // dimatikan
  assert.equal(byId.get('c-ai-off')?.source, 'ai')  // sumber ai
})

// Perilaku: pembersih kontrol dan pendingQuestions menjaga konteks grup dan membedakan label yang sama pada baris berulang.
test('U2-02: sanitizeExtensionControls dan pendingQuestions menjaga konteks grup dan mendisambiguasi label kembar', async () => {
  const sanitized = sanitizeExtensionControls([  // dua kontrol berlabel sama di dua blok pengalaman
    {
      controlId: 'c-1',  // kontrol pertama
      kind: 'text',
      label: 'Nama perusahaan',
      sectionHeading: 'Riwayat Pekerjaan',  // label sama dengan kontrol pertama
      groupHeading: 'Pengalaman Terakhir',  // grup pengalaman terakhir
      helperText: 'Kosongkan bila fresh graduate',
      repeaterIndex: 1,  // urutan pengulangan 1
      required: true,
    },
    {  // kontrol kedua
      controlId: 'c-2',
      kind: 'text',  // jenis teks
      label: 'Nama perusahaan',
      sectionHeading: 'Riwayat Pekerjaan',  // bagian yang sama
      groupHeading: 'Pengalaman Sebelumnya',  // grup pengalaman sebelumnya
      repeaterIndex: 2,  // urutan pengulangan 2
      required: true,
    },
  ])
  assert.equal(sanitized[0].sectionHeading, 'Riwayat Pekerjaan')  // heading bagian tetap terbawa
  assert.equal(sanitized[0].repeaterIndex, 1)  // nomor pengulangan tetap terbawa

  const planner = new ExtensionPlanner(async () => ({ model: 'fake', text: '{"actions":[]}' }))  // model AI palsu tanpa aksi
  const db = fakePlannerDb({ profile: { full_name: 'Siti' } })  // profil tanpa riwayat kerja
  const res = await planner.planForm({  // rencanakan isian
    db,  // database palsu
    userId: 'u-2',
    jobId: 'job-1',
    pageUrl: 'https://boards.greenhouse.io/acme/jobs/1',
    rawControls: sanitized,  // kontrol yang sudah dibersihkan
  })

  assert.equal(res.pendingQuestions.length, 2)  // dua pertanyaan menunggu jawaban pengguna
  assert.equal(res.pendingQuestions[0].label, 'Nama perusahaan')  // label sama
  assert.match(res.pendingQuestions[0].context ?? '', /Riwayat Pekerjaan/)  // konteks memuat heading bagian
  assert.match(res.pendingQuestions[0].context ?? '', /Pengalaman Terakhir #1/)  // konteks memuat grup dan nomor
  assert.equal(res.pendingQuestions[1].label, 'Nama perusahaan')
  assert.match(res.pendingQuestions[1].context ?? '', /Pengalaman Sebelumnya #2/)  // konteks pengalaman sebelumnya
  assert.notEqual(res.pendingQuestions[0].key, res.pendingQuestions[1].key)  // kunci pertanyaan harus berbeda
})
