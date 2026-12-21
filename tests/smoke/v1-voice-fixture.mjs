// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Synthesize into a memory stream. No microphone, speaker or network access.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

export function syntheticSpeech(){
  const script=[
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Speech",
    "$s=[System.Speech.Synthesis.SpeechSynthesizer]::new()",
    "$m=[System.IO.MemoryStream]::new()",
    "$voice=$s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'zh-CN' } | Select-Object -First 1",
    "if (-not $voice) { exit 1 }",
    "$format=[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)",
    "$s.SetOutputToAudioStream($m,$format)",
    "$s.SelectVoice($voice.VoiceInfo.Name)",
    "$s.Speak('你好，今天天气很好。')",
    "[Console]::Write([Convert]::ToBase64String($m.ToArray()))",
    "$s.Dispose()",
    "$m.Dispose()",
  ].join(';');
  const encoded=execFileSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:20000});
  const pcm=Buffer.from(encoded,'base64');
  assert(pcm.length>16000&&pcm.length<640000,'synthetic speech is a short 16 kHz fixture');
  const wav=Buffer.alloc(44+pcm.length);
  wav.write('RIFF');wav.writeUInt32LE(36+pcm.length,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
  wav.write('data',36);wav.writeUInt32LE(pcm.length,40);pcm.copy(wav,44);
  return {pcm,wav};
}
