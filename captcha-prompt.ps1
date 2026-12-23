param(
    [Parameter(Mandatory = $true)][string]$ImagePath,
    [int]$TimeoutSec = 120
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = 'HFUT WebVPN - CAS 验证码'
$form.Size = New-Object System.Drawing.Size(470, 360)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false

$title = New-Object System.Windows.Forms.Label
$title.Text = 'WebVPN 会话已过期。请输入图片里的验证码：'
$title.AutoSize = $true
$title.Location = New-Object System.Drawing.Point(20, 20)
$form.Controls.Add($title)

$picture = New-Object System.Windows.Forms.PictureBox
$picture.Location = New-Object System.Drawing.Point(20, 50)
$picture.Size = New-Object System.Drawing.Size(410, 185)
$picture.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
try { $picture.Image = [System.Drawing.Image]::FromFile($ImagePath) } catch { }
$form.Controls.Add($picture)

$box = New-Object System.Windows.Forms.TextBox
$box.Location = New-Object System.Drawing.Point(20, 248)
$box.Size = New-Object System.Drawing.Size(410, 28)
$box.Font = New-Object System.Drawing.Font('Consolas', 14)
$box.MaxLength = 12
$form.Controls.Add($box)

$ok = New-Object System.Windows.Forms.Button
$ok.Text = '确定并登录'
$ok.Location = New-Object System.Drawing.Point(325, 285)
$ok.Size = New-Object System.Drawing.Size(105, 28)
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
$form.AcceptButton = $ok
$form.Controls.Add($ok)

$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = '取消'
$cancel.Location = New-Object System.Drawing.Point(240, 285)
$cancel.Size = New-Object System.Drawing.Size(75, 28)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$form.CancelButton = $cancel
$form.Controls.Add($cancel)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(10, $TimeoutSec) * 1000
$timer.Add_Tick({ $timer.Stop(); $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $form.Close() })
$timer.Start()

$shown = $form.ShowDialog()
$timer.Stop()
if ($shown -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($box.Text.Trim())
}
$form.Dispose()
