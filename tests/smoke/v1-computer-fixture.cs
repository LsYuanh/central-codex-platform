// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Disposable controls only. It does not enumerate applications, inject input,
// accept arbitrary window identities or interact with a user's applications.
using System;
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
    [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
    [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid, [MarshalAs(UnmanagedType.Interface)]out object result);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    uint agent;
    readonly Button action;
    readonly CheckBox toggle;
    readonly TextBox field;
    readonly RadioButton choice;
    readonly Form other;
    readonly Label counter;
    int count;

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
        Controls.AddRange(new Control[] {counter,action,toggle,field,choice});
        other = new Form { Text="YuanZhou QA alternate", ClientSize=new Size(360,165), StartPosition=FormStartPosition.Manual, Location=new Point(70,330) };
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
    string Command(string line) {
        if (agent == 0 && line.StartsWith("bind:")) { agent = UInt32.Parse(line.Substring(5)); return "ok"; }
        if (line=="close") { other.Close(); Close(); return "closed"; }
        if (line=="focus") {
            other.Hide(); BringToFront(); Activate(); action.Focus();
            return "ok";
        }
        if (line=="alternate") { other.Show(); other.Activate(); return "ok"; }
        if (line=="focused") return (GetForegroundWindow()==Handle).ToString();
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
        if (line=="choice") return choice.Checked?"1":"0";
        if (line=="rename") { action.Text=action.AccessibleName="Changed counter"; return "ok"; }
        if (line=="restore") { action.Text=action.AccessibleName="Advance counter"; return "ok"; }
        if (line=="state") return toggle.Checked + "|" + field.Text;
        if (line=="description") {
            var bar=Strip();
            if (bar==IntPtr.Zero) return "not visible";
            return AutomationElement.FromHandle(GetDlgItem(bar,2)).Current.Name.Replace('\n',' ').Replace('\r',' ');
        }
        int id;
        switch(line) {
            case "accept": id=101;break;
            case "pause": id=102;break;
            case "stop": id=103;break;
            case "capture": id=105;break;
            default:throw new Exception("Unsupported fixture command");
        }
        if (GetForegroundWindow()!=Handle) throw new Exception("Synthetic target lost focus");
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
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SyntheticFixture(UInt32.Parse(args[0])));
    }
}
