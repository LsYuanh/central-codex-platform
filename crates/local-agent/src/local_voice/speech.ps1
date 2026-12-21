# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$locale = $env:YUANZHOU_SPEECH_LOCALE
$installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
if (-not $locale) {
    foreach ($entry in $installed) { [Console]::WriteLine($entry.Culture.Name) }
    exit 0
}
$selected = $installed | Where-Object { $_.Culture.Name -eq $locale } | Select-Object -First 1
if (-not $selected) { exit 1 }
$memory = [System.IO.MemoryStream]::new()
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($selected)
try {
    # Only the supplied, memory-backed wave is a valid input source.
    [Console]::OpenStandardInput().CopyTo($memory)
    $memory.Position = 0
    $engine.SetInputToWaveStream($memory)
    $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    $received = $false
    while ($true) {
        try {
            $utterance = $engine.Recognize([TimeSpan]::FromSeconds(20))
        } catch [System.InvalidOperationException] {
            # SAPI may detach the input immediately after decoding the last
            # word. An additional Recognize then reports "no input" instead
            # of returning null. Treat only this completed file as EOF.
            if ($received -and $memory.Position -eq $memory.Length) { break }
            throw
        }
        if ($null -eq $utterance) { break }
        $received = $true
        [Console]::WriteLine($utterance.Text)
    }
} finally {
    $engine.Dispose()
    $memory.Dispose()
}
