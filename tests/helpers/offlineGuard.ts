// Berkas bantu tes (bukan tes): penjaga offline. Cukup di-import; efeknya langsung berlaku untuk seluruh proses uji.
// Kenapa penting: tanpa ini, tes yang lupa memalsukan sesuatu bisa memanggil layanan asli (biaya kuota AI, data terkirim keluar) dan hasilnya bergantung pada internet.
// Perbandingan Laravel (Applify tidak memakai PHP): tujuannya mirip Http::preventStrayRequests(), tetapi di sini dipotong pada tingkat soket.
import net from 'node:net'  // modul jaringan bawaan Node; Socket adalah dasar semua sambungan TCP

/**
 * Menutup jaringan keluar di proses uji ini pada tingkat soket: tiap sambungan TCP ke selain loopback gagal.
 * Ini menangkap fetch, axios, supabase-js, dan pustaka lain sekaligus (axios tidak memakai fetch, jadi
 * penjaga di globalThis.fetch saja tidak cukup; ditemukan di uji pertama: AI pipeline memanggil openrouter.ai lewat axios).
 * Lapisan kedua, di luar proses, adalah `sandbox-exec` di `npm run verify`.
 */
// Daftar alamat yang berarti komputer ini sendiri. Server tiruan di tes tetap boleh dihubungi.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1', '[::1]'])

// Simpan fungsi sambung yang asli supaya sambungan lokal bisa diteruskan.
const original = net.Socket.prototype.connect
// Timpa connect milik semua soket (teknik monkey patch). Selama proses uji hidup, penimpaan ini tidak dikembalikan.
;(net.Socket.prototype as any).connect = function patched(this: net.Socket, ...args: any[]) {
  const first = args[0]  // connect punya beberapa bentuk panggilan, argumen pertama menentukan bentuknya
  let host: string | undefined  // nama tujuan, hanya diisi untuk sambungan TCP
  let isPath = false  // benar untuk soket berkas lokal, yang tidak keluar jaringan
  // Bentuk 1: objek pilihan, misalnya { host, port } atau { path }.
  if (typeof first === 'object' && first !== null) {
    if ('path' in first && first.path) isPath = true  // soket berkas
    else host = first.host ?? 'localhost'  // tanpa host berarti komputer sendiri
  } else if (typeof first === 'string') {  // Bentuk 2: connect(path) ke soket berkas, dibiarkan lewat
    isPath = true // connect(path)
  } else if (typeof first === 'number') {  // Bentuk 3: connect(port, host)
    host = typeof args[1] === 'string' ? args[1] : 'localhost'  // argumen kedua adalah host bila berupa teks
  }
  // Hanya sambungan TCP ke luar komputer ini yang digagalkan.
  if (!isPath && host !== undefined && !LOOPBACK.has(host)) {
    const err: NodeJS.ErrnoException = new Error(`offline guard: outbound connection to ${host} blocked in integration tests`)  // galat dengan nama tujuan, supaya pelaku sambungan liar gampang ditemukan
    err.code = 'ECONNREFUSED'  // kode yang sama dengan sambungan ditolak biasa, jadi kode aplikasi menanganinya seperti gangguan nyata
    // Selesai secara asinkron, seperti kegagalan sambungan sungguhan, supaya penanganan galat pustaka berjalan normal.
    process.nextTick(() => this.destroy(err))  // matikan soket pada giliran berikutnya
    return this  // kembalikan soketnya sendiri, sesuai bentuk connect yang asli
  }
  return original.apply(this, args as any)  // tujuan lokal: jalankan connect asli dengan argumen apa adanya
}
