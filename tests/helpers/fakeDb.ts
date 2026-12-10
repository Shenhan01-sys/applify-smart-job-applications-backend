// Helper (bukan tes): FakeDb, database tiruan di memori yang meniru query builder Supabase (`db.from('tabel').select().eq()...`).
// Dipakai oleh banyak tes (approvals, rate limit, notifikasi, dll). Tidak ada jaringan dan tidak ada SQL sungguhan; filter dijalankan di array JavaScript.
// Analogi Laravel: seperti database SQLite `:memory:` atau repository palsu. Pertanyaan penguji: "apa bedanya dengan Supabase asli?" Jawab: tidak ada RLS, tidak ada join, dan constraint unik/foreign key tidak ditegakkan kecuali tes memaksanya lewat failOn.
/**
 * Tiny in-memory stand-in for the Supabase query builder, for unit tests only.
 * Supports the calls the worker and backend make: select/insert/update/delete, eq/neq/gt/gte/lt/lte/in/is/
 * contains filters, order/limit, single/maybeSingle, and head+count selects. No network is ever used.
 */
type Row = Record<string, any>;  // satu baris tabel: objek bebas
type Result = { data: any; error: { message: string; code?: string } | null; count?: number | null };  // hasil query: data, error, dan jumlah (count)

// isSubset: true bila semua pasangan kunci-nilai di `sub` ada di `sup` (dipakai filter `contains` untuk kolom jsonb).
function isSubset(sub: any, sup: any): boolean {
  if (sub === null || typeof sub !== "object") return sub === sup;  // bukan objek: bandingkan langsung
  if (sup === null || typeof sup !== "object") return false;  // sup bukan objek: tidak mungkin berisi sub
  return Object.entries(sub).every(([k, v]) => isSubset(v, sup[k]));  // periksa tiap kunci secara rekursif
}

/** Column value; `payload->>key` reads one jsonb key as text, like PostgREST. */
// colValue: baca nilai kolom; `kolom->>kunci` membaca satu kunci jsonb sebagai teks seperti PostgREST.
function colValue(r: Row, col: string): any {
  const i = col.indexOf("->>");  // cari operator ->>
  if (i < 0) return r[col];  // tanpa operator: ambil kolom biasa
  const v = r[col.slice(0, i)]?.[col.slice(i + 3)];  // ambil kunci di dalam objek jsonb
  return v == null ? v : String(v);  // null tetap null, lainnya jadi teks
}

/** SQL LIKE with % wildcards, case-insensitive (enough for ilike/or filters in tests). */
// likeMatch: LIKE SQL dengan wildcard %, tidak peduli huruf besar-kecil (untuk ilike dan or).
function likeMatch(value: any, pattern: string): boolean {
  if (value == null) return false;  // nilai kosong tidak cocok
  const re = pattern.split("%").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");  // escape karakter regex, ganti % dengan .*
  return new RegExp(`^${re}$`, "i").test(String(value));  // cocokkan seluruh teks, case-insensitive
}

// Kelas FakeDb: menyimpan tabel dan catatan semua penulisan; kelas Query di bawah yang meniru rantai query.
export class FakeDb {
  tables: Record<string, Row[]>;  // tabel: nama -> array baris
  /** Every write, in order: { table, op, payload } — for assertions. */
  writes: Array<{ table: string; op: "insert" | "update" | "delete"; payload?: any }> = [];  // catatan semua penulisan (insert/update/delete) berurutan, untuk assert
  private errors = new Map<string, { message: string; code?: string }>();  // error yang dipaksa per "tabel.operasi"
  private seq = 0;  // penghitung id otomatis

  constructor(seed: Record<string, Row[]> = {}) {  // constructor: salin baris awal agar tes tidak mengubah data seed asli
    this.tables = {};  // mulai dengan tabel kosong
    for (const [t, rows] of Object.entries(seed)) this.tables[t] = rows.map((r) => ({ ...r }));  // salin tiap baris seed
  }

  /** Make every `table.op` call fail with this message (op: select|insert|update|delete). */
  // failOn: paksa semua panggilan `tabel.operasi` mengembalikan error (untuk menguji jalur gagal dan kode Postgres seperti 23505).
  failOn(table: string, op: "select" | "insert" | "update" | "delete", message = "boom", code?: string) {
    this.errors.set(`${table}.${op}`, { message, code });  // simpan error
  }

  rows(table: string): Row[] {  // rows: ambil baris tabel (dibuat kosong bila belum ada)
    return (this.tables[table] ??= []);  // ??= membuat array bila tabel belum ada
  }

  nextId(): string {  // nextId: id berurutan 'id-1', 'id-2', ...
    return `id-${++this.seq}`;  // naikkan penghitung
  }

  errorFor(table: string, op: string) {  // errorFor: cari error paksa untuk tabel dan operasi
    return this.errors.get(`${table}.${op}`) ?? null;  // null bila tidak ada
  }

  from(table: string) {  // from: titik masuk seperti supabase.from('tabel')
    return new Query(this, table);  // kembalikan Query baru
  }
}

// Query: satu rantai query. Method select/insert/update/delete menentukan operasi, method filter menambah syarat, `then` menjalankan semuanya saat di-await.
class Query implements PromiseLike<Result> {
  private op: "select" | "insert" | "update" | "delete" = "select";  // operasi saat ini (default select)
  private payload: any = null;  // data untuk insert/update
  private filters: Array<(r: Row) => boolean> = [];  // daftar fungsi filter (semua harus lolos)
  private orderBy: { col: string; asc: boolean } | null = null;  // urutan hasil
  private max: number | null = null;  // batas jumlah baris
  private returning = false;  // true bila ada select() setelah insert/update/delete (minta baris dikembalikan)
  private head = false;  // mode head: hanya hitung, tanpa data
  private wantCount = false;  // true bila minta count
  private mode: "many" | "single" | "maybeSingle" = "many";  // mode hasil: banyak baris, satu baris wajib, atau satu baris boleh kosong

  constructor(private db: FakeDb, private table: string) {}  // constructor menyimpan db dan nama tabel

  // select: pada operasi select mengatur head/count; pada operasi lain berarti "kembalikan baris yang ditulis".
  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === "select") {  // operasi select
      this.head = Boolean(opts?.head);  // head: tanpa data
      this.wantCount = Boolean(opts?.count);  // count diminta
    } else {
      this.returning = true;  // insert/update/delete + select: minta baris dikembalikan
    }
    return this;  // kembalikan this agar bisa disambung
  }
  insert(payload: Row | Row[]) { this.op = "insert"; this.payload = payload; return this; }  // insert: simpan data
  update(payload: Row) { this.op = "update"; this.payload = payload; return this; }  // update: simpan data
  delete() { this.op = "delete"; return this; }  // delete

  eq(col: string, val: any) { this.filters.push((r) => colValue(r, col) === val); return this; }  // eq: kolom sama dengan nilai (WHERE col = val)
  neq(col: string, val: any) { this.filters.push((r) => r[col] !== val); return this; }  // neq: tidak sama (WHERE col <> val)
  gt(col: string, val: any) { this.filters.push((r) => r[col] != null && r[col] > val); return this; }  // gt: lebih besar
  gte(col: string, val: any) { this.filters.push((r) => r[col] != null && r[col] >= val); return this; }  // gte: lebih besar atau sama
  lt(col: string, val: any) { this.filters.push((r) => r[col] != null && r[col] < val); return this; }  // lt: lebih kecil
  lte(col: string, val: any) { this.filters.push((r) => r[col] != null && r[col] <= val); return this; }  // lte: lebih kecil atau sama
  in(col: string, vals: any[]) { this.filters.push((r) => vals.includes(colValue(r, col))); return this; }  // in: nilai termasuk daftar (WHERE col IN (...))
  is(col: string, val: any) { this.filters.push((r) => (val === null ? r[col] == null : r[col] === val)); return this; }  // is: IS NULL atau sama persis
  contains(col: string, obj: any) { this.filters.push((r) => isSubset(obj, r[col])); return this; }  // contains: kolom jsonb mengandung objek (operator @>)
  ilike(col: string, pattern: string) { this.filters.push((r) => likeMatch(r[col], pattern)); return this; }  // ilike: LIKE tanpa peduli huruf besar
  like(col: string, pattern: string) { this.filters.push((r) => likeMatch(r[col], pattern)); return this; }  // like: LIKE (di sini juga tidak peduli huruf besar-kecil)
  /** PostgREST `or`: "col.eq.v,col.is.null,col.ilike.%x%" — a row passes when any condition holds. */
  or(expr: string) {  // or: gabungan kondisi dengan OR, format "kolom.op.nilai,kolom.op.nilai"
    const conds = expr.split(",").map((c) => c.trim()).filter(Boolean).map((c) => {  // pecah ekspresi menjadi kondisi
      const [col, op, ...rest] = c.split(".");  // pisah kolom, operator, dan nilai
      const val = rest.join(".");  // nilai bisa mengandung titik
      return (r: Row) => {  // fungsi kondisi untuk satu baris
        if (op === "is") return val === "null" ? r[col] == null : String(r[col]) === val;  // operator is: null atau sama persis
        if (op === "eq") return r[col] != null && String(r[col]) === val;  // operator eq: cocok sebagai teks
        if (op === "ilike" || op === "like") return likeMatch(r[col], val);  // operator like/ilike
        return false;  // operator lain tidak dikenal: tidak cocok
      };
    });
    this.filters.push((r) => conds.some((f) => f(r)));  // baris lolos bila salah satu kondisi benar
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) { this.orderBy = { col, asc: opts?.ascending !== false }; return this; }  // order: urut kolom, ascending kecuali ascending:false
  limit(n: number) { this.max = n; return this; }  // limit: batasi jumlah baris
  single() { this.mode = "single"; return this; }  // single: wajib tepat satu baris
  maybeSingle() { this.mode = "maybeSingle"; return this; }  // maybeSingle: nol atau satu baris

  // run: menjalankan query pada array di memori (padanan eksekusi SQL).
  private run(): Result {
    const err = this.db.errorFor(this.table, this.op);  // cek error paksa (failOn)
    if (err) return { data: null, error: { message: err.message, ...(err.code ? { code: err.code } : {}) } };  // kembalikan error bila ada
    const all = this.db.rows(this.table);  // semua baris tabel

    if (this.op === "insert") {  // INSERT
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];  // payload satu baris atau banyak
      const made = list.map((r: Row) => ({ id: this.db.nextId(), created_at: new Date().toISOString(), ...r }));  // beri id otomatis dan created_at, lalu timpa dengan isi payload
      all.push(...made);  // tambahkan ke tabel
      this.db.writes.push({ table: this.table, op: "insert", payload: this.payload });  // catat penulisan
      return this.returning ? this.shape(made) : { data: null, error: null };  // kembalikan baris bila diminta, selain itu tanpa data
    }

    const hit = all.filter((r) => this.filters.every((f) => f(r)));  // baris yang lolos semua filter (WHERE)

    if (this.op === "update") {  // UPDATE
      for (const r of hit) Object.assign(r, this.payload);  // ubah semua baris yang lolos filter
      this.db.writes.push({ table: this.table, op: "update", payload: this.payload });  // catat penulisan
      return this.returning ? this.shape(hit) : { data: null, error: null };  // kembalikan baris bila diminta
    }
    if (this.op === "delete") {  // DELETE
      this.db.tables[this.table] = all.filter((r) => !hit.includes(r));  // buang baris yang lolos filter dari tabel
      this.db.writes.push({ table: this.table, op: "delete" });  // catat penulisan
      return this.returning ? this.shape(hit) : { data: null, error: null };  // kembalikan baris yang dihapus bila diminta
    }

    let out = [...hit];  // SELECT: mulai dari salinan hasil filter
    if (this.orderBy) {  // urutkan bila ada order
      const { col, asc } = this.orderBy;  // kolom dan arah
      out.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1));  // perbandingan generik, dibalik bila descending
    }
    if (this.max != null) out = out.slice(0, this.max);  // potong sesuai limit
    if (this.head) return { data: null, error: null, count: hit.length };  // mode head: hanya count
    const res = this.shape(out);  // bentuk hasil sesuai mode
    return this.wantCount ? { ...res, count: hit.length } : res;  // sertakan count bila diminta
  }

  // shape: sesuaikan hasil dengan mode (banyak, satu wajib, satu opsional) dan tiru kode error PostgREST (PGRST116).
  private shape(rows: Row[]): Result {
    if (this.mode === "many") return { data: rows.map((r) => ({ ...r })), error: null };  // banyak baris: salinan tiap baris
    if (rows.length > 1 && this.mode === "single") return { data: null, error: { message: "multiple rows", code: "PGRST116" } };  // lebih dari satu baris pada single: error
    if (rows.length === 0) {  // nol baris
      return this.mode === "single"  // single: error; maybeSingle: data null tanpa error
        ? { data: null, error: { message: "no rows", code: "PGRST116" } }
        : { data: null, error: null };
    }
    return { data: { ...rows[0] }, error: null };  // satu baris: salinan baris pertama
  }

  // then: membuat Query bisa di-await seperti Promise; query baru dijalankan saat itu.
  then<T1 = Result, T2 = never>(
    onfulfilled?: ((value: Result) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: any) => T2 | PromiseLike<T2>) | null
  ): PromiseLike<T1 | T2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);  // jalankan lalu teruskan hasil ke penerima
  }
}
