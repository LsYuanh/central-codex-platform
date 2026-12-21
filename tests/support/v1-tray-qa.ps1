# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
# This driver never uses global keyboard/mouse input. Only the isolated test PID is targeted.
param(
  [Parameter(Mandatory)][int]$OwnerPid,
  [Parameter(Mandatory)][ValidateSet('snapshot','hide','restore','exit')][string]$Action
)
$ErrorActionPreference = 'Stop'
$owned = Get-Process -Id $OwnerPid
if ($owned.Path -ne (Resolve-Path -LiteralPath $env:V1_NATIVE_EXE).Path -or
    $owned.ProcessName -ne 'v1-desktop-qa') { throw 'Expected the isolated QA process' }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class TrayQA {
  private delegate bool Callback(IntPtr window, IntPtr ignored);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Callback cb, IntPtr ignored);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window,StringBuilder buffer,int size);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window,uint msg,IntPtr wp,IntPtr lp);
  [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr window,uint msg,IntPtr wp,IntPtr lp,uint flags,uint timeout,out UIntPtr value);
  [DllImport("user32.dll")] private static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32.dll")] private static extern uint GetMenuItemID(IntPtr menu,int pos);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetMenuString(IntPtr menu,uint item,StringBuilder dst,int len,uint flags);
  private static bool Owns(IntPtr hwnd,uint pid) {
    uint actual;
    return hwnd != IntPtr.Zero && GetWindowThreadProcessId(hwnd,out actual) != 0 && actual==pid;
  }
  private static IntPtr Find(uint pid,string name) {
    IntPtr found=IntPtr.Zero;
    EnumWindows(delegate(IntPtr w,IntPtr arg){
      if(Owns(w,pid)) {
        var buf=new StringBuilder(256);
        GetClassName(w,buf,buf.Capacity);
        if(buf.ToString()==name){ found=w; return false; }
      }
      return true;
    },IntPtr.Zero);
    return found;
  }
  private static void Post(uint pid,IntPtr w,uint msg,int a,int b) {
    if(!Owns(w,pid) || !PostMessage(w,msg,(IntPtr)a,(IntPtr)b)) throw new InvalidOperationException("QA window unavailable");
  }
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  public static IntPtr AppWindow(uint pid){
    var own=Find(pid,"Window Class");
    if(own==IntPtr.Zero)own=Find(pid,"Tauri Window");
    if(own==IntPtr.Zero){
      var log=new StringBuilder();
      EnumWindows(delegate(IntPtr w,IntPtr arg){
        if(Owns(w,pid)){
          var buf=new StringBuilder(256);
          GetClassName(w,buf,buf.Capacity);
          log.Append(buf.ToString()).Append(" ");
        }
        return true;
      },IntPtr.Zero);
      throw new InvalidOperationException("Unknown main window class in QA process "+log.ToString());
    }
    return own;
  }
  public static void Act(uint pid,IntPtr main,string action){
    var tray=Find(pid,"tray_icon_app");
    if(!Owns(tray,pid)) throw new InvalidOperationException("No tray icon owned by QA");
    if(action=="snapshot")return;
    if(action=="hide"){Post(pid,main,0x0010,0,0);return;}
    // tray-icon 0.24.2 Win32 callback, dispatched only to the test process.
    if(action=="restore"){Post(pid,tray,6002,0,0x202);return;}
    if(action!="exit")throw new InvalidOperationException("Unexpected action");
    Post(pid,tray,6002,0,0x205);
    for(int i=0;i<100;i++){
      Thread.Sleep(50);
      var popup=Find(pid,"#32768");
      if(!Owns(popup,pid)) continue;
      UIntPtr raw;
      if(SendMessageTimeout(popup,0x01e1,IntPtr.Zero,IntPtr.Zero,2,500,out raw)==IntPtr.Zero)continue;
      var menu=new IntPtr((long)raw.ToUInt64());
      if(GetMenuItemCount(menu)!=2)continue;
      var label=new StringBuilder(128);
      GetMenuString(menu,1,label,label.Capacity,0x400);
      if(label.ToString().Replace("&","")!="Quit YuanZhou")throw new InvalidOperationException("Unexpected QA menu");
      // Dispatch the command that the native popup returns, never send global keystrokes.
      uint command=GetMenuItemID(menu,1);
      if(command==0 || command>65535)throw new InvalidOperationException("Invalid menu item id");
      Post(pid,tray,0x1f,0,0);
      for(int attempt=0;attempt<60 && Owns(popup,pid);attempt++)Thread.Sleep(25);
      if(Owns(popup,pid))throw new InvalidOperationException("QA menu could not close");
      Post(pid,tray,0x111,(int)command,0);
      return;
    }
    throw new InvalidOperationException("QA tray menu did not open");
  }
}
'@
$main = [TrayQA]::AppWindow($OwnerPid)
[TrayQA]::Act($OwnerPid,$main,$Action)
if ($Action -eq 'snapshot') {
  $agents = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$OwnerPid AND Name='local-agent.exe'" |
    Where-Object { $_.ExecutablePath -eq $env:AGENT_SMOKE_BINARY } | Select-Object -ExpandProperty ProcessId)
  [PSCustomObject]@{visible=[TrayQA]::IsWindowVisible($main); agents=$agents; hwnd=$main.ToInt64()} | ConvertTo-Json -Compress
}
