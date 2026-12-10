# Skrip bantu UAT (bukan bagian aplikasi di production): memuat .env di folder ini lalu menjalankan verify_10_users.mjs.
# Path berkas .env di folder skrip ini.
$envPath = Join-Path $PSScriptRoot '.env'
# Bila berkasnya ada:
if (Test-Path $envPath) {
  # Baca tiap baris.
  Get-Content $envPath | ForEach-Object {
    # Cocokkan baris NAMA=NILAI.
    if ($_ -match '^(\w+)=(.*)$') {
      # Pasang sebagai variabel lingkungan proses.
      [System.Environment]::SetEnvironmentVariable($Matches[1], $Matches[2])
    }
  }
}
# Beri tahu pengguna apa yang akan dijalankan.
Write-Host "Verifying 10 users..."
# Jalankan verifikasi 10 pengguna.
node verify_10_users.mjs