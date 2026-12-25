#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcDir = Join-Path $Root "src"
$BinDir = Join-Path $Root "bin"
$CsFile = Join-Path $SrcDir "win_uia_helper.cs"
$InteropDll = Join-Path $BinDir "Interop.UIAutomationClient.dll"
$OutExe = Join-Path $BinDir "gemini-uia-helper.exe"
$CscExe = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$UiaCore = Join-Path $env:WINDIR "System32\UIAutomationCore.dll"

if (-not (Test-Path -LiteralPath $CsFile)) {
    throw "Missing C# source file: $CsFile"
}
if (-not (Test-Path -LiteralPath $CscExe)) {
    throw "Missing .NET Framework C# compiler: $CscExe"
}
if (-not (Test-Path -LiteralPath $UiaCore)) {
    throw "Missing system UIAutomationCore.dll: $UiaCore"
}
if (-not (Test-Path -LiteralPath $BinDir)) {
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
}

Write-Host "[1/2] Generating Interop.UIAutomationClient.dll from system UIAutomationCore.dll..."
if (-not ("GeminiDockTlbGen" -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public class GeminiDockTlbGen : ITypeLibImporterNotifySink {
  [DllImport("oleaut32.dll", CharSet = CharSet.Unicode)]
  static extern int LoadTypeLib(string szFile, out ITypeLib pptlib);

  public static void Generate(string tlbPath, string outDll) {
    ITypeLib tlib;
    int hr = LoadTypeLib(tlbPath, out tlib);
    if (hr != 0) throw new COMException("LoadTypeLib failed", hr);
    var conv = new TypeLibConverter();
    var asm = conv.ConvertTypeLibToAssembly(tlib, outDll, TypeLibImporterFlags.None, new GeminiDockTlbGen(), null, null, "UIAutomationClient", null);
    asm.Save(Path.GetFileName(outDll));
  }
  public void ReportEvent(ImporterEventKind eventKind, int eventCode, string eventMsg) {}
  public Assembly ResolveRef(object typeLib) { return null; }
}
"@
}

Push-Location $BinDir
try {
    if (Test-Path -LiteralPath $InteropDll) {
        Remove-Item -LiteralPath $InteropDll -Force
    }
    [GeminiDockTlbGen]::Generate($UiaCore, $InteropDll)
} finally {
    Pop-Location
}

Write-Host "[2/2] Compiling native gemini-uia-helper.exe (CUIAutomation8 / AutoSetFocus=0)..."
& $CscExe /nologo /optimize+ /target:exe /codepage:65001 /utf8output ("/out:" + $OutExe) ("/r:" + $InteropDll) $CsFile
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

Write-Host "Build succeeded: $OutExe"
