# Applify - launch worker in BACKGROUND (tsx, from worker/.env).
# Hentikan skrip pada galat pertama.
$ErrorActionPreference = "Stop"
# Folder proyek di mesin pengembang (path ditulis tetap di kode).
$root = "C:\Users\hansg\HansProject\SolveItAnd0GAndBinanceProject\project"
# Baca worker/.env baris demi baris.
Get-Content "$root\worker\.env" | ForEach-Object {
  # Cocokkan baris NAMA=NILAI.
  if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    # Pasang sebagai variabel lingkungan proses.
    [System.Environment]::SetEnvironmentVariable($matches[1], $matches[2].Trim(), 'Process')
  }
}
# Berkas log keluaran worker.
$log  = "$root\worker\worker.log"
# Berkas log galat worker.
$errf = "$root\worker\worker.log.err"
# Hapus log lama (abaikan bila tidak ada).
Remove-Item $log, $errf -ErrorAction SilentlyContinue
# Jalankan worker lewat npx tsx di latar belakang. Tanda backtick di ujung baris menyambung perintah ke baris berikutnya: folder kerja = folder worker, stdout dan stderr diarahkan ke berkas log, jendela disembunyikan, dan objek proses dikembalikan.
$proc = Start-Process -FilePath "npx" -ArgumentList "tsx","src/worker.ts" `
  -WorkingDirectory "$root\worker" `
  -RedirectStandardOutput $log -RedirectStandardError $errf `
  -PassThru -WindowStyle Hidden
# Cetak PID worker dan lokasi log.
Write-Output "Started worker PID=$($proc.Id) -> out=$log err=$errf"
