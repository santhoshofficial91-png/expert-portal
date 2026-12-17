<#
  ExpertOne Tally auto sync  (runs every 30 minutes on the Tally cloud PC, Windows PowerShell 5.1)

  For every company open in TallyPrime it asks Tally (http://localhost:9000) for the company's last alter ids:
    - vouchers changed since the last run  -> the Day Book (XML Data Interchange, the same file as Day Book -> Alt+E)
                                              of only the days that changed, within the last 365 days
    - a ledger / group changed             -> the List of Accounts (same file as List of Accounts -> Alt+E)
  and sends each file to ExpertOne (tally-drop). ExpertOne imports it with the same code as the manual
  "Import Tally XML" buttons. Nothing is sent when nothing changed; a small "alive" signal is sent every run.

  Settings: sync-config.json next to this file (made by Install-ExpertOneSync.ps1).
  Log: sync.log next to this file.
#>
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Agent = 'eo-tallysync/1.0'
$ConfigFile = Join-Path $Here 'sync-config.json'
$StateFile = Join-Path $Here 'sync-state.json'
$LogFile = Join-Path $Here 'sync.log'

function Log($msg) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $msg
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
  Write-Host $line
}
# keep the log small (last ~2000 lines)
if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 512KB) {
  $keep = Get-Content $LogFile -Tail 2000; Set-Content -Path $LogFile -Value $keep -Encoding UTF8
}

if (-not (Test-Path $ConfigFile)) { Log 'ERROR sync-config.json not found. Run Install-ExpertOneSync.ps1 first.'; exit 1 }
$Cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
$TallyUrl = if ($Cfg.tallyUrl) { $Cfg.tallyUrl } else { 'http://localhost:9000' }
$DropUrl = $Cfg.dropUrl
$DropKey = $Cfg.dropKey
$OnlyCompanies = @($Cfg.companies | Where-Object { $_ })
$FirstRunDays = if ($Cfg.firstRunDays -ne $null) { [int]$Cfg.firstRunDays } else { 2 }
$AccountType = if ($Cfg.accountType) { $Cfg.accountType } else { 'All Accounts' }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# text of an XML child (an element with attributes, e.g. <DATE TYPE="Date">, or a plain value)
function NodeText($n) { if ($n -eq $null) { return '' }; if ($n -is [System.Xml.XmlNode]) { return $n.InnerText.Trim() }; return "$n".Trim() }
function XmlEsc([string]$s) { [System.Security.SecurityElement]::Escape($s) }

# Tally answers in UTF-8 or UTF-16; keep the raw bytes for upload, decode only to read
function Decode([byte[]]$b) {
  if ($b.Length -ge 2 -and $b[0] -eq 0xFF -and $b[1] -eq 0xFE) { return [Text.Encoding]::Unicode.GetString($b, 2, $b.Length - 2) }
  if ($b.Length -ge 2 -and $b[1] -eq 0) { return [Text.Encoding]::Unicode.GetString($b) }
  return [Text.Encoding]::UTF8.GetString($b)
}

function Tally([string]$xml) {
  $wc = New-Object System.Net.WebClient
  $wc.Headers.Add('Content-Type', 'text/xml; charset=utf-8')
  try { return ,($wc.UploadData($TallyUrl, 'POST', [Text.Encoding]::UTF8.GetBytes($xml))) }
  finally { $wc.Dispose() }
}

function Collection([string]$company, [string]$tdl, [string]$id, [string]$from = '', [string]$to = '') {
  $sv = '<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>'
  if ($company) { $sv += '<SVCURRENTCOMPANY>' + (XmlEsc $company) + '</SVCURRENTCOMPANY>' }
  if ($from) { $sv += "<SVFROMDATE>$from</SVFROMDATE><SVTODATE>$to</SVTODATE>" }
  $req = "<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>$id</ID></HEADER><BODY><DESC><STATICVARIABLES>$sv</STATICVARIABLES><TDL><TDLMESSAGE>$tdl</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>"
  return ,([xml](Decode (Tally $req)))
}

function ExportReport([string]$company, [string]$report, [string]$extra) {
  $sv = '<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>' + (XmlEsc $company) + '</SVCURRENTCOMPANY>' + $extra
  $req = "<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>$report</ID></HEADER><BODY><DESC><STATICVARIABLES>$sv</STATICVARIABLES></DESC></BODY></ENVELOPE>"
  return ,(Tally $req)
}

# ExpertOne reads the company from <SVCURRENTCOMPANY>; add it when Tally's answer has none
function WithCompany([byte[]]$bytes, [string]$company) {
  $t = Decode $bytes
  if ($t -match '<SVCURRENTCOMPANY>') { return ,$bytes }
  $sv = '<SVCURRENTCOMPANY>' + (XmlEsc $company) + '</SVCURRENTCOMPANY>'
  if ($t -match '<STATICVARIABLES>') { $t = ([regex]'<STATICVARIABLES>').Replace($t, '<STATICVARIABLES>' + $sv, 1) }
  elseif ($t -match '<REQUESTDESC>') { $t = ([regex]'<REQUESTDESC>').Replace($t, '<REQUESTDESC><STATICVARIABLES>' + $sv + '</STATICVARIABLES>', 1) }
  else { $t = ([regex]'<ENVELOPE>').Replace($t, '<ENVELOPE><EXPERTONE><STATICVARIABLES>' + $sv + '</STATICVARIABLES></EXPERTONE>', 1) }
  return ,([Text.Encoding]::UTF8.GetBytes(($t -replace '^\uFEFF', '' -replace '^<\?xml[^>]*\?>', '')))
}

function Gzip([byte[]]$b) {
  $ms = New-Object IO.MemoryStream
  $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress)
  $gz.Write($b, 0, $b.Length); $gz.Close()
  return ,$ms.ToArray()
}

function Drop([string]$company, [string]$kind, [hashtable]$q, [byte[]]$body) {
  $qs = 'company=' + [Uri]::EscapeDataString($company) + '&kind=' + $kind
  foreach ($k in $q.Keys) { if ($q[$k] -ne $null -and "$($q[$k])" -ne '') { $qs += '&' + $k + '=' + [Uri]::EscapeDataString("$($q[$k])") } }
  $h = @{ 'x-drop-key' = $DropKey; 'x-agent' = $Agent }
  if ($body) {
    $h['Content-Encoding'] = 'gzip'
    $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$DropUrl`?$qs" -Headers $h -ContentType 'text/xml' -Body (Gzip $body) -TimeoutSec 300
  } else {
    $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$DropUrl`?$qs" -Headers $h -Body '' -TimeoutSec 60
  }
  return ($r.Content | ConvertFrom-Json)
}

function TDate([string]$s) {
  $s = $s.Trim()
  if ($s -match '^\d{8}$') { return [datetime]::ParseExact($s, 'yyyyMMdd', $null) }
  return [datetime]::Parse($s, [Globalization.CultureInfo]::InvariantCulture)
}
function Ymd([datetime]$d) { $d.ToString('yyyyMMdd') }

# dates -> few ranges (days at most 2 apart join one range, so a busy day sends one file)
function Ranges([datetime[]]$dates) {
  $out = @(); $s = $null; $e = $null
  foreach ($d in ($dates | Sort-Object -Unique)) {
    if ($s -eq $null) { $s = $d; $e = $d; continue }
    if (($d - $e).TotalDays -le 2 -and ($d - $s).TotalDays -le 31) { $e = $d } else { $out += , @($s, $e); $s = $d; $e = $d }
  }
  if ($s -ne $null) { $out += , @($s, $e) }
  return ,$out
}

# ---------------------------------------------------------------- run
$state = @{}
if (Test-Path $StateFile) { (Get-Content $StateFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $state[$_.Name] = @{ vch = [long]$_.Value.vch; mst = [long]$_.Value.mst } } }
function SaveState { $state | ConvertTo-Json -Depth 4 | Set-Content -Path $StateFile -Encoding UTF8 }

try {
  $cx = Collection '' '<COLLECTION NAME="EOCos" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME, ALTVCHID, ALTMSTID</FETCH></COLLECTION>' 'EOCos'
} catch { Log "ERROR Tally does not answer at $TallyUrl. Is TallyPrime open with the company loaded, and F1 > Settings > Connectivity set to Server / Both on port 9000? ($($_.Exception.Message))"; exit 2 }

$cos = @($cx.SelectNodes('//COMPANY'))
if (-not $cos.Count) { Log 'No company is open in Tally. Open the company and it syncs on the next run.'; exit 0 }

$today = (Get-Date).Date
$yearAgo = $today.AddDays(-365)
foreach ($c in $cos) {
  $name = ($c.GetAttribute('NAME')); if (-not $name) { $name = NodeText $c.SelectSingleNode('NAME') }
  $name = $name.Trim()
  if ($OnlyCompanies.Count -and ($OnlyCompanies -notcontains $name)) { continue }
  try {
    $vch = [long]((NodeText $c.SelectSingleNode('ALTVCHID')) -replace '[^\d]', '')
    $mst = [long]((NodeText $c.SelectSingleNode('ALTMSTID')) -replace '[^\d]', '')
    $first = -not $state.ContainsKey($name)
    $last = if ($first) { @{ vch = $vch; mst = $mst } } else { $state[$name] }
    $sent = @()

    # ---- vouchers
    $ranges = @()
    if ($first -and $FirstRunDays -gt 0) {
      $ranges = , @($today.AddDays(1 - $FirstRunDays), $today)
    } elseif (-not $first -and $vch -gt $last.vch) {
      $tdl = '<COLLECTION NAME="EOChanged" ISMODIFY="No"><TYPE>Voucher</TYPE><FETCH>DATE, ALTERID</FETCH><FILTER>EOAfter</FILTER></COLLECTION>' +
             '<SYSTEM TYPE="Formulae" NAME="EOAfter">$AlterID &gt; ' + $last.vch + '</SYSTEM>'
      $vx = Collection $name $tdl 'EOChanged' (Ymd $yearAgo) (Ymd $today)
      $dates = @()
      foreach ($v in $vx.SelectNodes('//VOUCHER')) {
        $ds = NodeText $v.SelectSingleNode('DATE')
        if ($ds) { try { $d = TDate $ds; if ($d -ge $yearAgo) { $dates += $d } } catch {} }
      }
      $ranges = Ranges $dates
      if (-not $ranges.Count) { Log "$name : vouchers changed (alter id $($last.vch) -> $vch) but none in the last 365 days (or deleted); nothing to send." }
    }
    foreach ($r in $ranges) {
      $f = Ymd $r[0]; $t = Ymd $r[1]
      $bytes = ExportReport $name 'Day Book' "<SVFROMDATE>$f</SVFROMDATE><SVTODATE>$t</SVTODATE><EXPLODEFLAG>Yes</EXPLODEFLAG>"
      $txt = Decode $bytes
      if ($txt -match '<LINEERROR>') { throw "Tally refused the Day Book export: $([regex]::Match($txt, '<LINEERROR>(.*?)</LINEERROR>').Groups[1].Value)" }
      if ($txt -notmatch '<VOUCHER') { Log "$name : Day Book $f-$t has no voucher (deleted?); skipped."; continue }
      $res = Drop $name 'vouchers' @{ from = $f; to = $t; alter = $vch } (WithCompany $bytes $name)
      $sent += "Day Book $f-$t ($([math]::Round($bytes.Length / 1KB)) KB, inbox $($res.id))"
    }

    # ---- masters (ledgers and groups)
    if (($first -and $FirstRunDays -gt 0) -or (-not $first -and $mst -gt $last.mst)) {
      $bytes = ExportReport $name 'List of Accounts' "<ACCOUNTTYPE>$(XmlEsc $AccountType)</ACCOUNTTYPE>"
      $txt = Decode $bytes
      if ($txt -notmatch '<LEDGER') { $bytes = ExportReport $name 'List of Accounts' ''; $txt = Decode $bytes }
      if ($txt -notmatch '<LEDGER') { throw 'List of Accounts export has no ledger. Set "accountType" in sync-config.json.' }
      $res = Drop $name 'masters' @{ alter = $mst } (WithCompany $bytes $name)
      $sent += "List of Accounts ($([math]::Round($bytes.Length / 1KB)) KB, inbox $($res.id))"
    }

    # everything for this company went through: remember where we are
    $state[$name] = @{ vch = $vch; mst = $mst }; SaveState
    $note = if ($sent.Count) { 'Sent: ' + ($sent -join '; ') } elseif ($first) { 'First run: starting point saved' } else { 'No change' }
    [void](Drop $name 'ping' @{ alt_vch = $vch; alt_mst = $mst; note = $note } $null)
    Log "$name : $note"
  } catch {
    Log "ERROR $name : $($_.Exception.Message)  (nothing is lost: the same changes are sent on the next run)"
    try { [void](Drop $name 'ping' @{ note = ('ERROR: ' + $_.Exception.Message) } $null) } catch {}
  }
}
