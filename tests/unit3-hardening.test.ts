// Tes unit untuk mcp/linkedin, mcp/glints, dan api/routes/notifications.ts: penutupan browser, batas konkurensi, dan batas ukuran webhook.
// Jenis: unit dengan browser dan jaringan palsu; satu tes memakai Fastify dan app.inject. Jalankan: npx tsx --test tests/unit3-hardening.test.ts
// Padanan Laravel: tes dengan mock Dusk/Playwright untuk penutupan sumber daya dan tes middleware batas ukuran request.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { LinkedInMCPClient } from '../mcp/linkedin/index.js'  // klien pencari lowongan LinkedIn
import { GlintsMCPClient, MAX_GLINTS_BROWSER_CONCURRENCY } from '../mcp/glints/index.js'  // klien Glints dan batas browser serentak
import { MAX_KAPSO_WEBHOOK_BYTES, whatsappWebhookRoutes } from '../api/routes/notifications.js'  // batas ukuran webhook Kapso dan plugin rute webhook WhatsApp

// Perilaku: page, context, dan browser selalu ditutup di setiap searchJobs, termasuk saat gagal (cegah kebocoran browser).
test('BS-P2-06: LinkedInMCPClient menutup page, context, dan browser pada setiap searchJobs (termasuk saat error)', async () => {
  let launches = 0  // penghitung pembukaan browser
  let pageCloses = 0  // penghitung penutupan page
  let contextCloses = 0
  let browserCloses = 0

  const client = new LinkedInMCPClient({  // klien LinkedIn dengan peluncur browser palsu
    launch: async () => {  // peluncur palsu
      launches++
      return {  // browser palsu
        newContext: async () => ({  // konteks palsu
          newPage: async () => ({  // halaman palsu
            goto: async () => {  // goto selalu gagal (meniru halaman login)
              throw new Error('login wall redirect')
            },
            close: async () => {
              pageCloses++
            },
          }),
          close: async () => {
            contextCloses++
          },
        }),
        close: async () => {
          browserCloses++
        },
      }
    },
  })

  const res = await client.searchJobs({ keywords: 'frontend', location: 'Jakarta' })  // cari lowongan: hasilnya gagal
  assert.equal(res.success, false)  // gagal sesuai harapan
  assert.equal(launches, 1)  // browser dibuka sekali
  assert.equal(pageCloses, 1)  // page ditutup sekali
  assert.equal(contextCloses, 1)  // context ditutup sekali
  assert.equal(browserCloses, 1)  // browser ditutup sekali
})

// Perilaku: pencarian cadangan lewat browser dibatasi jumlah serentaknya agar tidak melonjak.
test('P1-02: GlintsMCPClient membatasi konkurensi browser fallback agar tidak melonjak bersamaan', async () => {
  let inFlight = 0  // berapa pencarian yang sedang berjalan
  let peak = 0  // puncak pencarian serentak

  const client = new GlintsMCPClient({  // klien Glints dengan runner browser palsu
    browserRunner: async () => {  // runner palsu yang menahan 25 ms
      inFlight++
      peak = Math.max(peak, inFlight)  // catat puncak serentak
      await new Promise((r) => setTimeout(r, 25))  // tunggu 25 ms agar pencarian saling tumpang tindih
      inFlight--
      return { data: { searchJobsV3: { jobsInPage: [], hasMore: false } } }  // hasil kosong tetapi valid
    },
  })
  // Paksa jalur fetch gagal agar masuk fallback browser.
  ;(client as any).fetch = async () => {  // jalur API langsung dibuat gagal (meniru blokir WAF) agar runner browser dipakai
    throw new Error('WAF 403')
  }

  const results = await Promise.all([  // tiga pencarian dijalankan bersamaan
    client.searchJobs({ keywords: 'node' }),
    client.searchJobs({ keywords: 'react' }),
    client.searchJobs({ keywords: 'go' }),
  ])

  assert.equal(results.every((r) => r.success), true)  // semua berhasil
  assert.equal(peak, MAX_GLINTS_BROWSER_CONCURRENCY)  // puncak tidak melebihi batas
})

// Perilaku: webhook Kapso menolak isi lebih besar dari batas dengan HTTP 413.
test('BS-P2-07: webhook Kapso menolak payload melebihi MAX_KAPSO_WEBHOOK_BYTES dengan 413', async () => {
  const app = Fastify()  // aplikasi Fastify tanpa port
  await app.register(whatsappWebhookRoutes, {  // daftarkan rute dengan secret palsu
    env: { KAPSO_WEBHOOK_SECRET: 'rahasia-webhook-123456' },
  })
  await app.ready()  // tunggu aplikasi siap
  try {
    const oversized = JSON.stringify({ pad: 'a'.repeat(MAX_KAPSO_WEBHOOK_BYTES + 4096) })  // isi yang melebihi batas
    const res = await app.inject({  // kirim POST ke rute webhook
      method: 'POST',
      url: '/whatsapp/webhook',
      headers: { 'content-type': 'application/json' },
      payload: oversized,
    })
    assert.equal(res.statusCode, 413)  // status 413 (Payload Too Large)
  } finally {  // finally: aplikasi selalu ditutup
    await app.close()
  }
})
