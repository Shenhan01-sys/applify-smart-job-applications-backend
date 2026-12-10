// Pembantu tes (bukan berkas tes, tidak dijalankan sendiri) yang dipakai banyak tes ekstensi: makeExtensionTestDb membuat database Supabase palsu di memori, dan buildApp merakit aplikasi Fastify dengan route ekstensi (api/routes/extension.ts).
// Cara kerja: QueryBuilder meniru rantai query Supabase (select, eq, in, gt, gte, is, contains, order, limit, insert, upsert, update, delete, single, maybeSingle) di atas array biasa. Padanan Laravel: database sqlite in-memory atau repository palsu, tetapi tanpa SQL sungguhan.
// Opsi untuk memaksa gagal: failTables (tabel tertentu membalas galat), missingColumns (meniru kolom belum dimigrasi), uniqueKeys (meniru kunci unik, galat 23505), storageObjects dan storageDownloadErrors (meniru Storage). Mock berarti objek pengganti agar tes tidak menyentuh Supabase asli.
import Fastify from 'fastify'  // Impor Fastify dari fastify
import crypto from 'node:crypto'  // Impor crypto dari node:crypto
import { extensionRoutes } from '../api/routes/extension.js'  // Impor extensionRoutes dari ../api/routes/extension.js
import type { ExtensionPlanner } from '../services/extension-planner.js'  // Impor ExtensionPlanner dari ../services/extension-planner.js
import type { SubmitClassifier } from '../services/submit-classifier.service.js'  // Impor SubmitClassifier dari ../services/submit-classifier.service.js

/** Pembantu uji (bukan berkas `*.test.ts`, jadi tidak dijalankan sendiri): DB tiruan + aplikasi Fastify ekstensi. */

export const USER_ID = '11111111-2222-3333-4444-555555555555'  // ID pengguna uji utama
export const OTHER_USER_ID = '99999999-2222-3333-4444-555555555555'  // ID pengguna lain, untuk tes isolasi data
export const ENV = { SESSION_ENCRYPTION_KEY: 'super_secret_session_key_minimum_32_characters_long' }  // Env uji: kunci enkripsi sesi palsu
export const VALID_PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64')  // Gambar PNG minimal (12 byte awal) dalam base64

/** Kolom nyata `public.jobs` (database/schema.sql). Pilihan kolom lain membuat tiruan melempar, seperti PostgREST. */
export const JOBS_COLUMNS = new Set([
  'id',  // Data teks uji
  'title',  // Data teks uji
  'company',  // Data teks uji
  'location',  // Data teks uji
  'description',  // Data teks uji
  'external_url',  // Data teks uji
  'platform_source',  // Data teks uji
  'type',  // Data teks uji
  'workplace_type',  // Data teks uji
  'status',  // Data teks uji
  'salary_min',  // Data teks uji
  'salary_max',  // Data teks uji
  'requirements',  // Data teks uji
  'responsibilities',  // Data teks uji
  'benefits',  // Data teks uji
  'created_at',  // Data teks uji
  'updated_at',  // Data teks uji
])

export interface FakeDbOptions {  // Opsi untuk mengatur perilaku database palsu
  /** Tabel yang menolak semua operasi dengan galat ini (mis. tabel belum dimigrasi: 42P01). */
  failTables?: Record<string, { code: string; message: string }>
  /**
   * Kolom yang belum ada di database (migrasi belum dijalankan), per tabel. Menulis atau memilih kolom itu
   * mengembalikan galat PostgREST (PGRST204 / 42703) seperti database sungguhan; select('*') tidak terpengaruh.
   */
  missingColumns?: Record<string, string[]>
  /** Kunci unik tunggal per tabel; sisipan ganda mengembalikan galat 23505. */
  uniqueKeys?: Record<string, string>
  /** Pengguna Supabase Auth tiruan untuk `auth.admin.getUserById` (kunci: id pengguna). */
  authUsers?: Record<string, { email?: string; email_confirmed_at?: string | null }>
  /** Isi bucket storage tiruan: kunci `<bucket>/<path>`. Objek yang tidak ada mengembalikan galat 404 seperti Supabase Storage. */
  storageObjects?: Record<string, Buffer>
  /** Galat `download` untuk kunci `<bucket>/<path>` tertentu (mis. gangguan storage): teks galat tidak boleh sampai ke klien. */
  storageDownloadErrors?: Record<string, { message: string; statusCode?: string }>
}

export function makeExtensionTestDb(seed?: Partial<Record<string, any[]>>, options: FakeDbOptions = {}) {  // Pembantu tes: fungsi makeExtensionTestDb
  const tables: Record<string, any[]> = {  // Isi awal semua tabel di memori
    approval_requests: [],  // Field approval_requests pada data uji
    jobs: [],  // Field jobs pada data uji
    profiles: [],  // Field profiles pada data uji
    user_automation_settings: [],  // Field user_automation_settings pada data uji
    user_skills: [],  // Field user_skills pada data uji
    work_experiences: [],  // Field work_experiences pada data uji
    achievements: [],  // Field achievements pada data uji
    user_form_answers: [],  // Field user_form_answers pada data uji
    application_logs: [],  // Field application_logs pada data uji
    ai_applications: [],  // Field ai_applications pada data uji
    subscriptions: [],  // Field subscriptions pada data uji
    approval_submit_claims: [],  // Field approval_submit_claims pada data uji
    automation_queue: [],  // Field automation_queue pada data uji
    ...seed,  // Gabungkan data awal dari tes
  }
  const uniqueKeys = { approval_submit_claims: 'approval_request_id', ...options.uniqueKeys }  // Kunci unik per tabel (default: klaim kirim per persetujuan)
  const uploads: Array<{ bucket: string; path: string; contentType: string; size: number }> = []  // Catatan unggahan Storage
  /** Kunci `<bucket>/<path>` setiap `download` yang dipanggil, supaya tes bisa memastikan path pengguna lain tidak pernah diunduh. */
  const downloads: string[] = []
  const calls: Array<{ table: string; op: string }> = []  // Catatan operasi tabel yang pernah dijalankan

  const colValue = (row: any, col: string): unknown => {  // Pembantu tes: fungsi colValue
    if (col.includes('->>') || col.includes('->')) {  // Nama kolom bersarang JSON seperti kolom->>kunci
      const [base, key] = col.split(/->>?/)  // Panggil col.split
      return row?.[base]?.[key]  // Ambil nilai bersarang
    }
    return row?.[col]  // Kolom biasa
  }

  const matchesContains = (obj: any, needle: Record<string, unknown>) => {  // Pembantu tes: fungsi matchesContains
    if (!obj || typeof obj !== 'object') return false  // Bukan objek: tidak cocok
    return Object.entries(needle).every(([k, v]) => obj[k] === v)  // Semua pasangan kunci dan nilai needle harus sama
  }

  class QueryBuilder {  // Pembangun query palsu untuk satu tabel
    private filters: Array<(row: any) => boolean> = []  // Daftar filter yang menumpuk
    private limitN: number | null = null  // Batas jumlah baris
    private orderCol: string | null = null  // Kolom urutan
    private orderAsc = true  // Arah urutan
    private countHead = false  // Mode hitung saja (head)
    private pendingInsert: any[] | null = null  // Insert yang tertunda
    private pendingUpdate: Record<string, unknown> | null = null  // Update yang tertunda
    private pendingUpsert: { rows: any[]; conflict: string[] } | null = null  // Upsert yang tertunda
    private pendingDelete = false  // Delete yang tertunda
    private selectedCols: string | null = null  // Kolom yang dipilih
    private filterCols: string[] = []  // Kolom yang dipakai filter

    constructor(private readonly table: string) {}  // Pembangun tahu nama tabelnya

    select(cols?: string, opts?: { count?: string; head?: boolean }) {  // select: simpan kolom dan opsi hitung
      if (opts?.head) this.countHead = true  // Mode head: hanya menghitung
      // Pada update/insert, select() hanya meminta baris hasil; kolom yang dipilih tetap diperiksa terhadap skema.
      if (cols && cols !== '*') this.selectedCols = cols
      if (this.table === 'jobs' && cols && cols !== '*') {  // Tabel jobs hanya boleh memilih kolom yang nyata
        for (const raw of cols.split(',')) {  // Ulangi untuk tiap data uji
          const name = raw.trim().split(':').pop()!.trim()  // Panggil raw.trim
          if (name && !JOBS_COLUMNS.has(name)) throw new Error(`column jobs.${name} does not exist`)  // Kolom tak dikenal melempar galat seperti PostgREST
        }
      }
      return this  // Kembalikan this agar bisa dirantai
    }
    eq(col: string, val: unknown) {  // eq: filter sama dengan
      this.filterCols.push(col)
      this.filters.push((r) => colValue(r, col) === val)  // Tambah filter eq
      return this
    }
    in(col: string, vals: unknown[]) {  // in: nilai termasuk daftar
      this.filterCols.push(col)
      this.filters.push((r) => vals.includes(colValue(r, col)))
      return this  // Tambah filter in
    }
    gt(col: string, val: string) {  // gt: lebih besar (dibandingkan sebagai teks)
      this.filters.push((r) => String(r?.[col] ?? '') > val)
      return this
    }
    gte(col: string, val: string) {  // gte: lebih besar atau sama
      this.filters.push((r) => String(r?.[col] ?? '') >= val)
      return this
    }
    is(col: string, val: null | boolean) {  // is: null atau boolean
      this.filterCols.push(col)
      this.filters.push((r) => (val === null ? r?.[col] == null : r?.[col] === val))  // Tambah filter is
      return this
    }
    contains(col: string, needle: Record<string, unknown>) {  // contains: kolom JSON memuat objek
      this.filters.push((r) => matchesContains(r?.[col], needle))
      return this
    }
    order(col: string, opts?: { ascending?: boolean }) {  // order: urutkan menurut kolom
      this.orderCol = col
      this.orderAsc = opts?.ascending !== false
      return this
    }
    limit(n: number) {  // limit: batasi jumlah baris
      this.limitN = n
      return this
    }
    insert(rows: any) {  // insert: tunda penambahan baris
      this.pendingInsert = Array.isArray(rows) ? rows : [rows]
      return this
    }
    upsert(rows: any, opts?: { onConflict?: string }) {  // upsert: tambah atau perbarui menurut kolom konflik
      this.pendingUpsert = { rows: Array.isArray(rows) ? rows : [rows], conflict: String(opts?.onConflict ?? 'id').split(',').map((c) => c.trim()) }
      return this
    }
    update(patch: Record<string, unknown>) {  // update: tunda perubahan kolom
      this.pendingUpdate = patch
      return this
    }
    delete() {  // delete: tunda penghapusan
      this.pendingDelete = true
      return this
    }

    private run() {  // Menjalankan query yang sudah dirakit
      const failure = options.failTables?.[this.table]  // Cek apakah tabel dipaksa gagal
      calls.push({  // Catat operasi ke daftar calls
        table: this.table,  // Field table pada data uji
        op: this.pendingInsert ? 'insert' : this.pendingUpsert ? 'upsert' : this.pendingDelete ? 'delete' : this.pendingUpdate ? 'update' : 'select',  // Field op pada data uji
      })
      if (failure) return { data: null, error: { code: failure.code, message: failure.message }, count: null }  // Tabel dipaksa gagal: balas galat tanpa menjalankan apa pun
      const missing = options.missingColumns?.[this.table] ?? []  // Kolom yang meniru belum dimigrasi
      if (missing.length > 0) {
        const written = [  // Kolom yang akan ditulis
          ...(this.pendingInsert ?? []).flatMap((r) => Object.keys(r)),
          ...(this.pendingUpsert?.rows ?? []).flatMap((r) => Object.keys(r)),
          ...(this.pendingUpdate ? Object.keys(this.pendingUpdate) : []),
        ]
        const selected = (this.selectedCols ?? '').split(',').map((c) => c.trim().split(':').pop()!.trim())  // Pembantu tes: fungsi selected
        const hit = missing.find((c) => written.includes(c) || selected.includes(c) || this.filterCols.includes(c))  // Panggil missing.find
        if (hit) {  // Bila menulis kolom yang hilang
          return {  // Balas galat seperti Postgres atau PostgREST
            data: null,  // Field data pada data uji
            error: written.includes(hit)  // Field error pada data uji
              ? { code: 'PGRST204', message: `Could not find the '${hit}' column of '${this.table}' in the schema cache` }
              : { code: '42703', message: `column ${this.table}.${hit} does not exist` },
            count: null,  // Field count pada data uji
          }
        }
      }
      const list = tables[this.table] ?? (tables[this.table] = [])  // Daftar baris tabel (dibuat bila belum ada)
      if (this.pendingUpsert) {  // Jalur upsert
        const { rows, conflict } = this.pendingUpsert  // Ambil baris dan kolom konflik
        for (const r of rows) {  // Ulangi untuk tiap data uji
          const existing = list.find((x) => conflict.every((c) => x[c] === r[c]))  // Panggil list.find
          if (existing) Object.assign(existing, r)  // Baris sudah ada: perbarui
          else list.push({ id: r.id ?? `row-${list.length + 1}`, created_at: r.created_at ?? new Date().toISOString(), ...r })  // Belum ada: tambahkan
        }
        return { data: rows, error: null, count: null }  // Hasil upsert
      }
      if (this.pendingInsert) {  // Jalur insert
        const key = (uniqueKeys as Record<string, string>)[this.table]  // Kunci unik tabel ini
        for (const r of this.pendingInsert) {  // Ulangi untuk tiap data uji
          if (key && list.some((x) => x[key] === r[key])) {  // Melanggar kunci unik: galat 23505
            return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${this.table}_pkey"` }, count: null }
          }
        }
        const inserted: any[] = []  // Daftar baris yang berhasil
        for (const r of this.pendingInsert) {  // Ulangi untuk tiap data uji
          const row = { id: r.id ?? crypto.randomUUID(), created_at: r.created_at ?? new Date().toISOString(), ...r }  // Isi id dan created_at otomatis bila tidak ada
          list.push(row)  // Tambahkan ke tabel
          inserted.push(row)  // Catat baris yang masuk
        }
        return { data: inserted, error: null, count: null }  // Hasil insert
      }
      let rows = list.filter((r) => this.filters.every((f) => f(r)))  // Panggil list.filter
      if (this.pendingDelete) {  // Jalur delete
        for (const r of rows) list.splice(list.indexOf(r), 1)  // Buang baris yang cocok filter
        return { data: rows, error: null, count: rows.length }  // Hasil delete
      }
      if (this.pendingUpdate) {  // Jalur update
        for (const r of rows) Object.assign(r, this.pendingUpdate)  // Gabungkan perubahan ke baris yang cocok
        return { data: rows, error: null, count: rows.length }  // Hasil update
      }
      if (this.orderCol) {  // Jalur select: urutkan bila diminta
        const c = this.orderCol  // Kolom urutan
        rows = [...rows].sort((a, b) => (String(a?.[c] ?? '') < String(b?.[c] ?? '') ? (this.orderAsc ? -1 : 1) : this.orderAsc ? 1 : -1))  // Urutkan sebagai teks
      }
      const total = rows.length  // Total sebelum dibatasi
      if (this.limitN !== null) rows = rows.slice(0, this.limitN)  // Terapkan batas baris
      if (this.countHead) return { data: null, error: null, count: total }  // Mode hitung saja: tanpa data
      return { data: rows, error: null, count: total }  // Kembalikan baris dan total
    }

    async maybeSingle() {  // maybeSingle: nol atau satu baris, tanpa galat bila kosong
      const res = this.run()  // Panggil this.run
      return { data: Array.isArray(res.data) ? res.data[0] ?? null : null, error: res.error ?? null }  // Ambil baris pertama
    }

    async single() {  // single: harus tepat satu baris
      const res = this.run()  // Panggil this.run
      const first = Array.isArray(res.data) ? res.data[0] ?? null : null  // Ambil baris pertama
      if (!first && !res.error) return { data: null, error: { code: 'PGRST116', message: 'Row not found' } }  // Bila kosong, galat PGRST116 seperti PostgREST
      return { data: first, error: res.error ?? null }  // Kembalikan baris pertama
    }

    then<TResult1 = any, TResult2 = never>(  // then: membuat query bisa di-await seperti Promise
      onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
    ) {
      return Promise.resolve(this.run()).then(onfulfilled, onrejected)  // Jalankan saat di-await
    }
  }

  return {  // Objek yang dikembalikan makeExtensionTestDb
    tables,  // Tabel di memori untuk diperiksa tes
    uploads,  // Catatan unggahan
    downloads,  // Catatan unduhan
    calls,  // Catatan operasi
    db: {  // Objek db yang dipakai kode produksi
      from: (table: string) => new QueryBuilder(table),  // Field from pada data uji
      auth: {  // Meniru auth Supabase
        admin: {  // Meniru admin auth
          async getUserById(id: string) {  // getUserById palsu
            const u = options.authUsers?.[id]  // Pengguna dari opsi authUsers
            return { data: { user: u ? { id, ...u } : null }, error: null }  // Kembalikan bentuk balasan Supabase
          },
        },
      },
      /** RPC tiruan: hanya `register_notification_otp_attempt`, dengan semantik atomik yang sama seperti fungsi SQL-nya. */
      async rpc(name: string, args: Record<string, any>) {
        if (name === 'register_notification_otp_attempt') {  // Meniru fungsi rpc register_notification_otp_attempt
          const row = (tables.notification_verification_codes ?? []).find(  // Cari baris OTP yang masih sah
            (r) => r.id === args.p_id && Number(r.attempts ?? 0) < Number(args.p_max) && !r.consumed_at
          )
          if (!row) return { data: null, error: null }  // Tidak ada baris: kembalikan null
          row.attempts = Number(row.attempts ?? 0) + 1  // Tambah hitungan percobaan
          return { data: row.attempts, error: null }  // Kembalikan hitungan baru
        }
        return { data: null, error: { code: '42883', message: 'function does not exist' } }  // Fungsi lain: galat fungsi tidak ada
      },
      storage: {  // Meniru Storage Supabase
        from(bucket: string) {  // Pilih bucket
          return {  // Objek bucket palsu
            async upload(path: string, buf: Buffer, opts: { contentType: string }) {  // upload palsu: catat saja
              uploads.push({ bucket, path, contentType: opts.contentType, size: buf.length })  // Catat bucket, path, tipe, ukuran
              return { error: null }  // Berhasil
            },
            async download(path: string) {  // download palsu: baca dari storageObjects
              const key = `${bucket}/${path}`  // Kunci bucket/path
              downloads.push(key)  // Catat unduhan
              const forced = options.storageDownloadErrors?.[key]  // Galat paksa dari opsi
              if (forced) return { data: null, error: forced }  // Bila ada, kembalikan galat itu
              const obj = options.storageObjects?.[key]  // Ambil objek dari opsi
              if (!obj) return { data: null, error: { message: 'Object not found', statusCode: '404' } }  // Tidak ada: galat 404
              return { data: new Blob([obj]), error: null }  // Ada: kembalikan sebagai Blob
            },
            async createSignedUrl(path: string) {  // createSignedUrl palsu
              return { data: { signedUrl: `https://storage.test/${bucket}/${path}?token=t` }, error: null }  // Kembalikan URL palsu
            },
          }
        },
      },
    } as any,  // Cast ke any agar cocok dengan tipe produksi
  }
}

export function buildApp(opts: { db: any; primaryUserId?: string | null; planner?: ExtensionPlanner; now?: () => number; submitClassifier?: SubmitClassifier }) {  // Pembantu tes: fungsi buildApp
  const app = Fastify()  // Panggil Fastify
  app.register(extensionRoutes, {  // Daftarkan route ekstensi ke aplikasi
    prefix: '/api/extension',  // Field prefix pada data uji
    db: opts.db,  // Field db pada data uji
    env: ENV,  // Field env pada data uji
    now: opts.now,  // Field now pada data uji
    planner: opts.planner,  // Field planner pada data uji
    submitClassifier: opts.submitClassifier,  // Field submitClassifier pada data uji
    authenticatePrimary: async (req: any, reply: any) => {  // Autentikasi utama palsu
      if (!opts.primaryUserId) return reply.status(401).send({ error: 'Unauthorized' })  // Tanpa pengguna utama: 401
      req.user = { id: opts.primaryUserId }  // Isi req.user
    },
  })
  return app  // Kembalikan aplikasi
}

export async function issueToken(app: ReturnType<typeof buildApp>): Promise<string> {  // Pembantu tes: fungsi issueToken
  const res = await app.inject({ method: 'POST', url: '/api/extension/token' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  return res.json().token  // Kembalikan token ekstensi dari respons
}
