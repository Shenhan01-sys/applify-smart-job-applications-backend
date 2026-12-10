// Tes unit untuk services/application-status.service.ts: pengumuman status lamaran lewat Telegram (notifyApplicationStatus, statusMessage).
// Jenis: unit dengan FakeDb dan pengirim Telegram palsu. Jalankan: npx tsx --test tests/status-notify.test.ts
// Padanan Laravel: Notification::fake() lalu assertSentTo, dengan database sqlite memori.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { notifyApplicationStatus, statusMessage, escapeHtml } from '../services/application-status.service.ts'  // pengirim notifikasi status, pembuat teks pesan, dan pelolos HTML

// ---- Telegram status notice (Telegram itself is always a fake) --------------------------------------

// Pembantu: pengirim Telegram palsu yang menampung pesan di array (sent); parameter ok menentukan sukses atau gagal.
function notifier(ok = true) {
  const sent: string[] = []
  return {
    sent,
    n: {
      async sendTelegram(m: string) {
        sent.push(m)  // simpan pesan yang "terkirim"
        return ok ? { ok: true } : { ok: false, error: 'telegram 500' }
      },
    },
  }
}

// Pembantu: database palsu berisi satu lamaran berstatus tertentu dan satu lowongan dengan karakter HTML (&, <).
const seedApp = (status: string, over: Record<string, any> = {}) =>
  new FakeDb({
    ai_applications: [{ id: 'app1', user_id: 'u1', job_id: 'j1', status, follow_up_scheduled: '2026-11-22T10:00:00.000Z', ...over }],
    jobs: [{ id: 'j1', title: 'R&D Lead', company: 'PT <Uji>' }],
  })

// Perilaku: judul pesan berbeda per status, dan HTML di-escape agar tidak merusak pesan Telegram.
test('statusMessage: judul per status dan HTML di-escape', () => {
  const m = statusMessage({ status: 'submitted', title: 'R&D <x>', company: 'A&B', followUpAt: '2026-11-22T10:00:00.000Z' })
  assert.match(m, /Terkirim/)  // status submitted: "Terkirim"
  assert.match(m, /R&amp;D &lt;x&gt; @ A&amp;B/)  // & dan < di-escape
  assert.match(m, /2026-11-22/)  // tanggal follow-up tampil
  assert.equal(escapeHtml(undefined), '')  // escapeHtml(undefined) = teks kosong
  assert.match(statusMessage({ status: 'follow_up' }), /Waktunya follow-up/)  // status follow_up
  assert.match(statusMessage({ status: 'responded' }), /respons/)  // status responded
  assert.match(statusMessage({ status: 'closed' }), /Ditutup/)  // status closed
})

// Perilaku: status dibaca dari database lalu dikirim; setiap pengiriman dicatat di application_logs.
test('notifyApplicationStatus: status dibaca dari database dan dikirim lewat Telegram tiruan', async () => {
  for (const status of ['ready', 'submitted', 'follow_up', 'responded', 'closed']) {
    const db = seedApp(status)
    const { sent, n } = notifier()
    const out = await notifyApplicationStatus(db, n, { userId: 'u1', applicationId: 'app1' })  // kirim notifikasi untuk lamaran app1
    assert.deepEqual(out, { sent: true, status })  // hasil: terkirim dengan status itu
    assert.equal(sent.length, 1, status)  // tepat satu pesan
    assert.match(sent[0], /R&amp;D Lead @ PT &lt;Uji&gt;/)  // judul dan perusahaan di-escape
    const log = db.rows('application_logs')[0]  // baris log pengiriman
    assert.equal(log.action, 'status_notify')  // aksi log status_notify
    assert.equal(log.status, status)  // status log sama dengan status lamaran
  }
})

// Perilaku: draft tidak diumumkan; lamaran orang lain atau yang tidak ada dibalas not_found.
test('notifyApplicationStatus: draft tidak diumumkan; aplikasi orang lain atau tidak ada: not_found', async () => {
  const { sent, n } = notifier()
  assert.deepEqual(await notifyApplicationStatus(seedApp('draft'), n, { userId: 'u1', applicationId: 'app1' }), { sent: false, reason: 'draft' })  // draft: tidak dikirim
  assert.deepEqual(await notifyApplicationStatus(seedApp('submitted'), n, { userId: 'u2', applicationId: 'app1' }), { sent: false, reason: 'not_found' })  // milik user lain: not_found
  assert.deepEqual(await notifyApplicationStatus(seedApp('submitted'), n, { userId: 'u1', applicationId: 'nope' }), { sent: false, reason: 'not_found' })  // id tidak ada: not_found
  assert.equal(sent.length, 0)  // tidak ada pesan terkirim sama sekali
})

// Perilaku: status yang sama dengan pengumuman terakhir tidak diulang (cegah spam Telegram).
test('notifyApplicationStatus: status yang sama dengan pengumuman terakhir tidak diulang', async () => {
  const db = seedApp('submitted')
  const { sent, n } = notifier()
  await notifyApplicationStatus(db, n, { userId: 'u1', applicationId: 'app1' })  // pengiriman pertama
  const again = await notifyApplicationStatus(db, n, { userId: 'u1', applicationId: 'app1' })
  assert.deepEqual(again, { sent: false, reason: 'duplicate' })  // pengiriman kedua ditolak sebagai duplikat
  assert.equal(sent.length, 1)  // tetap satu pesan

  // status berubah -> diumumkan lagi
  db.rows('ai_applications')[0].status = 'responded'  // ubah status ke responded
  db.rows('application_logs')[0].created_at = '2026-11-18T09:00:00.000Z'  // geser waktu log lama ke belakang (lewat jendela anti-duplikat)
  const next = await notifyApplicationStatus(db, n, { userId: 'u1', applicationId: 'app1' })
  assert.equal(next.sent, true)  // status baru boleh dikirim
  assert.equal(sent.length, 2)  // sekarang dua pesan
})

// Perilaku: Telegram gagal tidak dicatat sebagai terkirim, sehingga bisa dicoba lagi.
test('notifyApplicationStatus: Telegram gagal -> tidak dicatat sebagai terkirim, bisa dicoba lagi', async () => {
  const db = seedApp('submitted')
  const bad = notifier(false)  // pengirim palsu yang selalu gagal
  const out = await notifyApplicationStatus(db, bad.n, { userId: 'u1', applicationId: 'app1' })
  assert.equal(out.sent, false)  // hasil sent false
  assert.equal(db.rows('application_logs').length, 0)  // tidak ada log tercatat
  const good = notifier(true)
  assert.equal((await notifyApplicationStatus(db, good.n, { userId: 'u1', applicationId: 'app1' })).sent, true)  // pengiriman ulang dengan pengirim sukses berhasil
})

