#define WIN32_LEAN_AND_MEAN
#include <cstdio>
#include <cstring>
#include <string>
#include <windows.h>

// OpenClipboard needs a real owner window when replacing clipboard data.
int clipboard(bool writing) {
  HWND owner = CreateWindowExW(0, L"STATIC", L"Desklink clipboard", 0, 0, 0, 0,
                               0, HWND_MESSAGE, nullptr, nullptr, nullptr);
  if (!owner)
    return 2;
  wchar_t text[8193]{};
  size_t count = writing ? fread(text, sizeof(wchar_t), 8193, stdin) : 0;
  if (count > 8192)
    return 2;
  bool opened = false;
  for (int i = 0; i < 8 && !opened; ++i) {
    opened = !!OpenClipboard(owner);
    if (!opened)
      Sleep(8);
  }
  if (!opened)
    return 3;
  int result = 0;
  if (writing) {
    auto mem = GlobalAlloc(GMEM_MOVEABLE, (count + 1) * sizeof(wchar_t));
    auto ptr = mem ? GlobalLock(mem) : nullptr;
    if (!ptr)
      result = 4;
    else {
      memcpy(ptr, text, (count + 1) * sizeof(wchar_t));
      GlobalUnlock(mem);
      if (!EmptyClipboard() || !SetClipboardData(CF_UNICODETEXT, mem))
        result = 4;
    }
    if (result && mem)
      GlobalFree(mem);
  } else {
    auto mem = GetClipboardData(CF_UNICODETEXT);
    auto ptr = mem ? static_cast<const wchar_t *>(GlobalLock(mem)) : nullptr;
    if (!ptr)
      result = IsClipboardFormatAvailable(CF_UNICODETEXT) ? 5 : 0;
    else {
      size_t limit = GlobalSize(mem) / sizeof(wchar_t);
      size_t n = wcsnlen(ptr, limit < 8193 ? limit : 8193);
      if (n > 8192 || n == limit)
        result = 5;
      else
        fwrite(ptr, sizeof(wchar_t), n, stdout);
      GlobalUnlock(mem);
    }
  }
  CloseClipboard();
  DestroyWindow(owner);
  return result;
}

static LRESULT CALLBACK curtainProc(HWND w, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == WM_HOTKEY) {
    DestroyWindow(w);
    return 0;
  }
  if (msg == WM_DESTROY) {
    PostQuitMessage(0);
    return 0;
  }
  if (msg == WM_NCHITTEST)
    return HTTRANSPARENT;
  if (msg == WM_PAINT) {
    PAINTSTRUCT ps{};
    auto dc = BeginPaint(w, &ps);
    RECT r{};
    GetClientRect(w, &r);
    FillRect(dc, &r, (HBRUSH)GetStockObject(BLACK_BRUSH));
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, RGB(190, 190, 190));
    DrawTextW(
        dc, L"Desklink privacy screen  |  Ctrl + Alt + Shift + F12 to restore",
        -1, &r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    EndPaint(w, &ps);
    return 0;
  }
  return DefWindowProcW(w, msg, wp, lp);
}
int privacyScreen() {
  WNDCLASSW wc{};
  wc.lpfnWndProc = curtainProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = L"DesklinkPrivacy";
  if (!RegisterClassW(&wc))
    return 2;
  HWND w = CreateWindowExW(WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW |
                               WS_EX_LAYERED | WS_EX_TRANSPARENT,
                           wc.lpszClassName, L"Desklink privacy", WS_POPUP,
                           GetSystemMetrics(SM_XVIRTUALSCREEN),
                           GetSystemMetrics(SM_YVIRTUALSCREEN),
                           GetSystemMetrics(SM_CXVIRTUALSCREEN),
                           GetSystemMetrics(SM_CYVIRTUALSCREEN), nullptr,
                           nullptr, wc.hInstance, nullptr);
  if (!w || !SetLayeredWindowAttributes(w, 0, 255, LWA_ALPHA) ||
      !SetWindowDisplayAffinity(w, 0x11) ||
      !RegisterHotKey(w, 1, MOD_CONTROL | MOD_ALT | MOD_SHIFT, VK_F12))
    return 3;
  ShowWindow(w, SW_SHOWNOACTIVATE);
  UpdateWindow(w);
  puts("ready");
  fflush(stdout);
  MSG m{};
  while (GetMessageW(&m, nullptr, 0, 0) > 0)
    DispatchMessageW(&m);
  return 0;
}
