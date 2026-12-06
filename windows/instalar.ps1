# Instala Céfiro como aplicación de la bandeja del sistema de Windows.
# Uso (desde la carpeta de Céfiro):  powershell -ExecutionPolicy Bypass -File windows\instalar.ps1
# Crea el icono junto al reloj, accesos en el Escritorio y en el menú Inicio, y lo arranca con Windows.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:LOCALAPPDATA 'Cefiro'
New-Item -ItemType Directory -Force $dest | Out-Null

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Falta Node.js 22.5 o superior: instálalo desde https://nodejs.org' }

# 1. Script de la bandeja, apuntando a esta carpeta de Céfiro (UTF-8 con BOM para PowerShell 5.1)
$tray = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'cefiro-bandeja.ps1'), [Text.Encoding]::UTF8).Replace('__CEFIRO_DIR__', $repo)
[IO.File]::WriteAllText((Join-Path $dest 'cefiro-bandeja.ps1'), $tray, (New-Object Text.UTF8Encoding $true))

# 2. Icono .ico con varias medidas a partir del logo
$src = [Drawing.Image]::FromFile((Join-Path $repo 'public\icon-512.png'))
$sizes = 16, 24, 32, 48, 64, 256; $pngs = @()
foreach ($s in $sizes) {
    $b = New-Object Drawing.Bitmap $s, $s; $g = [Drawing.Graphics]::FromImage($b)
    $g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($src, 0, 0, $s, $s); $g.Dispose()
    $ms = New-Object IO.MemoryStream; $b.Save($ms, [Drawing.Imaging.ImageFormat]::Png); $pngs += , $ms.ToArray(); $b.Dispose()
}
$src.Dispose()
$out = New-Object IO.MemoryStream; $w = New-Object IO.BinaryWriter $out
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]$sizes.Count); $off = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $v = if ($sizes[$i] -ge 256) { 0 } else { $sizes[$i] }
    $w.Write([byte]$v); $w.Write([byte]$v); $w.Write([byte]0); $w.Write([byte]0); $w.Write([UInt16]1); $w.Write([UInt16]32)
    $w.Write([UInt32]$pngs[$i].Length); $w.Write([UInt32]$off); $off += $pngs[$i].Length
}
foreach ($p in $pngs) { $w.Write($p) }
[IO.File]::WriteAllBytes((Join-Path $dest 'cefiro.ico'), $out.ToArray())

# 3. Lanzador sin ventana
$ps1 = Join-Path $dest 'cefiro-bandeja.ps1'
"CreateObject(""WScript.Shell"").Run ""powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File """"$ps1"""""", 0, False" |
    Set-Content (Join-Path $dest 'Cefiro.vbs') -Encoding ASCII

# 4. Accesos: Escritorio, menú Inicio e inicio con Windows
$sh = New-Object -ComObject WScript.Shell
foreach ($folder in 'Desktop', 'Programs', 'Startup') {
    $lnk = $sh.CreateShortcut((Join-Path ([Environment]::GetFolderPath($folder)) 'Céfiro.lnk'))
    $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
    $lnk.Arguments = "`"$(Join-Path $dest 'Cefiro.vbs')`""
    $lnk.IconLocation = Join-Path $dest 'cefiro.ico'
    $lnk.WorkingDirectory = $dest
    $lnk.Description = 'Céfiro - climatización'
    $lnk.Save()
}

# 5. Reiniciar Céfiro con la versión nueva
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'cefiro-bandeja|server[\\/]index\.mjs' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep 2
Start-Process wscript.exe "`"$(Join-Path $dest 'Cefiro.vbs')`""
Write-Host "Céfiro instalado. Busca su icono junto al reloj (si no se ve, en la flecha ^)."
