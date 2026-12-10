// Tes unit: perutean kanal lamaran untuk Google Forms (services/apply-channel.ts) dan izin ekstensi sebagai cadangan (services/extension-consent.ts).
// Jenis: unit; database dan antrean diganti objek palsu. Jalan: `npx tsx --test tests/google-forms-channel.test.ts`.
// Konsep: `describe` mengelompokkan beberapa `it` (padanan satu class test di PHPUnit/Pest); `it` = satu kasus. Objek palsu (fake) meniru `db.from(...).select()...` sehingga tidak perlu Supabase sungguhan.
import { describe, it } from 'node:test'  // describe/it dari node:test: pengelompokan dan kasus uji
import assert from 'node:assert/strict'  // assert strict (===)
import {  // fungsi perutean kanal lamaran yang diuji (empat nama)
  approvalDispatchTarget,
  classifyJobChannel,
  isGoogleFormUrl,
  routesToExtension,
} from '../services/apply-channel.js'
import { grantExtensionConsent } from '../services/extension-consent.js'  // grantExtensionConsent: memindahkan lamaran ke kanal ekstensi bila user mengizinkan

// Kelompok: Google Forms dikenali dari URL dan awalnya dikirim ke worker, ekstensi hanya cadangan.
describe('Google Forms channel routing & extension fallback (Gelombang 4 Prioritas A)', () => {
  // Perilaku: tiga bentuk URL Google Forms dikenali, dan hasil klasifikasinya membuat Setujui mengirim ke worker lebih dulu (bukan ekstensi).
  // Dicegah: Google Form langsung dikirim ke ekstensi padahal worker bisa mengisinya otomatis, atau URL Sheets salah dikira form.
  it('mengenali docs.google.com/forms, /u/0/forms, dan forms.gle serta merutekan ke worker dengan fallback ekstensi', () => {
    assert.equal(isGoogleFormUrl('https://docs.google.com/forms/d/e/1FAIpQLSeDemo/viewform'), true)  // URL form standar dikenali
    assert.equal(isGoogleFormUrl('https://docs.google.com/u/0/forms/d/e/1FAIpQLSeDemo/viewform'), true)  // URL dengan /u/0/ (akun Google tertentu) dikenali
    assert.equal(isGoogleFormUrl('https://forms.gle/demoForm123'), true)  // URL pendek forms.gle dikenali
    assert.equal(isGoogleFormUrl('https://docs.google.com/spreadsheets/d/123'), false)  // URL spreadsheet bukan form

    const c = classifyJobChannel({  // klasifikasi lowongan dari poster off-portal berisi URL form
      platform_source: 'off_portal_poster',  // poster off-portal berisi URL Google Form
      external_url: 'https://docs.google.com/forms/d/e/1FAIpQLSeDemo/viewform',
    })
    assert.equal(c.platform, 'google_forms')  // harapan: platform google_forms
    assert.equal(c.autoWorkerSupported, true)  // harapan: worker otomatis didukung
    assert.equal(c.extensionSupported, true)  // harapan: ekstensi juga didukung (sebagai cadangan)
    assert.equal(c.manualOnly, false)  // harapan: bukan manual saja
    assert.equal(routesToExtension(c), false, 'Google Forms tidak langsung ke ekstensi saat Setujui')  // harapan: tidak langsung dirutekan ke ekstensi
    assert.equal(approvalDispatchTarget(c), 'worker', 'Saat Setujui, Google Forms dikirim ke worker terlebih dahulu')  // harapan: target kirim saat Setujui adalah worker
  })

  // Perilaku: bila worker sudah berhenti, POST /extension-consent menerima cadangan Google Forms, memasukkan antrean ekstensi, dan memindah apply_channel menjadi extension.
  // Dicegah: lamaran Google Form macet setelah worker gagal karena tidak ada jalan pindah ke ekstensi.
  it('POST /extension-consent menerima fallback Google Forms setelah worker berhenti dan memindah kanal ke extension_apply', async () => {
    const channelUpdates: string[] = []  // catatan nilai apply_channel yang ditulis ke approval_requests
    let queuedCount = 0  // penghitung job yang dimasukkan ke antrean ekstensi

    // Database palsu per tabel; tiap tabel menjawab data tetap.
    const fakeDb: any = {
      from(table: string) {  // from(table): pilih jawaban berdasarkan nama tabel
        if (table === 'approval_requests') {  // tabel approval_requests: persetujuan berstatus approved yang masih berlaku
          return {  // mengembalikan objek rantai query palsu
            select() { return this },  // select mengembalikan dirinya agar bisa disambung
            update(patch: any) {  // update(patch): catat bila patch mengubah apply_channel
              if (patch.apply_channel) channelUpdates.push(patch.apply_channel)  // catat saluran baru
              return { eq() { return this }, select: async () => ({ data: [{ id: 'apr-gf-1' }], error: null }) }  // update lalu eq lalu select mengembalikan satu baris sukses
            },
            eq() { return this },  // eq mengembalikan dirinya
            maybeSingle: async () => ({  // maybeSingle: baris persetujuan milik u1 dengan kanal worker
              data: {  // baris persetujuan palsu yang dikembalikan
                id: 'apr-gf-1',
                user_id: 'u1',
                job_id: 'job-gf-1',
                status: 'approved',  // sudah disetujui pengguna
                apply_channel: 'worker',  // kanal awal: worker
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
              },
              error: null,  // tidak ada galat database
            }),
          }
        }
        if (table === 'jobs') {  // tabel jobs: lowongan poster dengan URL Google Form
          return {  // rantai query palsu untuk tabel jobs
            select() { return this },
            eq() { return this },
            maybeSingle: async () => ({
              data: {  // baris lowongan palsu
                id: 'job-gf-1',  // id lowongan
                platform_source: 'off_portal_poster',  // sumber poster off-portal
                title: 'Frontend Engineer',
                company: 'PT Nusantara',
                external_url: 'https://docs.google.com/forms/d/e/1FAIpQLSeDemo/viewform',  // URL Google Form
                description: 'Isi Google Form berikut.',
              },
              error: null,
            }),
          }
        }
        // Pemeriksaan lamaran ganda membaca lamaran terkirim milik pengguna (tidak ada di sini).
        if (table === 'ai_applications') {  // tabel ai_applications: tidak ada lamaran terkirim
          return {  // rantai query palsu untuk lamaran terkirim
            select() { return this },
            eq() { return this },
            in() { return this },
            order() { return this },
            limit: async () => ({ data: [], error: null }),  // limit mengakhiri rantai dengan hasil kosong
          }
        }
        if (table === 'application_logs' || table === 'automation_queue') {  // tabel log dan antrean: kosong
          return {  // rantai query palsu untuk log dan antrean
            select() { return this },
            eq() { return this },
            in() { return this },
            contains() { return this },
            limit: async () => ({ data: [], error: null }),  // hasil akhir kosong
          }
        }
        return { select() { return this }, eq() { return this }, maybeSingle: async () => ({ data: null, error: null }) }  // tabel lain: jawaban kosong
      },
    }

    // Antrean palsu: hanya menghitung pemanggilan.
    const fakeQueue = {
      async addApprovedExtensionApplyJob() {  // dipanggil saat job ekstensi dimasukkan
        queuedCount++  // tambah penghitung
        return { id: 'q-ext-gf-1' }  // kembalikan id antrean palsu
      },
    }

    const res = await grantExtensionConsent(fakeDb, fakeQueue, 'u1', 'apr-gf-1')  // jalankan fungsi izin untuk user u1 dan persetujuan apr-gf-1
    assert.equal(res.status, 200)  // harapan: 200
    assert.equal(res.body.queued, true)  // harapan: queued true
    assert.equal(res.body.queue_job_id, 'q-ext-gf-1')  // harapan: id antrean dari antrean palsu
    assert.equal(queuedCount, 1)  // harapan: tepat satu job masuk antrean
    assert.deepEqual(channelUpdates, ['extension'])  // harapan: kanal berpindah ke extension
  })
})
