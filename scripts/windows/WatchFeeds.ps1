#requires -Version 5.1
<#
.SYNOPSIS
  Fetch explicitly enabled public Zotero DeepSeek feed snapshots. No Zotero API or database access.
.EXAMPLE
  .\WatchFeeds.ps1 -Mode Run -DataDir "D:\Zotero"
.EXAMPLE
  .\WatchFeeds.ps1 -Mode Install
.EXAMPLE
  .\WatchFeeds.ps1 -Mode Uninstall
#>
[CmdletBinding(SupportsShouldProcess=$true)]
param(
    [ValidateSet('Run','Install','Uninstall')]
    [string] $Mode = 'Run',
    [string] $DataDir = (Join-Path $env:USERPROFILE 'Zotero')
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$Utf8 = [System.Text.UTF8Encoding]::new($false, $true)
$MaxBytes = 12 * 1024 * 1024

function Get-FeedDigest([string] $Text) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = $hash.ComputeHash($Utf8.GetBytes($Text))
        return [BitConverter]::ToString($digest).Replace('-','').ToLowerInvariant()
    } finally { $hash.Dispose() }
}

if ($DataDir -notmatch '^[a-zA-Z]:[\\/]' -or $DataDir -match '["\x00-\x1f%]') {
    throw 'DataDir must be an absolute local directory.'
}
$DataDir = [IO.Path]::GetFullPath($DataDir).TrimEnd('\')
$Root = Join-Path $DataDir 'zotero-deepseek'
if ($Mode -ne 'Run') {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $sid = $identity.User.Value
    $taskName = 'ZoteroDeepSeek-Feeds-' + (Get-FeedDigest "$sid|$($DataDir.ToUpperInvariant())").Substring(0,16)
    $description = 'Zotero DeepSeek public RSS snapshots. Current user, interactive only.'
    $existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existing -and $existing.Description -ne $description) { throw 'Unexpected existing task. No action taken.' }
    if ($Mode -eq 'Uninstall') {
        if ($existing -and $PSCmdlet.ShouldProcess($taskName, 'Remove hourly feed task')) {
            Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false
            Write-Output "Removed $taskName. No Zotero files were removed."
        } elseif (!$existing) { Write-Output 'This scheduled task is not installed.' }
        return
    }
    if ($existing) { throw 'Already installed. Uninstall the old task first to change the script location.' }
    if (!(Test-Path -LiteralPath $Root -PathType Container)) {
        throw 'Enable background feeds in a project and check DataDir before installation.'
    }
    if ($PSCommandPath -notmatch '^[A-Za-z]:\\' -or $PSCommandPath -match '%') {
        throw 'Keep this script in a permanent local directory.'
    }
    $exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $argsText = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Mode Run -DataDir "{1}"' -f $PSCommandPath, $DataDir
    $action = New-ScheduledTaskAction -Execute $exe -Argument $argsText
    $user = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 50) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Hours 1)
    if ($PSCmdlet.ShouldProcess($taskName, 'Register hourly feed task for the signed-in user')) {
        Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Description $description -Action $action -Trigger $trigger -Settings $settings -Principal $user | Out-Null
        Write-Output "Registered $taskName. Keep this script in its current location."
    }
    return
}

if (!(Test-Path -LiteralPath $Root -PathType Container)) { Write-Output 'No opted-in feeds.'; return }

function Test-PublicFeedIP([Net.IPAddress] $Address) {
    if ($Address.IsIPv4MappedToIPv6) { $Address = $Address.MapToIPv4() }
    if ([Net.IPAddress]::IsLoopback($Address)) { return $false }
    $octets = $Address.GetAddressBytes()
    $a, $b = $octets[0], $octets[1]
    if ($octets.Count -eq 16) {
        # Global unicast only, excluding test, Teredo and 6to4 ranges.
        return ($a -ge 32 -and $a -lt 64 -and !($a -eq 32 -and ($b -eq 2 -or
            ($b -eq 1 -and (($octets[2] -eq 13 -and $octets[3] -eq 184) -or $octets[2] -eq 0)))))
    }
    return !($a -in 0,10,127 -or $a -ge 224 -or
        ($a -eq 100 -and $b -ge 64 -and $b -le 127) -or
        ($a -eq 169 -and $b -eq 254) -or
        ($a -eq 172 -and $b -ge 16 -and $b -le 31) -or
        ($a -eq 192 -and $b -in 0,88,168) -or
        ($a -eq 198 -and $b -in 18,19,51) -or
        ($a -eq 203 -and $b -eq 0 -and $octets[2] -eq 113))
}

function Test-FeedAddress([Uri] $Uri) {
    if (!$Uri.IsAbsoluteUri -or $Uri.Scheme -ne 'https' -or $Uri.UserInfo -or $Uri.Fragment -or
        $Uri.HostNameType -ne [UriHostNameType]::Dns -or $Uri.DnsSafeHost -notmatch '\.[a-z]{2,}$' -or
        $Uri.DnsSafeHost -match '\.(local|localhost|internal|lan|home|test|arpa|invalid)$') { return $false }
    $query = [Uri]::UnescapeDataString($Uri.Query)
    return ($query -notmatch '[?&;](?:[^=&;]*(?:token|secret|password|signature|credential)|pass|pwd|auth|key|api[-_]?key|sig)=')
}

function Get-PublicFeedXml([Uri] $Uri) {
    for ($hop = 0; $hop -le 4; $hop++) {
        if (!(Test-FeedAddress $Uri)) { throw 'Redirect rejected.' }
        $addresses = [Net.Dns]::GetHostAddresses($Uri.DnsSafeHost)
        if (!$addresses.Count) { throw 'DNS unavailable.' }
        foreach ($address in $addresses) {
            if (!(Test-PublicFeedIP $address)) { throw 'Non-public host.' }
        }
        if ($Uri.DnsSafeHost -match '(^|\.)arxiv\.org$') {
            $wait = 3200 - ([DateTime]::UtcNow - $script:LastArxiv).TotalMilliseconds
            if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
            $script:LastArxiv = [DateTime]::UtcNow
        }
        $request = [Net.HttpWebRequest]::CreateHttp($Uri)
        $request.AllowAutoRedirect = $false
        $request.UseDefaultCredentials = $false
        $request.UserAgent = 'ZoteroDeepSeek-Feeds/1.0 (public RSS reader)'
        $request.Accept = 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.1'
        $request.Timeout = 30000
        $request.ReadWriteTimeout = 30000
        $request.AutomaticDecompression = [Net.DecompressionMethods]'GZip,Deflate'
        $response = $request.GetResponse()
        try {
            $status = [int]$response.StatusCode
            if ($status -in 301,302,303,307,308) {
                $location = $response.Headers['Location']
                if (!$location) { throw 'Missing Location.' }
                $Uri = [Uri]::new($Uri, $location)
                continue
            }
            if ($status -ne 200 -or $response.ContentLength -gt $MaxBytes) { throw 'Unexpected response.' }
            $stream = $response.GetResponseStream()
            $bytes = [IO.MemoryStream]::new()
            try {
                $buffer = [byte[]]::new(32768)
                while (($n = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($bytes.Length + $n -gt $MaxBytes) { throw 'Oversized feed.' }
                    $bytes.Write($buffer, 0, $n)
                }
                $xml = $Utf8.GetString($bytes.ToArray()).TrimStart([char]0xfeff)
            } finally { $bytes.Dispose(); $stream.Dispose() }
        } finally { $response.Dispose() }

        $settings = [Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
        $settings.XmlResolver = $null
        $settings.MaxCharactersInDocument = $MaxBytes
        $reader = [Xml.XmlReader]::Create([IO.StringReader]::new($xml), $settings)
        try {
            [void]$reader.MoveToContent()
            if ($reader.LocalName -notin 'rss','RDF','feed') { throw 'Not a feed.' }
            while ($reader.Read()) {}
        } finally { $reader.Dispose() }
        return $xml
    }
    throw 'Redirect limit.'
}

function Save-FeedSnapshot([string] $Directory, [hashtable] $Record) {
    $body = if ($Record.ContainsKey('xml')) { $Record.xml } else { $Record.error }
    $name = (Get-FeedDigest ($Record.url + [char]0 + $body)) + '.json'
    $path = Join-Path $Directory $name
    if ([IO.File]::Exists($path)) { return $false }
    $temp = Join-Path $Directory ([Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, (ConvertTo-Json -InputObject $Record -Compress -Depth 3), $Utf8)
        try { [IO.File]::Move($temp, $path) }
        catch [IO.IOException] { if ([IO.File]::Exists($path)) { return $false }; throw }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
    return $true
}

# A library can have many projects and a feed may be shared among libraries.
# Keep one result in memory per exact URL. Never read Zotero's main database.
$LastArxiv = [DateTime]::MinValue
$results = [Collections.Generic.Dictionary[string,hashtable]]::new([StringComparer]::Ordinal)
$writes = 0
$errors = 0
$oldProtocol = [Net.ServicePointManager]::SecurityProtocol
try {
    if ($PSVersionTable.PSVersion.Major -lt 6) { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }
    foreach ($manifest in (Get-ChildItem -LiteralPath $Root -File -Filter 'feeds-*.json')) {
        if ($manifest.Name -notmatch '^feeds-([0-9]+)\.json$') { continue }
        $inbox = Join-Path $Root ('inbox-' + $Matches[1])
        try {
            if (($manifest.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $manifest.Length -gt 512000) { throw 'Invalid manifest.' }
            $config = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($manifest.FullName, $Utf8))
            if ($config.urls -isnot [array]) { throw 'Invalid list.' }
            if (!$config.urls.Count) { continue }
            if (!$PSCmdlet.ShouldProcess($manifest.Name, 'Collect public feed snapshots')) { continue }
            $dirInfo = [IO.Directory]::CreateDirectory($inbox)
            if ($dirInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid inbox.' }
        } catch { $errors++; Write-Warning 'Could not open a feed list or its inbox.'; continue }

        foreach ($url in $config.urls) {
            try {
                if ($url -isnot [string] -or !(Test-FeedAddress ([Uri]$url))) { throw 'Blocked.' }
            } catch { $errors++; Write-Warning 'A non-public or invalid subscription was skipped.'; continue }
            if (!$results.ContainsKey($url)) {
                $record = @{ url = $url }
                try { $record.xml = Get-PublicFeedXml ([Uri]$url) }
                catch {
                    $ex = $_.Exception.GetBaseException()
                    if ($ex -is [Net.WebException] -and $ex.Response -is [Net.HttpWebResponse]) {
                        $record.error = 'HTTP ' + [int]$ex.Response.StatusCode
                        $ex.Response.Dispose()
                    } elseif ($ex -is [Net.WebException]) { $record.error = 'Network: ' + $ex.Status }
                    elseif ($ex -is [Xml.XmlException]) { $record.error = 'Invalid RSS/Atom XML' }
                    else { $record.error = 'Feed unavailable, oversized or blocked' }
                    $errors++
                }
                $record.stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                $results.Add($url, $record)
            }
            try { if (Save-FeedSnapshot $inbox $results[$url]) { $writes++ } }
            catch { $errors++; Write-Warning 'Could not save a feed snapshot.' }
        }
    }
} finally { [Net.ServicePointManager]::SecurityProtocol = $oldProtocol }
Write-Output ("Checked {0} public feeds. New snapshots: {1}. Failures: {2}." -f $results.Count, $writes, $errors)
if ($errors) { exit 1 }
