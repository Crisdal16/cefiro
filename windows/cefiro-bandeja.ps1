# Céfiro en la bandeja del sistema de Windows.
# Arranca el servidor de Céfiro oculto y deja un icono junto al reloj.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$AppDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$CefiroDir = '__CEFIRO_DIR__'   # lo rellena instalar.ps1
$Puerto   = 8787
$Url      = "http://localhost:$Puerto"
$Log      = Join-Path $AppDir 'cefiro.log'
$Lanzador = Join-Path $AppDir 'Cefiro.vbs'
$Icono    = Join-Path $AppDir 'cefiro.ico'
$Inicio   = Join-Path ([Environment]::GetFolderPath('Startup')) 'Céfiro.lnk'

# Una sola copia a la vez
$creado = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\CefiroBandeja', [ref]$creado)
if (-not $creado) { exit }

$script:servidor = $null

function Test-Servidor {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $r = $c.BeginConnect('127.0.0.1', $Puerto, $null, $null)
        $ok = $r.AsyncWaitHandle.WaitOne(500) -and $c.Connected
        $c.Close(); return $ok
    } catch { return $false }
}

function Start-Servidor {
    if (Test-Servidor) { return }
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) {
        [System.Windows.Forms.MessageBox]::Show('No encuentro Node.js en este equipo.', 'Céfiro') | Out-Null
        return
    }
    # El registro no crece sin fin: pasado 1 MB se guarda como .old (solo la copia anterior).
    if ((Test-Path $Log) -and (Get-Item $Log).Length -gt 1MB) {
        try { Move-Item $Log "$Log.old" -Force } catch { }
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $env:ComSpec
    $psi.Arguments = "/c `"`"$node`" --disable-warning=ExperimentalWarning server/index.mjs >> `"$Log`" 2>&1`""
    $psi.WorkingDirectory = $CefiroDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $script:servidor = [System.Diagnostics.Process]::Start($psi)
}

function Stop-Servidor {
    if ($script:servidor -and -not $script:servidor.HasExited) {
        & taskkill.exe /PID $script:servidor.Id /T /F | Out-Null
    }
    $script:servidor = $null
}

function Open-Cefiro {
    for ($i = 0; $i -lt 20 -and -not (Test-Servidor); $i++) { Start-Sleep -Milliseconds 250 }
    $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
              "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") |
            Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($edge) { Start-Process $edge "--app=$Url --window-size=480,860" }
    else { Start-Process $Url }
}

function Get-IpLocal {
    (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -match '^(192\.168|10\.|172\.(1[6-9]|2\d|3[01])\.)' -and $_.PrefixOrigin -ne 'WellKnown' } |
        Select-Object -First 1).IPAddress
}

function Set-InicioWindows([bool]$activar) {
    if ($activar) {
        $sh = New-Object -ComObject WScript.Shell
        $lnk = $sh.CreateShortcut($Inicio)
        $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
        $lnk.Arguments = "`"$Lanzador`""
        $lnk.IconLocation = $Icono
        $lnk.Description = 'Céfiro - climatización'
        $lnk.Save()
    } elseif (Test-Path $Inicio) { Remove-Item $Inicio }
}

# --- Icono y menú ---
$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = New-Object System.Drawing.Icon($Icono, 32, 32)
$notify.Text = 'Céfiro'

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$mAbrir = $menu.Items.Add('Abrir Céfiro')
$mAbrir.Font = New-Object System.Drawing.Font($mAbrir.Font, [System.Drawing.FontStyle]::Bold)
$mAbrir.add_Click({ Open-Cefiro })

$mNav = $menu.Items.Add('Abrir en el navegador')
$mNav.add_Click({ Start-Process $Url })

$mMovil = $menu.Items.Add('Dirección para el móvil')
$mMovil.add_Click({
    $ip = Get-IpLocal
    if ($ip) {
        $dir = "http://${ip}:$Puerto"
        [System.Windows.Forms.Clipboard]::SetText($dir)
        $notify.ShowBalloonTip(5000, 'Céfiro', "Desde el móvil (misma WiFi): $dir`nCopiada al portapapeles.", 'Info')
    }
})

$menu.Items.Add('-') | Out-Null

$mReiniciar = $menu.Items.Add('Reiniciar Céfiro')
$mReiniciar.add_Click({
    Stop-Servidor; Start-Sleep -Milliseconds 800; Start-Servidor
    $notify.ShowBalloonTip(3000, 'Céfiro', 'Céfiro se ha reiniciado.', 'Info')
})

$mInicio = New-Object System.Windows.Forms.ToolStripMenuItem('Iniciar con Windows')
$mInicio.CheckOnClick = $true
$mInicio.Checked = Test-Path $Inicio
$mInicio.add_Click({ Set-InicioWindows $mInicio.Checked })
$menu.Items.Add($mInicio) | Out-Null

$mSalud = $menu.Items.Add('Estado de la conexión')
$mSalud.add_Click({
    try {
        $s = Invoke-RestMethod "$Url/api/salud" -TimeoutSec 5
        $m = $s.memoria
        $txt = "Máquina: $($s.host)`n" +
               "Ahora: $(if ($s.conectada) { 'conectada' } else { 'SIN CONEXIÓN' })`n" +
               "Cortes: $($m.cortes)   ·   Cambios de IP: $($m.cambiosDeIp)   ·   Fallos tapados: $($m.tropiezos)`n`n" +
               (($s.diagnostico | ForEach-Object { "• $_" }) -join "`n")
    } catch { $txt = 'Céfiro no responde. Prueba «Reiniciar Céfiro».' }
    [System.Windows.Forms.MessageBox]::Show($txt, 'Céfiro · estado') | Out-Null
})

$mLog = $menu.Items.Add('Ver registro')
$mLog.add_Click({ if (Test-Path $Log) { Start-Process notepad.exe $Log } })

$menu.Items.Add('-') | Out-Null

$mSalir = $menu.Items.Add('Salir')
$mSalir.add_Click({
    $notify.Visible = $false
    Stop-Servidor
    [System.Windows.Forms.Application]::Exit()
})

$notify.ContextMenuStrip = $menu
$notify.add_MouseClick({ param($s, $e) if ($e.Button -eq 'Left') { Open-Cefiro } })
$notify.Visible = $true

# Vigilante: cada 20 s comprueba Céfiro y la máquina, y avisa de los cambios.
$script:estado = 'arrancando'
$script:sinRespuesta = 0
function Update-Estado {
    $nuevo = 'sin-cefiro'
    try {
        $s = Invoke-RestMethod "$Url/api/salud" -TimeoutSec 4
        $script:sinRespuesta = 0
        $nuevo = if ($s.conectada) { 'ok' } else { 'sin-maquina' }
    } catch {
        # Si Céfiro contesta (aunque sea con un error), está vivo: solo cuenta no poder conectar.
        if ($_.Exception.Response) { return }
        $script:sinRespuesta++
        # Céfiro colgado o caído: se relanza solo tras un minuto sin responder.
        if ($script:sinRespuesta -ge 3) {
            $script:sinRespuesta = 0
            Stop-Servidor; Start-Sleep -Milliseconds 800; Start-Servidor
            Add-Content $Log "$(Get-Date -Format s) [bandeja] Céfiro no respondía: reiniciado"
        }
    }
    if ($nuevo -ne $script:estado) {
        $previo = $script:estado
        $script:estado = $nuevo
        switch ($nuevo) {
            'ok'          { $notify.Text = 'Céfiro · conectado'
                            if ($previo -in 'sin-maquina','sin-cefiro') { $notify.ShowBalloonTip(4000, 'Céfiro', 'Conexión con la máquina recuperada.', 'Info') } }
            'sin-maquina' { $notify.Text = 'Céfiro · sin conexión con la máquina'
                            $notify.ShowBalloonTip(6000, 'Céfiro', 'La máquina Airzone no responde. Céfiro sigue intentándolo y la buscará en la red si ha cambiado de IP.', 'Warning') }
            'sin-cefiro'  { $notify.Text = 'Céfiro · reiniciando' }
        }
    }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 20000
$timer.add_Tick({
    if ($script:servidor -and $script:servidor.HasExited) { Start-Servidor }
    Update-Estado
})
$timer.Start()

Start-Servidor
[System.Windows.Forms.Application]::Run()

$timer.Stop(); $notify.Dispose(); $mutex.ReleaseMutex()
