// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Disposable controls and an optional dedicated Edge child. No enumeration
// of user applications or selection of arbitrary window identities.
using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Drawing;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Security.Principal;

class SyntheticFixture : Form {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string name, string caption);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr parent, int id);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)]
    struct LastInput { public uint size, time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hwnd,System.Text.StringBuilder title,int length);
    [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
    [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid, [MarshalAs(UnmanagedType.Interface)]out object result);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    uint agent;
    Process edge;
    string pageTitle;
    string profile;
    int verifiedPid;
    readonly Button action;
    readonly CheckBox toggle;
    readonly TextBox field;
    readonly RadioButton choice;
    readonly Form other;
    readonly Label counter;
    int count;
    int wheel;
    int dragged;
    int doubles;
    int rightClicks;
    int submissions;

    SyntheticFixture(uint agentPid) {
        agent = agentPid;
        Text = "YuanZhou QA synthetic window";
        StartPosition = FormStartPosition.Manual;
        Location = new Point(42,300);
        ClientSize = new Size(510,265);
        Font = new Font("Segoe UI", 11);
        BackColor = Color.White;
        counter = new Label { Left=20, Top=22, AutoSize=true, Text="Synthetic counter 0" };
        action = new Button { Left=20, Top=65, Width=215, Height=38, Text="Advance counter", AccessibleName="Advance counter" };
        action.Click += (s,e) => counter.Text = "Synthetic counter " + ++count;
        toggle = new CheckBox { Left=20, Top=115, Width=250, Text="Toggle fixture", AccessibleName="Toggle fixture" };
        field = new TextBox { Left=20, Top=168, Width=330, AccessibleName="Example text", Text="sample" };
        choice = new RadioButton { Left=300, Top=68, Width=210, Text="Second choice", AccessibleName="Second choice" };
        var surface = new Panel {Left=345,Top=113,Width=120,Height=40,BackColor=Color.AliceBlue};
        surface.MouseDoubleClick += (s,e) => ++doubles;
        surface.MouseUp += (s,e) => { if(e.Button==MouseButtons.Right) ++rightClicks; };
        surface.MouseMove += (s,e) => { if(e.Button==MouseButtons.Left) ++dragged; };
        surface.MouseWheel += (s,e) => wheel+=e.Delta;
        MouseWheel += (s,e) => wheel+=e.Delta;
        var submit=new Button {Left=20,Top=211,Width=215,Height=36,Text="Send fixture",AccessibleName="Send fixture"};
        submit.Click+=(s,e)=>++submissions;
        Controls.AddRange(new Control[] {counter,action,toggle,field,choice,surface,submit});
        other = new Form { Text="YuanZhou QA alternate", ClientSize=new Size(360,165), StartPosition=FormStartPosition.Manual, Location=new Point(70,330) };
        FormClosed += (s,e) => StopEdge();
        Shown += (s,e) => {
            Activate();
            action.Focus();
            Write("ready");
            var input = new Thread(Loop);
            input.IsBackground=true;
            input.Start();
        };
    }
    void Write(string result) { Console.WriteLine(result); Console.Out.Flush(); }
    IntPtr Strip() {
        IntPtr bar=FindWindow("YuanZhouComputerConsentV1", null);
        if (bar!=IntPtr.Zero) {
            uint pid;
            GetWindowThreadProcessId(bar, out pid);
            if(pid!=agent)throw new Exception("Different agent owns the consent strip");
        }
        return bar;
    }
    // Only a freshly launched browser inside the disposable profile can be
    // approved. The title must contain this run's random loopback page ID.
    string StartEdge(string line) {
        if(edge!=null || agent!=0)throw new Exception("Browser already initialized");
        var args=line.Split(':');
        var port=UInt16.Parse(args[1]);
        var nonce=Guid.Parse(args[2]).ToString();
        if(port<1024 || port==4510)throw new Exception("Not a disposable port");
        pageTitle="YuanZhou QA web "+nonce;
        var program=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            @"Microsoft\Edge\Application\msedge.exe");
        profile=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"qa-edge-"+nonce);
        if(Directory.Exists(profile))throw new Exception("Expected a fresh profile");
        var flags="--user-data-dir=\""+profile+"\" --no-first-run --no-default-browser-check "+
            "--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2 --disable-extensions "+
            "--disable-sync --disable-background-networking --disable-component-update "+
            "--host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE 127.0.0.1\" "+
            "--force-renderer-accessibility --window-size=680,460 --window-position=50,270 "+
            "--app=http://127.0.0.1:"+port+"/"+nonce;
        edge=Process.Start(new ProcessStartInfo(program,flags){UseShellExecute=false});
        return edge.Id.ToString();
    }
    string EdgeState() {
        if(edge==null)return "closed";
        var top=GetForegroundWindow();
        uint pid;
        GetWindowThreadProcessId(top,out pid);
        var text=new System.Text.StringBuilder(256);
        GetWindowText(top,text,text.Capacity);
        if(!text.ToString().Contains(pageTitle))return "background";
        if(pid==verifiedPid&&!edge.HasExited)return "ready";
        // Edge can relaunch itself. Check only the process showing this
        // run's nonce, and require the fresh profile before binding it.
        using(var query=new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE Name='msedge.exe' AND ProcessId="+pid)) {
            foreach(ManagementObject child in query.Get()){
                if(((string)child["CommandLine"]??"").IndexOf(profile,StringComparison.OrdinalIgnoreCase)<0)continue;
                edge=Process.GetProcessById((int)pid);
                verifiedPid=edge.Id;
                return "ready";
            }
        }
        return "unverified";
    }
    void StopEdge() {
        if(edge==null||edge.HasExited)return;
        edge.CloseMainWindow();
        if(!edge.WaitForExit(3000))edge.Kill();
    }
    string Command(string line) {
        if (agent == 0 && line.StartsWith("bind:")) { agent = UInt32.Parse(line.Substring(5)); return "ok"; }
        if (agent == 0 && line.StartsWith("desktop:")) {
            var parent=UInt32.Parse(line.Substring(8));
            using(var query=new ManagementObjectSearcher("SELECT ProcessId FROM Win32_Process WHERE Name='local-agent.exe' AND ParentProcessId="+parent)){
                using(var children=query.Get()){
                    if(children.Count!=1)throw new Exception("Expected one QA Agent child");
                    foreach(ManagementObject child in children)agent=(uint)child["ProcessId"];
                }
            }
            return "ok";
        }
        if (line.StartsWith("edge:")) return StartEdge(line);
        if (line=="edge-focused") return EdgeState();
        if (line=="edge-pid" && EdgeState()=="ready") return verifiedPid.ToString();
        if (line=="edge-close") {StopEdge();return "ok";}
        if (line=="close") { other.Close(); Close(); return "closed"; }
        if (line=="focus") {
            other.Hide(); BringToFront(); Activate(); action.Focus();
            return "ok";
        }
        if (line=="alternate") { other.Show(); other.Activate(); return "ok"; }
        if (line=="focused") return (GetForegroundWindow()==Handle).ToString();
        if (line=="idle") {
            // Do not begin another independent test while Windows is still
            // delivering the previous synthetic takeover or hotkey release.
            var input=new LastInput {size=(uint)Marshal.SizeOf(typeof(LastInput))};
            if(GetForegroundWindow()!=Handle||!GetLastInputInfo(ref input))return "False";
            var elapsed=unchecked((uint)Environment.TickCount-input.time);
            return (elapsed>=450 && elapsed<0x80000000).ToString();
        }
        if (line=="pid") return System.Diagnostics.Process.GetCurrentProcess().Id.ToString();
        if (line=="protected") {
            uint affinity;
            if(new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))return "elevated";
            if(!GetWindowDisplayAffinity(Handle, out affinity) || affinity != 0)return "no-capture";
            return "no";
        }
        if (line=="strip") return (Strip()!=IntPtr.Zero).ToString();
        if (line=="move") { Left+=16; return "ok"; }
        if (line=="field") { field.Focus(); return "ok"; }
        if (line=="private") { field.UseSystemPasswordChar = true; field.Focus(); return "ok"; }
        if (line=="plain") { field.UseSystemPasswordChar = false; action.Focus(); return "ok"; }
        if (line=="counter") return count.ToString();
        if (line=="right-clicks") return rightClicks.ToString();
        if (line=="submissions") return submissions.ToString();
        if (line=="choice") return choice.Checked?"1":"0";
        if (line=="rename") { action.Text=action.AccessibleName="Changed counter"; return "ok"; }
        if (line=="restore") { action.Text=action.AccessibleName="Advance counter"; return "ok"; }
        if (line=="state") return toggle.Checked + "|" + field.Text;
        if (line=="gestures") return doubles+"|"+(dragged>0)+"|"+(wheel!=0);
        if (line=="surface") {
            var point=Controls[5].PointToScreen(new Point(20,20));
            return point.X+"|"+point.Y;
        }
        if (line=="takeover" && GetForegroundWindow()==Handle) {
            Cursor.Position = action.PointToScreen(new Point(9,9));
            return "ok";
        }
        if (line=="description" || line=="headline") {
            var bar=Strip();
            if (bar==IntPtr.Zero) return "not visible";
            return AutomationElement.FromHandle(GetDlgItem(bar,line=="headline"?1:2)).Current.Name.Replace('\n',' ').Replace('\r',' ');
        }
        int id;
        switch(line) {
            case "accept": id=101;break;
            case "always": id=106;break;
            case "pause": id=102;break;
            case "stop": id=103;break;
            case "capture": id=105;break;
            default:throw new Exception("Unsupported fixture command");
        }
        if (GetForegroundWindow()!=Handle && EdgeState()!="ready") throw new Exception("Synthetic target lost focus");
        var strip=Strip();
        if (strip==IntPtr.Zero)throw new Exception("No owned consent strip");
        var button=GetDlgItem(strip,id);
        if (button==IntPtr.Zero)throw new Exception("No matching approval button");
        var control=AutomationElement.FromHandle(button);
        if (!control.Current.IsEnabled) throw new Exception("Approval button not enabled");
        // The default UIA invoke proxy can itself activate the toolbar.
        // Use the paired toolbar button's legacy accessibility action.
        object accessible;
        var iid=typeof(Accessibility.IAccessible).GUID;
        Marshal.ThrowExceptionForHR(AccessibleObjectFromWindow(button, 0xfffffffc, ref iid, out accessible));
        ((Accessibility.IAccessible)accessible).accDoDefaultAction(0);
        return "ok";
    }
    void Loop() {
        string input;
        while((input=Console.ReadLine())!=null){
            try { Write((string)Invoke(new Func<string>(() => Command(input)))); }
            catch(Exception error) { Write("ERROR "+error.GetBaseException().Message.Replace('\n',' ')); }
            if (input=="close")return;
        }
        BeginInvoke(new Action(Close));
    }
    [STAThread]
    static void Main(string[] args) {
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new System.Text.UTF8Encoding(false)){AutoFlush=true});
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SyntheticFixture(UInt32.Parse(args[0])));
    }
}
