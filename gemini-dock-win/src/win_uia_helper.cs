using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using UIAutomationClient;

/// <summary>
/// GeminiDock-Win native UI Automation helper (C# 5 / .NET Framework 4.x).
/// Strictly background-only: uses CUIAutomation8 (IUIAutomation2) with AutoSetFocus = 0,
/// zero foreground activation, zero pointer motion, and zero clipboard access.
///
/// Subcommands:
///   check
///   ensure-background
///   new-chat [--mode chat|task]
///   select-model --mode chat|task --model neon|carbon [--new-chat true|false]
///   dispatch --prompt-file <path> --new-chat true|false [--session-url <url>] --mode chat|task --model neon|carbon [--dry-run true|false]
///   poll --session-url <url> --expected-turn <n> [--max-chars <n>]
///   list-sessions
///   open-session --session-url <url>
///   stop
///
/// Exit codes:
///   0  : success
///   1  : unexpected error
///   2  : invalid arguments
///   11 : Gemini.exe window not found or minimized
///   12 : mode/model verification failed (hard gate; never silently downgrades)
///   14 : input/navigation/draft/popup guard or submit failure
///   18 : active generation in progress (Stop button visible)
/// </summary>
class GeminiUiaHelper
{
    private const int DWMWA_CLOAKED = 14;
    private const uint WM_NULL = 0x0000;
    private const int SW_SHOWNOACTIVATE = 4;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint DESKTOP_ALL_ACCESS = 0x01FF;
    private const string ISOLATED_DESKTOP_NAME = "GeminiDockBg";

    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);

    private const int ERR_ARGS = 2;
    private const int ERR_NO_WINDOW = 11;
    private const int ERR_MODEL_UNVERIFIED = 12;
    private const int ERR_INPUT_SUBMIT = 14;
    private const int ERR_BUSY = 18;

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    private static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X, Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINDOWPLACEMENT
    {
        public int length, flags, showCmd;
        public POINT ptMinPosition, ptMaxPosition;
        public RECT rcNormalPosition;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetThreadDesktop(IntPtr hDesktop);

    [DllImport("user32.dll")]
    private static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

    private static readonly Regex SessionUrlRegex = new Regex(
        @"^https://gemini\.google\.com/(?:u/[0-9]+/)?(?:app|gem)/[A-Za-z0-9_/-]+$",
        RegexOptions.Compiled
    );

    private static readonly Regex NewChatLandingUrlRegex = new Regex(
        @"^https://gemini\.google\.com/(?:u/[0-9]+/)?app/?(?:\?.*)?$",
        RegexOptions.Compiled | RegexOptions.IgnoreCase
    );

    private static readonly Regex AgentUrlRegex = new Regex(
        @"^https://gemini\.google\.com/(?:u/[0-9]+/)?agent(?:/.*|\?.*)?$",
        RegexOptions.Compiled | RegexOptions.IgnoreCase
    );

    private static readonly Regex AnyGeminiDocUrlRegex = new Regex(
        @"^https://gemini\.google\.com/",
        RegexOptions.Compiled | RegexOptions.IgnoreCase
    );

    private static readonly Regex WhitespaceRegex = new Regex(@"\s+", RegexOptions.Compiled);

    private static readonly string[] TaskBtnNames = { "任务", "Task", "Tasks" };
    private static readonly string[] ChatBtnNames = { "对话", "Chat" };
    private static readonly string[] NewChatNames = { "发起新对话", "New chat", "发起新任务", "New task" };
    private static readonly string[] SendBtnNames = { "发送", "发送消息", "Send", "Send message", "Submit", "提交" };
    private static readonly string[] StopBtnNames = { "停止回答", "停止生成", "停止", "Stop response", "Stop generating", "Stop" };
    private static readonly string[] StopConfirmBtnNames = { "是，取消", "Yes, cancel", "确认取消", "Confirm cancel" };
    private static readonly string[] CopyPromptNames = { "复制提示", "Copy prompt" };
    private static readonly string[] ReplyMarkers = { "Gemini 说", "Gemini said" };
    private static readonly string[] GoodResponseNames = { "答得好", "Good response" };
    private static readonly string[] OpenSidebarNames = { "打开边栏", "Open sidebar", "Expand menu", "展开菜单" };
    private static readonly string[] CloseSidebarNames = { "关闭边栏", "Close sidebar", "Collapse menu", "收起菜单" };
    private static readonly string[] ModePickerMarkers = { "打开模式选择器", "Open mode picker", "mode picker" };
    private static readonly string[] TaskPlaceholders = { "描述任务", "接着提问", "继续提问", "接下来做什么", "Describe a task", "Describe your task", "Ask a follow-up", "Follow up" };
    private static readonly string[] BlankPlaceholders = { "描述任务", "接着提问", "继续提问", "接下来做什么", "Describe a task", "Describe your task", "Ask a follow-up", "Follow up", "问问 Gemini", "Ask Gemini", "输入 @ 可使用关联应用、skill 等更多功能" };
    private static readonly string[] BlankPlaceholderPrefixes = { "输入 @ 可使用", "Type @ to " };
    private static readonly string[] FolderBtnNames = { "文件夹", "已连接文件夹", "Folder", "Folders", "Connected folder" };
    private static readonly string[] CaptchaMarkers = { "reCAPTCHA", "人机身份验证", "证明您不是机器人", "verify you are human", "I'm not a robot", "unusual traffic" };
    private static readonly string[] AuthWallMarkers = { "登录 Google 账号", "使用 Google 账号登录", "选择账号", "Sign in to Gemini", "Sign in with Google", "Choose an account" };
    private static readonly string[] RateLimitMarkers = { "已达到上限", "达到使用限制", "请求过多", "请稍后再试", "已超出配额", "You've reached your limit", "reached your usage limit", "Too many requests", "Try again later", "rate limit", "quota exceeded" };

    private sealed class WindowTarget
    {
        public IntPtr Hwnd;
        public int Pid;
        public bool Minimized;
        public int Cloaked;
        public bool IsIsolatedDesktop;
        public IntPtr HDesk;

        public string DesktopMode
        {
            get
            {
                if (IsIsolatedDesktop) return "isolated_desktop";
                if (Minimized) return "minimized";
                if (Cloaked == 2) return "virtual_desktop";
                if (Hwnd != IntPtr.Zero && GetForegroundWindow() == Hwnd) return "visible";
                return "background_bottom";
            }
        }

        public void DisposeDesktop()
        {
            if (HDesk != IntPtr.Zero)
            {
                try { CloseDesktop(HDesk); } catch { }
                HDesk = IntPtr.Zero;
            }
        }
    }

    private sealed class NodeSnapshot
    {
        public int ControlType;
        public string Name;
        public string ClassName;
        public bool IsEnabled;
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length == 0)
        {
            WriteJsonError(ERR_ARGS, "Missing subcommand. Expected: check | ensure-background | new-chat | select-model | dispatch | poll | list-sessions | open-session | stop", false);
            return ERR_ARGS;
        }

        string cmd = args[0].ToLowerInvariant();
        var opts = ParseOptions(args, 1);

        try
        {
            switch (cmd)
            {
                case "check":
                    return CmdCheck();
                case "ensure-background":
                    return CmdEnsureBackground();
                case "new-chat":
                    return CmdNewChat(GetStr(opts, "mode", ""));
                case "select-model":
                    return CmdSelectModel(
                        GetStr(opts, "mode", "chat"),
                        GetStr(opts, "model", ""),
                        GetBool(opts, "new-chat", false)
                    );
                case "dispatch":
                    return CmdDispatch(
                        GetStr(opts, "prompt-file", ""),
                        GetBool(opts, "new-chat", true),
                        GetStr(opts, "session-url", ""),
                        GetStr(opts, "mode", "chat"),
                        GetStr(opts, "model", ""),
                        GetBool(opts, "dry-run", false)
                    );
                case "poll":
                    return CmdPoll(
                        GetStr(opts, "session-url", ""),
                        GetInt(opts, "expected-turn", 1),
                        GetInt(opts, "max-chars", 32000)
                    );
                case "list-sessions":
                    return CmdListSessions();
                case "open-session":
                    return CmdOpenSession(GetStr(opts, "session-url", ""));
                case "stop":
                    return CmdStop();
                default:
                    WriteJsonError(ERR_ARGS, "Unknown subcommand: " + cmd, false);
                    return ERR_ARGS;
            }
        }
        catch (Exception ex)
        {
            WriteJsonError(1, ex.GetType().Name + ": " + ex.Message, false);
            return 1;
        }
    }

    private static IUIAutomation2 CreateUiaNoFocus()
    {
        IUIAutomation2 uia = new CUIAutomation8();
        uia.AutoSetFocus = 0;
        return uia;
    }

    private static int RunOnTargetDesktop(WindowTarget target, Func<int> action)
    {
        if (!target.IsIsolatedDesktop || target.HDesk == IntPtr.Zero)
        {
            return action();
        }
        int rc = 1;
        Exception captured = null;
        var th = new Thread(delegate()
        {
            try
            {
                if (!SetThreadDesktop(target.HDesk))
                {
                    captured = new InvalidOperationException("SetThreadDesktop failed with Win32 error " + Marshal.GetLastWin32Error());
                    return;
                }
                rc = action();
            }
            catch (Exception ex)
            {
                captured = ex;
            }
        });
        th.SetApartmentState(ApartmentState.MTA);
        th.Start();
        th.Join();
        if (captured != null) throw captured;
        return rc;
    }

    private static bool TryFindGeminiWindow(out WindowTarget target)
    {
        target = null;
        var pids = new HashSet<uint>();
        Process[] procs = Process.GetProcessesByName("Gemini");
        try
        {
            foreach (var p in procs)
            {
                pids.Add((uint)p.Id);
                if (p.MainWindowHandle != IntPtr.Zero && target == null)
                {
                    IntPtr hwnd = p.MainWindowHandle;
                    int cloaked = 0;
                    DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, 4);
                    target = new WindowTarget
                    {
                        Hwnd = hwnd,
                        Pid = p.Id,
                        Minimized = IsIconic(hwnd),
                        Cloaked = cloaked,
                        IsIsolatedDesktop = false,
                        HDesk = IntPtr.Zero
                    };
                }
            }
        }
        finally
        {
            foreach (var p in procs)
            {
                try { p.Dispose(); } catch { }
            }
        }

        if (target != null) return true;
        if (pids.Count == 0) return false;

        // Fallback probe: check if Gemini.exe is running on the optional isolated Win32 desktop.
        IntPtr hDesk = OpenDesktop(ISOLATED_DESKTOP_NAME, 0, false, DESKTOP_ALL_ACCESS);
        if (hDesk != IntPtr.Zero)
        {
            IntPtr foundHwnd = IntPtr.Zero;
            int foundPid = 0;
            EnumDesktopWindows(hDesk, delegate(IntPtr h, IntPtr lp)
            {
                if (!IsWindowVisible(h)) return true;
                uint wpid = 0;
                GetWindowThreadProcessId(h, out wpid);
                if (!pids.Contains(wpid)) return true;
                var sb = new StringBuilder(128);
                GetWindowText(h, sb, 128);
                if (sb.Length > 0)
                {
                    foundHwnd = h;
                    foundPid = (int)wpid;
                    return false;
                }
                return true;
            }, IntPtr.Zero);

            if (foundHwnd != IntPtr.Zero)
            {
                target = new WindowTarget
                {
                    Hwnd = foundHwnd,
                    Pid = foundPid,
                    Minimized = IsIconic(foundHwnd),
                    Cloaked = 0,
                    IsIsolatedDesktop = true,
                    HDesk = hDesk
                };
                return true;
            }
            CloseDesktop(hDesk);
        }

        return false;
    }

    private static IUIAutomationElement GetRoot(IUIAutomation2 uia, IntPtr hwnd)
    {
        var root = uia.ElementFromHandle(hwnd);
        var condBtn = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_ButtonControlTypeId);
        var btns = root.FindAll(TreeScope.TreeScope_Descendants, condBtn);
        if (btns == null || btns.Length <= 5)
        {
            Thread.Sleep(150);
        }
        return root;
    }

    private static void MeasureGeminiMemory(out double totalMb, out int procCount)
    {
        long totalBytes = 0;
        procCount = 0;
        foreach (var p in Process.GetProcessesByName("Gemini"))
        {
            procCount++;
            try { totalBytes += p.WorkingSet64; } catch { }
            finally { try { p.Dispose(); } catch { } }
        }
        totalMb = Math.Round(totalBytes / (1024.0 * 1024.0), 1);
    }

    private static string SafeName(IUIAutomationElement el)
    {
        if (el == null) return "";
        try { return el.CurrentName ?? ""; } catch { return ""; }
    }

    private static string SafeClass(IUIAutomationElement el)
    {
        if (el == null) return "";
        try { return el.CurrentClassName ?? ""; } catch { return ""; }
    }

    private static string SafeValue(IUIAutomationElement el)
    {
        if (el == null) return "";
        try
        {
            object obj = el.GetCurrentPattern(UIA_PatternIds.UIA_ValuePatternId);
            if (obj == null) return "";
            return ((IUIAutomationValuePattern)obj).CurrentValue ?? "";
        }
        catch
        {
            return "";
        }
    }

    private static bool IsEnabled(IUIAutomationElement el)
    {
        if (el == null) return false;
        try { return el.CurrentIsEnabled != 0; } catch { return false; }
    }

    private static string NormalizeCompact(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        return WhitespaceRegex.Replace(s, "");
    }

    private static bool IsValidSessionUrl(string url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        if (url.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
        return SessionUrlRegex.IsMatch(url.Trim());
    }

    private static bool IsNewChatLandingUrl(string url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        return NewChatLandingUrlRegex.IsMatch(url.Trim());
    }

    private static bool IsAgentUrl(string url)
    {
        if (string.IsNullOrEmpty(url)) return false;
        return AgentUrlRegex.IsMatch(url.Trim());
    }

    private static IUIAutomationElement FindNewChatNavElement(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var byName = FindHyperlinkOrButtonByNames(uia, root, NewChatNames);
        if (byName != null) return byName;

        // Fallback: match sidebar Hyperlink pointing directly to https://gemini.google.com/app
        var condLink = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_HyperlinkControlTypeId);
        var links = root.FindAll(TreeScope.TreeScope_Descendants, condLink);
        if (links != null)
        {
            for (int i = 0; i < links.Length; i++)
            {
                var el = links.GetElement(i);
                string val = SafeValue(el).Trim();
                if (IsNewChatLandingUrl(val)) return el;
            }
        }
        return null;
    }

    private static bool IsOnCleanNewChatLanding(IUIAutomation2 uia, IUIAutomationElement root)
    {
        string curUrl = GetCurrentDocumentUrl(uia, root);
        if (!IsNewChatLandingUrl(curUrl)) return false;
        var ed = FindEditor(uia, root);
        if (ed == null || !IsEditorBlank(ed)) return false;
        var cBtn = FindButtonByNames(uia, root, ChatBtnNames, false);
        var tBtn = FindButtonByNames(uia, root, TaskBtnNames, false);
        var picker = FindModePickerButton(uia, root);
        int pc = CountButtonsByNames(uia, root, CopyPromptNames);
        return (pc == 0 || cBtn != null || tBtn != null) && (cBtn != null || tBtn != null || picker != null);
    }

    private static string GetCurrentDocumentUrl(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var condDoc = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_DocumentControlTypeId);
        var docs = root.FindAll(TreeScope.TreeScope_Descendants, condDoc);
        if (docs == null) return "";
        string fallback = "";
        for (int i = 0; i < docs.Length; i++)
        {
            string val = SafeValue(docs.GetElement(i)).Trim();
            if (IsValidSessionUrl(val)) return val;
            if (string.IsNullOrEmpty(fallback) && AnyGeminiDocUrlRegex.IsMatch(val)) fallback = val;
        }
        return fallback;
    }

    private static IUIAutomationElement FindEditor(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var cond = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_EditControlTypeId);
        var edits = root.FindAll(TreeScope.TreeScope_Descendants, cond);
        if (edits == null) return null;
        for (int i = 0; i < edits.Length; i++)
        {
            var el = edits.GetElement(i);
            string cls = SafeClass(el);
            string name = SafeName(el);
            if (cls.IndexOf("ql-editor", StringComparison.OrdinalIgnoreCase) >= 0
                || name.IndexOf("Gemini", StringComparison.OrdinalIgnoreCase) >= 0
                || name.IndexOf("提示", StringComparison.OrdinalIgnoreCase) >= 0
                || name.IndexOf("prompt", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return el;
            }
        }
        return null;
    }

    private static IUIAutomationElement FindButtonByNames(IUIAutomation2 uia, IUIAutomationElement root, string[] names, bool substringMatch)
    {
        var cond = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_ButtonControlTypeId);
        var btns = root.FindAll(TreeScope.TreeScope_Descendants, cond);
        if (btns == null) return null;
        for (int i = 0; i < btns.Length; i++)
        {
            var el = btns.GetElement(i);
            string nm = SafeName(el).Trim();
            if (string.IsNullOrEmpty(nm)) continue;
            foreach (var target in names)
            {
                if (!substringMatch && string.Equals(nm, target, StringComparison.OrdinalIgnoreCase))
                    return el;
                if (substringMatch && nm.IndexOf(target, StringComparison.OrdinalIgnoreCase) >= 0)
                    return el;
            }
        }
        return null;
    }

    private static IUIAutomationElement FindHyperlinkOrButtonByNames(IUIAutomation2 uia, IUIAutomationElement root, string[] names)
    {
        var c1 = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_HyperlinkControlTypeId);
        var c2 = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_ButtonControlTypeId);
        var cond = uia.CreateOrCondition(c1, c2);
        var els = root.FindAll(TreeScope.TreeScope_Descendants, cond);
        if (els == null) return null;
        for (int i = 0; i < els.Length; i++)
        {
            var el = els.GetElement(i);
            string nm = SafeName(el).Trim();
            foreach (var target in names)
            {
                if (string.Equals(nm, target, StringComparison.OrdinalIgnoreCase))
                    return el;
            }
        }
        return null;
    }

    private static int CountButtonsByNames(IUIAutomation2 uia, IUIAutomationElement root, string[] names)
    {
        var cond = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_ButtonControlTypeId);
        var btns = root.FindAll(TreeScope.TreeScope_Descendants, cond);
        if (btns == null) return 0;
        int count = 0;
        for (int i = 0; i < btns.Length; i++)
        {
            string nm = SafeName(btns.GetElement(i)).Trim();
            if (ArrayContainsIgnoreCase(names, nm)) count++;
        }
        return count;
    }

    private static string GetToggleState(IUIAutomationElement btn)
    {
        if (btn == null) return "missing";
        try
        {
            var obj = btn.GetCurrentPattern(UIA_PatternIds.UIA_TogglePatternId);
            if (obj == null) return "no_toggle";
            var tp = (IUIAutomationTogglePattern)obj;
            switch (tp.CurrentToggleState)
            {
                case ToggleState.ToggleState_On: return "on";
                case ToggleState.ToggleState_Off: return "off";
                default: return "indeterminate";
            }
        }
        catch
        {
            return "error";
        }
    }

    private static bool IsTaskPlaceholder(string text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        foreach (var p in TaskPlaceholders)
        {
            if (text.IndexOf(p, StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        return false;
    }

    private static bool IsBlankPlaceholder(string text)
    {
        string trimmed = (text ?? "").Trim();
        if (string.IsNullOrEmpty(trimmed)) return true;
        foreach (var p in BlankPlaceholders)
        {
            if (string.Equals(trimmed, p, StringComparison.OrdinalIgnoreCase)) return true;
        }
        foreach (var prefix in BlankPlaceholderPrefixes)
        {
            if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    private static bool IsEditorBlank(IUIAutomationElement ed)
    {
        if (ed == null) return false;
        string cls = SafeClass(ed);
        if (!string.IsNullOrEmpty(cls)
            && (" " + cls + " ").IndexOf(" ql-blank ", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            return true;
        }
        return IsBlankPlaceholder(SafeValue(ed));
    }

    private static bool HasDraft(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var sendBtn = FindButtonByNames(uia, root, SendBtnNames, false);
        if (sendBtn != null && IsEnabled(sendBtn)) return true;
        var ed = FindEditor(uia, root);
        if (ed != null && !IsEditorBlank(ed)) return true;
        return false;
    }

    private static bool HasPopupDialog(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var condWin = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_WindowControlTypeId);
        var wins = root.FindAll(TreeScope.TreeScope_Descendants, condWin);
        return wins != null && wins.Length > 0;
    }

    private static IUIAutomationElement FindModePickerButton(IUIAutomation2 uia, IUIAutomationElement root)
    {
        return FindButtonByNames(uia, root, ModePickerMarkers, true);
    }

    private static string ParseModelNameFromPickerText(string pickerText)
    {
        if (string.IsNullOrEmpty(pickerText)) return "";
        if (pickerText.IndexOf("Carbon", StringComparison.OrdinalIgnoreCase) >= 0) return "Carbon";
        if (pickerText.IndexOf("Neon", StringComparison.OrdinalIgnoreCase) >= 0) return "Neon";
        if (pickerText.IndexOf("Helium", StringComparison.OrdinalIgnoreCase) >= 0) return "Helium";
        if (pickerText.IndexOf("自动", StringComparison.OrdinalIgnoreCase) >= 0 || pickerText.IndexOf("Auto", StringComparison.OrdinalIgnoreCase) >= 0) return "Auto";
        var m = Regex.Match(pickerText, "“([^”]+)”");
        if (m.Success) return m.Groups[1].Value.Trim();
        var m2 = Regex.Match(pickerText, @"currently\s+(.+)$", RegexOptions.IgnoreCase);
        if (m2.Success) return m2.Groups[1].Value.Trim();
        return "";
    }

    private static string NormalizeTargetModel(string raw)
    {
        string s = (raw ?? "").Trim().ToLowerInvariant();
        if (s == "neon") return "Neon";
        if (s == "carbon") return "Carbon";
        if (s == "helium") return "Helium";
        if (s == "auto") return "Auto";
        return "";
    }

    private static string NormalizeTargetMode(string raw)
    {
        string s = (raw ?? "chat").Trim().ToLowerInvariant();
        if (s == "chat") return "chat";
        if (s == "task") return "task";
        return "";
    }

    private static string DetectActiveMode(IUIAutomation2 uia, IUIAutomationElement root)
    {
        if (IsAgentUrl(GetCurrentDocumentUrl(uia, root))) return "agent";
        var chatBtn = FindButtonByNames(uia, root, ChatBtnNames, false);
        var taskBtn = FindButtonByNames(uia, root, TaskBtnNames, false);
        string cSt = GetToggleState(chatBtn);
        string tSt = GetToggleState(taskBtn);
        if (tSt == "on") return "task";
        if (cSt == "on") return "chat";
        var ed = FindEditor(uia, root);
        string val = SafeValue(ed).Trim();
        if (IsTaskPlaceholder(val)) return "task";
        if (FindButtonByNames(uia, root, FolderBtnNames, false) != null) return "task";
        if (val.IndexOf("问问 Gemini", StringComparison.OrdinalIgnoreCase) >= 0 || val.IndexOf("Ask Gemini", StringComparison.OrdinalIgnoreCase) >= 0) return "chat";
        return "unknown";
    }

    private static bool WaitForPageReadyInternal(IUIAutomation2 uia, IUIAutomationElement root, IntPtr hwnd, int maxWaitMs, out bool waitedForReload)
    {
        waitedForReload = false;
        if (FindEditor(uia, root) != null || FindButtonByNames(uia, root, TaskBtnNames, false) != null || FindHyperlinkOrButtonByNames(uia, root, NewChatNames) != null)
            return true;

        waitedForReload = true;
        var sw = Stopwatch.StartNew();
        long lastPokeMs = -3000;
        while (sw.ElapsedMilliseconds < maxWaitMs)
        {
            if (sw.ElapsedMilliseconds - lastPokeMs >= 2000)
            {
                try { PostMessage(hwnd, WM_NULL, IntPtr.Zero, IntPtr.Zero); } catch { }
                lastPokeMs = sw.ElapsedMilliseconds;
            }
            Thread.Sleep(200);
            if (FindEditor(uia, root) != null || FindButtonByNames(uia, root, TaskBtnNames, false) != null || FindHyperlinkOrButtonByNames(uia, root, NewChatNames) != null)
            {
                Thread.Sleep(300);
                return true;
            }
        }
        return false;
    }

    private static bool TryInvokeElement(IUIAutomationElement el)
    {
        if (el == null) return false;
        try
        {
            object invObj = el.GetCurrentPattern(UIA_PatternIds.UIA_InvokePatternId);
            if (invObj != null)
            {
                ((IUIAutomationInvokePattern)invObj).Invoke();
                return true;
            }
        }
        catch { }
        return false;
    }

    private static bool TryToggleOrInvoke(IUIAutomationElement el)
    {
        if (el == null) return false;
        try
        {
            object tpObj = el.GetCurrentPattern(UIA_PatternIds.UIA_TogglePatternId);
            if (tpObj != null)
            {
                ((IUIAutomationTogglePattern)tpObj).Toggle();
                return true;
            }
        }
        catch { }
        return TryInvokeElement(el);
    }

    private static bool IsSidebarOpen(IUIAutomation2 uia, IUIAutomationElement root)
    {
        if (FindButtonByNames(uia, root, CloseSidebarNames, false) != null) return true;
        var condLink = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_HyperlinkControlTypeId);
        var links = root.FindAll(TreeScope.TreeScope_Descendants, condLink);
        if (links != null)
        {
            for (int i = 0; i < links.Length; i++)
            {
                if (IsValidSessionUrl(SafeValue(links.GetElement(i)).Trim())) return true;
            }
        }
        return false;
    }

    private static bool EnsureSidebarOpen(IUIAutomation2 uia, IUIAutomationElement root)
    {
        if (IsSidebarOpen(uia, root)) return true;
        var openBtn = FindButtonByNames(uia, root, OpenSidebarNames, false);
        if (openBtn == null) return false;

        try
        {
            object epObj = openBtn.GetCurrentPattern(UIA_PatternIds.UIA_ExpandCollapsePatternId);
            if (epObj != null) ((IUIAutomationExpandCollapsePattern)epObj).Expand();
            else TryToggleOrInvoke(openBtn);
        }
        catch
        {
            TryToggleOrInvoke(openBtn);
        }

        for (int i = 0; i < 15; i++)
        {
            Thread.Sleep(120);
            if (IsSidebarOpen(uia, root)) return true;
        }
        // Retry once via Invoke if Expand did not toggle
        openBtn = FindButtonByNames(uia, root, OpenSidebarNames, false);
        if (openBtn != null && TryInvokeElement(openBtn))
        {
            for (int i = 0; i < 15; i++)
            {
                Thread.Sleep(120);
                if (IsSidebarOpen(uia, root)) return true;
            }
        }
        return IsSidebarOpen(uia, root);
    }

    private static bool NavigateToCleanNewChat(IUIAutomation2 uia, IUIAutomationElement root, int maxWaitMs)
    {
        if (IsOnCleanNewChatLanding(uia, root))
        {
            return true;
        }

        EnsureSidebarOpen(uia, root);
        for (int attempt = 0; attempt < 2; attempt++)
        {
            var newChatEl = FindNewChatNavElement(uia, root);
            if (newChatEl == null) return false;
            if (!TryInvokeElement(newChatEl)) return false;

            var sw = Stopwatch.StartNew();
            int waitLimit = attempt == 0 ? Math.Min(5000, maxWaitMs) : maxWaitMs;
            while (sw.ElapsedMilliseconds < waitLimit)
            {
                Thread.Sleep(120);
                if (IsOnCleanNewChatLanding(uia, root))
                {
                    // Wait briefly for mode picker to finish mounting after route change.
                    for (int mp = 0; mp < 15 && FindModePickerButton(uia, root) == null; mp++)
                    {
                        Thread.Sleep(100);
                    }
                    return true;
                }
            }
        }
        return IsOnCleanNewChatLanding(uia, root);
    }

    private static bool EnsureConversationMode(IUIAutomation2 uia, IUIAutomationElement root, string targetMode, bool isNewChat, out string activeMode, out string detail)
    {
        activeMode = DetectActiveMode(uia, root);
        detail = "already_" + activeMode;
        if (string.IsNullOrEmpty(targetMode)) return true;

        var targetNames = targetMode == "task" ? TaskBtnNames : ChatBtnNames;
        var btn = FindButtonByNames(uia, root, targetNames, false);
        if (btn == null && isNewChat)
        {
            for (int w = 0; w < 20 && btn == null; w++)
            {
                Thread.Sleep(100);
                btn = FindButtonByNames(uia, root, targetNames, false);
            }
        }
        if (btn == null)
        {
            if (isNewChat)
            {
                activeMode = DetectActiveMode(uia, root);
                detail = targetMode + "_toggle_button_missing_on_new_chat";
                return false;
            }
            // Inside an existing conversation thread, the landing Chat/Task segmented toggle is absent.
            for (int w = 0; w < 5 && activeMode == "unknown"; w++)
            {
                Thread.Sleep(80);
                activeMode = DetectActiveMode(uia, root);
            }
            if (targetMode == "task")
            {
                if (activeMode == "task")
                {
                    detail = "thread_mode_confirmed_task";
                    return true;
                }
                detail = "existing_thread_not_in_task_mode";
                return false;
            }
            if (activeMode != "task")
            {
                activeMode = "chat";
                detail = "thread_mode_confirmed_chat";
                return true;
            }
            detail = "existing_thread_is_task_mode";
            return false;
        }

        if (GetToggleState(btn) == "on")
        {
            activeMode = targetMode;
            detail = "already_on";
            return true;
        }

        for (int round = 0; round < 2; round++)
        {
            var curBtn = round == 0 ? btn : FindButtonByNames(uia, root, targetNames, false);
            if (curBtn == null) break;
            if (GetToggleState(curBtn) == "on")
            {
                activeMode = targetMode;
                detail = "switched_on";
                return true;
            }
            TryToggleOrInvoke(curBtn);
            for (int w = 0; w < 20; w++)
            {
                Thread.Sleep(100);
                var refreshed = FindButtonByNames(uia, root, targetNames, false);
                if (GetToggleState(refreshed) == "on")
                {
                    activeMode = targetMode;
                    detail = "switched_on";
                    // Wait briefly for mode picker re-mount if Angular re-renders composer
                    for (int mp = 0; mp < 12 && FindModePickerButton(uia, root) == null; mp++)
                    {
                        Thread.Sleep(100);
                    }
                    return true;
                }
            }
        }

        activeMode = DetectActiveMode(uia, root);
        detail = "failed_to_toggle_" + targetMode;
        return false;
    }

    private static IUIAutomationElement FindModelOptionElement(IUIAutomation2 uia, IUIAutomationElement root, string targetModel)
    {
        string[] keywords;
        if (string.Equals(targetModel, "Neon", StringComparison.OrdinalIgnoreCase))
            keywords = new[] { "Neon", "更深入的分析" };
        else if (string.Equals(targetModel, "Carbon", StringComparison.OrdinalIgnoreCase))
            keywords = new[] { "Carbon", "代码和复杂工作" };
        else if (string.Equals(targetModel, "Helium", StringComparison.OrdinalIgnoreCase))
            keywords = new[] { "Helium", "日常帮助" };
        else
            keywords = new[] { targetModel };

        var c1 = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_RadioButtonControlTypeId);
        var c2 = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_MenuItemControlTypeId);
        var cond = uia.CreateOrCondition(c1, c2);
        var els = root.FindAll(TreeScope.TreeScope_Descendants, cond);
        if (els == null) return null;
        for (int i = 0; i < els.Length; i++)
        {
            var el = els.GetElement(i);
            string nm = SafeName(el).Trim();
            foreach (var kw in keywords)
            {
                if (nm.IndexOf(kw, StringComparison.OrdinalIgnoreCase) >= 0)
                    return el;
            }
        }
        return null;
    }

    private static bool EnsureModelSelectedStrict(
        IUIAutomation2 uia,
        IUIAutomationElement root,
        WindowTarget targetWin,
        string targetModel,
        out string activeModel,
        out string pickerText,
        out bool switched,
        out string errDetail)
    {
        switched = false;
        errDetail = "";

        IUIAutomationElement picker = null;
        for (int w = 0; w < 20 && picker == null; w++)
        {
            picker = FindModePickerButton(uia, root);
            if (picker == null) Thread.Sleep(100);
        }
        if (picker == null)
        {
            activeModel = "";
            pickerText = "";
            errDetail = "Mode picker button not found in Gemini UIA tree.";
            return false;
        }

        pickerText = SafeName(picker).Trim();
        activeModel = ParseModelNameFromPickerText(pickerText);
        if (string.Equals(activeModel, targetModel, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // Expand mode picker via ExpandCollapsePattern.Expand() and attempt zero-focus selection.
        for (int attempt = 0; attempt < 2; attempt++)
        {
            picker = FindModePickerButton(uia, root);
            if (picker == null) break;

            IUIAutomationElement opt = FindModelOptionElement(uia, root, targetModel);
            if (opt == null)
            {
                object epObj = null;
                try { epObj = picker.GetCurrentPattern(UIA_PatternIds.UIA_ExpandCollapsePatternId); } catch { }
                if (epObj == null)
                {
                    errDetail = "Mode picker does not expose ExpandCollapsePattern.";
                    return false;
                }
                var ep = (IUIAutomationExpandCollapsePattern)epObj;
                for (int expTry = 0; expTry < 3 && opt == null; expTry++)
                {
                    try
                    {
                        if (ep.CurrentExpandCollapseState == ExpandCollapseState.ExpandCollapseState_Expanded)
                        {
                            try { ep.Collapse(); } catch { }
                            Thread.Sleep(180);
                        }
                        ep.Expand();
                    }
                    catch { }
                    for (int w = 0; w < 10 && opt == null; w++)
                    {
                        Thread.Sleep(80);
                        opt = FindModelOptionElement(uia, root, targetModel);
                    }
                }
            }

            if (opt == null)
            {
                errDetail = "Target model option '" + targetModel + "' not found after expanding mode picker.";
                continue;
            }

            bool tried = false;
            if (attempt == 0)
            {
                try
                {
                    object spObj = opt.GetCurrentPattern(UIA_PatternIds.UIA_SelectionItemPatternId);
                    if (spObj != null)
                    {
                        ((IUIAutomationSelectionItemPattern)spObj).Select();
                        tried = true;
                    }
                }
                catch { }
            }
            if (!tried || attempt == 1)
            {
                TryInvokeElement(opt);
            }

            // Re-read fresh mode picker text to strictly verify model switch.
            for (int w = 0; w < 18; w++)
            {
                Thread.Sleep(100);
                picker = FindModePickerButton(uia, root);
                if (picker != null)
                {
                    pickerText = SafeName(picker).Trim();
                    activeModel = ParseModelNameFromPickerText(pickerText);
                    if (string.Equals(activeModel, targetModel, StringComparison.OrdinalIgnoreCase))
                    {
                        switched = true;
                        return true;
                    }
                }
            }
        }

        // Collapse menu if still left open.
        var finalPicker = FindModePickerButton(uia, root);
        if (finalPicker != null)
        {
            try
            {
                var epClose = (IUIAutomationExpandCollapsePattern)finalPicker.GetCurrentPattern(UIA_PatternIds.UIA_ExpandCollapsePatternId);
                if (epClose != null && epClose.CurrentExpandCollapseState == ExpandCollapseState.ExpandCollapseState_Expanded)
                    epClose.Collapse();
            }
            catch { }
            pickerText = SafeName(finalPicker).Trim();
            activeModel = ParseModelNameFromPickerText(pickerText);
        }

        if (string.Equals(activeModel, targetModel, StringComparison.OrdinalIgnoreCase))
        {
            switched = true;
            return true;
        }

        string hint = targetWin.IsIsolatedDesktop
            ? "Mode picker did not switch to " + targetModel + " (current: " + activeModel + ")."
            : "Chromium/Electron popup menu dropped background model switch under strict AutoSetFocus=0 (current: " + activeModel + ", target: " + targetModel + "). Switch model manually in Gemini once or run Gemini on isolated desktop WinSta0\\" + ISOLATED_DESKTOP_NAME + ".";
        errDetail = hint;
        return false;
    }

    private static List<KeyValuePair<string, string>> EnumerateSidebarSessions(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var list = new List<KeyValuePair<string, string>>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var condLink = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_HyperlinkControlTypeId);
        var links = root.FindAll(TreeScope.TreeScope_Descendants, condLink);
        if (links == null) return list;
        for (int i = 0; i < links.Length; i++)
        {
            var el = links.GetElement(i);
            string url = SafeValue(el).Trim();
            if (!IsValidSessionUrl(url)) continue;
            if (!seen.Add(url)) continue;
            string title = SafeName(el).Trim();
            list.Add(new KeyValuePair<string, string>(title, url));
        }
        return list;
    }

    private static bool TryInvokeLinkByUrl(IUIAutomation2 uia, IUIAutomationElement root, string targetUrl)
    {
        var condLink = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_HyperlinkControlTypeId);
        var links = root.FindAll(TreeScope.TreeScope_Descendants, condLink);
        if (links == null) return false;
        for (int i = 0; i < links.Length; i++)
        {
            var el = links.GetElement(i);
            string url = SafeValue(el).Trim();
            if (!string.Equals(url, targetUrl, StringComparison.Ordinal)) continue;
            try
            {
                object sipObj = el.GetCurrentPattern(UIA_PatternIds.UIA_ScrollItemPatternId);
                if (sipObj != null) ((IUIAutomationScrollItemPattern)sipObj).ScrollIntoView();
            }
            catch { }
            if (TryInvokeElement(el)) return true;
        }
        return false;
    }

    private static IUIAutomationScrollPattern TryFindSidebarScrollPattern(IUIAutomation2 uia, IUIAutomationElement root)
    {
        try
        {
            var condLink = uia.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId, UIA_ControlTypeIds.UIA_HyperlinkControlTypeId);
            var links = root.FindAll(TreeScope.TreeScope_Descendants, condLink);
            if (links == null || links.Length == 0) return null;
            var walker = uia.RawViewWalker;
            for (int i = 0; i < links.Length; i++)
            {
                var el = links.GetElement(i);
                if (!IsValidSessionUrl(SafeValue(el).Trim())) continue;
                var cur = el;
                for (int d = 0; d < 12 && cur != null; d++)
                {
                    try
                    {
                        object spObj = cur.GetCurrentPattern(UIA_PatternIds.UIA_ScrollPatternId);
                        if (spObj != null)
                        {
                            var sp = (IUIAutomationScrollPattern)spObj;
                            if (sp.CurrentVerticallyScrollable != 0) return sp;
                        }
                    }
                    catch { }
                    try { cur = walker.GetParentElement(cur); } catch { cur = null; }
                }
                break;
            }
        }
        catch { }
        return null;
    }

    private static bool OpenSessionByUrl(
        IUIAutomation2 uia,
        IUIAutomationElement root,
        string targetUrl,
        bool checkNoDraft,
        out bool alreadyOpen,
        out bool scrolled,
        out string errDetail)
    {
        alreadyOpen = false;
        scrolled = false;
        errDetail = "";

        if (!IsValidSessionUrl(targetUrl))
        {
            errDetail = "Invalid Gemini session URL: " + targetUrl;
            return false;
        }

        string curUrl = GetCurrentDocumentUrl(uia, root);
        if (string.Equals(curUrl, targetUrl, StringComparison.Ordinal))
        {
            alreadyOpen = true;
            return true;
        }

        if (checkNoDraft && HasDraft(uia, root))
        {
            errDetail = "Refusing to switch session while current conversation has an unsent draft.";
            return false;
        }

        EnsureSidebarOpen(uia, root);

        bool clicked = false;
        for (int attempt = 0; attempt < 2; attempt++)
        {
            if (TryInvokeLinkByUrl(uia, root, targetUrl))
            {
                clicked = true;
                for (int w = 0; w < 25; w++)
                {
                    Thread.Sleep(200);
                    if (string.Equals(GetCurrentDocumentUrl(uia, root), targetUrl, StringComparison.Ordinal) && FindEditor(uia, root) != null)
                    {
                        return true;
                    }
                }
            }
            else
            {
                break;
            }
        }

        if (!clicked)
        {
            var sp = TryFindSidebarScrollPattern(uia, root);
            if (sp != null)
            {
                double origPct = -1.0;
                double viewSize = 20.0;
                try { origPct = sp.CurrentVerticalScrollPercent; } catch { }
                try
                {
                    double vs = sp.CurrentVerticalViewSize;
                    if (vs > 0.0 && vs <= 100.0) viewSize = vs;
                }
                catch { }
                double step = Math.Max(5.0, Math.Min(20.0, viewSize * 0.7));
                for (double pct = 0.0; pct <= 100.0 + 0.001; pct += step)
                {
                    double clamped = pct > 100.0 ? 100.0 : pct;
                    try { sp.SetScrollPercent(-1.0, clamped); } catch { break; }
                    Thread.Sleep(150);
                    if (TryInvokeLinkByUrl(uia, root, targetUrl))
                    {
                        scrolled = true;
                        for (int w = 0; w < 30; w++)
                        {
                            Thread.Sleep(200);
                            if (string.Equals(GetCurrentDocumentUrl(uia, root), targetUrl, StringComparison.Ordinal) && FindEditor(uia, root) != null)
                            {
                                return true;
                            }
                        }
                        break;
                    }
                    if (clamped >= 100.0) break;
                }
                if (!scrolled && origPct >= 0.0 && origPct <= 100.0)
                {
                    try { sp.SetScrollPercent(-1.0, origPct); } catch { }
                }
            }
        }

        if (string.Equals(GetCurrentDocumentUrl(uia, root), targetUrl, StringComparison.Ordinal))
            return true;

        errDetail = "Target session URL not found or failed to load in Gemini sidebar: " + targetUrl;
        return false;
    }

    private static List<NodeSnapshot> CaptureTreeSnapshot(IUIAutomation2 uia, IUIAutomationElement root)
    {
        var list = new List<NodeSnapshot>();
        var all = root.FindAll(TreeScope.TreeScope_Descendants, uia.CreateTrueCondition());
        if (all == null) return list;
        for (int i = 0; i < all.Length; i++)
        {
            var el = all.GetElement(i);
            int ct = 0;
            string nm = "";
            string cls = "";
            bool en = false;
            try
            {
                ct = el.CurrentControlType;
                nm = (el.CurrentName ?? "").Trim();
                cls = el.CurrentClassName ?? "";
                en = el.CurrentIsEnabled != 0;
            }
            catch { }
            list.Add(new NodeSnapshot { ControlType = ct, Name = nm, ClassName = cls, IsEnabled = en });
        }
        return list;
    }

    private static string ExtractLastUserBubbleText(List<NodeSnapshot> nodes, int prevQueryIdx, int lastQueryIdx, out string srLabel)
    {
        srLabel = "";
        int bubbleStart = -1;
        for (int i = lastQueryIdx - 1; i >= prevQueryIdx; i--)
        {
            if (nodes[i].ControlType == UIA_ControlTypeIds.UIA_GroupControlTypeId
                && nodes[i].ClassName.IndexOf("user-query-bubble", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                bubbleStart = i;
                break;
            }
        }

        int scanFrom = bubbleStart >= 0 ? bubbleStart + 1 : Math.Max(prevQueryIdx, lastQueryIdx - 12);
        var parts = new List<string>();
        for (int i = scanFrom; i < lastQueryIdx; i++)
        {
            var n = nodes[i];
            if (n.ControlType != UIA_ControlTypeIds.UIA_TextControlTypeId && n.ControlType != UIA_ControlTypeIds.UIA_HyperlinkControlTypeId)
                continue;
            if (string.IsNullOrEmpty(n.Name)) continue;
            if (n.Name.StartsWith("你说", StringComparison.Ordinal) || n.Name.StartsWith("You said", StringComparison.OrdinalIgnoreCase))
            {
                srLabel = n.Name;
                continue;
            }
            if (n.ClassName.IndexOf("cdk-visually-hidden", StringComparison.OrdinalIgnoreCase) >= 0)
                continue;
            parts.Add(n.Name);
        }

        if (parts.Count > 0)
        {
            return string.Join("\n", parts.ToArray()).Trim();
        }
        if (!string.IsNullOrEmpty(srLabel))
        {
            string stripped = srLabel;
            if (stripped.StartsWith("你说", StringComparison.Ordinal)) stripped = stripped.Substring(2).Trim();
            else if (stripped.StartsWith("You said", StringComparison.OrdinalIgnoreCase)) stripped = stripped.Substring(8).Trim();
            return stripped;
        }
        return "";
    }

    private static bool VerifyLastUserBubble(List<NodeSnapshot> nodes, int prevQueryIdx, int lastQueryIdx, string expectedPrompt, out string bubbleText)
    {
        string srLabel;
        bubbleText = ExtractLastUserBubbleText(nodes, prevQueryIdx, lastQueryIdx, out srLabel);
        string want = NormalizeCompact(expectedPrompt);
        if (string.IsNullOrEmpty(want)) return true;

        if (!string.IsNullOrEmpty(bubbleText))
        {
            string normBody = NormalizeCompact(bubbleText);
            int minSubLen = Math.Min(want.Length, 16);
            if (normBody == want || normBody.Contains(want) || (normBody.Length >= minSubLen && want.Contains(normBody)))
                return true;
        }

        if (!string.IsNullOrEmpty(srLabel))
        {
            string stripped = srLabel;
            if (stripped.StartsWith("你说", StringComparison.Ordinal)) stripped = stripped.Substring(2).Trim();
            else if (stripped.StartsWith("You said", StringComparison.OrdinalIgnoreCase)) stripped = stripped.Substring(8).Trim();
            string normSr = NormalizeCompact(stripped);
            if (normSr == want || normSr.StartsWith(want.Length > 32 ? want.Substring(0, 32) : want, StringComparison.Ordinal) || want.StartsWith(normSr.Length > 32 ? normSr.Substring(0, 32) : normSr, StringComparison.Ordinal))
                return true;
        }

        return false;
    }

    private static void DetectSafetyState(string visibleText, bool hasEditor, out string safetyState, out string safetyReason)
    {
        safetyState = "ok";
        safetyReason = "";
        if (string.IsNullOrEmpty(visibleText)) return;

        foreach (var m in CaptchaMarkers)
        {
            if (visibleText.IndexOf(m, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                safetyState = "captcha";
                safetyReason = "Detected captcha/human-verification marker: " + m;
                return;
            }
        }
        if (!hasEditor)
        {
            foreach (var m in AuthWallMarkers)
            {
                if (visibleText.IndexOf(m, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    safetyState = "auth_wall";
                    safetyReason = "Input editor missing and auth-wall marker detected: " + m;
                    return;
                }
            }
        }
        string tail = visibleText.Length > 2000 ? visibleText.Substring(visibleText.Length - 2000) : visibleText;
        foreach (var m in RateLimitMarkers)
        {
            if (tail.IndexOf(m, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                safetyState = "rate_limited";
                safetyReason = "Detected rate-limit/quota marker: " + m;
                return;
            }
        }
    }

    // ---------------- Subcommands ----------------

    private static int CmdCheck()
    {
        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win))
        {
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found. Please launch Gemini desktop app.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);

                var edit = FindEditor(uia, root);
                var picker = FindModePickerButton(uia, root);
                string pickerText = SafeName(picker).Trim();
                string activeModel = ParseModelNameFromPickerText(pickerText);
                string activeMode = DetectActiveMode(uia, root);
                string curUrl = GetCurrentDocumentUrl(uia, root);
                var stopBtn = FindButtonByNames(uia, root, StopBtnNames, false);
                var sendBtn = FindButtonByNames(uia, root, SendBtnNames, false);
                bool hasDraft = (sendBtn != null && IsEnabled(sendBtn)) || (edit != null && !IsEditorBlank(edit));
                bool hasPopup = HasPopupDialog(uia, root);
                int promptCount = CountButtonsByNames(uia, root, CopyPromptNames);
                bool sidebarOpen = IsSidebarOpen(uia, root);

                double memMb; int procCount;
                MeasureGeminiMemory(out memMb, out procCount);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.Append("\"ok\":true,");
                sb.AppendFormat("\"pid\":{0},", win.Pid);
                sb.AppendFormat("\"hwnd\":{0},", win.Hwnd.ToInt64());
                sb.AppendFormat("\"minimized\":{0},", win.Minimized ? "true" : "false");
                sb.AppendFormat("\"cloaked\":{0},", win.Cloaked);
                sb.AppendFormat("\"in_other_virtual_desktop\":{0},", (win.Cloaked == 2) ? "true" : "false");
                sb.AppendFormat("\"desktop_mode\":{0},", JsonStr(win.DesktopMode));
                sb.AppendFormat("\"current_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"on_new_chat_panel\":{0},", IsNewChatLandingUrl(curUrl) ? "true" : "false");
                sb.AppendFormat("\"in_agent_panel\":{0},", IsAgentUrl(curUrl) ? "true" : "false");
                sb.AppendFormat("\"active_mode\":{0},", JsonStr(activeMode));
                sb.AppendFormat("\"active_model\":{0},", JsonStr(activeModel));
                sb.AppendFormat("\"mode_picker_text\":{0},", JsonStr(pickerText));
                sb.AppendFormat("\"busy\":{0},", (stopBtn != null) ? "true" : "false");
                sb.AppendFormat("\"has_draft\":{0},", hasDraft ? "true" : "false");
                sb.AppendFormat("\"has_popup\":{0},", hasPopup ? "true" : "false");
                sb.AppendFormat("\"editor_found\":{0},", (edit != null) ? "true" : "false");
                sb.AppendFormat("\"send_button_ready\":{0},", (sendBtn != null && IsEnabled(sendBtn)) ? "true" : "false");
                sb.AppendFormat("\"prompt_count\":{0},", promptCount);
                sb.AppendFormat("\"sidebar_open\":{0},", sidebarOpen ? "true" : "false");
                sb.AppendFormat(CultureInfo.InvariantCulture, "\"gemini_memory_mb\":{0:0.0},", memMb);
                sb.AppendFormat("\"process_count\":{0},", procCount);
                sb.AppendFormat("\"memory_warning\":{0},", (memMb >= 2048.0) ? "true" : "false");
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return win.Minimized ? ERR_NO_WINDOW : 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static bool IsFullyCoveredByWindow(IntPtr targetHwnd, IntPtr fgHwnd)
    {
        if (targetHwnd == IntPtr.Zero || fgHwnd == IntPtr.Zero || targetHwnd == fgHwnd) return false;
        RECT tr, fr;
        if (!GetWindowRect(targetHwnd, out tr) || !GetWindowRect(fgHwnd, out fr)) return false;
        return tr.Left >= fr.Left && tr.Top >= fr.Top && tr.Right <= fr.Right && tr.Bottom <= fr.Bottom;
    }

    private static void PlaceBehindTaskbarNoActivate(IntPtr hwnd)
    {
        int scrW = GetSystemMetrics(0);
        int scrH = GetSystemMetrics(1);
        if (scrW <= 0 || scrH <= 0) return;
        int w = scrW;
        WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
        wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
        if (GetWindowPlacement(hwnd, ref wp))
        {
            wp.flags = 0;
            wp.showCmd = SW_SHOWNOACTIVATE;
            wp.rcNormalPosition = new RECT { Left = 0, Top = 0, Right = w, Bottom = scrH };
            SetWindowPlacement(hwnd, ref wp);
        }
        else
        {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, w, scrH, SWP_NOACTIVATE);
    }

    private static int CmdEnsureBackground()
    {
        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win))
        {
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found. Please launch Gemini desktop app.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            string action = "already_background";
            if (win.IsIsolatedDesktop)
            {
                action = "already_isolated";
            }
            else if (win.Cloaked == 2 && !win.Minimized)
            {
                action = "kept_virtual_desktop";
            }
            else if (win.Minimized)
            {
                PlaceBehindTaskbarNoActivate(win.Hwnd);
                for (int i = 0; i < 20; i++)
                {
                    Thread.Sleep(60);
                    if (!IsIconic(win.Hwnd)) break;
                }
                win.Minimized = IsIconic(win.Hwnd);
                DwmGetWindowAttribute(win.Hwnd, DWMWA_CLOAKED, out win.Cloaked, 4);
                action = "unminimized_to_bottom";
                if (win.Minimized)
                {
                    WriteJsonError(ERR_NO_WINDOW, "Failed to unminimize Gemini.exe in background without activation.", false);
                    return ERR_NO_WINDOW;
                }
            }
            else if (win.Hwnd == fgBefore)
            {
                action = "already_visible";
            }
            else if (IsZoomed(win.Hwnd) || IsFullyCoveredByWindow(win.Hwnd, fgBefore))
            {
                // Extend bottom edge behind the Windows Taskbar at HWND_BOTTOM (zero visible pixels over
                // the maximized foreground window, zero focus steal) so Chromium's occlusion tracker keeps
                // ticking compositor/animation frames instead of freezing Angular ng-animating locks.
                PlaceBehindTaskbarNoActivate(win.Hwnd);
                Thread.Sleep(150);
                action = "unoccluded_behind_taskbar";
            }
            else
            {
                // Preserve existing non-minimized, non-occluded background Z-order.
                action = "already_background";
            }

            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);
                bool waited;
                bool ready = WaitForPageReadyInternal(uia, root, win.Hwnd, 12000, out waited);
                var edit = FindEditor(uia, root);
                var picker = FindModePickerButton(uia, root);
                string pickerText = SafeName(picker).Trim();
                string activeModel = ParseModelNameFromPickerText(pickerText);
                string activeMode = DetectActiveMode(uia, root);
                string curUrl = GetCurrentDocumentUrl(uia, root);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.AppendFormat("\"ok\":{0},", ready ? "true" : "false");
                sb.AppendFormat("\"pid\":{0},", win.Pid);
                sb.AppendFormat("\"hwnd\":{0},", win.Hwnd.ToInt64());
                sb.AppendFormat("\"minimized\":{0},", win.Minimized ? "true" : "false");
                sb.AppendFormat("\"cloaked\":{0},", win.Cloaked);
                sb.AppendFormat("\"in_other_virtual_desktop\":{0},", (win.Cloaked == 2) ? "true" : "false");
                sb.AppendFormat("\"desktop_mode\":{0},", JsonStr(win.DesktopMode));
                sb.AppendFormat("\"action\":{0},", JsonStr(action));
                sb.AppendFormat("\"waited_for_reload\":{0},", waited ? "true" : "false");
                sb.AppendFormat("\"current_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"on_new_chat_panel\":{0},", IsNewChatLandingUrl(curUrl) ? "true" : "false");
                sb.AppendFormat("\"in_agent_panel\":{0},", IsAgentUrl(curUrl) ? "true" : "false");
                sb.AppendFormat("\"active_mode\":{0},", JsonStr(activeMode));
                sb.AppendFormat("\"active_model\":{0},", JsonStr(activeModel));
                sb.AppendFormat("\"editor_found\":{0},", (edit != null) ? "true" : "false");
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                if (!ready) sb.Append(",\"error\":\"Gemini page stayed blank after ensure-background.\"");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return ready ? 0 : ERR_INPUT_SUBMIT;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdNewChat(string modeRaw)
    {
        string targetMode = "";
        if (!string.IsNullOrWhiteSpace(modeRaw))
        {
            targetMode = NormalizeTargetMode(modeRaw);
            if (string.IsNullOrEmpty(targetMode))
            {
                WriteJsonError(ERR_ARGS, "Invalid --mode (expected chat or task).", false);
                return ERR_ARGS;
            }
        }

        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized. Call ensure-background first.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);
                bool waited;
                if (!WaitForPageReadyInternal(uia, root, win.Hwnd, 15000, out waited))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Gemini page not ready for new-chat.", false);
                    return ERR_INPUT_SUBMIT;
                }

                if (HasPopupDialog(uia, root))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "A Gemini popup/modal dialog is open; refusing to switch to new chat.", false);
                    return ERR_INPUT_SUBMIT;
                }
                if (FindButtonByNames(uia, root, StopBtnNames, false) != null)
                {
                    WriteJsonError(ERR_BUSY, "Current conversation has an active Stop button; refusing to navigate away.", false);
                    return ERR_BUSY;
                }
                if (HasDraft(uia, root))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Gemini editor has unsent draft text or attachment; refusing to navigate away.", false);
                    return ERR_INPUT_SUBMIT;
                }

                string urlBefore = GetCurrentDocumentUrl(uia, root);
                if (!NavigateToCleanNewChat(uia, root, 12000))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Failed to navigate to clean new chat panel (/app) from '" + urlBefore + "'.", false);
                    return ERR_INPUT_SUBMIT;
                }

                string activeMode = DetectActiveMode(uia, root);
                string modeDetail = "unchanged";
                if (!string.IsNullOrEmpty(targetMode))
                {
                    if (!EnsureConversationMode(uia, root, targetMode, true, out activeMode, out modeDetail))
                    {
                        WriteJsonModelError(ERR_MODEL_UNVERIFIED, "Failed to switch new chat mode to '" + targetMode + "': " + modeDetail, activeMode, "", "", GetForegroundWindow() == fgBefore);
                        return ERR_MODEL_UNVERIFIED;
                    }
                }

                string curUrl = GetCurrentDocumentUrl(uia, root);
                var picker = FindModePickerButton(uia, root);
                string pickerText = SafeName(picker).Trim();
                string activeModel = ParseModelNameFromPickerText(pickerText);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.Append("\"ok\":true,");
                sb.AppendFormat("\"switched_from_url\":{0},", JsonStr(urlBefore));
                sb.AppendFormat("\"current_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"on_new_chat_panel\":{0},", IsNewChatLandingUrl(curUrl) ? "true" : "false");
                sb.AppendFormat("\"in_agent_panel\":{0},", IsAgentUrl(curUrl) ? "true" : "false");
                sb.AppendFormat("\"active_mode\":{0},", JsonStr(activeMode));
                sb.AppendFormat("\"mode_detail\":{0},", JsonStr(modeDetail));
                sb.AppendFormat("\"active_model\":{0},", JsonStr(activeModel));
                sb.AppendFormat("\"mode_picker_text\":{0},", JsonStr(pickerText));
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdSelectModel(string modeRaw, string modelRaw, bool forceNewChat)
    {
        string targetMode = NormalizeTargetMode(modeRaw);
        string targetModel = NormalizeTargetModel(modelRaw);
        if (string.IsNullOrEmpty(targetMode) || string.IsNullOrEmpty(targetModel))
        {
            WriteJsonError(ERR_ARGS, "Invalid --mode (chat|task) or --model (neon|carbon).", false);
            return ERR_ARGS;
        }

        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized. Call ensure-background first.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);
                bool waited;
                if (!WaitForPageReadyInternal(uia, root, win.Hwnd, 15000, out waited))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Gemini page not ready for select-model.", false);
                    return ERR_INPUT_SUBMIT;
                }

                string curUrl = GetCurrentDocumentUrl(uia, root);
                bool needNavigateToNewChat = forceNewChat || (!IsValidSessionUrl(curUrl) && !IsNewChatLandingUrl(curUrl));
                if (needNavigateToNewChat)
                {
                    if (HasPopupDialog(uia, root))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "A Gemini popup/modal dialog is open; refusing to switch to new chat.", false);
                        return ERR_INPUT_SUBMIT;
                    }
                    if (HasDraft(uia, root))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "Gemini editor has unsent draft text; refusing to leave current page.", false);
                        return ERR_INPUT_SUBMIT;
                    }
                    if (!NavigateToCleanNewChat(uia, root, 12000))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "Failed to auto-switch from '" + curUrl + "' to new chat panel (/app) before select-model.", false);
                        return ERR_INPUT_SUBMIT;
                    }
                    curUrl = GetCurrentDocumentUrl(uia, root);
                }

                string activeMode; string modeDetail;
                bool isLanding = IsNewChatLandingUrl(curUrl);
                if (!EnsureConversationMode(uia, root, targetMode, isLanding, out activeMode, out modeDetail))
                {
                    WriteJsonModelError(ERR_MODEL_UNVERIFIED, "Failed to confirm mode '" + targetMode + "': " + modeDetail, activeMode, "", targetModel, GetForegroundWindow() == fgBefore);
                    return ERR_MODEL_UNVERIFIED;
                }

                string activeModel; string pickerText; bool switched; string modelErr;
                bool okModel = EnsureModelSelectedStrict(uia, root, win, targetModel, out activeModel, out pickerText, out switched, out modelErr);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);

                if (!okModel)
                {
                    WriteJsonModelError(ERR_MODEL_UNVERIFIED, modelErr, activeMode, activeModel, targetModel, fgUnchanged);
                    return ERR_MODEL_UNVERIFIED;
                }

                var sb = new StringBuilder();
                sb.Append("{");
                sb.Append("\"ok\":true,");
                sb.AppendFormat("\"mode\":{0},", JsonStr(targetMode));
                sb.AppendFormat("\"active_mode\":{0},", JsonStr(activeMode));
                sb.AppendFormat("\"mode_detail\":{0},", JsonStr(modeDetail));
                sb.AppendFormat("\"target_model\":{0},", JsonStr(targetModel));
                sb.AppendFormat("\"active_model\":{0},", JsonStr(activeModel));
                sb.AppendFormat("\"mode_picker_text\":{0},", JsonStr(pickerText));
                sb.AppendFormat("\"switched\":{0},", switched ? "true" : "false");
                sb.Append("\"model_verified\":true,");
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdDispatch(string promptFile, bool newChat, string sessionUrl, string modeRaw, string modelRaw, bool dryRun)
    {
        if (string.IsNullOrWhiteSpace(promptFile) || !File.Exists(promptFile))
        {
            WriteJsonError(ERR_ARGS, "Prompt file not found: " + promptFile, false);
            return ERR_ARGS;
        }
        string targetMode = NormalizeTargetMode(modeRaw);
        string targetModel = NormalizeTargetModel(modelRaw);
        if (string.IsNullOrEmpty(targetMode) || string.IsNullOrEmpty(targetModel))
        {
            WriteJsonError(ERR_ARGS, "Invalid --mode (chat|task) or --model (neon|carbon).", false);
            return ERR_ARGS;
        }
        if (!newChat && !IsValidSessionUrl(sessionUrl))
        {
            WriteJsonError(ERR_ARGS, "Missing or invalid --session-url for --new-chat false.", false);
            return ERR_ARGS;
        }

        string prompt = File.ReadAllText(promptFile, new UTF8Encoding(false)).TrimStart('\uFEFF').Trim();
        if (string.IsNullOrEmpty(prompt))
        {
            WriteJsonError(ERR_ARGS, "Prompt file is empty.", false);
            return ERR_ARGS;
        }

        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized. Call ensure-background first.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var sw = Stopwatch.StartNew();
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);

                bool waited;
                if (!WaitForPageReadyInternal(uia, root, win.Hwnd, 15000, out waited))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Gemini page stayed blank/unresponsive.", false);
                    return ERR_INPUT_SUBMIT;
                }

                if (HasPopupDialog(uia, root))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "A Gemini popup/modal dialog is open; refusing to dispatch.", false);
                    return ERR_INPUT_SUBMIT;
                }
                if (FindButtonByNames(uia, root, StopBtnNames, false) != null)
                {
                    WriteJsonError(ERR_BUSY, "Current conversation has an active Stop button; refusing to interrupt.", false);
                    return ERR_BUSY;
                }
                if (HasDraft(uia, root))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Gemini editor has unsent draft text or attachment; refusing to overwrite.", false);
                    return ERR_INPUT_SUBMIT;
                }

                string expectedUrlBeforeSend = "";
                if (newChat)
                {
                    if (!NavigateToCleanNewChat(uia, root, 12000))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "Failed to open a clean blank new conversation.", false);
                        return ERR_INPUT_SUBMIT;
                    }
                    if (HasDraft(uia, root))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "Blank new conversation unexpectedly has unsent draft.", false);
                        return ERR_INPUT_SUBMIT;
                    }
                }
                else
                {
                    bool alreadyOpen; bool scrolled; string openErr;
                    if (!OpenSessionByUrl(uia, root, sessionUrl.Trim(), true, out alreadyOpen, out scrolled, out openErr))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, openErr, false);
                        return ERR_INPUT_SUBMIT;
                    }
                    if (FindButtonByNames(uia, root, StopBtnNames, false) != null)
                    {
                        WriteJsonError(ERR_BUSY, "Target conversation is still generating (Stop button visible).", false);
                        return ERR_BUSY;
                    }
                    if (HasDraft(uia, root))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "Target conversation has unsent draft; refusing to overwrite.", false);
                        return ERR_INPUT_SUBMIT;
                    }
                    expectedUrlBeforeSend = sessionUrl.Trim();
                }

                string activeMode; string modeDetail;
                if (!EnsureConversationMode(uia, root, targetMode, newChat, out activeMode, out modeDetail))
                {
                    WriteJsonModelError(ERR_MODEL_UNVERIFIED, "Hard gate blocked dispatch: " + modeDetail, activeMode, "", targetModel, GetForegroundWindow() == fgBefore);
                    return ERR_MODEL_UNVERIFIED;
                }

                string activeModel; string pickerText; bool switched; string modelErr;
                if (!EnsureModelSelectedStrict(uia, root, win, targetModel, out activeModel, out pickerText, out switched, out modelErr))
                {
                    WriteJsonModelError(ERR_MODEL_UNVERIFIED, modelErr, activeMode, activeModel, targetModel, GetForegroundWindow() == fgBefore);
                    return ERR_MODEL_UNVERIFIED;
                }

                int rawBeforePromptCount = CountButtonsByNames(uia, root, CopyPromptNames);
                int beforePromptCount = newChat ? 0 : rawBeforePromptCount;
                if (newChat)
                {
                    string curCheckUrl = GetCurrentDocumentUrl(uia, root);
                    bool onLandingToggle = FindButtonByNames(uia, root, ChatBtnNames, false) != null || FindButtonByNames(uia, root, TaskBtnNames, false) != null;
                    if (!IsNewChatLandingUrl(curCheckUrl) || IsValidSessionUrl(curCheckUrl) || (rawBeforePromptCount != 0 && !onLandingToggle))
                    {
                        WriteJsonError(ERR_INPUT_SUBMIT, "New chat state verification failed (expected blank /app landing page, got '" + curCheckUrl + "').", false);
                        return ERR_INPUT_SUBMIT;
                    }
                }

                var edit = FindEditor(uia, root);
                if (edit == null)
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Input editor not found.", false);
                    return ERR_INPUT_SUBMIT;
                }

                var vp = (IUIAutomationValuePattern)edit.GetCurrentPattern(UIA_PatternIds.UIA_ValuePatternId);
                vp.SetValue(prompt);

                IUIAutomationElement sendBtn = null;
                for (int i = 0; i < 80; i++)
                {
                    Thread.Sleep(50);
                    if (i == 25 || i == 50)
                    {
                        var freshEd = FindEditor(uia, root);
                        if (freshEd != null && IsEditorBlank(freshEd))
                        {
                            edit = freshEd;
                            vp = (IUIAutomationValuePattern)edit.GetCurrentPattern(UIA_PatternIds.UIA_ValuePatternId);
                            vp.SetValue(prompt);
                        }
                    }
                    sendBtn = FindButtonByNames(uia, root, SendBtnNames, false);
                    if (sendBtn != null && IsEnabled(sendBtn)) break;
                }

                if (sendBtn == null || !IsEnabled(sendBtn))
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "Send button did not enable after ValuePattern.SetValue.", false);
                    return ERR_INPUT_SUBMIT;
                }

                // Readback check before sending
                string readback = SafeValue(edit);
                bool readbackMatches = (NormalizeCompact(readback) == NormalizeCompact(prompt));
                if (!readbackMatches)
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "Editor readback did not match prompt text; cleared and aborted.", false);
                    return ERR_INPUT_SUBMIT;
                }

                // Final pre-send re-verification of URL, prompt count, mode toggle, and model picker (no stale state!)
                string urlPreSend = GetCurrentDocumentUrl(uia, root);
                if (newChat && !IsNewChatLandingUrl(urlPreSend))
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "New chat drifted away from /app landing page before send (got '" + urlPreSend + "'); cleared and aborted.", false);
                    return ERR_INPUT_SUBMIT;
                }
                if (!newChat && !string.Equals(urlPreSend, expectedUrlBeforeSend, StringComparison.Ordinal))
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "Conversation URL changed before send; cleared and aborted.", false);
                    return ERR_INPUT_SUBMIT;
                }
                if (CountButtonsByNames(uia, root, CopyPromptNames) != rawBeforePromptCount)
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "Conversation turn count changed before send; cleared and aborted.", false);
                    return ERR_INPUT_SUBMIT;
                }
                var preSendModeBtn = FindButtonByNames(uia, root, targetMode == "task" ? TaskBtnNames : ChatBtnNames, false);
                if (preSendModeBtn != null && GetToggleState(preSendModeBtn) != "on")
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonModelError(ERR_MODEL_UNVERIFIED, "Pre-send mode toggle re-check failed (target mode '" + targetMode + "' is no longer active).", DetectActiveMode(uia, root), activeModel, targetModel, GetForegroundWindow() == fgBefore);
                    return ERR_MODEL_UNVERIFIED;
                }
                var finalPicker = FindModePickerButton(uia, root);
                string finalPickerText = SafeName(finalPicker).Trim();
                string finalModel = ParseModelNameFromPickerText(finalPickerText);
                if (!string.Equals(finalModel, targetModel, StringComparison.OrdinalIgnoreCase))
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonModelError(ERR_MODEL_UNVERIFIED, "Pre-send model re-check failed (expected " + targetModel + ", saw " + finalModel + ").", activeMode, finalModel, targetModel, GetForegroundWindow() == fgBefore);
                    return ERR_MODEL_UNVERIFIED;
                }

                if (dryRun)
                {
                    try { vp.SetValue(""); } catch { }
                    Thread.Sleep(100);
                    var edClear = FindEditor(uia, root);
                    if (edClear != null && !IsEditorBlank(edClear))
                    {
                        try
                        {
                            ((IUIAutomationValuePattern)edClear.GetCurrentPattern(UIA_PatternIds.UIA_ValuePatternId)).SetValue("");
                        }
                        catch { }
                        Thread.Sleep(80);
                    }
                    sw.Stop();
                    bool fgUnchangedDry = (GetForegroundWindow() == fgBefore);
                    int cloakedDry = 0;
                    DwmGetWindowAttribute(win.Hwnd, DWMWA_CLOAKED, out cloakedDry, 4);

                    var sbDry = new StringBuilder();
                    sbDry.Append("{");
                    sbDry.Append("\"ok\":true,\"dry_run\":true,\"sent\":false,");
                    sbDry.AppendFormat("\"readback_len\":{0},", readback.Length);
                    sbDry.Append("\"send_button_ready\":true,");
                    sbDry.AppendFormat("\"mode\":{0},", JsonStr(targetMode));
                    sbDry.AppendFormat("\"active_model\":{0},", JsonStr(finalModel));
                    sbDry.Append("\"model_verified\":true,\"prompt_verified\":true,");
                    sbDry.AppendFormat("\"before_prompt_count\":{0},", beforePromptCount);
                    sbDry.AppendFormat("\"current_url\":{0},", JsonStr(urlPreSend));
                    sbDry.AppendFormat("\"foreground_unchanged\":{0},", fgUnchangedDry ? "true" : "false");
                    sbDry.AppendFormat("\"cloaked_after\":{0},", cloakedDry);
                    sbDry.AppendFormat("\"dispatch_ms\":{0}", sw.ElapsedMilliseconds);
                    sbDry.Append("}");
                    Console.WriteLine(sbDry.ToString());
                    return 0;
                }

                // --- POINT OF SUBMISSION ---
                // Allow Quill/Angular reactive form control to finish syncing after Send enables,
                // then open a fresh CUIAutomation8 (AutoSetFocus=0) connection to flush Chromium's
                // occluded UIA provider state before invoking Send.
                Thread.Sleep(500);
                var uiaSend = CreateUiaNoFocus();
                var rootSend = uiaSend.ElementFromHandle(win.Hwnd);
                var freshSendBtn = FindButtonByNames(uiaSend, rootSend, SendBtnNames, false);
                if (freshSendBtn == null || !IsEnabled(freshSendBtn))
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "Send button disappeared or disabled right before submit.", false);
                    return ERR_INPUT_SUBMIT;
                }
                if (!TryInvokeElement(freshSendBtn))
                {
                    try { vp.SetValue(""); } catch { }
                    WriteJsonError(ERR_INPUT_SUBMIT, "Failed to invoke Send button.", false);
                    return ERR_INPUT_SUBMIT;
                }

                string boundUrl = newChat ? "" : expectedUrlBeforeSend;
                bool submittedConfirmed = false;
                bool promptVerified = false;
                bool occludedRetryDone = false;
                int observedTurn = beforePromptCount;
                string expectedPromptCompact = NormalizeCompact(prompt);

                var waitSw = Stopwatch.StartNew();
                while (waitSw.ElapsedMilliseconds < 25000)
                {
                    Thread.Sleep(200);
                    string curU = GetCurrentDocumentUrl(uiaSend, rootSend);
                    if (IsValidSessionUrl(curU))
                    {
                        if (newChat || string.Equals(curU, expectedUrlBeforeSend, StringComparison.Ordinal))
                            boundUrl = curU;
                    }

                    var stopNow = FindButtonByNames(uiaSend, rootSend, StopBtnNames, false);
                    var curEd = FindEditor(uiaSend, rootSend);
                    string curEdVal = curEd != null ? SafeValue(curEd) : "";
                    if (stopNow != null)
                    {
                        submittedConfirmed = true;
                    }
                    else if (curEd != null)
                    {
                        if (IsEditorBlank(curEd) || curEdVal.Length < Math.Min(8, prompt.Length))
                            submittedConfirmed = true;
                    }

                    // On 100%-occluded Chromium windows, the first Invoke(Send) right after SetValue
                    // wakes Angular's throttled form control without clearing the editor; a single
                    // bounded 2nd Invoke on a fresh CUIAutomation8 instance after >=2.5s (guarded by
                    // all 5 invariants so it can NEVER hit a mutated Stop button or double-send)
                    // submits reliably in ~200ms.
                    if (!submittedConfirmed && !occludedRetryDone && waitSw.ElapsedMilliseconds >= 2500)
                    {
                        occludedRetryDone = true;
                        var uiaRetry = CreateUiaNoFocus();
                        var rootRetry = uiaRetry.ElementFromHandle(win.Hwnd);
                        var retrySendBtn = FindButtonByNames(uiaRetry, rootRetry, SendBtnNames, false);
                        var retryStop = FindButtonByNames(uiaRetry, rootRetry, StopBtnNames, false);
                        var retryEd = FindEditor(uiaRetry, rootRetry);
                        string retryEdVal = retryEd != null ? SafeValue(retryEd) : "";
                        string retryUrl = GetCurrentDocumentUrl(uiaRetry, rootRetry);
                        if (retryStop == null
                            && retrySendBtn != null && IsEnabled(retrySendBtn)
                            && retryEd != null && NormalizeCompact(retryEdVal) == expectedPromptCompact
                            && string.Equals(retryUrl, urlPreSend, StringComparison.Ordinal)
                            && CountButtonsByNames(uiaRetry, rootRetry, CopyPromptNames) == rawBeforePromptCount)
                        {
                            TryInvokeElement(retrySendBtn);
                            uiaSend = uiaRetry;
                            rootSend = rootRetry;
                            continue;
                        }
                    }

                    if (!string.IsNullOrEmpty(boundUrl))
                    {
                        var snap = CaptureTreeSnapshot(uiaSend, rootSend);
                        var qIndices = new List<int>();
                        for (int idx = 0; idx < snap.Count; idx++)
                        {
                            if (snap[idx].ControlType == UIA_ControlTypeIds.UIA_ButtonControlTypeId && ArrayContainsIgnoreCase(CopyPromptNames, snap[idx].Name))
                                qIndices.Add(idx);
                        }
                        observedTurn = qIndices.Count;
                        bool turnReady = newChat ? (qIndices.Count >= 1) : (qIndices.Count == beforePromptCount + 1);
                        if (turnReady)
                        {
                            int prevIdx = qIndices.Count >= 2 ? qIndices[qIndices.Count - 2] + 1 : 0;
                            string bubbleTxt;
                            if (VerifyLastUserBubble(snap, prevIdx, qIndices[qIndices.Count - 1], prompt, out bubbleTxt))
                            {
                                promptVerified = true;
                                submittedConfirmed = true;
                                break;
                            }
                        }
                    }
                }

                sw.Stop();
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);
                int cloakedAfter = 0;
                DwmGetWindowAttribute(win.Hwnd, DWMWA_CLOAKED, out cloakedAfter, 4);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.AppendFormat("\"ok\":{0},", (submittedConfirmed && IsValidSessionUrl(boundUrl)) ? "true" : "false");
                sb.AppendFormat("\"submitted\":{0},", submittedConfirmed ? "true" : "false");
                sb.Append("\"sent\":true,");
                sb.AppendFormat("\"chat_url\":{0},", JsonStr(boundUrl));
                sb.AppendFormat("\"session_url\":{0},", JsonStr(boundUrl));
                sb.AppendFormat("\"before_prompt_count\":{0},", beforePromptCount);
                sb.AppendFormat("\"observed_turn\":{0},", observedTurn);
                sb.AppendFormat("\"mode\":{0},", JsonStr(targetMode));
                sb.AppendFormat("\"active_model\":{0},", JsonStr(finalModel));
                sb.Append("\"model_verified\":true,");
                sb.AppendFormat("\"prompt_verified\":{0},", promptVerified ? "true" : "false");
                sb.AppendFormat("\"prompt_chars\":{0},", prompt.Length);
                sb.AppendFormat("\"foreground_unchanged\":{0},", fgUnchanged ? "true" : "false");
                sb.AppendFormat("\"cloaked_after\":{0},", cloakedAfter);
                sb.AppendFormat("\"dispatch_ms\":{0}", sw.ElapsedMilliseconds);
                if (!submittedConfirmed || !IsValidSessionUrl(boundUrl))
                {
                    sb.Append(",\"error\":");
                    sb.Append(JsonStr("Send was invoked but session URL or user bubble confirmation timed out; do not blindly resend."));
                }
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return (submittedConfirmed && IsValidSessionUrl(boundUrl)) ? 0 : ERR_INPUT_SUBMIT;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdPoll(string sessionUrl, int expectedTurn, int maxChars)
    {
        if (maxChars < 500) maxChars = 500;
        if (expectedTurn < 1) expectedTurn = 1;

        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);

                bool waitedPoll;
                if (!WaitForPageReadyInternal(uia, root, win.Hwnd, 12000, out waitedPoll))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Gemini page stayed blank/unresponsive during poll.", false);
                    return ERR_INPUT_SUBMIT;
                }

                if (!string.IsNullOrEmpty(sessionUrl))
                {
                    string curBeforeSwitch = GetCurrentDocumentUrl(uia, root);
                    if (!string.Equals(curBeforeSwitch, sessionUrl.Trim(), StringComparison.Ordinal))
                    {
                        if (HasPopupDialog(uia, root))
                        {
                            WriteJsonError(ERR_INPUT_SUBMIT, "A Gemini popup/modal dialog is open; refusing to switch session during poll.", false);
                            return ERR_INPUT_SUBMIT;
                        }
                        bool alreadyOpen; bool scrolled; string openErr;
                        if (!OpenSessionByUrl(uia, root, sessionUrl.Trim(), true, out alreadyOpen, out scrolled, out openErr))
                        {
                            WriteJsonError(ERR_INPUT_SUBMIT, openErr, false);
                            return ERR_INPUT_SUBMIT;
                        }
                    }
                }

                string curUrl = GetCurrentDocumentUrl(uia, root);
                if (!string.IsNullOrEmpty(sessionUrl) && !string.Equals(curUrl, sessionUrl.Trim(), StringComparison.Ordinal))
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, "Active URL mismatch during poll.", false);
                    return ERR_INPUT_SUBMIT;
                }

                var snap = CaptureTreeSnapshot(uia, root);
                var qIndices = new List<int>();
                bool busy = false;
                bool hasEditor = false;
                bool hasThinkingTrace = false;
                string activeModel = "";
                string responseModelBadge = "";
                var allTextBuilder = new StringBuilder();

                for (int i = 0; i < snap.Count; i++)
                {
                    var n = snap[i];
                    if (n.ControlType == UIA_ControlTypeIds.UIA_EditControlTypeId) hasEditor = true;
                    if (n.ControlType == UIA_ControlTypeIds.UIA_ButtonControlTypeId)
                    {
                        if (ArrayContainsIgnoreCase(CopyPromptNames, n.Name)) qIndices.Add(i);
                        if (ArrayContainsIgnoreCase(StopBtnNames, n.Name)) busy = true;
                        foreach (var mp in ModePickerMarkers)
                        {
                            if (n.Name.IndexOf(mp, StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                activeModel = ParseModelNameFromPickerText(n.Name);
                                break;
                            }
                        }
                        if (n.Name.IndexOf("显示思路", StringComparison.OrdinalIgnoreCase) >= 0
                            || n.Name.IndexOf("Show thinking", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            hasThinkingTrace = true;
                        }
                    }
                    else if (n.ControlType == UIA_ControlTypeIds.UIA_TextControlTypeId && n.Name.Length > 0)
                    {
                        if (allTextBuilder.Length < 12000)
                        {
                            if (allTextBuilder.Length > 0) allTextBuilder.Append('\n');
                            allTextBuilder.Append(n.Name);
                        }
                    }
                }

                int promptCount = qIndices.Count;
                string reply = "";
                bool completed = false;
                string lastUserExcerpt = "";

                if (promptCount >= expectedTurn && qIndices.Count > 0)
                {
                    int lastQ = qIndices[qIndices.Count - 1];
                    int prevQ = qIndices.Count >= 2 ? qIndices[qIndices.Count - 2] + 1 : 0;
                    VerifyLastUserBubble(snap, prevQ, lastQ, "", out lastUserExcerpt);

                    int geminiStart = -1;
                    int goodBtnIdx = -1;
                    for (int i = lastQ + 1; i < snap.Count; i++)
                    {
                        var n = snap[i];
                        if (geminiStart < 0 && n.ControlType == UIA_ControlTypeIds.UIA_TextControlTypeId && ArrayContainsIgnoreCase(ReplyMarkers, n.Name))
                        {
                            geminiStart = i;
                            continue;
                        }
                        if (geminiStart >= 0 && n.ControlType == UIA_ControlTypeIds.UIA_ButtonControlTypeId && ArrayContainsIgnoreCase(GoodResponseNames, n.Name))
                        {
                            goodBtnIdx = i;
                            break;
                        }
                    }

                    if (geminiStart >= 0)
                    {
                        int endIdx = goodBtnIdx >= 0 ? goodBtnIdx : snap.Count;
                        var chunks = new List<string>();
                        int total = 0;
                        for (int i = geminiStart + 1; i < endIdx && total < maxChars; i++)
                        {
                            var n = snap[i];
                            if (n.ControlType == UIA_ControlTypeIds.UIA_ButtonControlTypeId)
                            {
                                if (n.Name.IndexOf("显示思路", StringComparison.OrdinalIgnoreCase) >= 0
                                    || n.Name.IndexOf("Show thinking", StringComparison.OrdinalIgnoreCase) >= 0)
                                    hasThinkingTrace = true;
                                continue;
                            }
                            if (n.ControlType != UIA_ControlTypeIds.UIA_TextControlTypeId && n.ControlType != UIA_ControlTypeIds.UIA_HyperlinkControlTypeId)
                                continue;
                            if (string.IsNullOrEmpty(n.Name)) continue;
                            if (n.ClassName.IndexOf("cdk-visually-hidden", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                            if (n.Name.StartsWith("Gemini 是一款 AI 工具", StringComparison.Ordinal) || n.Name.StartsWith("Gemini can make mistakes", StringComparison.OrdinalIgnoreCase))
                                break;
                            if (n.Name == "思考完毕" || n.Name == "正在深入思考…" || n.Name == "正在思考…" || n.Name == "Thinking...")
                                continue;
                            if (goodBtnIdx < 0 && IsBlankPlaceholder(n.Name)) break;
                            chunks.Add(n.Name);
                            total += n.Name.Length + 1;
                        }
                        reply = string.Join("\n", chunks.ToArray()).Trim();
                        if (reply.Length > maxChars) reply = reply.Substring(0, maxChars);

                        // Probe response action bar (around goodBtnIdx) for any explicit server model badge.
                        if (goodBtnIdx >= 0)
                        {
                            int probeEnd = Math.Min(snap.Count, goodBtnIdx + 20);
                            for (int i = goodBtnIdx; i < probeEnd; i++)
                            {
                                var n = snap[i];
                                if (n.ControlType == UIA_ControlTypeIds.UIA_ButtonControlTypeId && n.Name.Contains("模式选择器"))
                                    break;
                                if (n.Name.IndexOf("所用模型", StringComparison.OrdinalIgnoreCase) >= 0
                                    || n.Name.IndexOf("Model used", StringComparison.OrdinalIgnoreCase) >= 0
                                    || n.Name.IndexOf("生成模型", StringComparison.OrdinalIgnoreCase) >= 0)
                                {
                                    responseModelBadge = n.Name;
                                    break;
                                }
                            }
                        }

                        bool stoppedStub = !busy && (
                            reply.IndexOf("你已让系统停止这条回答", StringComparison.Ordinal) >= 0
                            || reply.IndexOf("You stopped this response", StringComparison.OrdinalIgnoreCase) >= 0
                        );
                        if (!busy && (goodBtnIdx >= 0 || stoppedStub) && reply.Length > 0)
                        {
                            // Confirm URL did not drift while reading.
                            string urlAfter = GetCurrentDocumentUrl(uia, root);
                            if (string.IsNullOrEmpty(sessionUrl) || string.Equals(urlAfter, sessionUrl.Trim(), StringComparison.Ordinal))
                                completed = true;
                        }
                    }
                }

                string safetyState; string safetyReason;
                DetectSafetyState(allTextBuilder.ToString(), hasEditor, out safetyState, out safetyReason);

                string modelSource = !string.IsNullOrEmpty(responseModelBadge) ? "response_badge" : "composer_picker_only";
                string modelHint = !string.IsNullOrEmpty(responseModelBadge)
                    ? responseModelBadge
                    : (string.IsNullOrEmpty(activeModel) ? "" : "picker:" + activeModel);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.Append("\"ok\":true,");
                sb.AppendFormat("\"current_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"session_url\":{0},", JsonStr(string.IsNullOrEmpty(sessionUrl) ? curUrl : sessionUrl.Trim()));
                sb.AppendFormat("\"expected_turn\":{0},", expectedTurn);
                sb.AppendFormat("\"prompt_count\":{0},", promptCount);
                sb.AppendFormat("\"turn_count\":{0},", promptCount);
                sb.AppendFormat("\"observed_turn\":{0},", promptCount);
                sb.AppendFormat("\"busy\":{0},", busy ? "true" : "false");
                sb.AppendFormat("\"completed\":{0},", completed ? "true" : "false");
                sb.AppendFormat("\"done\":{0},", completed ? "true" : "false");
                sb.AppendFormat("\"reply\":{0},", JsonStr(reply));
                sb.AppendFormat("\"reply_chars\":{0},", reply.Length);
                sb.AppendFormat("\"last_user_prompt_excerpt\":{0},", JsonStr(Truncate(lastUserExcerpt, 120)));
                sb.AppendFormat("\"active_model\":{0},", JsonStr(activeModel));
                sb.AppendFormat("\"response_model_hint\":{0},", JsonStr(modelHint));
                sb.AppendFormat("\"response_model_badge\":{0},", JsonStr(responseModelBadge));
                sb.AppendFormat("\"response_model_source\":{0},", JsonStr(modelSource));
                sb.AppendFormat("\"has_thinking_trace\":{0},", hasThinkingTrace ? "true" : "false");
                sb.AppendFormat("\"safety_state\":{0},", JsonStr(safetyState));
                sb.AppendFormat("\"safety_reason\":{0},", JsonStr(safetyReason));
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdListSessions()
    {
        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);
                bool sidebarOpen = EnsureSidebarOpen(uia, root);
                string curUrl = GetCurrentDocumentUrl(uia, root);
                var items = EnumerateSidebarSessions(uia, root);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.Append("\"ok\":true,");
                sb.AppendFormat("\"count\":{0},", items.Count);
                sb.AppendFormat("\"current_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"sidebar_open\":{0},", sidebarOpen ? "true" : "false");
                sb.Append("\"sessions\":[");
                for (int i = 0; i < items.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append("{\"title\":").Append(JsonStr(items[i].Key))
                      .Append(",\"url\":").Append(JsonStr(items[i].Value)).Append('}');
                }
                sb.Append("],");
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdOpenSession(string sessionUrl)
    {
        if (!IsValidSessionUrl(sessionUrl))
        {
            WriteJsonError(ERR_ARGS, "Missing or invalid --session-url.", false);
            return ERR_ARGS;
        }

        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);
                bool alreadyOpen; bool scrolled; string err;
                bool ok = OpenSessionByUrl(uia, root, sessionUrl.Trim(), true, out alreadyOpen, out scrolled, out err);
                bool fgUnchanged = (GetForegroundWindow() == fgBefore);
                if (!ok)
                {
                    WriteJsonError(ERR_INPUT_SUBMIT, err, false);
                    return ERR_INPUT_SUBMIT;
                }

                string curUrl = GetCurrentDocumentUrl(uia, root);
                var picker = FindModePickerButton(uia, root);
                string activeModel = ParseModelNameFromPickerText(SafeName(picker).Trim());
                int promptCount = CountButtonsByNames(uia, root, CopyPromptNames);

                var sb = new StringBuilder();
                sb.Append("{");
                sb.Append("\"ok\":true,");
                sb.AppendFormat("\"chat_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"current_url\":{0},", JsonStr(curUrl));
                sb.AppendFormat("\"already_open\":{0},", alreadyOpen ? "true" : "false");
                sb.AppendFormat("\"scrolled\":{0},", scrolled ? "true" : "false");
                sb.AppendFormat("\"active_model\":{0},", JsonStr(activeModel));
                sb.AppendFormat("\"prompt_count\":{0},", promptCount);
                sb.AppendFormat("\"foreground_unchanged\":{0}", fgUnchanged ? "true" : "false");
                sb.Append("}");
                Console.WriteLine(sb.ToString());
                return 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    private static int CmdStop()
    {
        IntPtr fgBefore = GetForegroundWindow();
        WindowTarget win;
        if (!TryFindGeminiWindow(out win) || win.Minimized)
        {
            if (win != null) win.DisposeDesktop();
            WriteJsonError(ERR_NO_WINDOW, "Gemini.exe window not found or minimized.", false);
            return ERR_NO_WINDOW;
        }

        try
        {
            return RunOnTargetDesktop(win, delegate()
            {
                var uia = CreateUiaNoFocus();
                var root = GetRoot(uia, win.Hwnd);
                string curUrl = GetCurrentDocumentUrl(uia, root);
                var confirmStop = FindButtonByNames(uia, root, StopConfirmBtnNames, false);
                if (confirmStop != null)
                {
                    TryInvokeElement(confirmStop);
                    Thread.Sleep(300);
                }
                var stopBtn = FindButtonByNames(uia, root, StopBtnNames, false);
                if (stopBtn == null)
                {
                    bool fgNone = (GetForegroundWindow() == fgBefore);
                    Console.WriteLine("{\"ok\":true,\"had_stop_button\":" + (confirmStop != null ? "true" : "false") + ",\"stopped\":true,\"current_url\":" + JsonStr(curUrl) + ",\"foreground_unchanged\":" + (fgNone ? "true" : "false") + "}");
                    return 0;
                }

                TryInvokeElement(stopBtn);
                bool stopped = false;
                for (int i = 0; i < 30; i++)
                {
                    Thread.Sleep(100);
                    var dlgConfirm = FindButtonByNames(uia, root, StopConfirmBtnNames, false);
                    if (dlgConfirm != null)
                    {
                        TryInvokeElement(dlgConfirm);
                        Thread.Sleep(200);
                    }
                    if (FindButtonByNames(uia, root, StopBtnNames, false) == null && FindButtonByNames(uia, root, StopConfirmBtnNames, false) == null)
                    {
                        stopped = true;
                        break;
                    }
                }
                bool fgAfter = (GetForegroundWindow() == fgBefore);
                Console.WriteLine(
                    "{\"ok\":true,\"had_stop_button\":true,\"stopped\":" + (stopped ? "true" : "false") +
                    ",\"current_url\":" + JsonStr(curUrl) +
                    ",\"foreground_unchanged\":" + (fgAfter ? "true" : "false") + "}"
                );
                return 0;
            });
        }
        finally
        {
            win.DisposeDesktop();
        }
    }

    // ---------------- Helpers ----------------

    private static bool ArrayContainsIgnoreCase(string[] items, string target)
    {
        if (string.IsNullOrEmpty(target)) return false;
        foreach (var it in items)
        {
            if (string.Equals(it, target, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    private static string Truncate(string s, int max)
    {
        if (string.IsNullOrEmpty(s)) return "";
        return s.Length > max ? s.Substring(0, max) : s;
    }

    private static Dictionary<string, string> ParseOptions(string[] args, int start)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (int i = start; i < args.Length; i++)
        {
            string a = args[i];
            if (!a.StartsWith("--")) continue;
            string key = a.Substring(2);
            if (key.StartsWith("no-", StringComparison.OrdinalIgnoreCase))
            {
                map[key.Substring(3)] = "false";
                continue;
            }
            if (i + 1 < args.Length && !args[i + 1].StartsWith("--"))
            {
                map[key] = args[++i];
            }
            else
            {
                map[key] = "true";
            }
        }
        return map;
    }

    private static string GetStr(Dictionary<string, string> opts, string key, string def)
    {
        string v;
        return opts.TryGetValue(key, out v) ? v : def;
    }

    private static bool GetBool(Dictionary<string, string> opts, string key, bool def)
    {
        string v;
        if (!opts.TryGetValue(key, out v)) return def;
        return v.Equals("true", StringComparison.OrdinalIgnoreCase) || v == "1";
    }

    private static int GetInt(Dictionary<string, string> opts, string key, int def)
    {
        string v;
        int n;
        if (opts.TryGetValue(key, out v) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out n))
            return n;
        return def;
    }

    private static void WriteJsonError(int code, string message, bool sent)
    {
        Console.WriteLine(
            "{\"ok\":false,\"code\":" + code +
            ",\"sent\":" + (sent ? "true" : "false") +
            ",\"error\":" + JsonStr(message) + "}"
        );
    }

    private static void WriteJsonModelError(int code, string message, string activeMode, string activeModel, string targetModel, bool fgUnchanged)
    {
        Console.WriteLine(
            "{\"ok\":false,\"code\":" + code +
            ",\"sent\":false,\"model_verified\":false" +
            ",\"active_mode\":" + JsonStr(activeMode) +
            ",\"active_model\":" + JsonStr(activeModel) +
            ",\"target_model\":" + JsonStr(targetModel) +
            ",\"foreground_unchanged\":" + (fgUnchanged ? "true" : "false") +
            ",\"error\":" + JsonStr(message) + "}"
        );
    }

    private static string JsonStr(string s)
    {
        if (s == null) return "\"\"";
        var sb = new StringBuilder(s.Length + 8);
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20 || c > 0x7e) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
}
