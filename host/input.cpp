#ifdef _WIN32_WINNT
#undef _WIN32_WINNT
#endif
#define _WIN32_WINNT 0x0A00
#define WINVER 0x0A00
#define NTDDI_VERSION 0x0A00000C
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <dxgi.h>
#include <fcntl.h>
#include <io.h>
#include <mutex>
#include <windows.h>
#include <imm.h>

// This process inherits a private stdin pipe from the approved session.
struct Event {
  uint8_t version, op, flags, reserved;
  uint32_t seq;
  int32_t x, y;
};
static_assert(sizeof(Event) == 16);

class MonitorWatch {
  std::mutex mutex;
  HMONITOR handle = nullptr;
  MONITORINFOEXW expected{};
  bool reported = false;
  PTP_TIMER timer = nullptr;

  static bool snapshot(HMONITOR value, MONITORINFOEXW &info) {
    info.cbSize = sizeof(info);
    return GetMonitorInfoW(value, reinterpret_cast<MONITORINFO *>(&info)) != FALSE;
  }

  static void CALLBACK check(PTP_CALLBACK_INSTANCE, void *context, PTP_TIMER) {
    auto &watch = *static_cast<MonitorWatch *>(context);
    std::lock_guard guard(watch.mutex);
    MONITORINFOEXW current{};
    if (watch.handle) watch.matches(current);
  }

  bool matches(MONITORINFOEXW &current) {
    if (snapshot(handle, current) && !wcscmp(current.szDevice, expected.szDevice) &&
        EqualRect(&current.rcMonitor, &expected.rcMonitor)) return true;
    if (!reported) {
      puts("display-invalid");
      fflush(stdout);
      reported = true;
    }
    return false;
  }

public:
  MonitorWatch() {
    timer = CreateThreadpoolTimer(check, this, nullptr);
    if (timer) {
      LARGE_INTEGER delay{};
      delay.QuadPart = -5000000;
      FILETIME due{delay.LowPart, static_cast<DWORD>(delay.HighPart)};
      SetThreadpoolTimer(timer, &due, 500, 0);
    }
  }

  ~MonitorWatch() {
    if (timer) {
      SetThreadpoolTimer(timer, nullptr, 0, 0);
      WaitForThreadpoolTimerCallbacks(timer, TRUE);
      CloseThreadpoolTimer(timer);
    }
  }

  void select(HMONITOR next) {
    std::lock_guard guard(mutex);
    handle = next;
    expected = {};
    reported = false;
    if (snapshot(handle, expected)) {
      puts("display-ready");
      fflush(stdout);
    }
  }

  bool bounds(RECT &rect) {
    std::lock_guard guard(mutex);
    MONITORINFOEXW current{};
    if (!matches(current)) return false;
    rect = current.rcMonitor;
    return true;
  }
};

class Pen {
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  decltype(&CreateSyntheticPointerDevice) createDevice =
      reinterpret_cast<decltype(createDevice)>(GetProcAddress(user32, "CreateSyntheticPointerDevice"));
  decltype(&InjectSyntheticPointerInput) injectPointer =
      reinterpret_cast<decltype(injectPointer)>(GetProcAddress(user32, "InjectSyntheticPointerInput"));
  decltype(&DestroySyntheticPointerDevice) destroyDevice =
      reinterpret_cast<decltype(destroyDevice)>(GetProcAddress(user32, "DestroySyntheticPointerDevice"));
  HSYNTHETICPOINTERDEVICE device = nullptr;
  POINTER_TYPE_INFO pointer{};
  bool pressed = false;

  bool inject(POINTER_FLAGS flags) {
    pointer.penInfo.pointerInfo.pointerFlags = flags;
    return injectPointer(device, &pointer, 1) != FALSE;
  }

public:
  ~Pen() { if (device) destroyDevice(device); }
  void release() {
    if (pressed) inject(POINTER_FLAG_CANCELED | POINTER_FLAG_UP);
    pressed = false;
  }
  bool event(const Event &e, const RECT &r) {
    const unsigned phase = e.flags & 3;
    if (phase > 2 || ((phase == 0) == pressed)) return false;
    if (!createDevice || !injectPointer || !destroyDevice) return false;
    if (!device) device = createDevice(PT_PEN, 1, POINTER_FEEDBACK_DEFAULT);
    if (!device) return false;
    pointer.type = PT_PEN;
    auto &pen = pointer.penInfo;
    pen.pointerInfo.pointerType = PT_PEN;
    pen.pointerInfo.pointerId = 1;
    const POINT location = {
        r.left + MulDiv(std::clamp(e.x, 0, 65535), r.right-r.left-1, 65535),
        r.top + MulDiv(std::clamp(e.y, 0, 65535), r.bottom-r.top-1, 65535)};
    const bool moved = location.x != pen.pointerInfo.ptPixelLocation.x ||
                       location.y != pen.pointerInfo.ptPixelLocation.y;
    pen.pointerInfo.ptPixelLocation = location;
    pen.penMask = PEN_MASK_PRESSURE;
    pen.pressure = MulDiv(e.flags >> 2, 1024, 63);
    constexpr auto contact = POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_FIRSTBUTTON;
    if (phase == 2 && moved && !inject(contact | POINTER_FLAG_UPDATE)) return false;
    if (!inject(phase == 2 ? POINTER_FLAG_UP : contact | (phase == 0 ? POINTER_FLAG_DOWN : POINTER_FLAG_UPDATE))) return false;
    pressed = phase != 2;
    return true;
  }
};
class TouchScreen {
  std::array<POINTER_TOUCH_INFO, 10> slots{};
  bool initialized = false;
  bool confirmed = false;
  std::mutex mutex;
  PTP_TIMER timer = nullptr;

  void cancelContacts() {
    for (auto &s : slots)
      if (s.pointerInfo.pointerFlags)
        s.pointerInfo.pointerFlags = POINTER_FLAG_UP | POINTER_FLAG_CANCELED;
    frame();
    slots = {};
    if (timer) SetThreadpoolTimer(timer, nullptr, 0, 0);
  }
  void reportError() {
    puts("touch-error");
    fflush(stdout);
    confirmed = false;
    cancelContacts();
  }
  static void CALLBACK refresh(PTP_CALLBACK_INSTANCE, void *context, PTP_TIMER) {
    auto &touch = *static_cast<TouchScreen *>(context);
    std::lock_guard guard(touch.mutex);
    if (!touch.frame()) touch.reportError();
  }
  bool frame() {
    std::array<POINTER_TOUCH_INFO, 10> contacts{};
    UINT count = 0;
    for (const auto &s : slots)
      if (s.pointerInfo.pointerFlags)
        contacts[count++] = s;
    if (!count)
      return true;
    for (int attempt = 0; attempt < 4; ++attempt) {
      if (InjectTouchInput(count, contacts.data()))
        return true;
      if (GetLastError() != ERROR_NOT_READY)
        break;
      Sleep(1);
    }
    return false;
  }
  static constexpr DWORD moving =
      POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_UPDATE;

public:
  ~TouchScreen() {
    if (timer) {
      SetThreadpoolTimer(timer, nullptr, 0, 0);
      WaitForThreadpoolTimerCallbacks(timer, TRUE);
      CloseThreadpoolTimer(timer);
    }
  }
  void release() {
    std::lock_guard guard(mutex);
    cancelContacts();
  }
  void event(const Event &e, const RECT &r) {
    std::lock_guard guard(mutex);
    unsigned id = e.flags >> 2, phase = e.flags & 3;
    if (id >= slots.size() || phase > 2)
      return;
    auto &s = slots[id];
    if ((phase == 0) != (s.pointerInfo.pointerFlags == 0))
      return;
    if (!initialized) {
      if (!InitializeTouchInjection(UINT(slots.size()), TOUCH_FEEDBACK_INDIRECT)) { reportError(); return; }
      initialized = true;
    }
    if (!timer) {
      timer = CreateThreadpoolTimer(refresh, this, nullptr);
      if (!timer) { reportError(); return; }
    }
    POINT point{
        r.left + MulDiv(std::clamp(e.x, 0, 65535), r.right - r.left - 1, 65535),
        r.top + MulDiv(std::clamp(e.y, 0, 65535), r.bottom - r.top - 1, 65535)};
    s.pointerInfo.pointerType = PT_TOUCH;
    s.pointerInfo.pointerId = id + 1;
    s.pointerInfo.ptPixelLocation = point;
    s.touchMask = TOUCH_MASK_CONTACTAREA | TOUCH_MASK_PRESSURE;
    s.rcContact = {point.x - 2, point.y - 2, point.x + 2, point.y + 2};
    s.pressure = 512;
    // Windows validates UP against the last UPDATE even for a stationary tap.
    if (phase == 2) {
      s.pointerInfo.pointerFlags = moving;
      if (!frame()) { reportError(); return; }
    }
    s.pointerInfo.pointerFlags =
        phase == 0
            ? POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT
        : phase == 1 ? moving
                     : POINTER_FLAG_UP;
    if (!frame()) { reportError(); return; }
    s.pointerInfo.pointerFlags = phase == 2 ? 0 : moving;
    if (phase == 0) {
      // Windows cancels idle injected contacts. Keep stationary fingers down
      // independently of receiver timers, network jitter and long presses.
      LARGE_INTEGER delay{};
      delay.QuadPart = -300000;
      FILETIME due{delay.LowPart, static_cast<DWORD>(delay.HighPart)};
      SetThreadpoolTimer(timer, &due, 30, 0);
      if (!confirmed) { puts("touch-injected"); fflush(stdout); confirmed = true; }
    } else if (phase == 2 && std::none_of(slots.begin(), slots.end(),
        [](const auto &slot) { return slot.pointerInfo.pointerFlags != 0; })) {
      SetThreadpoolTimer(timer, nullptr, 0, 0);
    }
  }
};
static DWORD integrityLevel(HANDLE process) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return 0;
  alignas(TOKEN_MANDATORY_LABEL) std::array<unsigned char, 256> buffer{};
  DWORD size = 0, level = 0;
  if (GetTokenInformation(token, TokenIntegrityLevel, buffer.data(), static_cast<DWORD>(buffer.size()), &size)) {
    const auto sid = reinterpret_cast<const TOKEN_MANDATORY_LABEL *>(buffer.data())->Label.Sid;
    if (IsValidSid(sid) && *GetSidSubAuthorityCount(sid) > 0)
      level = *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
  }
  CloseHandle(token);
  return level;
}

static void reportBlockedInput() {
  static std::atomic<ULONGLONG> lastReport{0};
  const auto now = GetTickCount64();
  auto previous = lastReport.load();
  if (now - previous < 4000 || !lastReport.compare_exchange_strong(previous, now)) return;
  DWORD pid = 0;
  GetWindowThreadProcessId(GetForegroundWindow(), &pid);
  HANDLE foreground = pid ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) : nullptr;
  if (!foreground) return;
  const auto target = integrityLevel(foreground);
  CloseHandle(foreground);
  static const auto self = integrityLevel(GetCurrentProcess());
  if (self && target > self) {
    puts("input-elevation-required");
    fflush(stdout);
  }
}

static bool emit(INPUT in) {
  if (SendInput(1, &in, sizeof(in)) == 1) return true;
  reportBlockedInput();
  return false;
}

static void toggleHangul() {
  INPUT keys[2]{};
  keys[0].type = keys[1].type = INPUT_KEYBOARD;
  keys[0].ki.wVk = keys[1].ki.wVk = VK_HANGUL;
  keys[1].ki.dwFlags = KEYEVENTF_KEYUP;
  const auto sent = SendInput(2, keys, sizeof(INPUT));
  if (sent != 2) {
    reportBlockedInput();
    if (sent == 1) emit(keys[1]);
    puts("ime-error");
  } else {
    // The focused application consumes the key on its own input queue.
    Sleep(30);
    const HWND window = GetForegroundWindow();
    const DWORD thread = window ? GetWindowThreadProcessId(window, nullptr) : 0;
    GUITHREADINFO info{sizeof(info)};
    DWORD_PTR mode = 0;
    const HWND ime = thread && GetGUIThreadInfo(thread, &info) && info.hwndFocus
        ? ImmGetDefaultIMEWnd(info.hwndFocus) : nullptr;
    if (ime && PRIMARYLANGID(LOWORD(reinterpret_cast<ULONG_PTR>(GetKeyboardLayout(thread)))) == LANG_KOREAN &&
        SendMessageTimeoutW(ime, WM_IME_CONTROL, 1 /* IMC_GETCONVERSIONMODE */, 0,
                            SMTO_ABORTIFHUNG, 50, &mode))
      puts((mode & IME_CMODE_NATIVE) ? "ime-korean" : "ime-english");
    else
      puts("ime-toggled");
  }
  fflush(stdout);
}
static bool mouse(DWORD flag, LONG x = 0, LONG y = 0, DWORD data = 0) {
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi = {x, y, data, flag, 0, 0};
  return emit(in);
}
static bool key(unsigned scan, bool down) {
  INPUT in{};
  in.type = INPUT_KEYBOARD;
  in.ki.wScan = scan & 255;
  in.ki.dwFlags = KEYEVENTF_SCANCODE |
                  ((scan & 256) ? KEYEVENTF_EXTENDEDKEY : 0) |
                  (down ? 0 : KEYEVENTF_KEYUP);
  return emit(in);
}
static bool bounds(RECT &rect, HMONITOR &monitor) {
  monitor=MonitorFromPoint({0,0},MONITOR_DEFAULTTOPRIMARY);
  MONITORINFO info{};info.cbSize=sizeof(info);
  if(!GetMonitorInfoW(monitor,&info))return false;
  rect=info.rcMonitor;
  return true;
}
int captureAudio();
int muteAudio();
int clipboard(bool writing);
int privacyScreen();
int gamepad();
int listDisplays();
int restoreDisplayMode(const char*,const char*,const char*);
int virtualCount(const char *);
int main(int argc, char **argv) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  _setmode(_fileno(stdin), _O_BINARY);
  if(argc==5 && !std::strcmp(argv[1],"--restore-mode"))return restoreDisplayMode(argv[2],argv[3],argv[4]);
  if (argc == 2 && !std::strcmp(argv[1], "--outputs"))
    return listDisplays();
  if (argc == 2 && !std::strcmp(argv[1], "--vdd-status"))
    return virtualCount(nullptr);
  if (argc == 3 && !std::strcmp(argv[1], "--vdd-count"))
    return virtualCount(argv[2]);
  if (argc == 2 && !std::strcmp(argv[1], "--gamepad"))
    return gamepad();
  if (argc == 2 && !std::strcmp(argv[1], "--clipboard-get")) {
    _setmode(_fileno(stdout), _O_BINARY);
    return clipboard(false);
  }
  if (argc == 2 && !std::strcmp(argv[1], "--clipboard-set"))
    return clipboard(true);
  if (argc == 2 && !std::strcmp(argv[1], "--privacy"))
    return privacyScreen();
  if (argc == 2 && !std::strcmp(argv[1], "--mute"))
    return muteAudio();
  if (argc == 2 && std::strcmp(argv[1], "--audio") == 0) {
    _setmode(_fileno(stdout), _O_BINARY);
    return captureAudio();
  }
  RECT r{};
  HMONITOR monitor{};
  if (!bounds(r, monitor))
    return 2;
  if (argc == 2 && std::strcmp(argv[1], "--monitor") == 0) {
    std::printf(
        "%llu %ld %ld\n",
        static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(monitor)),
        r.right - r.left, r.bottom - r.top);
    return 0;
  }
  int left = GetSystemMetrics(SM_XVIRTUALSCREEN),
      top = GetSystemMetrics(SM_YVIRTUALSCREEN);
  int width = GetSystemMetrics(SM_CXVIRTUALSCREEN),
      height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  if (width <= 1 || height <= 1)
    return 2;
  SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED |
                          ES_SYSTEM_REQUIRED);
  std::array<bool, 512> keys{};
  std::array<bool, 3> buttons{};
  TouchScreen touch;
  Pen pen;
  bool penConfirmed = false;
  bool lockAtEnd = false;
  bool pendingRelease = false;
  const DWORD down[] = {MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_MIDDLEDOWN,
                        MOUSEEVENTF_RIGHTDOWN};
  const DWORD up[] = {MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP,
                      MOUSEEVENTF_RIGHTUP};
  auto release = [&] {
    pen.release();
    touch.release();
    pendingRelease = false;
    for (unsigned i = 0; i < keys.size(); ++i)
      if (keys[i]) {
        keys[i] = !key(i, false);
        pendingRelease |= keys[i];
      }
    for (unsigned i = 0; i < buttons.size(); ++i)
      if (buttons[i]) {
        buttons[i] = !mouse(up[i]);
        pendingRelease |= buttons[i];
      }
  };
  Event e{};
  uint32_t position = 0;
  MonitorWatch monitorWatch;
  monitorWatch.select(monitor);
  bool mouseFailed = false;
  const auto reportMouse = [&](bool ok) {
    if (!ok && !mouseFailed) {
      puts("mouse-error"); fflush(stdout);
      release();
    }
    mouseFailed = !ok;
    return ok;
  };
  while (fread(&e, 1, sizeof(e), stdin) == sizeof(e)) {
    if (e.version != 1)
      break;
    // Retry releases blocked by the previous foreground app before accepting new inputs.
    if (pendingRelease) release();
    if (e.op == 12) {
      release();
      const uint64_t handle = uint32_t(e.x) | (uint64_t(uint32_t(e.y)) << 32);
      monitor = reinterpret_cast<HMONITOR>(static_cast<uintptr_t>(handle));
      monitorWatch.select(monitor);
      continue;
    }
    if (e.op == 1 || e.op == 2 || e.op == 8 || e.op == 13) {
      if (!monitorWatch.bounds(r)) {
        release();
        continue;
      }
      left = GetSystemMetrics(SM_XVIRTUALSCREEN);
      top = GetSystemMetrics(SM_YVIRTUALSCREEN);
      width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
      height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
      if (width <= 1 || height <= 1)
        continue;
    }
    if (e.op == 2 || (e.op == 1 && e.seq >= position)) {
      position = std::max(position, e.seq);
      auto axis = [](int n, int lo, int len, int origin, int total) {
        double pixel = lo + std::clamp(n, 0, 65535) * (len - 1) / 65535.0;
        return static_cast<LONG>((pixel - origin) * 65535 / (total - 1) + 0.5);
      };
      if (!reportMouse(mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE |
                     MOUSEEVENTF_VIRTUALDESK,
                 axis(e.x, r.left, r.right - r.left, left, width),
                 axis(e.y, r.top, r.bottom - r.top, top, height))))
        continue;
    }
    if (e.op == 10) {
      lockAtEnd = e.x == 1;
    } else if (e.op == 11) {
      if (e.x == 0)
        LockWorkStation();
      else if (e.x == 1 || e.x == 2) {
        wchar_t path[MAX_PATH]{};
        if (GetSystemDirectoryW(path, MAX_PATH) &&
            wcscat_s(path, L"\\shutdown.exe") == 0) {
          wchar_t restart[] = L"shutdown.exe /r /t 0",
                  shutdown[] = L"shutdown.exe /s /t 0";
          STARTUPINFOW si{};
          si.cb = sizeof(si);
          PROCESS_INFORMATION pi{};
          if (CreateProcessW(path, e.x == 1 ? restart : shutdown, nullptr,
                             nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr,
                             &si, &pi)) {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
          }
        }
      }
    } else if (e.op == 13) {
      if (!pen.event(e, r)) {
        puts("pen-error"); fflush(stdout); pen.release(); penConfirmed = false;
      } else if (!penConfirmed && (e.flags & 3) == 0) {
        puts("pen-injected"); fflush(stdout); penConfirmed = true;
      }
    } else if (e.op == 8) {
      touch.event(e, r);
    } else if (e.op == 14) {
      toggleHangul();
    } else if (e.op == 9 && e.x >= 0 && e.x <= 0xffff) {
      INPUT in{};
      in.type = INPUT_KEYBOARD;
      in.ki.wScan = static_cast<WORD>(e.x);
      in.ki.dwFlags = KEYEVENTF_UNICODE;
      if (!emit(in))
        continue;
      in.ki.dwFlags |= KEYEVENTF_KEYUP;
      emit(in);
    } else if (e.op == 6) {
      reportMouse(mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE, std::clamp(e.x, -2048, 2048),
                       std::clamp(e.y, -2048, 2048)));
    } else if (e.op == 2 || e.op == 7) {
      unsigned b = e.flags >> 1;
      bool pressed = e.flags & 1;
      if (b < 3 && buttons[b] != pressed) {
        if (reportMouse(mouse(pressed ? down[b] : up[b]))) buttons[b] = pressed;
        else release();
      }
    } else if (e.op == 3 && e.x > 0 && e.x < 512) {
      bool pressed = e.flags & 1;
      if (keys[e.x] != pressed) {
        if (key(e.x, pressed)) keys[e.x] = pressed;
        else release();
      }
    } else if (e.op == 4) {
      mouse(MOUSEEVENTF_WHEEL, 0, 0, std::clamp(e.y, -1200, 1200));
    } else if (e.op == 5)
      release();
  }
  release();
  if (lockAtEnd)
    LockWorkStation();
  return 0;
}
