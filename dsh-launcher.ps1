Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$script:ProjectDir = $PSScriptRoot
$script:ControlScript = Join-Path $script:ProjectDir 'dsh-ctl.js'
$script:OpenWhenReady = $false
$node = Get-Command node.exe -ErrorAction Stop
$script:NodePath = $node.Source

function Invoke-DshControl([string[]]$Arguments, [switch]$AllowFailure) {
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $script:NodePath
    $startInfo.Arguments = '"' + $script:ControlScript + '" ' + ($Arguments -join ' ')
    $startInfo.WorkingDirectory = $script:ProjectDir
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true

    $process = [System.Diagnostics.Process]::Start($startInfo)
    $stdout = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()

    if ($process.ExitCode -ne 0 -and -not $AllowFailure) {
        $detail = if ($stderr.Trim()) { $stderr.Trim() } else { $stdout.Trim() }
        throw "dsh-ctl exited with code $($process.ExitCode). $detail"
    }

    [pscustomobject]@{
        ExitCode = $process.ExitCode
        Stdout = $stdout
        Stderr = $stderr
    }
}

function Show-LauncherError([string]$Message) {
    [System.Windows.Forms.MessageBox]::Show(
        $Message,
        'dsh Launcher',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
}

function Update-LauncherStatus {
    try {
        $result = Invoke-DshControl -Arguments @('status', '--json') -AllowFailure
        $state = $result.Stdout | ConvertFrom-Json
        $script:SupervisorValue.Text = if ($state.supervisor) { 'Running' } else { 'Stopped' }
        $script:DshValue.Text = if ($state.dsh.portOpen) { 'Running' } else { 'Stopped' }
        $script:ProxyValue.Text = if ($state.proxy.portOpen) { 'Running' } else { 'Stopped' }
        $script:TailscaleValue.Text = if ($state.tailscale) { $state.tailscale } else { 'Not connected' }
        $script:StatusToolTip.SetToolTip($script:StatusValue, '')
        $script:OpenButton.Enabled = [bool]$state.dsh.portOpen
        $script:QrButton.Enabled = [bool]$state.dsh.portOpen -and [bool]$state.tailscale
        $script:StopButton.Enabled = [bool]$state.supervisor
        $script:StatusValue.Text = if ($state.supervisor -and $state.dsh.portOpen -and $state.proxy.portOpen) {
            'Ready'
        } elseif ($state.supervisor) {
            'Starting or recovering...'
        } else {
            'Stopped'
        }

        if ($script:OpenWhenReady -and $state.dsh.portOpen) {
            try {
                Open-Dsh
                $script:OpenWhenReady = $false
            } catch {
                $script:StatusValue.Text = 'Waiting for the sign-in link...'
            }
        }
    } catch {
        $script:StatusValue.Text = 'Status unavailable'
        $script:StatusToolTip.SetToolTip($script:StatusValue, $_.Exception.Message)
        $script:OpenButton.Enabled = $false
        $script:QrButton.Enabled = $false
        $script:StopButton.Enabled = $false
        $script:SupervisorValue.Text = 'Unknown'
        $script:DshValue.Text = 'Unknown'
        $script:ProxyValue.Text = 'Unknown'
        $script:TailscaleValue.Text = 'Unknown'
    }
}

function Open-Dsh {
    $links = Get-DshLinks
    if (-not $links.Local) {
        throw 'No dsh sign-in link is available yet. Wait for dsh to finish starting, then try again.'
    }

    $script:LinkBox.Text = $links.Local
    Start-Process -FilePath $links.Local
    $script:StatusValue.Text = 'Opened sign-in link'
}

function Get-DshLinks {
    $result = Invoke-DshControl -Arguments @('link') -AllowFailure
    if ($result.ExitCode -ne 0) {
        throw 'No dsh sign-in link is available yet. Wait for dsh to finish starting, then try again.'
    }

    $phone = $null
    $local = $null
    foreach ($line in ($result.Stdout -split "`r?`n")) {
        if ($line -match '^\s*phone / other devices\s*:\s*(https?://\S+)\s*$') {
            $phone = $Matches[1]
        } elseif ($line -match '^\s*this PC\s*:\s*(https?://\S+)\s*$') {
            $local = $Matches[1]
        }
    }

    [pscustomobject]@{ Phone = $phone; Local = $local }
}

function Get-PhoneQrSvg([string]$PhoneLink) {
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $script:NodePath
    $startInfo.Arguments = '-e "const fs=require(''fs'');const qr=require(''./lib/signin'').qrSvg;process.stdout.write(qr(fs.readFileSync(0,''utf8'')))"'
    $startInfo.WorkingDirectory = $script:ProjectDir
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true

    $process = [System.Diagnostics.Process]::Start($startInfo)
    $process.StandardInput.Write($PhoneLink)
    $process.StandardInput.Close()
    $svg = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) {
        throw "Could not create the phone QR code. $($stderr.Trim())"
    }
    if ($svg -notmatch '<svg\b') {
        throw 'The QR generator returned invalid SVG.'
    }
    $svg
}

function Show-PhoneQr {
    $links = Get-DshLinks
    if (-not $links.Phone) {
        throw 'Tailscale is not connected, so a phone sign-in link is unavailable.'
    }

    $svg = Get-PhoneQrSvg -PhoneLink $links.Phone
    $svgBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($svg))
    $qrForm = New-Object System.Windows.Forms.Form
    $qrForm.Text = 'Connect a phone to dsh'
    $qrForm.StartPosition = 'CenterParent'
    $qrForm.Size = New-Object System.Drawing.Size(340, 390)
    $qrForm.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
    $qrForm.MaximizeBox = $false
    $qrForm.MinimizeBox = $false

    $instructions = New-Object System.Windows.Forms.Label
    $instructions.Text = 'Scan with your phone camera while it is connected to Tailscale.'
    $instructions.Location = New-Object System.Drawing.Point(12, 12)
    $instructions.Size = New-Object System.Drawing.Size(300, 38)
    $qrForm.Controls.Add($instructions)

    $browser = New-Object System.Windows.Forms.WebBrowser
    $browser.Location = New-Object System.Drawing.Point(20, 55)
    $browser.Size = New-Object System.Drawing.Size(280, 280)
    $browser.ScriptErrorsSuppressed = $true
    $browser.WebBrowserShortcutsEnabled = $false
    $browser.IsWebBrowserContextMenuEnabled = $false
    $browser.DocumentText = "<!doctype html><html><head><meta http-equiv='X-UA-Compatible' content='IE=edge'><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:white}svg{width:260px;height:260px}</style></head><body><img alt='dsh phone sign-in QR code' width='260' height='260' src='data:image/svg+xml;base64,$svgBase64'></body></html>"
    $qrForm.Controls.Add($browser)

    $warning = New-Object System.Windows.Forms.Label
    $warning.Text = 'The QR contains a sign-in token. Treat it like a password.'
    $warning.Location = New-Object System.Drawing.Point(12, 342)
    $warning.Size = New-Object System.Drawing.Size(310, 24)
    $warning.ForeColor = [System.Drawing.Color]::DarkRed
    $qrForm.Controls.Add($warning)

    [void]$qrForm.ShowDialog($form)
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'dsh Launcher'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(560, 390)
$form.MinimumSize = New-Object System.Drawing.Size(560, 390)
$form.MaximizeBox = $false
$form.Font = New-Object System.Drawing.Font('Segoe UI', 10)

$title = New-Object System.Windows.Forms.Label
$title.Text = 'DeepSeek Harness'
$title.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 16)
$title.Location = New-Object System.Drawing.Point(22, 18)
$title.Size = New-Object System.Drawing.Size(400, 32)
$form.Controls.Add($title)

$statusCaption = New-Object System.Windows.Forms.Label
$statusCaption.Text = 'Overall status'
$statusCaption.Location = New-Object System.Drawing.Point(24, 66)
$statusCaption.Size = New-Object System.Drawing.Size(115, 24)
$form.Controls.Add($statusCaption)

$script:StatusValue = New-Object System.Windows.Forms.Label
$script:StatusValue.Location = New-Object System.Drawing.Point(145, 66)
$script:StatusValue.Size = New-Object System.Drawing.Size(290, 24)
$script:StatusValue.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 10)
$script:StatusToolTip = New-Object System.Windows.Forms.ToolTip
$form.Controls.Add($script:StatusValue)

$rows = @(
    @{ Label = 'Supervisor'; Key = 'SupervisorValue' },
    @{ Label = 'dsh web'; Key = 'DshValue' },
    @{ Label = 'Proxy'; Key = 'ProxyValue' },
    @{ Label = 'Tailscale'; Key = 'TailscaleValue' }
)

$rowY = 100
foreach ($row in $rows) {
    $caption = New-Object System.Windows.Forms.Label
    $caption.Text = $row.Label
    $caption.Location = New-Object System.Drawing.Point(24, $rowY)
    $caption.Size = New-Object System.Drawing.Size(115, 23)
    $form.Controls.Add($caption)

    $value = New-Object System.Windows.Forms.Label
    $value.Location = New-Object System.Drawing.Point(145, $rowY)
    $value.Size = New-Object System.Drawing.Size(290, 23)
    $form.Controls.Add($value)
    Set-Variable -Name $row.Key -Value $value -Scope Script
    $rowY += 27
}

$script:StartButton = New-Object System.Windows.Forms.Button
$script:StartButton.Text = 'Start dsh'
$script:StartButton.Location = New-Object System.Drawing.Point(24, 290)
$script:StartButton.Size = New-Object System.Drawing.Size(95, 34)
$script:StartButton.Add_Click({
    try {
        $result = Invoke-DshControl -Arguments @('start') -AllowFailure
        if ($result.ExitCode -ne 0) {
            $detail = if ($result.Stderr.Trim()) { $result.Stderr.Trim() } else { $result.Stdout.Trim() }
            throw $detail
        }
        $script:OpenWhenReady = $true
        $script:StatusValue.Text = 'Starting...'
        Update-LauncherStatus
    } catch {
        Show-LauncherError $_.Exception.Message
    }
})
$form.Controls.Add($script:StartButton)

$script:OpenButton = New-Object System.Windows.Forms.Button
$script:OpenButton.Text = 'Sign in / Open'
$script:OpenButton.Location = New-Object System.Drawing.Point(128, 290)
$script:OpenButton.Size = New-Object System.Drawing.Size(115, 34)
$script:OpenButton.Add_Click({
    try {
        Open-Dsh
    } catch {
        Show-LauncherError $_.Exception.Message
    }
})
$form.Controls.Add($script:OpenButton)

$script:StopButton = New-Object System.Windows.Forms.Button
$script:StopButton.Text = 'Stop'
$script:StopButton.Location = New-Object System.Drawing.Point(252, 290)
$script:StopButton.Size = New-Object System.Drawing.Size(75, 34)
$script:StopButton.Add_Click({
    $answer = [System.Windows.Forms.MessageBox]::Show(
        'Stop dsh and its proxy?',
        'Stop DeepSeek Harness',
        [System.Windows.Forms.MessageBoxButtons]::YesNo,
        [System.Windows.Forms.MessageBoxIcon]::Question
    )
    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
    try {
        Invoke-DshControl -Arguments @('stop') | Out-Null
        $script:OpenWhenReady = $false
        $script:LinkBox.Clear()
        Update-LauncherStatus
    } catch {
        Show-LauncherError $_.Exception.Message
    }
})
$form.Controls.Add($script:StopButton)

$refreshButton = New-Object System.Windows.Forms.Button
$refreshButton.Text = 'Refresh'
$refreshButton.Location = New-Object System.Drawing.Point(336, 290)
$refreshButton.Size = New-Object System.Drawing.Size(85, 34)
$refreshButton.Add_Click({ Update-LauncherStatus })
$form.Controls.Add($refreshButton)

$script:QrButton = New-Object System.Windows.Forms.Button
$script:QrButton.Text = 'Phone QR'
$script:QrButton.Location = New-Object System.Drawing.Point(430, 290)
$script:QrButton.Size = New-Object System.Drawing.Size(85, 34)
$script:QrButton.Add_Click({
    try {
        Show-PhoneQr
    } catch {
        Show-LauncherError $_.Exception.Message
    }
})
$form.Controls.Add($script:QrButton)

$linkCaption = New-Object System.Windows.Forms.Label
$linkCaption.Text = 'Local sign-in link (private token)'
$linkCaption.Location = New-Object System.Drawing.Point(24, 217)
$linkCaption.Size = New-Object System.Drawing.Size(300, 22)
$form.Controls.Add($linkCaption)

$script:LinkBox = New-Object System.Windows.Forms.TextBox
$script:LinkBox.Location = New-Object System.Drawing.Point(24, 242)
$script:LinkBox.Size = New-Object System.Drawing.Size(380, 25)
$script:LinkBox.ReadOnly = $true
$script:LinkBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Horizontal
$script:LinkBox.TabStop = $true
$form.Controls.Add($script:LinkBox)

$copyButton = New-Object System.Windows.Forms.Button
$copyButton.Text = 'Copy'
$copyButton.Location = New-Object System.Drawing.Point(414, 240)
$copyButton.Size = New-Object System.Drawing.Size(72, 29)
$copyButton.Add_Click({
    if (-not $script:LinkBox.Text) {
        Show-LauncherError 'Click Sign in / Open to retrieve the current sign-in link first.'
        return
    }
    [System.Windows.Forms.Clipboard]::SetText($script:LinkBox.Text)
    $script:StatusValue.Text = 'Sign-in link copied; treat it like a password'
})
$form.Controls.Add($copyButton)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({ Update-LauncherStatus })
$timer.Start()
$form.Add_FormClosed({
    $timer.Stop()
    $script:LinkBox.Clear()
})

Update-LauncherStatus
[System.Windows.Forms.Application]::Run($form)
