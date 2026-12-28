# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
param([Parameter(Mandatory)][ValidateSet("install","start","status","stop","uninstall")][string]$Action)
$ErrorActionPreference = "Stop"
$plan = $env:YZ_SERVICE_PLAN | ConvertFrom-Json
$name = "YuanZhouManagement"
$account = ".\" + $plan.account
$registered = Get-CimInstance -ClassName Win32_Service -Filter "Name='YuanZhouManagement'"
if ($Action -eq "install") {
    if ($registered) { throw "REGISTRATION_EXISTS" }
} elseif (!$registered -or $registered.PathName -cne $plan.registration -or $registered.StartName -ine $account -or $registered.StartMode -ne "Auto") {
    throw "REGISTRATION_MISMATCH"
}
if ($Action -eq "status") { $registered.State; return }
if ($Action -eq "stop") {
    Stop-Service -Name $name -ErrorAction Stop
    (Get-Service -Name $name).WaitForStatus("Stopped", [TimeSpan]::FromSeconds(100))
    return
}
if ($registered -and $registered.State -ne "Stopped") { throw "STOP_FIRST" }
if ($Action -eq "uninstall") {
    & "$env:SystemRoot\System32\sc.exe" delete $name
    if ($LASTEXITCODE -ne 0) { throw "UNREGISTER_FAILED" }
    return
}
# Reject unexpected writers on the service image or any containing directory.
$trusted = @("S-1-5-18","S-1-5-32-544","S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")
foreach ($path in @($plan.binary,$plan.resources)) {
    if (!$path.StartsWith("$env:ProgramFiles\",[StringComparison]::OrdinalIgnoreCase)) { throw "PROTECTED_PATH_REQUIRED" }
    while ($path -and $path.Length -gt 3) {
        $entry = Get-Item -LiteralPath $path -Force
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "LINK_DENIED" }
        $acl = Get-Acl -LiteralPath $path
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw "OWNER_DENIED" }
        foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
            if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
            if ($rule.AccessControlType -eq "Allow" -and $rule.IdentityReference.Value -notin $trusted -and
                ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]"Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership")) {
                throw "WRITABLE_INSTALL_DENIED"
            }
        }
        $path = Split-Path -Path $path -Parent
    }
}
$user = Get-LocalUser -Name $plan.account
if (!$user.Enabled -or $user.SID.Value.EndsWith("-500") -or ((Get-LocalGroupMember -SID "S-1-5-32-544").SID.Value -contains $user.SID.Value)) {
    throw "DEDICATED_USER_REQUIRED"
}
if ((Get-FileHash -LiteralPath $plan.binary -Algorithm SHA256).Hash -ine $plan.sha256 -or
    (Get-AuthenticodeSignature -LiteralPath $plan.binary).Status -ne "Valid") { throw "SIGNATURE_INVALID" }
if ($Action -eq "install") {
    $secret = Read-Host -Prompt "Service password for $account" -AsSecureString
    $credential = [PSCredential]::new($account,$secret)
    try {
        New-Service -Name $name -BinaryPathName $plan.registration -Credential $credential -StartupType Automatic -ErrorAction Stop | Out-Null
    } finally { $secret.Dispose() }
} else {
    Start-Service -Name $name
    (Get-Service -Name $name).WaitForStatus("Running",[TimeSpan]::FromSeconds(90))
}
