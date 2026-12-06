using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace TraceCode {
  internal static class Program {
    [STAThread] static void Main() {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      Application.Run(new DeskWindow());
    }
  }

  // Present immediately, including before a WebView profile is available.
  internal sealed class StartupSurface : Panel {
    internal static readonly Color Paper = Color.FromArgb(247,247,242);
    readonly Label brand = new Label(), status = new Label();
    readonly Font brandFont = new Font("Segoe UI", 32, FontStyle.Bold), statusFont = new Font("Segoe UI", 11);
    bool ready, failed;
    float scale = 1;
    int left, top, measure;
    public StartupSurface() {
      SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true);
      ResizeRedraw = true;
      AccessibleName = "TraceCode startup";
      brand.Text = "TraceCode"; brand.Font = brandFont;
      status.Text = "Starting local workspace…"; status.Font = statusFont;
      status.AccessibleRole = AccessibleRole.StaticText;
      brand.UseMnemonic = status.UseMnemonic = false;
      brand.TextAlign = status.TextAlign = ContentAlignment.MiddleLeft;
      Controls.Add(brand); Controls.Add(status); Palette();
    }
    void Palette() {
      BackColor = SystemInformation.HighContrast ? SystemColors.Window : Paper;
      brand.ForeColor = SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(25,38,51);
      status.ForeColor = SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(70,87,96);
    }
    protected override void OnSystemColorsChanged(EventArgs e) { base.OnSystemColorsChanged(e); if (brand != null) { Palette(); Invalidate(); } }
    internal void WorkspaceReady() { ready = true; status.Text = "Opening Project Studio…"; PerformLayout(); Invalidate(); }
    internal void ShowFailure(string message) {
      failed = true; brand.Text = "TraceCode"; status.Text = "Couldn’t open the workspace." + Environment.NewLine + message;
      PerformLayout(); Invalidate();
    }
    int Px(float value) { return (int)Math.Round(value * scale); }
    protected override void OnHandleCreated(EventArgs e) {
      base.OnHandleCreated(e);
      PerformLayout();
    }
    protected override void OnLayout(LayoutEventArgs e) {
      base.OnLayout(e);
      if (brand == null || status == null || !IsHandleCreated) return;
      using (Graphics g = CreateGraphics()) scale = g.DpiX / 96f;
      measure = Math.Max(1, Math.Min(Px(failed ? 490 : 355), ClientSize.Width - Px(48)));
      int height = Math.Max(Px(26), TextRenderer.MeasureText(status.Text, status.Font, new Size(measure, int.MaxValue),
        TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix).Height + Px(8));
      left = (ClientSize.Width - measure)/2;
      top = Math.Max(Px(12),(ClientSize.Height - Px(94) - height)/2);
      brand.SetBounds(left + Px(74), top, Math.Max(1,measure-Px(74)), Px(58));
      status.SetBounds(left, top + Px(88), measure, height);
    }
    protected override void OnPaint(PaintEventArgs e) {
      base.OnPaint(e);
      if (measure < 1) return;
      Graphics g=e.Graphics;
      g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
      g.TranslateTransform(left, top); g.ScaleTransform(scale, scale);
      Color ink=SystemInformation.HighContrast?SystemColors.Highlight:Color.FromArgb(48,77,157);
      using (Pen trace=new Pen(ink,5.5f)) {
        trace.StartCap=trace.EndCap=System.Drawing.Drawing2D.LineCap.Square;
        trace.LineJoin=System.Drawing.Drawing2D.LineJoin.Round;
        var state=g.Save(); g.TranslateTransform(1,6); g.ScaleTransform(1.31f,1.31f);
        g.DrawLines(trace,new[]{new Point(3,6),new Point(15,6),new Point(26,16),new Point(38,16)});
        g.DrawLines(trace,new[]{new Point(3,16),new Point(11,16),new Point(23,27),new Point(38,27)});
        g.DrawLines(trace,new[]{new Point(3,27),new Point(7,27),new Point(15,34),new Point(38,34)});
        g.Restore(state);
      }
      float length=measure/scale;
      using (Pen rule=new Pen(SystemInformation.HighContrast?SystemColors.WindowText:Color.FromArgb(196,207,205)))
      using (Brush dot=new SolidBrush(ink)) {
        g.DrawLine(rule,0,73,length,73);
        float at=ready ? length-4 : 4;
        g.FillEllipse(dot,at-3,70,6,6);
      }
      g.ResetTransform();
    }
    protected override void Dispose(bool disposing) {
      base.Dispose(disposing);
      if (disposing) { brandFont.Dispose(); statusFont.Dispose(); }
    }
  }

  internal sealed class DeskWindow : Form {
    readonly WebView2 view = new WebView2();
    readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 20 * 1024 * 1024 };
    readonly StartupSurface loading = new StartupSurface();
    readonly string bundle = AppDomain.CurrentDomain.BaseDirectory;
    Process backend;
    ChildJob job;
    Uri studio;
    string access;
    string failure = "";
    bool closing, allowClose;
    public DeskWindow() {
      Text = "TraceCode"; MinimumSize = new Size(640, 480); Size = new Size(1480, 960);
      StartPosition = FormStartPosition.CenterScreen; BackColor = StartupSurface.Paper;
      Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
      view.Dock = DockStyle.Fill; view.DefaultBackgroundColor = BackColor;
      loading.Dock = DockStyle.Fill;
      Controls.Add(view); Controls.Add(loading); loading.BringToFront();
      Shown += delegate { StartBackend(); };
      FormClosing += OnClosing;
    }
    void StartBackend() {
      try {
        string app = Directory.Exists(Path.Combine(bundle,"app","bin")) ? Path.Combine(bundle,"app") : Path.GetFullPath(Path.Combine(bundle,@"..\..\.."));
        string node = Path.Combine(bundle,"runtime","node.exe");
        if (!File.Exists(node)) node = Environment.GetEnvironmentVariable("TRACECODE_NODE") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs","node.exe");
        string script = Path.Combine(app,"bin","desktop-sidecar.js");
        if (!File.Exists(node) || !File.Exists(script)) throw new Exception("The desktop runtime is incomplete. Extract the full desktop package or rebuild from the project folder.");
        ProcessStartInfo info = new ProcessStartInfo(node,"\""+script+"\"");
        info.WorkingDirectory = app; info.UseShellExecute = false; info.CreateNoWindow = true;
        info.RedirectStandardInput = true; info.RedirectStandardOutput = true; info.RedirectStandardError = true;
        info.StandardOutputEncoding = new UTF8Encoding(false); info.StandardErrorEncoding = new UTF8Encoding(false);
        backend = new Process(); backend.StartInfo = info; backend.EnableRaisingEvents = true;
        backend.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
          if(e.Data != null) Post(delegate { Receive(e.Data); });
        };
        backend.ErrorDataReceived += delegate(object sender,DataReceivedEventArgs e) {
          if(e.Data!=null) lock(loading) {failure = e.Data.Length>400?e.Data.Substring(0,400):e.Data;}
        };
        backend.Exited += delegate { Post(delegate {
          if(!closing) Fail("The local workspace process stopped. "+failure);
        }); };
        job = new ChildJob();
        backend.Start(); job.Add(backend);
        backend.BeginOutputReadLine(); backend.BeginErrorReadLine();
      } catch(Exception e) { Fail(e.Message); }
    }
    void Post(Action action) { if(!IsDisposed && IsHandleCreated) try{ BeginInvoke(action); } catch(InvalidOperationException){} }
    void Fail(string error) { if(IsDisposed) return; loading.ShowFailure(error); loading.Visible=true; loading.BringToFront(); }
    Dictionary<string, object> Parse(string line) { return json.Deserialize<Dictionary<string,object>>(line); }
    async void Receive(string line) {
      try {
        var msg = Parse(line); string kind = msg.ContainsKey("event") ? msg["event"] as string : null;
        if(kind=="ready" && studio==null) {
          Uri origin = new Uri((string)msg["origin"]);
          if(origin.Scheme!="http" || origin.Host!="127.0.0.1" || origin.AbsolutePath!="/") throw new Exception("Invalid local workspace address.");
          studio=new Uri(origin,"/studio"); access=(string)msg["key"];
          loading.WorkspaceReady();
          string profile=Path.Combine(Environment.GetEnvironmentVariable("TRACECODE_DESKTOP_STATE") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"TraceCode"),"WebView");
          var environment=await CoreWebView2Environment.CreateAsync(null,profile);
          await view.EnsureCoreWebView2Async(environment);
          if(closing)return;
          var core=view.CoreWebView2;
          core.Settings.AreHostObjectsAllowed=false; core.Settings.AreDevToolsEnabled=false;
          core.Settings.IsStatusBarEnabled=false; core.Settings.AreDefaultContextMenusEnabled=false;
          core.Settings.IsPasswordAutosaveEnabled=false; core.Settings.IsGeneralAutofillEnabled=false;
          core.Settings.IsZoomControlEnabled=true; core.Settings.AreBrowserAcceleratorKeysEnabled=false;
          core.AddWebResourceRequestedFilter(origin.GetLeftPart(UriPartial.Authority)+"/*",CoreWebView2WebResourceContext.All);
          core.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs a) {
            Uri u;
            if(Uri.TryCreate(a.Request.Uri,UriKind.Absolute,out u) && u.GetLeftPart(UriPartial.Authority)==studio.GetLeftPart(UriPartial.Authority))
              a.Request.Headers.SetHeader("X-TraceCode-Desktop",access);
          };
          core.NavigationStarting += delegate(object sender,CoreWebView2NavigationStartingEventArgs a) { if(!Trusted(a.Uri) || !loading.Visible) a.Cancel=true; };
          core.NewWindowRequested += delegate(object sender,CoreWebView2NewWindowRequestedEventArgs a) {
            a.Handled=true;
            if(a.IsUserInitiated && Trusted(core.Source)) {
              var request = new { id = int.MaxValue, method = "external", args = new {url=a.Uri} };
              Send(json.Serialize(request));
            }
          };
          core.PermissionRequested += delegate(object sender,CoreWebView2PermissionRequestedEventArgs a){a.State=CoreWebView2PermissionState.Deny;};
          core.WebMessageReceived += delegate(object sender,CoreWebView2WebMessageReceivedEventArgs a) {
            if(!Trusted(a.Source)||!Trusted(core.Source)||closing)return;
            string data=a.WebMessageAsJson;
            if(data.Length>19*1024*1024)return;
            try{
              var value=Parse(data);object method;
              if(!value.TryGetValue("method",out method)||!(method is string))return;
              if((string)method=="activate"){
                object id; value.TryGetValue("id",out id);
                core.PostWebMessageAsJson(json.Serialize(new {id=id,value=BringForward()}));
                return;
              }
              if((string)method=="copyPrompt"){
                var args=value["args"] as Dictionary<string,object>;object raw;
                if(args==null || !args.TryGetValue("text",out raw) || !(raw is string) || ((string)raw).Length>4096)return;
                try{Clipboard.SetText((string)raw);core.PostWebMessageAsJson(json.Serialize(new {id=value["id"],value=true}));}
                catch(ExternalException){core.PostWebMessageAsJson(json.Serialize(new {id=value["id"],error="Clipboard busy. Copy the displayed follow-up prompt."}));}
                return;
              }
              if(Array.IndexOf(new[]{"clients","preference","status","select","checkout","file","save","diff","login","start","attach","input","resize","end"},(string)method)<0)return;
              Send(data);
            }catch(InvalidOperationException){}catch(ArgumentException){}
          };
          core.NavigationCompleted += delegate(object sender,CoreWebView2NavigationCompletedEventArgs a) {
            if(a.IsSuccess) {loading.Visible=false;view.Focus();}
            else Fail("The desktop workspace could not be displayed ("+a.WebErrorStatus+").");
          };
          core.Navigate(studio.AbsoluteUri);
        } else if(kind=="external") {
          if(!closing && Trusted(view.CoreWebView2.Source)) Process.Start(new ProcessStartInfo((string)msg["url"]){UseShellExecute=true});
        } else if(!closing && view.CoreWebView2!=null && Trusted(view.CoreWebView2.Source)) {
          view.CoreWebView2.PostWebMessageAsJson(line);
        }
      } catch(WebView2RuntimeNotFoundException) { Fail("Install Microsoft Edge WebView2 Evergreen Runtime, then open TraceCode again. developer.microsoft.com/microsoft-edge/webview2"); }
      catch(Exception e){ if(!closing) Fail(e.Message); }
    }
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window,IntPtr process);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("user32")] static extern bool AttachThreadInput(uint attach,uint to,bool join);
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr window,int command);
    [StructLayout(LayoutKind.Sequential)] struct FlashInfo {public uint Size;public IntPtr Window;public uint Flags,Count,Timeout;}
    [DllImport("user32")] static extern bool FlashWindowEx(ref FlashInfo info);
    // A choice finished in the browser session window returns the person to this window.
    // Windows lets only the foreground input queue move focus, so join it for the switch.
    bool BringForward() {
      if(IsIconic(Handle)) ShowWindow(Handle,9);
      IntPtr front=GetForegroundWindow();
      if(front!=Handle) {
        uint mine=GetCurrentThreadId(), theirs=front==IntPtr.Zero?0:GetWindowThreadProcessId(front,IntPtr.Zero);
        bool joined=theirs!=0 && theirs!=mine && AttachThreadInput(theirs,mine,true);
        try { BringWindowToTop(Handle); SetForegroundWindow(Handle); }
        finally { if(joined) AttachThreadInput(theirs,mine,false); }
      }
      if(GetForegroundWindow()==Handle) { view.Focus(); return true; }
      // If Windows still refuses, flash the taskbar button until the person switches.
      var flash=new FlashInfo{Window=Handle,Flags=15,Count=3};
      flash.Size=(uint)Marshal.SizeOf(flash); FlashWindowEx(ref flash);
      return false;
    }
    bool Trusted(string source) {Uri u; return studio!=null && Uri.TryCreate(source,UriKind.Absolute,out u) && u.GetLeftPart(UriPartial.Path)==studio.GetLeftPart(UriPartial.Path) && u.UserInfo=="";}
    // Write UTF-8 explicitly; the .NET Framework process writer may use the Windows console code page.
    void Send(string line) {
      if(backend==null || backend.HasExited)return;
      byte[] bytes=Encoding.UTF8.GetBytes(line+"\n");
      backend.StandardInput.BaseStream.Write(bytes,0,bytes.Length);backend.StandardInput.BaseStream.Flush();
    }
    async void OnClosing(object sender,FormClosingEventArgs e) {
      if(allowClose)return;
      e.Cancel=true; if(closing)return; closing=true;
      try {
        if(view.CoreWebView2!=null && Trusted(view.CoreWebView2.Source)) {
          string dirty=await view.CoreWebView2.ExecuteScriptAsync("Boolean(window.tracecodeDirty)");
          if(dirty=="true" && MessageBox.Show(this,"Discard the unsaved source edit and close TraceCode?","Unsaved source",MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes){closing=false;return;}
        }
        if(backend!=null && !backend.HasExited) {
          Send("{\"method\":\"shutdown\"}"); await Task.Run(()=>backend.WaitForExit(10000));
        }
      }catch(InvalidOperationException){}catch(IOException){}
      finally {if(closing){if(job!=null)job.Dispose();if(backend!=null)backend.Dispose();allowClose=true;Close();}}
    }
  }

  // A kill-on-close job owns the sidecar and terminal descendants if the native window is terminated.
  internal sealed class ChildJob : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct Basic {public long User,Job;public uint Flags;public UIntPtr Min,Max;public uint Active;public UIntPtr Affinity;public uint Priority,Scheduling;}
    [StructLayout(LayoutKind.Sequential)] struct Io {public ulong Read,Write,Other,ReadBytes,WriteBytes,OtherBytes;}
    [StructLayout(LayoutKind.Sequential)] struct Extended {public Basic Basic;public Io Io;public UIntPtr ProcessMemory,JobMemory,PeakProcess,PeakJob;}
    [DllImport("kernel32",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attr,string name);
    [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr h,int type,ref Extended value,uint size);
    [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr h,IntPtr process);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
    IntPtr handle;
    public ChildJob(){handle=CreateJobObject(IntPtr.Zero,null);var value=new Extended();value.Basic.Flags=0x2000;
      if(handle==IntPtr.Zero||!SetInformationJobObject(handle,9,ref value,(uint)Marshal.SizeOf(value))){Dispose();throw new System.ComponentModel.Win32Exception();}}
    public void Add(Process process){if(!AssignProcessToJobObject(handle,process.Handle)){process.Kill();throw new System.ComponentModel.Win32Exception();}}
    public void Dispose(){if(handle!=IntPtr.Zero){CloseHandle(handle);handle=IntPtr.Zero;}}
  }
}
