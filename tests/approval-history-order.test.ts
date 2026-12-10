// Tes integrasi untuk GET /api/approvals/history (api/routes/approval.ts): urutan riwayat harus reviewed_at menurun dengan NULL di akhir, lalu created_at menurun.
// Bug yang dicegah: 50 persetujuan kedaluwarsa (reviewed_at NULL) menutup persetujuan yang baru disetujui karena NULL diurutkan paling atas oleh Postgres.
// Query Supabase dipalsukan dengan rantai builder buatan sendiri yang merekam urutan. Padanan SQL: ORDER BY reviewed_at DESC NULLS LAST, created_at DESC. Jalankan: npx tsx --test tests/approval-history-order.test.ts
import test from 'node:test'  // node:test default export
import assert from 'node:assert/strict'  // Pengecekan strict
import Fastify from 'fastify'  // Fastify tanpa server asli
import { approvalRoutes } from '../api/routes/approval.js'  // Plugin route persetujuan

/**
 * E2E-02 (audit 26 Nov 2026): GET /api/approvals/history mengurutkan `reviewed_at DESC`. Di PostgreSQL, DESC
 * menaruh NULL paling atas (NULLS FIRST). Persetujuan kedaluwarsa tidak punya reviewed_at, jadi 50 baris
 * kedaluwarsa memenuhi halaman pertama dan persetujuan yang baru disetujui lenyap dari /approvals.
 * DB tiruan di sini meniru aturan NULL bawaan PostgREST/Postgres: DESC menaruh NULL di awal kecuali pemanggil
 * meminta `nullsFirst: false`.
 */

const USER_ID = '11111111-2222-3333-4444-555555555555'  // ID pengguna uji

type Row = { id: string; user_id: string; status: string; reviewed_at: string | null; created_at: string }  // Bentuk satu baris persetujuan
type Order = { column: string; ascending: boolean; nullsFirst: boolean }  // Bentuk satu perintah order yang direkam

function historyDb(rows: Row[]) {  // Database palsu: meniru rantai select/eq/neq/order/range milik Supabase
  const orders: Order[] = []  // Daftar order yang diminta route
  let from = 0  // Batas bawah range
  let to = Infinity  // Batas atas range
  const eqs: Array<[string, unknown]> = []  // Filter eq yang direkam
  const neqs: Array<[string, unknown]> = []  // Filter neq yang direkam
  const chain: any = {  // Objek rantai (chainable builder)
    select: () => chain,  // select mengembalikan rantai
    eq: (col: string, val: unknown) => (eqs.push([col, val]), chain),  // eq mencatat filter
    neq: (col: string, val: unknown) => (neqs.push([col, val]), chain),  // neq mencatat filter
    order: (column: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}) => {  // order mencatat kolom dan arah
      const ascending = opts.ascending ?? true
      // Aturan Postgres: ASC -> NULLS LAST, DESC -> NULLS FIRST, kecuali diminta lain.
      orders.push({ column, ascending, nullsFirst: opts.nullsFirst ?? !ascending })
      return chain  // Kembalikan rantai
    },
    range: (a: number, b: number) => ((from = a), (to = b), chain),  // range mencatat batas
    then: (res: any, rej: any) => {  // then membuat rantai bisa di-await seperti query asli
      let out = rows.filter((r) => eqs.every(([c, v]) => (r as any)[c] === v) && neqs.every(([c, v]) => (r as any)[c] !== v))  // Terapkan filter ke baris
      out = [...out].sort((a, b) => {  // Urutkan sesuai perintah order yang direkam
        for (const o of orders) {  // Bandingkan menurut tiap kolom order
          const av = (a as any)[o.column]  // Nilai baris a
          const bv = (b as any)[o.column]  // Nilai baris b
          if (av === bv) continue  // Sama: lanjut ke kolom berikutnya
          if (av === null) return o.nullsFirst ? -1 : 1  // NULL di a
          if (bv === null) return o.nullsFirst ? 1 : -1  // NULL di b
          const c = av < bv ? -1 : 1  // Bandingkan nilai biasa
          return o.ascending ? c : -c  // Terapkan arah naik atau turun
        }
        return 0  // Semua sama
      })
      return Promise.resolve({ data: out.slice(from, to + 1), error: null }).then(res, rej)  // Kembalikan hasil sesuai range
    },
  }
  return { db: { from: () => chain }, orders }  // Kembalikan db palsu dan daftar order
}

async function getHistory(rows: Row[], query = '') {  // Pembantu: panggil endpoint riwayat dengan data tertentu
  const { db, orders } = historyDb(rows)  // Siapkan db palsu
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: USER_ID }  // Pengguna uji
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: db as any, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route dengan db palsu
  const res = await app.inject({ method: 'GET', url: `/api/approvals/history${query}` })  // Panggil GET history
  await app.close()  // Tutup app
  return { res, body: res.json() as Row[], orders }  // Kembalikan respons dan order yang tercatat
}

function expiredRows(n: number): Row[] {  // Pembuat n persetujuan kedaluwarsa
  return Array.from({ length: n }, (_, i) => ({  // Larik sepanjang n
    id: `exp-${i}`,  // ID unik
    user_id: USER_ID,  // Milik pengguna uji
    status: 'expired',  // Status expired
    reviewed_at: null,  // reviewed_at NULL (belum pernah ditinjau)
    created_at: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,  // Tanggal dibuat berbeda-beda
  }))
}

test('50 persetujuan kedaluwarsa (reviewed_at NULL) tidak menutup persetujuan yang baru disetujui', async () => {  // Tes: 50 persetujuan kedaluwarsa tidak menutup persetujuan baru disetujui
  const fresh: Row[] = [  // Dua baris yang sudah ditinjau
    { id: 'fresh-approved', user_id: USER_ID, status: 'approved', reviewed_at: '2026-11-26T09:00:00Z', created_at: '2026-11-26T08:00:00Z' },
    { id: 'older-rejected', user_id: USER_ID, status: 'rejected', reviewed_at: '2026-11-20T09:00:00Z', created_at: '2026-11-20T08:00:00Z' },
  ]
  const { res, body } = await getHistory([...expiredRows(50), ...fresh], '?limit=50')  // Ambil riwayat dengan limit 50
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(body.length, 50)  // Tepat 50 baris
  assert.deepEqual(body.slice(0, 2).map((r) => r.id), ['fresh-approved', 'older-rejected'])  // Dua baris pertama adalah yang sudah ditinjau, terbaru dulu
  assert.equal(body[2].reviewed_at, null, 'baris kedaluwarsa ikut, tetapi setelah yang sudah ditinjau')  // Baris kedaluwarsa ikut setelahnya
})

test('query meminta reviewed_at DESC NULLS LAST, lalu created_at DESC sebagai pemisah baris kedaluwarsa', async () => {  // Tes: query meminta reviewed_at DESC NULLS LAST lalu created_at DESC
  const { orders } = await getHistory(expiredRows(3))  // Ambil riwayat dan order yang direkam
  assert.deepEqual(orders, [  // Urutan order persis seperti ini
    { column: 'reviewed_at', ascending: false, nullsFirst: false },  // Utama: reviewed_at menurun, NULL terakhir
    { column: 'created_at', ascending: false, nullsFirst: true },  // Pemisah: created_at menurun
  ])
})

test('baris kedaluwarsa tetap berurutan dari yang terbaru dibuat', async () => {  // Tes: baris kedaluwarsa tetap berurutan dari yang terbaru dibuat
  const rows = expiredRows(3)  // Tiga baris kedaluwarsa
  rows[0].created_at = '2026-11-01T00:00:00Z'  // Tanggal tertua
  rows[1].created_at = '2026-11-25T00:00:00Z'  // Tanggal terbaru
  rows[2].created_at = '2026-11-10T00:00:00Z'  // Tanggal tengah
  const { body } = await getHistory(rows)  // Ambil riwayat
  assert.deepEqual(body.map((r) => r.id), ['exp-1', 'exp-2', 'exp-0'])  // Urutan: terbaru, tengah, tertua
})
