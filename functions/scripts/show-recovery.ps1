$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$id = Split-Path -Leaf $PSScriptRoot
if ($id -notmatch '^[0-9a-f-]{36}$') { throw 'Invalid recovery directory.' }
$protectedFile = Join-Path $env:LOCALAPPDATA "Household-account\private\$id.dpapi"
$wrapped = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'device.gk1'))
if ($wrapped -cnotmatch '^gk1\.[a-zA-Z0-9_-]{80}$') { throw 'Invalid key envelope.' }

$form = New-Object Windows.Forms.Form
$form.Text = '가계곰 • 이 PC에서만 복구 정보 확인'
$form.ClientSize = New-Object Drawing.Size(620,300)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Font = New-Object Drawing.Font('Malgun Gothic',10)
function Add-RecoveryControl($type, $top, $height, $caption) {
    $control = New-Object "Windows.Forms.$type"
    $control.SetBounds(20,$top,580,$height)
    $control.Text = $caption
    $form.Controls.Add($control)
    return $control
}
$null = Add-RecoveryControl 'Label' 18 28 '① 휴대폰 설정에서 device.gk1 파일을 선택하거나 아래 내용을 입력하세요.'
$envelope = Add-RecoveryControl 'TextBox' 50 60 $wrapped
$envelope.Multiline = $true
$envelope.Height = 60
$envelope.ReadOnly = $true
$null = Add-RecoveryControl 'Label' 124 24 '② 아래 복구 코드를 입력하세요. 코드와 백업은 따로 보관하세요.'
$field = Add-RecoveryControl 'TextBox' 152 32 ''
$field.ReadOnly = $true
$field.UseSystemPasswordChar = $true
$reveal = Add-RecoveryControl 'CheckBox' 188 32 '복구 코드 보기'
$null = Add-RecoveryControl 'Label' 235 55 '복구 코드는 비밀번호 관리자에 보관하세요. 이 PC의 Windows 계정을 잃으면 이 창에서 다시 볼 수 없습니다. 채팅 또는 화면 캡처로 공유하지 마세요.'
$reveal.Add_CheckedChanged({
    $field.Clear()
    $field.UseSystemPasswordChar = -not $reveal.Checked
    if ($reveal.Checked) {
        try {
            $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($protectedFile),$null,'CurrentUser')
            try {
                if ($bytes.Length -ne 32) { throw 'Invalid key.' }
                $field.Text = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
            } finally { [Array]::Clear($bytes,0,$bytes.Length) }
        } catch {
            $reveal.Checked = $false
            [void][Windows.Forms.MessageBox]::Show('백업을 만든 Windows 계정에서 열어 주세요.')
        }
    }
})
try { [void]$form.ShowDialog() }
finally { $field.Clear(); $form.Dispose() }
