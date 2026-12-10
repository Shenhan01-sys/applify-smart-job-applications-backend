# Skrip bantu UAT (bukan bagian aplikasi di production): mengisi pengguna dummy lewat seed_10_users.mjs.
# Parameter Count: jumlah pengguna yang diisi (bawaan 10).
param([int]$Count = 10)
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
# Teruskan jumlah ke skrip lewat variabel SEED_COUNT.
$env:SEED_COUNT = [string]$Count
# Path berkas log di folder skrip ini.
$log = Join-Path $PSScriptRoot "seed_${Count}_users.log"
# Beri tahu pengguna jumlah dan lokasi log.
Write-Host "Seeding $Count users... (log: $log)"
# Jalankan seed; semua keluaran ditulis ke layar dan ke berkas log lewat Tee-Object.
node seed_10_users.mjs *>&1 | Tee-Object -FilePath $log
