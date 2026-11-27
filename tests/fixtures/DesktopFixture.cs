using System;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

public class DesktopFixture : Form {
  internal struct WindowSnapshot {
    public bool Open;
    public long Hwnd;
    public int X;
    public int Y;
    public int Width;
    public int Height;
    public long ButtonHwnd;
    public int ButtonX;
    public int ButtonY;
    public long InputHwnd;
    public int InputX;
    public int InputY;
    public long CloseHwnd;
    public int CloseX;
    public int CloseY;
    public int Clicks;
    public string Text;
    public bool HasPassword;
  }

  TextBox input = new TextBox();
  Button button = new Button();
  Label label = new Label();
  Panel target = new Panel();
  Panel scroll = new Panel();
  Button minimize = new Button();
  Label firstScrollRow;
  TextBox evalPasswordField;

  Panel childPanel = new Panel();
  Button childPanelButton = new Button();
  TextBox childPanelInput = new TextBox();
  int childPanelClicks;

  int clicks, doubles, rights, wheels, drags;
  int enters, escapes, ctrlKeys;
  Point minimizePoint;
  bool dragging;
  Point anchor;
  string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "fixture-state.json");
  string commandToken = "";
  System.Windows.Forms.Timer commandTimer = new System.Windows.Forms.Timer();
  System.Windows.Forms.Timer resizeTimer;
  System.Windows.Forms.Timer closingSafetyTimer;

  readonly string fixtureMode;
  bool resized;
  int resizeCount;
  int resizeToggle;
  bool closing;
  string closingPhase = "none";
  bool closed;
  bool closingFinalized;

  readonly object ownedLock = new object();
  WindowSnapshot ownedSnapshot = new WindowSnapshot { Text = "" };
  OwnedDialogForm activeOwnedDialog;
  bool pendingDialogPassword;

  readonly object secondLock = new object();
  WindowSnapshot secondSnapshot = new WindowSnapshot { Text = "" };
  SecondTopLevelForm activeSecondForm;
  Thread secondThread;

  [DllImport("user32.dll")]
  static extern bool IsWindowEnabled(IntPtr hWnd);

  [STAThread]
  public static void Main() {
    Application.EnableVisualStyles();
    Application.Run(new DesktopFixture());
  }

#if CAPTION
  [StructLayout(LayoutKind.Sequential)]
  struct NativeRect { public int Left, Top, Right, Bottom; }
  [DllImport("dwmapi.dll")]
  static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out NativeRect result, int size);
  [DllImport("user32.dll")]
  static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);

  string CaptionProbe() {
    if (WindowState != FormWindowState.Normal) return "";
    NativeRect bounds;
    if (DwmGetWindowAttribute(Handle, 9, out bounds, Marshal.SizeOf(typeof(NativeRect))) != 0) return "";
    for (int y = bounds.Top + 12; y < bounds.Top + 30; y += 4) {
      for (int x = bounds.Right - 36; x > bounds.Right - 230; x -= 2) {
        Func<int, int> hit = p => SendMessage(Handle, 0x84, IntPtr.Zero, (IntPtr)((p & 0xffff) | ((y & 0xffff) << 16))).ToInt32();
        // Stay away from the edge of the real caption hit region.
        if (hit(x) != 8 || hit(x - 10) != 8 || hit(x + 10) != 8) continue;
        return String.Format(",\"captionMinX\":{0},\"captionMinY\":{1},\"captionHit\":8,\"dwmX\":{2},\"dwmY\":{3},\"dwmWidth\":{4},\"dwmHeight\":{5}",
          x, y, bounds.Left, bounds.Top, bounds.Right - bounds.Left, bounds.Bottom - bounds.Top);
      }
    }
    return "";
  }
#endif

  static string NormalizeMode(string raw) {
    if (raw == null) return "normal";
    string trimmed = raw.Trim();
    if (trimmed == "modal-blocking" || trimmed == "resize" || trimmed == "closing" || trimmed == "multi-window") {
      return trimmed;
    }
    return "normal";
  }

  static bool IsControlReady(Control control) {
    return control != null && !control.IsDisposed && !control.Disposing && control.IsHandleCreated;
  }

  static Point SafeCenterScreenPoint(Control control) {
    if (!IsControlReady(control)) return Point.Empty;
    try {
      return control.PointToScreen(new Point(control.Width / 2, control.Height / 2));
    } catch (ObjectDisposedException) {
      return Point.Empty;
    } catch (InvalidOperationException) {
      return Point.Empty;
    }
  }

  static Point SafeScreenPoint(Control control, int offsetX, int offsetY) {
    if (!IsControlReady(control)) return Point.Empty;
    try {
      return control.PointToScreen(new Point(offsetX, offsetY));
    } catch (ObjectDisposedException) {
      return Point.Empty;
    } catch (InvalidOperationException) {
      return Point.Empty;
    }
  }

  public DesktopFixture() {
    fixtureMode = NormalizeMode(Environment.GetEnvironmentVariable("DSH_VD_FIXTURE_MODE"));
    pendingDialogPassword = Environment.GetEnvironmentVariable("DSH_VD_FIXTURE_DIALOG_PASSWORD") == "1";

    Text = "DSH Desktop Test Fixture";
    Size = new Size(900, 680);
    StartPosition = FormStartPosition.Manual;
    Location = new Point(250, 100);
#if WIDE
    Location = new Point(0, 0);
    Size = new Size(1920, 859);
#elif CAPTION
    Location = new Point(128, 128);
    Size = new Size(1359, 859);
#endif
    KeyPreview = true;
    KeyDown += (s, e) => {
      if (e.KeyCode == Keys.Enter) enters++;
      if (e.KeyCode == Keys.Escape) escapes++;
      if (e.Control && e.KeyCode == Keys.K) ctrlKeys++;
      Save();
    };
    Font = new Font("Microsoft YaHei UI", 11);
    BackColor = Color.FromArgb(239, 242, 255);

    var heading = new Label {
      Text = "DSH 受控测试窗口 — 仅用于验证桌面工具",
      Location = new Point(24, 18),
      AutoSize = true
    };
    Controls.Add(heading);

    input.Name = "fixtureText";
    input.AccessibleName = "测试文本输入框";
    input.Multiline = true;
    input.SetBounds(24, 62, 600, 90);
    Controls.Add(input);

    button.Text = "增加计数";
    button.AccessibleName = "增加计数";
    button.Location = new Point(650, 62);
    button.Size = new Size(180, 70);
#if WIDE
    button.Left = 1600;
#endif
    button.Click += (s, e) => { clicks++; Save(); };
    Controls.Add(button);

    label.SetBounds(24, 172, 800, 35);
    Controls.Add(label);

    target.SetBounds(24, 225, 220, 90);
    target.BackColor = Color.FromArgb(165, 177, 245);
    target.AccessibleName = "拖拽和鼠标测试区域";
    target.Controls.Add(new Label {
      Text = "右键 / 双击 / 拖拽此色块",
      Dock = DockStyle.Fill,
      TextAlign = ContentAlignment.MiddleCenter,
      Enabled = false
    });
    target.MouseDoubleClick += (s, e) => { doubles++; Save(); };
    target.MouseClick += (s, e) => { if (e.Button == MouseButtons.Right) { rights++; Save(); } };
    target.MouseDown += (s, e) => { if (e.Button == MouseButtons.Left) { dragging = true; anchor = e.Location; target.Capture = true; } };
    target.MouseMove += (s, e) => {
      if (dragging && (Math.Abs(e.X - anchor.X) + Math.Abs(e.Y - anchor.Y) > 6)) {
        target.Left += e.X - anchor.X;
        target.Top += e.Y - anchor.Y;
        Save();
      }
    };
    target.MouseUp += (s, e) => { if (dragging) { dragging = false; target.Capture = false; drags++; Save(); } };
    Controls.Add(target);

    // Window Type (4): Child Control Window (Panel with its own HWND) inside Main Form
    childPanel.Name = "fixtureChildPanel";
    childPanel.AccessibleName = "子控件窗口面板";
    childPanel.SetBounds(560, 225, 270, 115);
    childPanel.BackColor = Color.FromArgb(224, 242, 233);
    childPanel.BorderStyle = BorderStyle.FixedSingle;

    var childPanelTitle = new Label {
      Text = "子控件面板 (HWND)",
      Location = new Point(10, 8),
      AutoSize = true
    };
    childPanel.Controls.Add(childPanelTitle);

    childPanelButton.Name = "childPanelButton";
    childPanelButton.Text = "子面板计数";
    childPanelButton.AccessibleName = "子面板计数";
    childPanelButton.SetBounds(10, 38, 120, 34);
    childPanelButton.Click += (s, e) => { childPanelClicks++; Save(); };
    childPanel.Controls.Add(childPanelButton);

    childPanelInput.Name = "childPanelInput";
    childPanelInput.AccessibleName = "子面板输入框";
    childPanelInput.SetBounds(140, 42, 118, 28);
    childPanelInput.TextChanged += (s, e) => Save();
    childPanel.Controls.Add(childPanelInput);
    Controls.Add(childPanel);

    scroll.SetBounds(24, 360, 800, 230);
    scroll.AutoScroll = true;
    scroll.BackColor = Color.White;
    scroll.AccessibleName = "滚动测试区域";
    for (int n = 0; n < 20; n++) {
      var row = new Label {
        Text = String.Format("滚动内容 · 第 {0:00} 行", n + 1),
        Location = new Point(12, n * 42),
        Size = new Size(600, 35),
        BackColor = n % 2 == 0 ? Color.FromArgb(228, 235, 255) : Color.FromArgb(243, 235, 255)
      };
      scroll.Controls.Add(row);
      if (n == 0) firstScrollRow = row;
    }
    scroll.MouseWheel += (s, e) => { wheels++; SaveAfterScroll(); };
    scroll.Scroll += (s, e) => SaveAfterScroll();
    Controls.Add(scroll);

    input.TextChanged += (s, e) => Save();
    LocationChanged += (s, e) => Save();
    SizeChanged += (s, e) => Save();
    Shown += (s, e) => Save();

    minimize.Text = "最小化目标";
    minimize.Location = new Point(900, 62);
    minimize.Size = new Size(180, 70);
    minimize.Click += (s, e) => { WindowState = FormWindowState.Minimized; Save(); };
    Controls.Add(minimize);
    minimizePoint = minimize.PointToScreen(new Point(90, 35));

    // Test executable only: mutate this exact process after a captured frame,
    // independently of the plugin's input path. No command/path/argument execution.
    commandTimer.Interval = 100;
    commandTimer.Tick += (s, e) => ReadFixtureCommand();
    Shown += (s, e) => {
      commandTimer.Start();
      BeginInvoke((MethodInvoker)ApplyStartupMode);
    };
    FormClosing += OnMainFormClosing;
    FormClosed += OnMainFormClosed;
  }

  void ApplyStartupMode() {
    if (IsDisposed || Disposing) return;
    if (fixtureMode == "modal-blocking") {
      OpenOwnedDialog();
    } else if (fixtureMode == "resize") {
      StartResizeFault();
    } else if (fixtureMode == "closing") {
      StartClosingFault();
    } else if (fixtureMode == "multi-window") {
      OpenSecondWindow();
    }
  }

  void StartResizeFault() {
    if (resizeTimer != null) return;
    resizeTimer = new System.Windows.Forms.Timer();
    resizeTimer.Interval = 150;
    resizeTimer.Tick += (s, e) => {
      if (IsDisposed || Disposing || closingFinalized) return;
      resizeToggle++;
      resized = true;
      resizeCount++;
      Size = (resizeToggle % 2 == 1) ? new Size(960, 700) : new Size(1000, 720);
      Save();
    };
    resizeTimer.Start();
  }

  void StartClosingFault() {
    if (closingFinalized) return;
    closing = true;
    closingPhase = "closing";
    Enabled = false;
    Text = "DSH Desktop Test Fixture [Closing]";
    Save();
    if (closingSafetyTimer == null) {
      closingSafetyTimer = new System.Windows.Forms.Timer();
      closingSafetyTimer.Interval = 10000;
      closingSafetyTimer.Tick += (s, e) => {
        if (closingSafetyTimer != null) closingSafetyTimer.Stop();
        BeginCloseNow();
      };
      closingSafetyTimer.Start();
    }
  }

  void BeginCloseNow() {
    if (IsDisposed || Disposing) return;
    Close();
  }

  void OnMainFormClosing(object sender, FormClosingEventArgs e) {
    if (closing || fixtureMode == "closing") {
      if (!closingFinalized) {
        closing = true;
        closingPhase = "closed";
        closed = true;
        Save();
        closingFinalized = true;
      }
    }
    CloseOwnedDialog();
    CloseSecondWindow();
  }

  void OnMainFormClosed(object sender, FormClosedEventArgs e) {
    commandTimer.Stop();
    commandTimer.Dispose();
    if (resizeTimer != null) {
      resizeTimer.Stop();
      resizeTimer.Dispose();
      resizeTimer = null;
    }
    if (closingSafetyTimer != null) {
      closingSafetyTimer.Stop();
      closingSafetyTimer.Dispose();
      closingSafetyTimer = null;
    }
    Thread t = secondThread;
    if (t != null && t.IsAlive) {
      t.Join(1500);
    }
  }

  void OpenOwnedDialog() {
    if (IsDisposed || Disposing || !IsHandleCreated) return;
    if (activeOwnedDialog != null) return;
    var dialog = new OwnedDialogForm(this, pendingDialogPassword);
    activeOwnedDialog = dialog;
    try {
      dialog.ShowDialog(this);
    } finally {
      activeOwnedDialog = null;
      lock (ownedLock) {
        ownedSnapshot = new WindowSnapshot {
          Open = false,
          Text = ownedSnapshot.Text,
          Clicks = ownedSnapshot.Clicks,
          HasPassword = ownedSnapshot.HasPassword
        };
      }
      if (!IsDisposed && !Disposing && IsHandleCreated && !closingFinalized) {
        Save();
      }
      dialog.Dispose();
    }
  }

  void CloseOwnedDialog() {
    OwnedDialogForm dialog = activeOwnedDialog;
    if (dialog != null && !dialog.IsDisposed && dialog.IsHandleCreated) {
      try {
        dialog.Close();
      } catch (ObjectDisposedException) {
      } catch (InvalidOperationException) {
      }
    }
  }

  void ShowOwnedDialogPassword() {
    pendingDialogPassword = true;
    OwnedDialogForm dialog = activeOwnedDialog;
    if (dialog != null && !dialog.IsDisposed) {
      dialog.EnsurePasswordField();
    }
  }

  internal void UpdateOwnedSnapshot(WindowSnapshot snap) {
    lock (ownedLock) {
      ownedSnapshot = snap;
    }
    if (!closingFinalized) {
      Save();
    }
  }

  void OpenSecondWindow() {
    if (IsDisposed || Disposing) return;
    lock (secondLock) {
      if (activeSecondForm != null && !activeSecondForm.IsDisposed) return;
    }
    var thread = new Thread(() => {
      var form = new SecondTopLevelForm(this);
      lock (secondLock) {
        activeSecondForm = form;
      }
      try {
        Application.Run(form);
      } finally {
        lock (secondLock) {
          if (ReferenceEquals(activeSecondForm, form)) {
            activeSecondForm = null;
          }
          secondSnapshot = new WindowSnapshot {
            Open = false,
            Text = secondSnapshot.Text,
            Clicks = secondSnapshot.Clicks
          };
        }
        TriggerSaveFromWorker();
        form.Dispose();
      }
    });
    thread.IsBackground = true;
    thread.SetApartmentState(ApartmentState.STA);
    secondThread = thread;
    thread.Start();
  }

  void CloseSecondWindow() {
    SecondTopLevelForm form;
    lock (secondLock) {
      form = activeSecondForm;
    }
    if (form != null && !form.IsDisposed && form.IsHandleCreated) {
      try {
        form.BeginInvoke((MethodInvoker)delegate {
          if (!form.IsDisposed) form.Close();
        });
      } catch (ObjectDisposedException) {
      } catch (InvalidOperationException) {
      }
    }
  }

  internal void UpdateSecondSnapshot(WindowSnapshot snap) {
    lock (secondLock) {
      secondSnapshot = snap;
    }
    TriggerSaveFromWorker();
  }

  void TriggerSaveFromWorker() {
    if (IsDisposed || Disposing || !IsHandleCreated || closingFinalized) return;
    try {
      BeginInvoke((MethodInvoker)Save);
    } catch (ObjectDisposedException) {
    } catch (InvalidOperationException) {
    }
  }

  void ReadFixtureCommand() {
    string commandPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "fixture-command.json");
    try {
      if (!File.Exists(commandPath)) return;
      string text = File.ReadAllText(commandPath);
      if (text.Length > 512) return;
      var match = Regex.Match(text,
        "^\\{\"pid\":([0-9]{1,10}),\"token\":\"([a-f0-9-]{36})\",\"action\":\"(minimize|resize|show-password|open-owned-dialog|close-owned-dialog|open-second-window|close-second-window|open-all-windows|show-dialog-password|close-now)\"\\}$");
      int pid;
      Guid token;
      if (!match.Success || !Int32.TryParse(match.Groups[1].Value, out pid) || pid != System.Diagnostics.Process.GetCurrentProcess().Id ||
        !Guid.TryParseExact(match.Groups[2].Value, "D", out token) || match.Groups[2].Value == commandToken) return;
      commandToken = match.Groups[2].Value;
      File.Delete(commandPath);
      string action = match.Groups[3].Value;
      if (action == "minimize") {
        WindowState = FormWindowState.Minimized;
        Save();
      } else if (action == "resize") {
        resized = true;
        resizeCount++;
        Size = new Size(1000, 720);
        Save();
      } else if (action == "show-password") {
        if (evalPasswordField == null) {
          evalPasswordField = new TextBox {
            Name = "evalPassword",
            AccessibleName = "Synthetic eval password",
            UseSystemPasswordChar = true,
            Text = "LocalFixtureOnly",
            Location = new Point(310, 245),
            Width = 230
          };
          Controls.Add(evalPasswordField);
        }
        Save();
      } else if (action == "open-owned-dialog") {
        Save();
        BeginInvoke((MethodInvoker)OpenOwnedDialog);
      } else if (action == "close-owned-dialog") {
        CloseOwnedDialog();
        Save();
      } else if (action == "open-second-window") {
        OpenSecondWindow();
        Save();
      } else if (action == "close-second-window") {
        CloseSecondWindow();
        Save();
      } else if (action == "open-all-windows") {
        OpenSecondWindow();
        Save();
        BeginInvoke((MethodInvoker)OpenOwnedDialog);
      } else if (action == "show-dialog-password") {
        ShowOwnedDialogPassword();
        Save();
      } else if (action == "close-now") {
        BeginCloseNow();
      }
    } catch (IOException) {
    }
  }

  void SaveAfterScroll() {
    // Read the layout after the standard WinForms scroll message has finished.
    if (IsDisposed || Disposing || !IsHandleCreated || closingFinalized) return;
    try {
      BeginInvoke((MethodInvoker)Save);
    } catch (ObjectDisposedException) {
    } catch (InvalidOperationException) {
    }
  }

  static string Escape(string value) {
    if (value == null) return "";
    return value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t");
  }

  void Save() {
    if (closingFinalized || !IsHandleCreated || Disposing || IsDisposed) return;

    label.Text = String.Format("点击 {0} · 双击 {1} · 右键 {2} · 滚轮 {3} · 拖拽/释放 {4} · Enter {5} · Esc {6} · Ctrl {7}",
      clicks, doubles, rights, wheels, drags, enters, escapes, ctrlKeys);

    var textPoint = SafeCenterScreenPoint(input);
    var buttonPoint = SafeScreenPoint(button, 90, 35);
    var targetPoint = SafeCenterScreenPoint(target);
    var scrollPoint = SafeScreenPoint(scroll, 400, 110);
    var viewport = SafeScreenPoint(scroll, 0, 0);
    int scrollOffsetY = -scroll.AutoScrollPosition.Y;
    int scrollFirstRowY = IsControlReady(firstScrollRow) ? SafeScreenPoint(firstScrollRow, 0, 0).Y - viewport.Y : 0;
    minimizePoint = SafeScreenPoint(minimize, 90, 35);

    var cpScreen = SafeScreenPoint(childPanel, 0, 0);
    var cpButtonPoint = SafeCenterScreenPoint(childPanelButton);
    var cpInputPoint = SafeCenterScreenPoint(childPanelInput);

    WindowSnapshot owned;
    lock (ownedLock) {
      owned = ownedSnapshot;
    }
    WindowSnapshot second;
    lock (secondLock) {
      second = secondSnapshot;
    }

    long mainHwnd = Handle.ToInt64();
    bool mainEnabled = IsWindowEnabled(Handle);
    int pid = System.Diagnostics.Process.GetCurrentProcess().Id;

    var sb = new StringBuilder(1536);
    sb.Append('{');
    sb.AppendFormat(CultureInfo.InvariantCulture, "\"pid\":{0},\"text\":\"{1}\",\"clicks\":{2},\"doubles\":{3},\"rights\":{4},\"wheels\":{5},\"drags\":{6},\"windowX\":{7},\"windowY\":{8},\"textX\":{9},\"textY\":{10},\"buttonX\":{11},\"buttonY\":{12},\"targetX\":{13},\"targetY\":{14},\"scrollX\":{15},\"scrollY\":{16},\"scrollOffsetY\":{17},\"scrollFirstRowY\":{18},\"scrollViewX\":{19},\"scrollViewY\":{20},\"scrollViewWidth\":{21},\"scrollViewHeight\":{22}",
      pid, Escape(input.Text), clicks, doubles, rights, wheels, drags, Left, Top,
      textPoint.X, textPoint.Y, buttonPoint.X, buttonPoint.Y, targetPoint.X, targetPoint.Y,
      scrollPoint.X, scrollPoint.Y, scrollOffsetY, scrollFirstRowY, viewport.X, viewport.Y,
      scroll.ClientSize.Width, scroll.ClientSize.Height);
    sb.AppendFormat(CultureInfo.InvariantCulture, ",\"windowWidth\":{0},\"windowHeight\":{1},\"enters\":{2},\"escapes\":{3},\"ctrlKeys\":{4},\"minimizeX\":{5},\"minimizeY\":{6},\"minimized\":{7},\"commandToken\":\"{8}\"",
      Width, Height, enters, escapes, ctrlKeys, minimizePoint.X, minimizePoint.Y,
      WindowState == FormWindowState.Minimized ? "true" : "false", Escape(commandToken));

    sb.AppendFormat(CultureInfo.InvariantCulture, ",\"fixtureMode\":\"{0}\",\"mainHwnd\":{1},\"mainEnabled\":{2},\"closing\":{3},\"closingPhase\":\"{4}\",\"closed\":{5},\"resized\":{6},\"resizeCount\":{7}",
      Escape(fixtureMode), mainHwnd, mainEnabled ? "true" : "false",
      closing ? "true" : "false", Escape(closingPhase), closed ? "true" : "false",
      resized ? "true" : "false", resizeCount);

    sb.AppendFormat(CultureInfo.InvariantCulture, ",\"childPanelHwnd\":{0},\"childPanelX\":{1},\"childPanelY\":{2},\"childPanelWidth\":{3},\"childPanelHeight\":{4},\"childPanelButtonHwnd\":{5},\"childPanelButtonX\":{6},\"childPanelButtonY\":{7},\"childPanelInputHwnd\":{8},\"childPanelInputX\":{9},\"childPanelInputY\":{10},\"childPanelClicks\":{11},\"childPanelText\":\"{12}\"",
      IsControlReady(childPanel) ? childPanel.Handle.ToInt64() : 0,
      cpScreen.X, cpScreen.Y, childPanel.Width, childPanel.Height,
      IsControlReady(childPanelButton) ? childPanelButton.Handle.ToInt64() : 0,
      cpButtonPoint.X, cpButtonPoint.Y,
      IsControlReady(childPanelInput) ? childPanelInput.Handle.ToInt64() : 0,
      cpInputPoint.X, cpInputPoint.Y,
      childPanelClicks, Escape(childPanelInput.Text));

    sb.AppendFormat(CultureInfo.InvariantCulture, ",\"ownedDialogOpen\":{0},\"ownedDialogHwnd\":{1},\"ownedDialogX\":{2},\"ownedDialogY\":{3},\"ownedDialogWidth\":{4},\"ownedDialogHeight\":{5},\"ownedDialogButtonHwnd\":{6},\"ownedDialogButtonX\":{7},\"ownedDialogButtonY\":{8},\"ownedDialogInputHwnd\":{9},\"ownedDialogInputX\":{10},\"ownedDialogInputY\":{11},\"ownedDialogCloseHwnd\":{12},\"ownedDialogCloseX\":{13},\"ownedDialogCloseY\":{14},\"ownedDialogClicks\":{15},\"ownedDialogText\":\"{16}\",\"ownedDialogHasPassword\":{17}",
      owned.Open ? "true" : "false", owned.Hwnd, owned.X, owned.Y, owned.Width, owned.Height,
      owned.ButtonHwnd, owned.ButtonX, owned.ButtonY,
      owned.InputHwnd, owned.InputX, owned.InputY,
      owned.CloseHwnd, owned.CloseX, owned.CloseY,
      owned.Clicks, Escape(owned.Text), owned.HasPassword ? "true" : "false");

    sb.AppendFormat(CultureInfo.InvariantCulture, ",\"secondWindowOpen\":{0},\"secondWindowHwnd\":{1},\"secondWindowX\":{2},\"secondWindowY\":{3},\"secondWindowWidth\":{4},\"secondWindowHeight\":{5},\"secondWindowButtonHwnd\":{6},\"secondWindowButtonX\":{7},\"secondWindowButtonY\":{8},\"secondWindowInputHwnd\":{9},\"secondWindowInputX\":{10},\"secondWindowInputY\":{11},\"secondWindowClicks\":{12},\"secondWindowText\":\"{13}\"",
      second.Open ? "true" : "false", second.Hwnd, second.X, second.Y, second.Width, second.Height,
      second.ButtonHwnd, second.ButtonX, second.ButtonY,
      second.InputHwnd, second.InputX, second.InputY,
      second.Clicks, Escape(second.Text));

#if CAPTION
    sb.Append(CaptionProbe());
#endif
    sb.Append('}');

    try {
      File.WriteAllText(path, sb.ToString(), new UTF8Encoding(false));
    } catch (IOException) {
    }
  }

  sealed class OwnedDialogForm : Form {
    readonly DesktopFixture host;
    readonly Button dlgButton = new Button();
    readonly TextBox dlgInput = new TextBox();
    readonly Button dlgClose = new Button();
    TextBox dlgPassword;
    int dlgClicks;
    bool openFlag;

    protected override CreateParams CreateParams {
      get {
        CreateParams cp = base.CreateParams;
        cp.Style |= unchecked((int)0x80000000); // WS_POPUP so GetParent/GA_ROOTOWNER resolves to Owner
        return cp;
      }
    }

    public OwnedDialogForm(DesktopFixture host, bool withPassword) {
      this.host = host;
      Text = "DSH Owned Dialog Fixture";
      Name = "OwnedDialogFixture";
      AutoScaleMode = AutoScaleMode.None;
      StartPosition = FormStartPosition.Manual;
      Location = new Point(5, 100);
      Size = new Size(240, 220);
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MaximizeBox = false;
      MinimizeBox = false;
      ShowInTaskbar = false;
      Font = new Font("Microsoft YaHei UI", 9.5f);
      BackColor = Color.FromArgb(255, 245, 235);

      var title = new Label {
        Text = "Owned 模态弹窗",
        Location = new Point(12, 10),
        AutoSize = true
      };
      Controls.Add(title);

      dlgButton.Name = "ownedDialogButton";
      dlgButton.Text = "弹窗计数";
      dlgButton.AccessibleName = "弹窗计数";
      dlgButton.SetBounds(12, 36, 196, 32);
      dlgButton.Click += (s, e) => { dlgClicks++; PushSnapshot(); };
      Controls.Add(dlgButton);

      dlgInput.Name = "ownedDialogInput";
      dlgInput.AccessibleName = "弹窗输入框";
      dlgInput.SetBounds(12, 76, 196, 26);
      dlgInput.TextChanged += (s, e) => PushSnapshot();
      Controls.Add(dlgInput);

      dlgClose.Name = "ownedDialogClose";
      dlgClose.Text = "关闭弹窗";
      dlgClose.AccessibleName = "关闭弹窗";
      dlgClose.SetBounds(12, 112, 94, 30);
      dlgClose.Click += (s, e) => Close();
      Controls.Add(dlgClose);

      if (withPassword) {
        AddPasswordControl();
      }

      Shown += (s, e) => { openFlag = true; PushSnapshot(); };
      LocationChanged += (s, e) => { if (openFlag) PushSnapshot(); };
      SizeChanged += (s, e) => { if (openFlag) PushSnapshot(); };
      FormClosed += (s, e) => {
        openFlag = false;
        host.UpdateOwnedSnapshot(new WindowSnapshot {
          Open = false,
          Clicks = dlgClicks,
          Text = dlgInput.Text,
          HasPassword = dlgPassword != null
        });
      };
    }

    public void EnsurePasswordField() {
      if (IsDisposed || Disposing) return;
      AddPasswordControl();
      if (openFlag) PushSnapshot();
    }

    void AddPasswordControl() {
      if (dlgPassword != null) return;
      dlgPassword = new TextBox {
        Name = "ownedDialogPassword",
        AccessibleName = "Owned dialog password",
        UseSystemPasswordChar = true,
        Text = "LocalDialogSecret"
      };
      dlgPassword.SetBounds(114, 114, 94, 26);
      Controls.Add(dlgPassword);
    }

    void PushSnapshot() {
      if (!openFlag || IsDisposed || Disposing || !IsHandleCreated) return;
      var btnPt = SafeCenterScreenPoint(dlgButton);
      var inpPt = SafeCenterScreenPoint(dlgInput);
      var clsPt = SafeCenterScreenPoint(dlgClose);
      host.UpdateOwnedSnapshot(new WindowSnapshot {
        Open = true,
        Hwnd = Handle.ToInt64(),
        X = Left,
        Y = Top,
        Width = Width,
        Height = Height,
        ButtonHwnd = IsControlReady(dlgButton) ? dlgButton.Handle.ToInt64() : 0,
        ButtonX = btnPt.X,
        ButtonY = btnPt.Y,
        InputHwnd = IsControlReady(dlgInput) ? dlgInput.Handle.ToInt64() : 0,
        InputX = inpPt.X,
        InputY = inpPt.Y,
        CloseHwnd = IsControlReady(dlgClose) ? dlgClose.Handle.ToInt64() : 0,
        CloseX = clsPt.X,
        CloseY = clsPt.Y,
        Clicks = dlgClicks,
        Text = dlgInput.Text,
        HasPassword = dlgPassword != null
      });
    }
  }

  sealed class SecondTopLevelForm : Form {
    readonly DesktopFixture host;
    readonly Button secButton = new Button();
    readonly TextBox secInput = new TextBox();
    int secClicks;
    bool openFlag;

    public SecondTopLevelForm(DesktopFixture host) {
      this.host = host;
      Text = "DSH Second Window Fixture";
      Name = "SecondWindowFixture";
      AutoScaleMode = AutoScaleMode.None;
      StartPosition = FormStartPosition.Manual;
      Location = new Point(5, 340);
      Size = new Size(240, 220);
      FormBorderStyle = FormBorderStyle.Sizable;
      ShowInTaskbar = true;
      Owner = null;
      Font = new Font("Microsoft YaHei UI", 9.5f);
      BackColor = Color.FromArgb(236, 250, 240);

      var title = new Label {
        Text = "同进程独立顶层窗口",
        Location = new Point(12, 10),
        AutoSize = true
      };
      Controls.Add(title);

      secButton.Name = "secondWindowButton";
      secButton.Text = "第二窗口计数";
      secButton.AccessibleName = "第二窗口计数";
      secButton.SetBounds(12, 36, 196, 32);
      secButton.Click += (s, e) => { secClicks++; PushSnapshot(); };
      Controls.Add(secButton);

      secInput.Name = "secondWindowInput";
      secInput.AccessibleName = "第二窗口输入框";
      secInput.SetBounds(12, 76, 196, 26);
      secInput.TextChanged += (s, e) => PushSnapshot();
      Controls.Add(secInput);

      Shown += (s, e) => { openFlag = true; PushSnapshot(); };
      LocationChanged += (s, e) => { if (openFlag) PushSnapshot(); };
      SizeChanged += (s, e) => { if (openFlag) PushSnapshot(); };
      FormClosed += (s, e) => {
        openFlag = false;
        host.UpdateSecondSnapshot(new WindowSnapshot {
          Open = false,
          Clicks = secClicks,
          Text = secInput.Text
        });
        Application.ExitThread();
      };
    }

    void PushSnapshot() {
      if (!openFlag || IsDisposed || Disposing || !IsHandleCreated) return;
      var btnPt = SafeCenterScreenPoint(secButton);
      var inpPt = SafeCenterScreenPoint(secInput);
      host.UpdateSecondSnapshot(new WindowSnapshot {
        Open = true,
        Hwnd = Handle.ToInt64(),
        X = Left,
        Y = Top,
        Width = Width,
        Height = Height,
        ButtonHwnd = IsControlReady(secButton) ? secButton.Handle.ToInt64() : 0,
        ButtonX = btnPt.X,
        ButtonY = btnPt.Y,
        InputHwnd = IsControlReady(secInput) ? secInput.Handle.ToInt64() : 0,
        InputX = inpPt.X,
        InputY = inpPt.Y,
        Clicks = secClicks,
        Text = secInput.Text
      });
    }
  }
}
