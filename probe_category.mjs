#!/usr/bin/env node
// Applify - probe allowed values for user_skills.category by trial insert+delete.
// Skrip bantu UAT, bukan bagian aplikasi di production. MENULIS lalu MENGHAPUS baris uji di tabel user_skills untuk mengetahui nilai kategori yang diizinkan.
import { createClient } from "@supabase/supabase-js";

// Klien admin Supabase (kunci service role dari env).
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});

// use an existing demo user if any, otherwise create temp
const { data: lu } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
// Cari pengguna dummy pertama (email @example.com).
const demo = (lu.users || []).find((u) => u.email && u.email.endsWith("@example.com"));
// Id pengguna dummy bila ada.
const uid = demo ? demo.id : undefined;

// Tidak ada pengguna dummy:
if (!uid) {
  // Cetak pesan.
  console.log("no demo user found, skip probe (seed 1 user first)");
  // Keluar tanpa galat.
  process.exit(0);
}

// Nilai kategori yang akan dicoba.
const candidates = ["professional", "technical", "soft", "language", "tool", "framework", "other", "general"];
// Untuk tiap kandidat:
for (const c of candidates) {
  // Padanan SQL: INSERT INTO user_skills (user_id, name, category, proficiency_level, is_verified) VALUES (...) lalu ambil id-nya.
  const { data, error } = await admin.from("user_skills").insert({
    user_id: uid, name: "probe-" + c, category: c, proficiency_level: 1, is_verified: false,  // Satu baris uji
  }).select("id").maybeSingle();  // Ambil id baris hasil (maybeSingle)
  // Ditolak (misalnya melanggar CHECK constraint): cetak REJECT dan lanjut.
  if (error) { console.log("REJECT", c, "->", error.message); continue; }
  // Diterima: cetak ALLOW lalu hapus baris uji (DELETE FROM user_skills WHERE id = ...).
  if (data?.id) { console.log("ALLOW", c, "id", data.id); await admin.from("user_skills").delete().eq("id", data.id); }
}
