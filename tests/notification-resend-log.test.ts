// Tes unit untuk services/notification-dispatcher.service.ts (sendTransactionalEmailNotification): log kegagalan pengiriman email lewat Resend.
// Jenis: unit dengan fetch palsu dan console.warn dimata-matai (mock.method). Jalankan: npx tsx --test tests/notification-resend-log.test.ts
// Padanan Laravel: Mail::fake() + Log::spy(), memastikan log tidak memuat kunci API, penerima, atau isi email.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { sendTransactionalEmailNotification } from '../services/notification-dispatcher.service.js'  // fungsi pengirim email transaksional yang diuji

/** Kegagalan Resend dicatat (status atau nama galat) tanpa kunci API, alamat penerima, atau isi pesan. */

const SECRET_KEY = 're_secret_key_should_never_be_logged'  // kunci API palsu yang tidak boleh muncul di log
const RECIPIENT = 'penerima.rahasia@example.com'  // alamat penerima palsu yang tidak boleh muncul di log
// Env tiruan: notifikasi hidup, dengan kunci dan pengirim palsu.
const ENV = {
  NOTIFICATIONS_ENABLED: 'true',
  RESEND_API_KEY: SECRET_KEY,
  NOTIFY_FROM_EMAIL: 'Applify <noreply@applify.test>',
}
// Argumen email: penerima, subjek, dan isi bersifat "rahasia" untuk tes ini.
const args = { to: RECIPIENT, subject: 'Subjek rahasia', text: 'Isi pesan rahasia' }

// Pembantu: mengganti console.warn dengan penangkap (spy) agar isi log bisa diperiksa, dan mengembalikan fungsi pemulih.
function captureWarn() {
  const lines: string[] = []
  const spy = mock.method(console, 'warn', (...parts: unknown[]) => {  // mock.method: ganti sementara console.warn dengan fungsi penangkap
    lines.push(parts.map((p) => String(p)).join(' '))
  })
  return { lines, restore: () => spy.mock.restore() }  // restore: kembalikan console.warn asli
}

// Perilaku: Resend menolak (403): log hanya memuat status, hasil tetap gagal, dan tidak ada rahasia di log.
test('Resend menolak (403): dicatat dengan status, hasil tetap gagal, tidak ada rahasia di log', async () => {
  const cap = captureWarn()  // pasang penangkap log
  try {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: 'domain belum terverifikasi', to: RECIPIENT }), { status: 403 })) as typeof fetch  // fetch palsu yang membalas 403 dengan pesan memuat data pribadi
    const res = await sendTransactionalEmailNotification(args, fetchImpl, ENV)  // panggil pengirim dengan fetch dan env palsu
    assert.deepEqual(res, { ok: false, error: 'resend_http_403' })  // hasil gagal dengan kode resend_http_403
    assert.equal(cap.lines.length, 1)  // tepat satu baris peringatan
    assert.match(cap.lines[0], /status=403/)  // baris itu menyebut status=403
    const all = cap.lines.join('\n')  // gabungkan semua baris log untuk dicari
    for (const secret of [SECRET_KEY, RECIPIENT, 'Subjek rahasia', 'Isi pesan rahasia', 'terverifikasi']) {  // tiap rahasia diperiksa
      assert.equal(all.includes(secret), false, secret)  // tidak boleh ada di log
    }
  } finally {  // finally: console.warn dipulihkan walau tes gagal
    cap.restore()
  }
})

// Perilaku: gagal jaringan: log hanya memuat nama galat (TypeError), bukan pesan yang bisa memuat alamat dan kunci.
test('Resend gagal jaringan: dicatat dengan nama galat saja', async () => {
  const cap = captureWarn()
  try {
    const boom = Object.assign(new Error(`connect ECONNREFUSED ${RECIPIENT} key=${SECRET_KEY}`), { name: 'TypeError' })  // galat jaringan palsu yang pesannya memuat rahasia
    const fetchImpl = (async () => {  // fetch palsu yang melempar galat jaringan
      throw boom
    }) as typeof fetch
    const res = await sendTransactionalEmailNotification(args, fetchImpl, ENV)  // hasil gagal
    assert.equal(res.ok, false)  // hasil pengiriman harus gagal
    assert.equal(cap.lines.length, 1)  // tepat satu baris log
    assert.match(cap.lines[0], /TypeError/)  // log memuat nama galat
    const all = cap.lines.join('\n')  // gabungkan semua baris log
    assert.equal(all.includes(SECRET_KEY), false)  // kunci tidak bocor
    assert.equal(all.includes(RECIPIENT), false)  // penerima tidak bocor
    assert.equal(all.includes('ECONNREFUSED'), false)  // pesan galat asli tidak bocor
  } finally {
    cap.restore()
  }
})

// Perilaku: pengiriman sukses tidak menghasilkan peringatan sama sekali.
test('Resend sukses: tidak ada catatan peringatan', async () => {
  const cap = captureWarn()  // pasang penangkap log (tidak ada peringatan diharapkan)
  try {
    const fetchImpl = (async () => new Response('{}', { status: 200 })) as typeof fetch  // fetch palsu membalas 200
    assert.deepEqual(await sendTransactionalEmailNotification(args, fetchImpl, ENV), { ok: true })  // hasil ok true
    assert.equal(cap.lines.length, 0)  // tidak ada baris log
  } finally {
    cap.restore()
  }
})
