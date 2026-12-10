// Helper (bukan tes): Supabase tiruan STRIK berupa server HTTP lokal yang meniru PostgREST (/rest/v1) dan GoTrue (/auth/v1), dipakai tests/helpers/backendHarness.ts.
// Skema tabel dibaca dari database/schema.sql dan database/migrations/*.sql (tanpa DRAFT), jadi tabel, kolom, tipe, NOT NULL, CHECK, dan UNIQUE ditegakkan seperti Postgres asli. Itu bedanya dengan FakeDb yang longgar.
// Analogi Laravel: seperti menjalankan test dengan database MySQL sungguhan yang skemanya hasil `php artisan migrate`, bukan mock. Gunanya: bug "kolom salah ketik" atau "uuid tidak valid" tertangkap di tes, bukan di production.
// Pertanyaan penguji: "kenapa tidak pakai Supabase asli?" Jawab: tes harus offline, cepat, tidak menyentuh data production, dan hasilnya sama setiap kali dijalankan.
import http from 'node:http'  // http: membuat server HTTP palsu
import { readFileSync, readdirSync } from 'node:fs'  // readFileSync/readdirSync: membaca file SQL skema dan daftar migrasi
import path from 'node:path'  // path: menyusun path file
import crypto from 'node:crypto'  // crypto: membuat UUID untuk default gen_random_uuid()
import type { AddressInfo } from 'node:net'  // tipe alamat server untuk membaca port

/**
 * Supabase tiruan yang STRIK, untuk uji integrasi backend. Berjalan sebagai server HTTP lokal (127.0.0.1) yang
 * menirukan PostgREST (`/rest/v1`) dan GoTrue (`/auth/v1/user`), jadi klien supabase-js yang SUNGGUHAN dipakai server
 * backend yang sungguhan. Bedanya dengan FakeDb di tests/helpers/fakeDb.ts: skema dibaca dari berkas SQL
 * (database/schema.sql dan database/migrations/*.sql, tanpa DRAFT_*), lalu:
 *   - tabel yang tidak ada             -> 404 PGRST205
 *   - kolom tak dikenal di select/filter/isi -> 400 42703 / PGRST204 (seperti PostgREST)
 *   - uuid yang bukan uuid, boolean, angka, waktu yang salah -> 22P02
 *   - NOT NULL tanpa default, CHECK (kolom in (...)) -> 23502 / 23514
 *   - kunci utama dan UNIQUE yang dilanggar -> 23505
 *   - operator filter yang belum didukung -> 400 (gagal keras, bukan diam-diam)
 * Tidak ada jaringan keluar: server hanya mendengarkan 127.0.0.1. Rahasia tidak dibaca dari mana pun.
 */

const DATABASE_DIR = path.resolve(new URL('.', import.meta.url).pathname, '..', '..', '..', 'database')  // folder database/ di samping backend (induk dari schema.sql dan migrations/)

type Kind = 'uuid' | 'text' | 'int' | 'numeric' | 'bool' | 'time' | 'json' | 'other'  // jenis tipe kolom yang dikenali tiruan ini
// Deskripsi satu kolom hasil parse SQL.
interface Column {
  name: string  // nama kolom
  kind: Kind  // jenis tipe (uuid, text, int, dst)
  isArray: boolean  // true bila tipe array
  notNull: boolean  // true bila NOT NULL atau primary key
  hasDefault: boolean  // true bila punya DEFAULT
  defaultValue: () => unknown  // fungsi pembuat nilai default (now(), gen_random_uuid(), konstanta)
  enumValues: string[] | null  // daftar nilai yang diizinkan dari CHECK (kolom in (...)), atau null
}
// Deskripsi satu tabel.
interface Table {
  name: string  // nama tabel
  columns: Map<string, Column>  // peta nama kolom -> kolom
  /** Daftar kolom unik (kunci utama dan UNIQUE), tiap entri satu kombinasi. */
  uniques: string[][]  // kombinasi kolom unik (primary key dan UNIQUE)
}

// Bagian 1: parser skema SQL sederhana (regex), cukup untuk file migrasi proyek ini.
// ───────────────────────────────────────────────────────────────── parser skema SQL

// stripComments: buang komentar SQL (-- dan blok) sebelum parsing.
function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')  // hapus dua jenis komentar dengan regex
}

// splitTop: pisahkan pada koma tingkat teratas (di luar kurung dan kutip), supaya `numeric(10,2)` tidak terpotong.
/** Pisahkan pada koma tingkat teratas (di luar kurung dan tanda kutip). */
function splitTop(body: string): string[] {
  const parts: string[] = []  // hasil potongan
  let depth = 0  // kedalaman kurung
  let quote = false  // sedang di dalam kutip tunggal?
  let cur = ''  // potongan yang sedang dibangun
  for (const ch of body) {  // baca karakter demi karakter
    if (ch === "'") quote = !quote  // kutip membalik status
    if (!quote) {
      if (ch === '(') depth++  // hanya di luar kutip
      else if (ch === ')') depth--  // kurung buka menambah kedalaman
      else if (ch === ',' && depth === 0) {  // koma di kedalaman 0 = batas bagian
        parts.push(cur.trim())  // simpan bagian
        cur = ''  // mulai bagian baru
        continue  // lewati koma
      }
    }
    cur += ch  // tambah karakter ke bagian berjalan
  }
  if (cur.trim()) parts.push(cur.trim())  // bagian terakhir
  return parts
}

// kindOf: petakan nama tipe Postgres ke jenis sederhana (uuid, text, int, ...) dan apakah array.
function kindOf(type: string): { kind: Kind; isArray: boolean } {
  const t = type.toLowerCase()
  const isArray = /\[\]$/.test(t)  // akhiran [] berarti array
  const base = t.replace(/\[\]$/, '')  // nama tipe dasar tanpa []
  if (base === 'uuid') return { kind: 'uuid', isArray }  // uuid
  if (/^(text|varchar|character|char|citext)/.test(base)) return { kind: 'text', isArray }  // teks dan varian
  if (/^(int|integer|bigint|smallint|serial|bigserial)/.test(base)) return { kind: 'int', isArray }  // bilangan bulat
  if (/^(numeric|decimal|real|double|float)/.test(base)) return { kind: 'numeric', isArray }  // bilangan desimal
  if (/^bool/.test(base)) return { kind: 'bool', isArray }  // boolean
  if (/^(timestamp|timestamptz|date|time)/.test(base)) return { kind: 'time', isArray }  // tanggal dan waktu
  if (/^jsonb?$/.test(base)) return { kind: 'json', isArray }  // json dan jsonb
  return { kind: 'other', isArray }  // tipe lain
}

// defaultFn: ubah ekspresi DEFAULT SQL menjadi fungsi JavaScript pembuat nilai.
function defaultFn(expr: string | null): () => unknown {
  if (!expr) return () => null  // tanpa default: null
  const e = expr.trim().replace(/^\((.*)\)$/s, '$1').trim()  // buang kurung pembungkus
  if (/^gen_random_uuid\(\)/i.test(e) || /^uuid_generate_v4\(\)/i.test(e)) return () => crypto.randomUUID()  // uuid acak
  if (/^now\(\)/i.test(e) || /^current_timestamp/i.test(e)) {  // now(): waktu sekarang (+ interval bila ada)
    const m = /interval\s+'(\d+)\s*(minutes?|hours?|days?)'/i.exec(e)  // baca `interval 'N minutes/hours/days'`
    const ms = m ? Number(m[1]) * (/^min/i.test(m[2]) ? 60_000 : /^hour/i.test(m[2]) ? 3_600_000 : 86_400_000) : 0  // hitung milidetik interval
    return () => new Date(Date.now() + ms).toISOString()  // fungsi mengembalikan waktu ISO
  }
  if (/^'\{\}'::jsonb?$/i.test(e)) return () => ({})  // '{}'::jsonb -> objek kosong
  if (/^'\[\]'::jsonb?$/i.test(e)) return () => []  // '[]'::jsonb -> array kosong
  if (/^true$/i.test(e)) return () => true  // true
  if (/^false$/i.test(e)) return () => false  // false
  if (/^-?\d+(\.\d+)?$/.test(e)) return () => Number(e)  // angka
  const s = /^'((?:[^']|'')*)'(::\w+(\[\])?)?$/.exec(e)  // string literal ('' berarti kutip tunggal)
  if (s) return () => s[1].replace(/''/g, "'")  // kembalikan string tanpa kutip
  return () => null  // ekspresi lain tidak dikenal: null
}

// parseColumn: baca satu definisi kolom `nama tipe ... default ... not null check (...)`.
function parseColumn(def: string): Column | null {
  const m = /^"?([a-z_][a-z0-9_]*)"?\s+([a-z]+(?:\s*\([^)]*\))?(?:\s+with(?:out)?\s+time\s+zone)?(?:\[\])?)/i.exec(def)  // ambil nama dan tipe
  if (!m) return null  // bukan definisi kolom (mis. constraint): abaikan
  const name = m[1].toLowerCase()  // nama kolom huruf kecil
  const { kind, isArray } = kindOf(m[2].replace(/\s*\(.*\)/, ''))  // jenis tipe
  const rest = def.slice(m[0].length)  // sisa definisi setelah tipe
  const dm = /\bdefault\s+(.+?)(?=\s+(?:not\s+null|null|check|references|primary|unique|constraint)\b|$)/is.exec(rest)  // cari DEFAULT sampai kata kunci berikutnya
  const pk = /\bprimary\s+key\b/i.test(rest)  // primary key berarti NOT NULL
  const em = /\bcheck\s*\(\s*"?\w+"?\s+in\s*\(([^)]*)\)\s*\)/i.exec(rest)  // cari CHECK (kolom IN (...))
  const enumValues = em ? [...em[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1]) : null  // ambil daftar nilai enum dari CHECK
  return {  // kembalikan objek kolom
    name,
    kind,
    isArray,
    notNull: pk || /\bnot\s+null\b/i.test(rest),
    hasDefault: !!dm,
    defaultValue: defaultFn(dm?.[1] ?? null),
    enumValues,
  }
}

// loadSchema: baca schema.sql lalu semua migrasi berurutan (urut nama file), abaikan file DRAFT.
export function loadSchema(dir = DATABASE_DIR): Map<string, Table> {
  const files = [path.join(dir, 'schema.sql')]  // mulai dari schema.sql
  const migDir = path.join(dir, 'migrations')  // folder migrasi
  for (const f of readdirSync(migDir).sort()) if (f.endsWith('.sql') && !f.startsWith('DRAFT')) files.push(path.join(migDir, f))  // tambah file migrasi .sql yang bukan DRAFT, urut abjad

  const tables = new Map<string, Table>()  // peta tabel hasil
  for (const file of files) {  // proses tiap file SQL
    const sql = stripComments(readFileSync(file, 'utf8'))  // baca file dan buang komentar
    for (const m of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?(\w+)"?\s*\(/gi)) {  // cari semua CREATE TABLE
      let i = m.index! + m[0].length  // posisi setelah kurung buka
      let depth = 1  // hitung kedalaman kurung
      const start = i  // awal badan tabel
      while (i < sql.length && depth > 0) {  // cari kurung penutup yang cocok
        if (sql[i] === '(') depth++
        else if (sql[i] === ')') depth--
        i++
      }
      const body = sql.slice(start, i - 1)  // badan tabel di antara kurung
      const name = m[1].toLowerCase()  // nama tabel
      if (tables.has(name)) continue // create table if not exists: yang pertama menang
      const table: Table = { name, columns: new Map(), uniques: [] }  // buat objek tabel kosong
      for (const part of splitTop(body)) {  // proses tiap bagian definisi
        const tc = /^(?:constraint\s+\S+\s+)?(primary\s+key|unique)\s*\(([^)]*)\)/i.exec(part)  // PRIMARY KEY (a,b) atau UNIQUE (a,b) tingkat tabel
        if (tc) {
          table.uniques.push(tc[2].split(',').map((c) => c.trim().replace(/"/g, '').toLowerCase()))  // catat kombinasi kolom unik
          continue
        }
        if (/^(constraint|foreign\s+key|check|exclude|like)\b/i.test(part)) continue  // constraint lain diabaikan
        const col = parseColumn(part)  // sisanya adalah definisi kolom
        if (!col) continue
        table.columns.set(col.name, col)  // simpan kolom
        if (/\bprimary\s+key\b/i.test(part) || /\bunique\b/i.test(part)) table.uniques.push([col.name])  // kolom dengan PRIMARY KEY atau UNIQUE langsung dicatat unik
      }
      tables.set(name, table)  // simpan tabel
    }
    for (const m of sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?"?(\w+)"?\s+([^;]*);/gi)) {  // proses ALTER TABLE ADD/DROP COLUMN
      const table = tables.get(m[1].toLowerCase())  // tabel yang diubah
      if (!table) continue
      for (const action of splitTop(m[2])) {  // tiap aksi dalam satu ALTER
        const add = /^add\s+column\s+(?:if\s+not\s+exists\s+)?(.*)$/is.exec(action)  // ADD COLUMN
        if (add) {
          const col = parseColumn(add[1])  // parse kolom baru
          if (col && !table.columns.has(col.name)) table.columns.set(col.name, col)  // tambah bila belum ada
          continue
        }
        const drop = /^drop\s+column\s+(?:if\s+exists\s+)?"?(\w+)"?/i.exec(action)  // DROP COLUMN
        if (drop) table.columns.delete(drop[1].toLowerCase())  // hapus kolom
      }
    }
    for (const m of sql.matchAll(/create\s+unique\s+index\s+(?:if\s+not\s+exists\s+)?\S+\s+on\s+(?:public\.)?"?(\w+)"?\s*\(([^)]*)\)\s*;/gi)) {  // proses CREATE UNIQUE INDEX
      tables.get(m[1].toLowerCase())?.uniques.push(m[2].split(',').map((c) => c.trim().replace(/"/g, '').toLowerCase()))  // catat kolom indeks unik pada tabelnya
    }
  }
  return tables  // kembalikan seluruh skema
}

// Bagian 2: galat Postgres dan konversi nilai.
// ───────────────────────────────────────────────────────────────── galat dan nilai

// PgError: error yang membawa status HTTP dan kode Postgres/PostgREST (mis. 23505 unik, 22P02 tipe salah).
class PgError extends Error {
  constructor(public status: number, public code: string, message: string, public details: string | null = null) {  // status HTTP, kode, pesan, rincian
    super(message)
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i  // pola UUID yang sah

// coerce: periksa dan ubah nilai sesuai tipe kolom; nilai salah melempar 22P02 seperti Postgres.
function coerce(table: string, col: Column, value: unknown): unknown {
  if (value === null || value === undefined) return null  // null/undefined tetap null
  if (col.isArray) {  // kolom array wajib diisi array
    if (!Array.isArray(value)) throw new PgError(400, '22P02', `malformed array literal for ${table}.${col.name}`)
    return value
  }
  const bad = (type: string) => new PgError(400, '22P02', `invalid input syntax for type ${type}: "${String(value).slice(0, 60)}"`)  // pembuat error tipe salah
  switch (col.kind) {  // pilih aturan menurut jenis tipe
    case 'uuid':
      if (typeof value !== 'string' || !UUID_RE.test(value)) throw bad('uuid')  // uuid harus string berpola UUID
      return value
    case 'int':
      if (typeof value === 'number' ? !Number.isInteger(value) : !/^-?\d+$/.test(String(value))) throw bad('integer')  // integer harus bilangan bulat
      return Number(value)
    case 'numeric':
      if (typeof value !== 'number' && !/^-?\d+(\.\d+)?$/.test(String(value))) throw bad('numeric')  // numeric harus angka
      return Number(value)
    case 'bool':
      if (typeof value === 'boolean') return value  // boolean asli
      if (value === 'true' || value === 'false') return value === 'true'  // string 'true'/'false' diterima
      throw bad('boolean')  // lainnya ditolak
    case 'time':
      if (Number.isNaN(Date.parse(String(value)))) throw bad('timestamp with time zone')  // waktu harus bisa di-parse
      return value
    case 'text':
      if (typeof value === 'object') throw bad('text')  // teks tidak boleh objek
      return String(value)
    default:
      return value  // tipe lain: apa adanya
  }
}

// jsonPath: telusuri objek jsonb mengikuti daftar kunci (operator -> dan ->>).
function jsonPath(row: any, segments: string[]): unknown {
  let cur = row  // mulai dari baris/kolom
  for (const s of segments) {  // turun satu kunci demi satu
    if (cur === null || cur === undefined || typeof cur !== 'object') return null  // bukan objek: null
    cur = cur[s]
  }
  return cur ?? null  // hasil akhir, undefined jadi null
}

// isSubset: operator @> (contains): sub harus terkandung di sup, termasuk elemen array.
function isSubset(sub: any, sup: any): boolean {
  if (sub === null || typeof sub !== 'object') return sub === sup  // nilai biasa: sama persis
  if (sup === null || typeof sup !== 'object') return false  // sup bukan objek: tidak mungkin
  if (Array.isArray(sub)) return Array.isArray(sup) && sub.every((x) => sup.some((y) => isSubset(x, y)))  // array: tiap elemen sub harus ada di sup
  return Object.entries(sub).every(([k, v]) => isSubset(v, sup[k]))  // objek: tiap kunci harus terkandung
}

// Bagian 3: filter query string PostgREST (`?kolom=eq.nilai`).
// ───────────────────────────────────────────────────────────────── filter

type Row = Record<string, any>
interface Filter {
  test: (row: Row) => boolean
}

// parseList: baca daftar `(a,b,"c d")` dari operator in/cs.
function parseList(v: string): string[] {
  const inner = v.replace(/^\(/, '').replace(/\)$/, '')  // buang kurung luar
  const out: string[] = []  // hasil
  const re = /"((?:[^"\\]|\\.)*)"|([^,]+)/g  // pola: nilai berkutip atau tanpa kutip
  for (const m of inner.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2].trim())  // lepas escape pada nilai berkutip
  return out
}

// like: ubah pola LIKE (% atau *) menjadi regex.
function like(pattern: string, value: string, ci: boolean): boolean {
  const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/%/g, '.*') + '$', ci ? 'i' : '')  // escape karakter regex lalu ganti wildcard
  return re.test(value)  // cocokkan
}

// makeFilter: ubah satu pasangan `kolom` + `operator.nilai` menjadi fungsi penyaring baris; kolom tak dikenal -> 42703.
function makeFilter(t: Table, lhs: string, rhs: string): Filter {
  // lhs: kolom, atau kolom->a->>b (jalur JSON)
  const m = /^"?(\w+)"?((?:->>?\w+)*)$/.exec(lhs)  // lhs: kolom biasa atau jalur json
  if (!m) throw new PgError(400, 'PGRST100', `unsupported filter target "${lhs}"`)  // target tidak didukung
  const colName = m[1].toLowerCase()  // nama kolom
  const col = t.columns.get(colName)  // cari kolom di skema
  if (!col) throw new PgError(400, '42703', `column ${t.name}.${colName} does not exist`)  // kolom tidak ada: 42703
  const segs = [...m[2].matchAll(/->>?(\w+)/g)].map((x) => x[1])  // daftar kunci jalur json
  const asText = m[2].includes('->>')  // true bila operator ->> (hasil teks)
  const get = (row: Row): any => {  // pengambil nilai dari baris
    if (segs.length === 0) return row[colName]  // kolom biasa
    const v = jsonPath(row[colName], segs)  // ambil dari jsonb
    return asText && v !== null && typeof v === 'object' ? JSON.stringify(v) : asText && v !== null ? String(v) : v
  }

  let negate = false  // penanda operator not.
  let rest = rhs
  if (rest.startsWith('not.')) {  // awalan not. membalik hasil
    negate = true
    rest = rest.slice(4)
  }
  const dot = rest.indexOf('.')  // pisah operator dan argumen
  const op = dot < 0 ? rest : rest.slice(0, dot)  // operator (eq, gt, in, ...)
  const arg = dot < 0 ? '' : rest.slice(dot + 1)  // argumen

  // Nilai pembanding diperiksa dengan tipe kolom (uuid salah -> 22P02), kecuali untuk jalur JSON.
  const typed = (v: string): unknown => (segs.length === 0 ? coerce(t.name, col, v) : v)  // bandingkan memakai tipe kolom (uuid salah -> 22P02)
  const cmp = (a: any, b: any): number => (a < b ? -1 : a > b ? 1 : 0)  // perbandingan umum
  const tsOrNum = (v: any) => (col.kind === 'time' && segs.length === 0 ? Date.parse(String(v)) : v)  // waktu dibandingkan sebagai angka

  let test: (row: Row) => boolean  // fungsi penyaring hasil
  switch (op) {  // pilih berdasarkan operator
    case 'eq': {  // eq: sama dengan (WHERE col = x)
      const want = typed(arg)  // nilai pembanding bertipe
      test = (r) => get(r) === want || (segs.length > 0 && !asText && JSON.stringify(get(r)) === arg)  // cocok sama persis (atau jalur json sebagai teks)
      break
    }
    case 'neq': {  // neq: tidak sama
      const want = typed(arg)  // nilai pembanding
      test = (r) => get(r) !== want  // uji ketidaksamaan
      break
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {  // gt/gte/lt/lte: perbandingan besar-kecil
      const want = tsOrNum(typed(arg))  // nilai pembanding
      test = (r) => {  // fungsi uji
        const v = get(r)  // nilai baris
        if (v === null || v === undefined) return false  // null tidak lolos
        const c = cmp(tsOrNum(v), want)  // hasil perbandingan
        return op === 'gt' ? c > 0 : op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0  // pilih operator
      }
      break
    }
    case 'in': {  // in: nilai termasuk daftar (WHERE col IN (...))
      const wants = parseList(arg).map((v) => typed(v))  // daftar nilai bertipe
      test = (r) => wants.includes(get(r))  // uji keanggotaan
      break
    }
    case 'is': {  // is: IS NULL / IS TRUE / IS FALSE
      if (arg === 'null') test = (r) => get(r) === null || get(r) === undefined  // is.null
      else if (arg === 'true' || arg === 'false') test = (r) => get(r) === (arg === 'true')  // is.true / is.false
      else throw new PgError(400, '22P02', `invalid is.${arg}`)  // argumen lain: 22P02
      break
    }
    case 'like': case 'ilike': {  // like/ilike
      test = (r) => typeof get(r) === 'string' && like(arg, get(r), op === 'ilike')  // hanya teks yang bisa di-LIKE
      break
    }
    case 'cs': {  // cs: contains (@>) untuk jsonb atau array
      let want: unknown  // nilai pembanding
      try {
        want = col.kind === 'json' ? JSON.parse(arg) : parseList(arg)  // json di-parse, selain itu daftar
      } catch {
        throw new PgError(400, '22P02', `invalid cs.${arg}`)  // format salah: 22P02
      }
      test = (r) => isSubset(want, get(r))  // uji subset
      break
    }
    default:  // operator lain gagal keras supaya tes tahu fitur belum ditiru
      throw new PgError(400, 'PGRST100', `fake-supabase: filter operator "${op}" is not supported by the test fake (add it in tests/helpers/fakeSupabase.ts)`)
  }
  return { test: negate ? (r) => !test(r) : test }  // kembalikan filter (dibalik bila not.)
}

// parseOr: ekspresi `or=(a.eq.1,b.is.null)`: lolos bila salah satu kondisi benar.
function parseOr(t: Table, expr: string): Filter {
  const inner = expr.replace(/^\(/, '').replace(/\)$/, '')  // buang kurung luar
  const parts = splitTop(inner).map((p) => {  // pecah menjadi kondisi
    const i = p.indexOf('.')  // pisah kolom dari sisanya
    return makeFilter(t, p.slice(0, i), p.slice(i + 1))  // buat filter tiap kondisi
  })
  return { test: (r) => parts.some((f) => f.test(r)) }  // salah satu kondisi cukup
}

// Bagian 4: server HTTP tiruan.
// ───────────────────────────────────────────────────────────────── server

// Catatan satu request ke Supabase tiruan (untuk assert tes).
export interface FakeRequestLog {
  method: string  // metode HTTP
  table: string | null  // tabel yang dituju
  op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'auth' | 'other'  // jenis operasi
  status: number  // status balasan
}

// Antarmuka kendali yang dikembalikan startFakeSupabase ke tes.
export interface FakeSupabase {
  url: string  // alamat dasar server tiruan
  /** Isi tabel; baris awal lewat seed() divalidasi seperti sisipan sungguhan. */
  rows(table: string): Row[]  // baris tabel (array hidup)
  seed(table: string, rows: Row | Row[]): void  // menanam baris awal (divalidasi seperti insert asli)
  /** Token bearer -> pengguna. Token tak dikenal ditolak 401 oleh /auth/v1/user. */
  addUser(token: string, user: { id: string; email: string }): void  // mendaftarkan user untuk token tertentu
  /** Fungsi RPC; tanpa pendaftaran, /rpc/<nama> dijawab 404 PGRST202. */
  rpc: Record<string, (args: any) => unknown>  // fungsi RPC palsu yang bisa didaftarkan tes
  requests: FakeRequestLog[]  // log semua request
  /** Kosongkan data dan log (skema tetap). */
  reset(): void  // kosongkan data dan log
  tableNames(): string[]  // daftar nama tabel
  close(): Promise<void>  // matikan server
}

// startFakeSupabase: baca skema, siapkan data di memori, jalankan server di port acak, dan kembalikan kendali.
export async function startFakeSupabase(): Promise<FakeSupabase> {
  const schema = loadSchema()  // baca skema dari file SQL
  const data = new Map<string, Row[]>()  // data per tabel
  const users = new Map<string, { id: string; email: string }>()  // user terdaftar per token
  const requests: FakeRequestLog[] = []  // log request
  const rpc: Record<string, (args: any) => unknown> = {}  // fungsi RPC terdaftar
  const rowsOf = (name: string) => {  // ambil baris tabel (buat bila belum ada)
    let r = data.get(name)  // ambil array dari map
    if (!r) data.set(name, (r = []))  // buat bila belum ada
    return r
  }

  const tableFor = (name: string): Table => {  // tableFor: cari tabel di skema atau lempar 404 PGRST205 (tabel tidak ada)
    const t = schema.get(name.toLowerCase())  // cari nama huruf kecil
    if (!t) throw new PgError(404, 'PGRST205', `Could not find the table 'public.${name}' in the schema cache`)  // tidak ada: error seperti PostgREST
    return t
  }

  // prepareRow: validasi dan lengkapi satu baris: kolom tak dikenal, tipe salah, CHECK, default, dan NOT NULL.
  function prepareRow(t: Table, input: Row, forInsert: boolean): Row {
    const out: Row = {}  // baris keluaran
    for (const key of Object.keys(input)) {  // tiap kolom masukan
      const col = t.columns.get(key.toLowerCase())  // cari kolom di skema
      if (!col) throw new PgError(400, 'PGRST204', `Could not find the '${key}' column of '${t.name}' in the schema cache`)  // kolom tidak ada: PGRST204
      const v = coerce(t.name, col, input[key])  // ubah nilai sesuai tipe
      if (v !== null && col.enumValues && !col.enumValues.includes(String(v))) {  // nilai di luar daftar CHECK
        throw new PgError(400, '23514', `new row for relation "${t.name}" violates check constraint "${t.name}_${col.name}_check"`)  // langgar CHECK: 23514
      }
      out[col.name] = v  // simpan nilai
    }
    if (forInsert) {  // hanya untuk insert
      for (const col of t.columns.values()) {  // tiap kolom skema
        if (col.name in out) continue  // sudah diisi: lewati
        out[col.name] = col.hasDefault ? col.defaultValue() : null  // isi default atau null
      }
    }
    for (const col of t.columns.values()) {  // cek NOT NULL
      if (col.notNull && (out[col.name] === null || out[col.name] === undefined) && (forInsert || col.name in out)) {  // null padahal wajib (untuk insert, atau kolom yang diubah)
        throw new PgError(400, '23502', `null value in column "${col.name}" of relation "${t.name}" violates not-null constraint`)  // langgar NOT NULL: 23502
      }
    }
    return out  // kembalikan baris siap simpan
  }

  // checkUnique: tolak baris yang melanggar kunci utama atau UNIQUE (23505, status 409).
  function checkUnique(t: Table, rows: Row[], candidate: Row, ignore?: Row) {
    for (const cols of t.uniques) {  // tiap kombinasi unik
      if (cols.some((c) => candidate[c] === null || candidate[c] === undefined)) continue  // kolom bernilai null tidak dianggap bentrok
      if (rows.some((r) => r !== ignore && cols.every((c) => r[c] === candidate[c]))) {  // ada baris lain dengan nilai sama
        throw new PgError(409, '23505', `duplicate key value violates unique constraint "${t.name}_${cols.join('_')}_key"`, `Key (${cols.join(', ')}) already exists.`)  // lempar 23505
      }
    }
  }

  // project: terapkan parameter select (kolom yang diminta); embedded resource (join) belum didukung.
  function project(t: Table, rows: Row[], select: string | null): Row[] {
    if (select === null || select.trim() === '*' || select.trim() === '') return rows.map((r) => ({ ...r }))  // select kosong atau * : semua kolom
    if (/[()]/.test(select)) throw new PgError(400, 'PGRST100', 'fake-supabase: embedded resources in select are not supported by the test fake')  // join `tabel(...)` ditolak jelas
    const names = select.split(',').map((s) => s.trim().replace(/"/g, ''))  // daftar nama kolom
    for (const n of names) {  // validasi tiap kolom
      if (n !== '*' && !t.columns.has(n.toLowerCase())) throw new PgError(400, '42703', `column ${t.name}.${n} does not exist`)  // kolom tak dikenal: 42703
    }
    return rows.map((r) => {  // bentuk baris hasil
      const o: Row = {}
      for (const n of names) {  // tiap kolom yang diminta
        if (n === '*') Object.assign(o, r)  // * menyalin semua
        else o[n.toLowerCase()] = r[n.toLowerCase()]  // kolom tertentu
      }
      return o
    })
  }

  // filtersOf: ubah parameter query menjadi daftar filter, mengabaikan parameter khusus (select, order, limit, ...).
  function filtersOf(t: Table, params: URLSearchParams): Filter[] {
    const reserved = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])  // parameter yang bukan filter
    const out: Filter[] = []  // hasil
    for (const [k, v] of params) {  // tiap parameter
      if (reserved.has(k)) continue  // lewati yang khusus
      if (k === 'or') out.push(parseOr(t, v))  // or=
      else if (k === 'and') throw new PgError(400, 'PGRST100', 'fake-supabase: and= is not supported')  // and= belum didukung
      else out.push(makeFilter(t, k, v))  // filter biasa
    }
    return out
  }

  // applyOrder: urutkan sesuai parameter order (`col.desc.nullsfirst`).
  function applyOrder(t: Table, rows: Row[], order: string | null): Row[] {
    if (!order) return rows  // tanpa order: apa adanya
    const keys = order.split(',').map((o) => {  // pecah menjadi daftar kunci urut
      const [c, ...flags] = o.split('.')
      if (!t.columns.has(c.toLowerCase())) throw new PgError(400, '42703', `column ${t.name}.${c} does not exist`)  // kolom tak dikenal: 42703
      return { c: c.toLowerCase(), desc: flags.includes('desc'), nullsFirst: flags.includes('nullsfirst') }  // simpan kolom, arah, dan posisi null
    })
    return [...rows].sort((a, b) => {  // urutkan salinan
      for (const k of keys) {  // bandingkan kunci demi kunci
        const av = a[k.c], bv = b[k.c]
        if (av === bv) continue  // sama: lanjut kunci berikutnya
        if (av === null || av === undefined) return k.nullsFirst ? -1 : 1  // null di depan atau belakang
        if (bv === null || bv === undefined) return k.nullsFirst ? 1 : -1  // sisi lawan null
        const c = av < bv ? -1 : 1  // bandingkan nilai
        return k.desc ? -c : c  // balik bila descending
      }
      return 0
    })
  }

  // readBody: baca seluruh body request lalu parse JSON.
  async function readBody(req: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = []  // potongan data
    for await (const c of req) chunks.push(c as Buffer)  // kumpulkan potongan
    const text = Buffer.concat(chunks).toString('utf8')  // gabung menjadi teks
    return text ? JSON.parse(text) : null  // kosong -> null
  }

  // handleRest: tangani /rest/v1/... : RPC, GET/HEAD (select), POST (insert/upsert), PATCH (update), DELETE.
  async function handleRest(req: http.IncomingMessage, res: http.ServerResponse, url: URL, log: FakeRequestLog) {
    const segs = url.pathname.replace(/^\/rest\/v1\//, '').split('/')  // ambil bagian path setelah /rest/v1/
    if (segs[0] === 'rpc') {  // rpc/<nama>
      const fn = rpc[segs[1]]  // cari fungsi terdaftar
      if (!fn) throw new PgError(404, 'PGRST202', `Could not find the function public.${segs[1]} in the schema cache`)  // tidak ada: 404 PGRST202
      const body = req.method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams)  // body POST atau query string
      return send(res, 200, fn(body))  // jalankan dan kirim hasil
    }
    const t = tableFor(segs[0])  // tabel tujuan
    log.table = t.name  // catat tabel di log
    const params = url.searchParams
    const prefer = String(req.headers.prefer ?? '')  // header Prefer menentukan perilaku (representation, upsert, count)
    const wantRep = /return=representation/.test(prefer)  // minta baris dikembalikan
    const wantCount = /count=(exact|planned|estimated)/.test(prefer)  // minta count
    const single = /vnd\.pgrst\.object/.test(String(req.headers.accept ?? ''))  // minta satu objek (bukan array)
    const rows = rowsOf(t.name)  // baris tabel
    const select = params.get('select')  // parameter select

    const respondRows = (hit: Row[], okStatus: number, total?: number) => {  // helper: kirim baris hasil dengan header content-range
      const shaped = project(t, hit, select)  // pilih kolom
      const headers: Record<string, string> = {}
      if (wantCount || total !== undefined) headers['content-range'] = `${shaped.length ? `0-${shaped.length - 1}` : '*'}/${total ?? shaped.length}`  // header content-range
      if (single) {  // mode objek tunggal
        if (shaped.length !== 1) {  // harus tepat satu baris
          throw new PgError(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${shaped.length} rows`)  // bukan satu: 406 PGRST116
        }
        return send(res, okStatus, shaped[0], headers)
      }
      return send(res, okStatus, shaped, headers)
    }

    if (req.method === 'GET' || req.method === 'HEAD') {  // GET/HEAD = SELECT
      log.op = 'select'  // catat operasi
      const filters = filtersOf(t, params)  // filter dari query
      let hit = rows.filter((r) => filters.every((f) => f.test(r)))  // baris yang lolos semua filter
      hit = applyOrder(t, hit, params.get('order'))  // urutkan
      const total = hit.length  // jumlah total sebelum paginasi
      const offset = Number(params.get('offset') ?? 0)  // offset
      const limit = params.get('limit') !== null ? Number(params.get('limit')) : undefined  // limit
      hit = hit.slice(offset, limit !== undefined ? offset + limit : undefined)  // potong halaman
      if (req.method === 'HEAD') return send(res, 200, null, { 'content-range': `${hit.length ? `0-${hit.length - 1}` : '*'}/${total}` })  // HEAD hanya header
      return respondRows(hit, 200, wantCount ? total : undefined)  // balas baris
    }

    if (req.method === 'POST') {  // POST = INSERT atau UPSERT
      const body = await readBody(req)  // baca body
      const list: Row[] = Array.isArray(body) ? body : [body]  // satu baris atau array
      const upsert = /resolution=(merge|ignore)-duplicates/.test(prefer)  // upsert bila Prefer resolution=merge/ignore-duplicates
      log.op = upsert ? 'upsert' : 'insert'  // catat jenis operasi
      const made: Row[] = []  // baris yang dibuat
      const staged = [...rows]  // salinan sementara agar insert bersifat atomik
      for (const input of list) {  // proses tiap baris
        const row = prepareRow(t, input, true)  // validasi dan lengkapi baris
        const conflictCols = (params.get('on_conflict') ?? '').split(',').filter(Boolean).map((c) => c.toLowerCase())  // kolom konflik dari on_conflict
        const key = conflictCols.length ? [conflictCols] : t.uniques.slice(0, 1)  // kunci konflik (default: kunci unik pertama)
        const existing = upsert ? staged.find((r) => key.some((cols) => cols.every((c) => r[c] === row[c]))) : undefined  // cari baris yang bentrok bila upsert
        if (existing) {  // ada baris bentrok
          if (/ignore-duplicates/.test(prefer)) continue  // ignore-duplicates: lewati
          Object.assign(existing, prepareRow(t, input, false))  // merge: timpa kolom yang dikirim
          made.push(existing)  // catat sebagai hasil
          continue
        }
        checkUnique(t, staged, row)  // tidak upsert: cek UNIQUE
        staged.push(row)  // tambah ke salinan
        made.push(row)  // catat sebagai hasil
      }
      rows.splice(0, rows.length, ...staged)  // commit: ganti isi tabel dengan salinan
      if (!wantRep) return send(res, 201, null)  // tanpa return=representation: 201 tanpa body
      return respondRows(made, 201)  // dengan representation: kembalikan baris
    }

    if (req.method === 'PATCH') {  // PATCH = UPDATE
      log.op = 'update'  // catat operasi
      const body = await readBody(req)  // baca patch
      const patch = prepareRow(t, body ?? {}, false)  // validasi patch (tanpa default)
      const filters = filtersOf(t, params)  // filter dari query
      const hit = rows.filter((r) => filters.every((f) => f.test(r)))  // baris yang kena
      if (single && hit.length !== 1) throw new PgError(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${hit.length} rows`)  // mode tunggal harus tepat satu baris
      for (const r of hit) checkUnique(t, rows, { ...r, ...patch }, r)  // cek unik untuk hasil gabungan
      for (const r of hit) Object.assign(r, patch)  // terapkan patch
      if (!wantRep) return send(res, 204, null)  // 204 tanpa body
      return respondRows(hit, 200)  // kembalikan baris
    }

    if (req.method === 'DELETE') {  // DELETE
      log.op = 'delete'  // catat operasi
      const filters = filtersOf(t, params)  // filter dari query
      const hit = rows.filter((r) => filters.every((f) => f.test(r)))  // baris yang kena
      data.set(t.name, rows.filter((r) => !hit.includes(r)))  // buang dari tabel
      if (!wantRep) return send(res, 204, null)  // 204 tanpa body
      return respondRows(hit, 200)  // kembalikan baris yang dihapus
    }
    throw new PgError(405, 'PGRST000', `method ${req.method} not supported`)  // metode lain tidak didukung
  }

  // send: tulis balasan JSON dengan status dan header tambahan.
  function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    const payload = body === null || body === undefined ? '' : JSON.stringify(body)  // body kosong untuk null
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })  // tulis header
    res.end(status === 204 ? undefined : payload)  // 204 tidak boleh punya body
  }

  // Server HTTP: satu handler untuk semua request.
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake.local')  // URL lengkap (host palsu hanya untuk parsing)
    const log: FakeRequestLog = { method: req.method ?? 'GET', table: null, op: 'other', status: 0 }  // catatan log request
    requests.push(log)  // simpan log
    const origEnd = res.end.bind(res)  // bungkus res.end agar status tercatat di log
    ;(res as any).end = (...a: any[]) => {  // ganti end
      log.status = res.statusCode  // catat status akhir
      return origEnd(...a)  // lanjutkan end asli
    }
    try {  // tangkap semua error
      if (url.pathname.startsWith('/auth/v1/')) {  // jalur auth GoTrue
        log.op = 'auth'  // catat operasi auth
        const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''  // ambil token Bearer
        const byId = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname)?.[1]  // jalur admin/users/<id>
        const user = byId ? [...users.values()].find((u) => u.id === byId) : url.pathname === '/auth/v1/user' ? users.get(bearer) : undefined  // cari user dari token atau id
        if (!user) return send(res, byId ? 404 : 401, { code: byId ? 404 : 401, error_code: 'bad_jwt', msg: 'invalid JWT' })  // tidak dikenal: 401 (atau 404 untuk admin)
        const full = { id: user.id, email: user.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' }  // data user lengkap
        return send(res, 200, byId ? { user: full, ...full } : full)  // kembalikan user
      }
      if (url.pathname.startsWith('/rest/v1/')) return await handleRest(req, res, url, log)  // jalur REST
      return send(res, 404, { message: `fake-supabase: ${url.pathname} is not emulated` })  // jalur lain tidak ditiru
    } catch (e: any) {  // error ditangani
      if (e instanceof PgError) return send(res, e.status, { code: e.code, details: e.details, hint: null, message: e.message })  // PgError menjadi balasan JSON gaya PostgREST
      return send(res, 500, { code: 'FAKE500', message: String(e?.message ?? e) })  // error tak terduga: 500 FAKE500
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))  // listen di port 0 (acak) pada alamat loopback
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`  // alamat dasar

  return {  // objek kendali untuk tes
    url,  // url
    rows: (table) => {  // rows: baris tabel yang diminta
      tableFor(table)  // validasi tabel
      return rowsOf(table.toLowerCase())  // kembalikan array hidup
    },
    seed(table, input) {  // seed: tanam baris dengan validasi seperti insert asli
      const t = tableFor(table)  // tabel
      const rows = rowsOf(t.name)  // baris tabel
      for (const r of Array.isArray(input) ? input : [input]) {  // tiap baris masukan
        const row = prepareRow(t, r, true)  // lengkapi dan validasi
        checkUnique(t, rows, row)  // cek unik
        rows.push(row)  // simpan
      }
    },
    addUser: (token, user) => void users.set(token, user),  // addUser: daftarkan token ke user
    rpc,  // rpc
    requests,  // requests
    reset() {  // reset: kosongkan data dan log
      data.clear()  // hapus semua data
      requests.length = 0  // kosongkan log
    },
    tableNames: () => [...schema.keys()],  // tableNames: semua nama tabel di skema
    close: async () => {  // close: matikan server
      server.closeAllConnections?.()  // putuskan koneksi yang masih terbuka
      await new Promise<void>((r) => server.close(() => r()))  // tutup server
    },
  }
}
