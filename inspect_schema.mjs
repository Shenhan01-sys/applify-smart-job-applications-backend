#!/usr/bin/env node
// Applify - inspect live DB schema for key tables (read-only).
// Skrip bantu UAT, bukan bagian aplikasi di production. Hanya membaca.
import { createClient } from "@supabase/supabase-js";

// Klien admin Supabase (kunci service role dari env).
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});

// Tabel yang diperiksa.
const tables = ["profiles", "work_experiences", "education", "user_skills", "user_automation_settings", "subscriptions"];
// Untuk tiap tabel:
for (const t of tables) {
  // Padanan SQL: SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = :t.
  const { data, error } = await admin
    .from("information_schema.columns")  // Katalog Postgres berisi daftar kolom (dugaan: biasanya tidak terbuka lewat API, sehingga cabang galat di bawah sering terjadi)
    .select("table_name,column_name,data_type,is_nullable,column_default")  // Kolom yang diambil
    .eq("table_name", t);  // Filter nama tabel
  // Galat: cetak pesan dan lanjut ke tabel berikutnya.
  if (error) { console.log(`\n[${t}] info_schema error:`, error.message); continue; }
  // Cetak nama tabel.
  console.log(`\n[${t}]`);
  // Cetak tiap kolom beserta tipe, boleh null atau tidak, dan nilai bawaannya.
  for (const c of data) {
    console.log(`  ${c.column_name}  ${c.data_type}  null=${c.is_nullable}  default=${c.column_default ?? "-"}`);  // Satu baris keterangan kolom
  }
}
