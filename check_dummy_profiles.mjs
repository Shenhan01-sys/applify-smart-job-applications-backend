// Skrip bantu UAT, bukan bagian aplikasi yang berjalan di production. Memeriksa apakah pengguna dummy (email @example.com) punya baris di tabel profiles. Hanya membaca data; dijalankan lewat run_check.ps1.
// Impor pembuat klien Supabase.
import { createClient } from "@supabase/supabase-js";
// Alamat proyek Supabase dari variabel lingkungan.
const SUPABASE_URL = process.env.SUPABASE_URL;
// Kunci service role (akses penuh melewati RLS) dari variabel lingkungan; tidak ditulis di kode.
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Klien admin tanpa menyimpan sesi dan tanpa menyegarkan token (skrip sekali jalan).
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

// Fungsi utama pemeriksaan.
async function check() {
  // Ambil sampai 1000 pengguna Auth lewat admin API listUsers.
  const { data: authUsers } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  // Daftar pengguna; kosong bila hasil tidak ada.
  const users = authUsers?.users || [];
  // Pengguna dummy = email berakhiran @example.com.
  const dummyUsers = users.filter(u => u.email && u.email.endsWith("@example.com"));
  // Cetak jumlah pengguna dummy.
  console.log("Dummy auth users:", dummyUsers.length);
  
  // Padanan SQL: SELECT id, full_name, current_title, skills FROM profiles.
  const { data: profiles } = await admin.from("profiles").select("id, full_name, current_title, skills");
  // Saring profil yang id-nya milik pengguna dummy.
  const dummyProfiles = (profiles || []).filter(p => dummyUsers.some(u => u.id === p.id));
  // Cetak jumlah profil dummy.
  console.log("Dummy profiles found:", dummyProfiles.length);
  
  // Check specific dummy users
  // Id lima pengguna dummy pertama.
  const uids = dummyUsers.slice(0, 5).map(u => u.id);
  // Padanan SQL: SELECT id, full_name FROM profiles WHERE id IN (...id lima pengguna...).
  const { data: existingProfiles } = await admin.from("profiles").select("id, full_name").in("id", uids);
  // Cetak hasilnya sebagai JSON rapi.
  console.log("Existing profiles for first 5 dummy users:", JSON.stringify(existingProfiles, null, 2));
  
  // Also check total profiles count
  // Padanan SQL: SELECT COUNT(*) FROM profiles (head: true = hanya hitung, tanpa mengambil baris).
  const { count: totalProfiles } = await admin.from("profiles").select("*", { count: "exact", head: true });
  // Cetak total profil.
  console.log("Total profiles in DB:", totalProfiles);
  
  // Ada profil dummy:
  if (dummyProfiles.length > 0) {
    // Cetak tiga contoh.
    console.log("Sample dummy profiles:", JSON.stringify(dummyProfiles.slice(0, 3), null, 2));
  // Tidak ada profil dummy:
  } else {
    // Cetak peringatan.
    console.log("NO dummy profiles found in profiles table!");
    
    // Check if they exist in other tables
    // Id lima pengguna dummy pertama (nama uids di blok ini menutupi uids di luar blok).
    const uids = dummyUsers.slice(0, 5).map(u => u.id);
    // Padanan SQL: SELECT user_id, name FROM user_skills WHERE user_id IN (...).
    const { data: skills } = await admin.from("user_skills").select("user_id, name").in("user_id", uids);
    // Cetak jumlah skill yang ditemukan.
    console.log("Dummy users with skills:", skills?.length || 0);
    
    // Padanan SQL: SELECT user_id, role_title FROM work_experiences WHERE user_id IN (...).
    const { data: work } = await admin.from("work_experiences").select("user_id, role_title").in("user_id", uids);
    // Cetak jumlah pengalaman kerja yang ditemukan.
    console.log("Dummy users with work exp:", work?.length || 0);
  }
}
// Jalankan check(); galat apa pun dicetak ke console.
check().catch(e => console.error(e));