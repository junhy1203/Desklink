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
#include <bitset>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <dxgi.h>
#include <fcntl.h>
#include <io.h>
#include <mutex>
#include <optional>
#include <vector>
#include <windows.h>
#include <imm.h>
#include "stream-priority.h"

// This process inherits a private stdin pipe from the approved session.
struct Event {
  uint8_t version, op, flags, reserved;
  uint32_t seq;
  int32_t x, y;
};
static_assert(sizeof(Event) == 16);
static constexpr uint8_t touchKeepsMousePosition = 0x80;

class MonitorWatch {
  std::mutex mutex;
  const HDESK desktop = GetThreadDesktop(GetCurrentThreadId());
  bool desktopBlocked = false;
  bool resetInput = false;
  HMONITOR handle = nullptr;
  MONITORINFOEXW expected{};
  bool reported = false;
  PTP_TIMER timer = nullptr;

  static bool snapshot(HMONITOR value, MONITORINFOEXW &info) {
    info.cbSize = sizeof(info);
    return GetMonitorInfoW(value, reinterpret_cast<MONITORINFO *>(&info)) != FALSE;
  }

  void checkDesktop() {
    BOOL receivingInput = FALSE;
    if (!desktop || !GetUserObjectInformationW(desktop, UOI_IO, &receivingInput,
                                                sizeof(receivingInput), nullptr))
      return;
    const bool blocked = !receivingInput;
    if (blocked == desktopBlocked) return;
    desktopBlocked = blocked;
    resetInput |= blocked;
    puts(blocked ? "input-desktop-blocked" : "input-desktop-ready");
    fflush(stdout);
  }

  static void CALLBACK check(PTP_CALLBACK_INSTANCE, void *context, PTP_TIMER) {
    auto &watch = *static_cast<MonitorWatch *>(context);
    std::lock_guard guard(watch.mutex);
    MONITORINFOEXW current{};
    watch.checkDesktop();
    if (watch.handle && !watch.desktopBlocked) watch.matches(current);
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
    checkDesktop();
    timer = CreateThreadpoolTimer(check, this, nullptr);
    if (timer) {
      LARGE_INTEGER delay{};
      // Detect a desktop switch even while the viewer is waiting for a prompt
      // and no mouse or keyboard reports are arriving.
      constexpr DWORD pollMs = 25;
      delay.QuadPart = -10000LL * pollMs;
      FILETIME due{delay.LowPart, static_cast<DWORD>(delay.HighPart)};
      SetThreadpoolTimer(timer, &due, pollMs, 0);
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

  bool inputAllowed(bool &reset) {
    std::lock_guard guard(mutex);
    checkDesktop();
    if (desktopBlocked) return false;
    reset = resetInput;
    resetInput = false;
    return true;
  }
};

static void reportBlockedInput();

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
  std::bitset<10> pendingTouches;
  std::mutex mutex;
  HANDLE timer = nullptr;
  HANDLE stopTimer = nullptr;
  HANDLE timerThread = nullptr;
  struct SavedMouse {
    POINT position;
    bool wasShowing;
    std::array<POINT, 16> touchPoints{};
    size_t count = 0;
    size_t next = 0;
  };
  std::optional<SavedMouse> savedMouse;
  using Clock = std::chrono::steady_clock;
  std::optional<Clock::time_point> nextTouchFrame;
  std::optional<Clock::time_point> restoreUntil;

  static bool samePoint(POINT a, POINT b) { return a.x == b.x && a.y == b.y; }

  void restoreMouse() {
    CURSORINFO current{sizeof(current)};
    if (!savedMouse || !GetCursorInfo(&current)) return;
    const bool suppressed = (current.flags & CURSOR_SUPPRESSED) != 0;
    auto &saved = *savedMouse;
    const auto end = saved.touchPoints.begin() + saved.count;
    const bool atTouch = std::any_of(saved.touchPoints.begin(), end,
        [&](POINT point) { return samePoint(current.ptScreenPos, point); });
    if (!suppressed && !atTouch) {
      if (current.flags & CURSOR_SHOWING) {
        saved.position = current.ptScreenPos;
        saved.wasShowing = true;
      }
      return;
    }
    if (!samePoint(current.ptScreenPos, saved.position))
      SetCursorPos(saved.position.x, saved.position.y);
    if (suppressed && saved.wasShowing) {
      // A cursor position change alone leaves Windows in the touch-suppressed state.
      const int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
      const int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
      if (width <= 0 || height <= 0) return;
      const auto axis = [](LONG pixel, int origin, int size) {
        const int64_t relative = std::clamp<int64_t>(int64_t(pixel) - origin, 0, size - 1);
        return static_cast<LONG>((relative * 65536 + 32768) / size);
      };
      INPUT move{};
      move.type = INPUT_MOUSE;
      move.mi.dx = axis(saved.position.x, GetSystemMetrics(SM_XVIRTUALSCREEN), width);
      move.mi.dy = axis(saved.position.y, GetSystemMetrics(SM_YVIRTUALSCREEN), height);
      move.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
      SendInput(1, &move, sizeof(move));
    }
  }

  void scheduleTouchFrame(std::chrono::milliseconds delay) {
    nextTouchFrame = Clock::now() + delay;
    armTouchFrame(delay);
  }

  void armTouchFrame(Clock::duration delay) {
    using TimerTick = std::chrono::duration<LONGLONG, std::ratio<1, 10000000>>;
    LARGE_INTEGER ticks{};
    ticks.QuadPart = -std::max<LONGLONG>(1, std::chrono::ceil<TimerTick>(delay).count());
    SetWaitableTimer(timer, &ticks, 0, nullptr, nullptr, FALSE);
  }

  void finishContacts() {
    nextTouchFrame.reset();
    if (!timer) return;
    if (!savedMouse) {
      CancelWaitableTimer(timer);
      return;
    }
    // A legacy window can process the promoted mouse event well after touch-up.
    if (!restoreUntil) restoreUntil = Clock::now() + std::chrono::milliseconds(500);
    constexpr DWORD restorePollMs = 16;
    LARGE_INTEGER delay{};
    delay.QuadPart = -10000LL * restorePollMs;
    SetWaitableTimer(timer, &delay, restorePollMs, nullptr, nullptr, FALSE);
  }

  void cancelContacts() {
    if (pendingTouches.any()) frame();
    pendingTouches.reset();
    for (auto &s : slots)
      if (s.pointerInfo.pointerFlags)
        s.pointerInfo.pointerFlags = POINTER_FLAG_UP | POINTER_FLAG_CANCELED;
    frame();
    slots = {};
    finishContacts();
  }
  void reportError() {
    reportBlockedInput();
    puts("touch-error");
    fflush(stdout);
    confirmed = false;
    cancelContacts();
  }
  static DWORD WINAPI runTimer(void *context) {
    auto &touch = *static_cast<TouchScreen *>(context);
    const HANDLE timers[] = {touch.stopTimer, touch.timer};
    while (WaitForMultipleObjects(2, timers, FALSE, INFINITE) == WAIT_OBJECT_0 + 1) {
      std::lock_guard guard(touch.mutex);
      touch.refresh();
    }
    return 0;
  }
  bool startTimer() {
    timer = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
    if (!timer) timer = CreateWaitableTimerW(nullptr, FALSE, nullptr);
    if (timer) {
      stopTimer = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      if (stopTimer) timerThread = CreateThread(nullptr, 0, runTimer, this, 0, nullptr);
    }
    if (timerThread) return true;
    if (stopTimer) CloseHandle(stopTimer);
    if (timer) CloseHandle(timer);
    stopTimer = timer = nullptr;
    return false;
  }
  void refresh() {
    if (restoreUntil) {
      if (Clock::now() >= *restoreUntil) {
        savedMouse.reset();
        restoreUntil.reset();
        CancelWaitableTimer(timer);
      } else {
        restoreMouse();
      }
      return;
    }
    if (!nextTouchFrame) return;
    const auto remaining = *nextTouchFrame - Clock::now();
    if (remaining > Clock::duration::zero()) {
      armTouchFrame(remaining);
      return;
    }
    updateContacts();
  }
  void updateContacts() {
    pendingTouches.reset();
    if (!frame()) reportError();
    else scheduleTouchFrame(std::chrono::milliseconds(30));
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
      if (InjectTouchInput(count, contacts.data())) {
        if (savedMouse) {
          auto &saved = *savedMouse;
          for (UINT i = 0; i < count; ++i) {
            const POINT point = contacts[i].pointerInfo.ptPixelLocation;
            const auto end = saved.touchPoints.begin() + saved.count;
            if (std::any_of(saved.touchPoints.begin(), end, [&](POINT used) { return samePoint(point, used); }))
              continue;
            saved.touchPoints[saved.next] = point;
            saved.next = (saved.next + 1) % saved.touchPoints.size();
            saved.count = std::min(saved.count + 1, saved.touchPoints.size());
          }
        }
        return true;
      }
      if (GetLastError() != ERROR_NOT_READY)
        break;
      // Windows can reject two frames within the same 0.1 ms timestamp window.
      // Retrying with Sleep(1) may instead stall input for a full system tick.
      const auto retryAt = Clock::now() + std::chrono::microseconds(150);
      while (Clock::now() < retryAt) SwitchToThread();
    }
    return false;
  }
  static constexpr DWORD moving =
      POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_UPDATE;

public:
  template<class Send>
  bool moveMouse(Send send, std::optional<POINT> target = std::nullopt) {
    std::lock_guard guard(mutex);
    const bool ok = send();
    if (!ok || !savedMouse) return ok;
    CURSORINFO current{sizeof(current)};
    if (GetCursorInfo(&current) && !(current.flags & CURSOR_SUPPRESSED)) {
      savedMouse->position = target.value_or(current.ptScreenPos);
      savedMouse->wasShowing = (current.flags & CURSOR_SHOWING) != 0;
    } else if (target) {
      savedMouse->position = *target;
    }
    return ok;
  }

  bool initialize() {
    if (!initialized)
      initialized = InitializeTouchInjection(UINT(slots.size()), TOUCH_FEEDBACK_DEFAULT) != FALSE;
    return initialized;
  }
  ~TouchScreen() {
    if (timerThread) {
      SetEvent(stopTimer);
      WaitForSingleObject(timerThread, INFINITE);
      CloseHandle(timerThread);
      CloseHandle(stopTimer);
      CloseHandle(timer);
    }
  }
  void release() {
    std::lock_guard guard(mutex);
    cancelContacts();
  }
  void event(const Event &e, const RECT &r, bool followCursor) {
    std::lock_guard guard(mutex);
    unsigned id = (e.flags & ~touchKeepsMousePosition) >> 2, phase = e.flags & 3;
    if (id >= slots.size() || phase > 2)
      return;
    auto &s = slots[id];
    if ((phase == 0) != (s.pointerInfo.pointerFlags == 0))
      return;
    if (!initialize()) { reportError(); return; }
    if (!timer && !startTimer()) { reportError(); return; }
    POINT point{
        r.left + MulDiv(std::clamp(e.x, 0, 65535), r.right - r.left - 1, 65535),
        r.top + MulDiv(std::clamp(e.y, 0, 65535), r.bottom - r.top - 1, 65535)};
    const bool moved = !samePoint(point, s.pointerInfo.ptPixelLocation);
    if (phase == 0 && std::none_of(slots.begin(), slots.end(),
        [](const auto &slot) { return slot.pointerInfo.pointerFlags != 0; })) {
      if (restoreUntil) restoreMouse();
      restoreUntil.reset();
      if (!(e.flags & touchKeepsMousePosition)) savedMouse.reset();
      else if (!savedMouse) {
        CURSORINFO current{sizeof(current)};
        if (GetCursorInfo(&current))
          savedMouse = SavedMouse{current.ptScreenPos, (current.flags & CURSOR_SHOWING) != 0};
      }
    }
    s.pointerInfo.pointerType = PT_TOUCH;
    s.pointerInfo.pointerId = id + 1;
    s.pointerInfo.ptPixelLocation = point;
    s.touchMask = TOUCH_MASK_CONTACTAREA | TOUCH_MASK_PRESSURE;
    s.rcContact = {point.x - 2, point.y - 2, point.x + 2, point.y + 2};
    s.pressure = 512;
    if (phase == 1) {
      if (!moved) return;
      const auto active = std::count_if(slots.begin(), slots.end(),
          [](const auto &slot) { return slot.pointerInfo.pointerFlags != 0; });
      const bool first = pendingTouches.none();
      pendingTouches.set(id);
      // A single finger can scroll as soon as its report arrives. A complete
      // set of moving fingers can also commit without waiting for the timer.
      if (pendingTouches.count() >= static_cast<size_t>(active)) updateContacts();
      else if (first) scheduleTouchFrame(std::chrono::milliseconds(4));
      return;
    }
    pendingTouches.reset();
    // Windows validates UP against the last UPDATE even for a stationary tap.
    if (phase == 2) {
      s.pointerInfo.pointerFlags = moving;
      if (!frame()) { reportError(); return; }
    }
    s.pointerInfo.pointerFlags =
        phase == 0
            ? POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT
            : POINTER_FLAG_UP;
    if (!frame()) { reportError(); return; }
    s.pointerInfo.pointerFlags = phase == 2 ? 0 : moving;
    if (phase == 2 && std::none_of(slots.begin(), slots.end(),
        [](const auto &slot) { return slot.pointerInfo.pointerFlags != 0; })) {
      finishContacts();
      if (id == 0 && followCursor) SetCursorPos(point.x, point.y);
    } else {
      // Windows cancels idle injected contacts, even if the viewer is quiet.
      scheduleTouchFrame(std::chrono::milliseconds(30));
      if (phase == 0 && !confirmed) { puts("touch-injected"); fflush(stdout); confirmed = true; }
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

static HWND focusedInputWindow() {
  GUITHREADINFO info{sizeof(info)};
  if (GetGUIThreadInfo(0, &info) && info.hwndFocus) return info.hwndFocus;
  return GetForegroundWindow();
}

static bool isKoreanIME(HKL layout) {
  return PRIMARYLANGID(LOWORD(reinterpret_cast<ULONG_PTR>(layout))) == LANG_KOREAN && ImmIsIME(layout);
}

static bool selectKoreanIME(HWND foreground, HWND focus, DWORD thread) {
  if (!foreground || !focus || !thread) return false;
  if (isKoreanIME(GetKeyboardLayout(thread))) return true;

  const int count = GetKeyboardLayoutList(0, nullptr);
  if (count <= 0) return false;
  std::vector<HKL> layouts(count);
  const auto end = layouts.begin() + GetKeyboardLayoutList(count, layouts.data());
  const auto korean = std::find_if(layouts.begin(), end, isKoreanIME);
  if (korean == end || focusedInputWindow() != focus ||
      !PostMessageW(focus, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(*korean))) return false;

  // The focused program applies the posted request on its own UI thread.
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(160);
  while (GetForegroundWindow() == foreground) {
    if (isKoreanIME(GetKeyboardLayout(thread)))
      return GetWindowThreadProcessId(focusedInputWindow(), nullptr) == thread;
    if (std::chrono::steady_clock::now() >= deadline) break;
    Sleep(4);
  }
  return false;
}

class IMEFeedback {
  std::mutex mutex;
  PTP_TIMER timer = nullptr;
  HWND foreground = nullptr;
  DWORD thread = 0;
  using Clock = std::chrono::steady_clock;
  Clock::time_point due;
  unsigned generation = 0;

  void schedule(Clock::duration delay) {
    using TimerTick = std::chrono::duration<LONGLONG, std::ratio<1, 10000000>>;
    LARGE_INTEGER ticks{};
    ticks.QuadPart = -std::max<LONGLONG>(1, std::chrono::ceil<TimerTick>(delay).count());
    FILETIME time{ticks.LowPart, static_cast<DWORD>(ticks.HighPart)};
    SetThreadpoolTimer(timer, &time, 0, 0);
  }

  static void CALLBACK check(PTP_CALLBACK_INSTANCE, void *context, PTP_TIMER) {
    auto &feedback = *static_cast<IMEFeedback *>(context);
    HWND foreground;
    DWORD thread;
    unsigned generation;
    {
      std::lock_guard lock(feedback.mutex);
      if (!feedback.foreground) return;
      const auto remaining = feedback.due - Clock::now();
      if (remaining > Clock::duration::zero()) {
        feedback.schedule(remaining);
        return;
      }
      foreground = feedback.foreground;
      thread = feedback.thread;
      generation = feedback.generation;
      feedback.foreground = nullptr;
    }
    const HWND focus = focusedInputWindow();
    const HWND ime = GetForegroundWindow() == foreground && focus ? ImmGetDefaultIMEWnd(focus) : nullptr;
    DWORD_PTR mode = 0;
    const bool known = ime && GetWindowThreadProcessId(focus, nullptr) == thread && isKoreanIME(GetKeyboardLayout(thread)) &&
        SendMessageTimeoutW(ime, WM_IME_CONTROL, 1 /* IMC_GETCONVERSIONMODE */, 0,
                            SMTO_ABORTIFHUNG, 50, &mode);
    std::lock_guard lock(feedback.mutex);
    if (feedback.generation != generation) return;
    puts(known ? ((mode & IME_CMODE_NATIVE) ? "ime-korean" : "ime-english") : "ime-toggled");
    fflush(stdout);
  }

public:
  ~IMEFeedback() {
    if (!timer) return;
    SetThreadpoolTimer(timer, nullptr, 0, 0);
    WaitForThreadpoolTimerCallbacks(timer, TRUE);
    CloseThreadpoolTimer(timer);
  }

  void invalidate() {
    std::lock_guard lock(mutex);
    ++generation;
    foreground = nullptr;
  }

  void request(HWND window, DWORD inputThread) {
    std::lock_guard lock(mutex);
    if (!timer) timer = CreateThreadpoolTimer(check, this, nullptr);
    if (!timer) {
      puts("ime-toggled");
      fflush(stdout);
      return;
    }
    foreground = window;
    thread = inputThread;
    // Query after the focused app has consumed the key, off the input thread.
    constexpr auto delay = std::chrono::milliseconds(30);
    due = Clock::now() + delay;
    schedule(delay);
  }
};

static void toggleHangul(IMEFeedback &feedback) {
  feedback.invalidate();
  const HWND foreground = GetForegroundWindow();
  const HWND focus = focusedInputWindow();
  const DWORD thread = focus ? GetWindowThreadProcessId(focus, nullptr) : 0;
  if (!selectKoreanIME(foreground, focus, thread) || GetForegroundWindow() != foreground ||
      GetWindowThreadProcessId(focusedInputWindow(), nullptr) != thread || !isKoreanIME(GetKeyboardLayout(thread))) {
    reportBlockedInput();
    puts("ime-layout-error");
    fflush(stdout);
    return;
  }

  INPUT keys[2]{};
  keys[0].type = keys[1].type = INPUT_KEYBOARD;
  keys[0].ki.wVk = keys[1].ki.wVk = VK_HANGUL;
  keys[1].ki.dwFlags = KEYEVENTF_KEYUP;
  const auto sent = SendInput(2, keys, sizeof(INPUT));
  if (sent != 2) {
    reportBlockedInput();
    if (sent == 1) emit(keys[1]);
    puts("ime-error");
    fflush(stdout);
  } else feedback.request(foreground, thread);
}
static INPUT mouseInput(DWORD flag, LONG x = 0, LONG y = 0, DWORD data = 0) {
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi = {x, y, data, flag, 0, 0};
  return in;
}
static bool mouse(DWORD flag, LONG x = 0, LONG y = 0, DWORD data = 0) {
  return emit(mouseInput(flag, x, y, data));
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

// Each helper owns its contacts and held inputs. Windows shares keyboard,
// mouse buttons and cursor across the helpers in the host's desktop session.
class SharedInput {
  struct State {
    std::array<unsigned, 512> keys{};
    std::array<unsigned, 3> buttons{};
    unsigned helpers = 0;
    DWORD pointerOwner = 0;
    unsigned pointerButtons = 0;
  } local;
  HANDLE mutex = nullptr, mapping = nullptr;

public:
  State *state = &local;

  bool attach(const char *id) {
    char name[96];
    std::snprintf(name, sizeof(name), "Local\\DesklinkInput-%s-lock", id);
    mutex = CreateMutexA(nullptr, FALSE, name);
    std::snprintf(name, sizeof(name), "Local\\DesklinkInput-%s-state", id);
    mapping = CreateFileMappingA(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, sizeof(State), name);
    if (!mutex || !mapping) return false;
    state = static_cast<State *>(MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(State)));
    return state != nullptr;
  }

  void lock() { if (mutex) WaitForSingleObject(mutex, INFINITE); }
  void unlock() { if (mutex) ReleaseMutex(mutex); }

  ~SharedInput() {
    if (state && state != &local) UnmapViewOfFile(state);
    if (mapping) CloseHandle(mapping);
    if (mutex) CloseHandle(mutex);
  }
};

// Only the first press and last release change the Windows input state.
static bool updateHeld(bool &held, unsigned &holders, bool pressed) {
  return held != pressed && (pressed ? holders == 0 : holders == 1);
}
static void setHeld(bool &held, unsigned &holders, bool pressed) {
  if (held == pressed) return;
  if (pressed) ++holders; else --holders;
  held = pressed;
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
int restoreDisplayMode(const char*,const char*,const char*,const char*);
int fitDisplayMode(const char *, const char *, const char *, const char *);
int raiseDisplayRefresh(const char *, const char *);
int virtualCount(const char *);
int main(int argc, char **argv) {
  if (argc == 2 && !std::strcmp(argv[1], "--self-test")) return 0;
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  _setmode(_fileno(stdin), _O_BINARY);
  if ((argc == 5 || argc == 6) && !std::strcmp(argv[1], "--restore-mode"))
    return restoreDisplayMode(argv[2], argv[3], argv[4], argc == 6 ? argv[5] : nullptr);
  if (argc == 6 && !std::strcmp(argv[1], "--fit-output-mode"))
    return fitDisplayMode(argv[2], argv[3], argv[4], argv[5]);
  if (argc == 4 && !std::strcmp(argv[1], "--raise-output-refresh"))
    return raiseDisplayRefresh(argv[2], argv[3]);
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
  SharedInput shared;
  if (argc == 3 && !std::strcmp(argv[1], "--shared-input") && !shared.attach(argv[2]))
    return 2;
  {
    std::lock_guard lock(shared);
    ++shared.state->helpers;
  }
  StreamingThreadPriority priority(L"Games");
  SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED |
                          ES_SYSTEM_REQUIRED);
  std::array<bool, 512> keys{};
  std::array<bool, 3> buttons{};
  // Keep the single Windows cursor with the helper whose button is being held.
  // Other helpers still send key, touch, pen, and button state changes.
  const DWORD helperID = GetCurrentProcessId();
  TouchScreen touch;
  puts(touch.initialize() ? "touch-independent\ntouch-ready" : "touch-error");
  fflush(stdout);
  Pen pen;
  IMEFeedback imeFeedback;
  bool penConfirmed = false;
  bool lockAtEnd = false;
  bool pendingRelease = false;
  struct AbsoluteMousePosition {
    uint32_t sequence;
    INPUT move;
    POINT point;
  };
  std::optional<AbsoluteMousePosition> lastMotion;
  const DWORD down[] = {MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_MIDDLEDOWN,
                        MOUSEEVENTF_RIGHTDOWN};
  const DWORD up[] = {MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP,
                      MOUSEEVENTF_RIGHTUP};
  DWORD checkedOwner = 0;
  ULONGLONG nextOwnerCheck = 0;
  const auto ownsPointer = [&] {
    auto &state = *shared.state;
    if (!state.pointerOwner || state.pointerOwner == helperID) return true;
    const ULONGLONG now = GetTickCount64();
    if (state.pointerOwner == checkedOwner && now < nextOwnerCheck) return false;
    checkedOwner = state.pointerOwner;
    nextOwnerCheck = now + 250;
    HANDLE owner = OpenProcess(SYNCHRONIZE, FALSE, checkedOwner);
    const bool ended = owner ? WaitForSingleObject(owner, 0) == WAIT_OBJECT_0 : GetLastError() == ERROR_INVALID_PARAMETER;
    if (owner) CloseHandle(owner);
    if (!ended) return false;
    for (unsigned i = 0; i < buttons.size(); ++i)
      if ((state.pointerButtons & (1u << i)) && state.buttons[i] && !--state.buttons[i]) mouse(up[i]);
    state.pointerOwner = 0;
    state.pointerButtons = 0;
    return true;
  };
  const auto updatePointerOwner = [&] {
    if (!ownsPointer()) return;
    unsigned mask = 0;
    for (unsigned i = 0; i < buttons.size(); ++i)
      if (buttons[i]) mask |= 1u << i;
    shared.state->pointerOwner = mask ? helperID : 0;
    shared.state->pointerButtons = mask;
  };
  auto release = [&] {
    lastMotion.reset();
    pen.release();
    touch.release();
    std::lock_guard lock(shared);
    pendingRelease = false;
    for (unsigned i = 0; i < keys.size(); ++i)
      if (keys[i]) {
        auto &holders = shared.state->keys[i];
        if (!updateHeld(keys[i], holders, false) || key(i, false))
          setHeld(keys[i], holders, false);
        pendingRelease |= keys[i];
      }
    for (unsigned i = 0; i < buttons.size(); ++i)
      if (buttons[i]) {
        auto &holders = shared.state->buttons[i];
        if (!updateHeld(buttons[i], holders, false) || mouse(up[i]))
          setHeld(buttons[i], holders, false);
        pendingRelease |= buttons[i];
      }
    updatePointerOwner();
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
    if (e.op == 12) {
      const uint64_t handle = uint32_t(e.x) | (uint64_t(uint32_t(e.y)) << 32);
      monitor = reinterpret_cast<HMONITOR>(static_cast<uintptr_t>(handle));
      monitorWatch.select(monitor);
    }
    bool reset = false;
    if (!monitorWatch.inputAllowed(reset)) continue;
    // Release held inputs before handling events on the restored desktop.
    if (reset || pendingRelease || e.op == 12) release();
    if (e.op == 12) continue;
    const bool wheelAtPoint = e.op == 4 && e.flags == 1;
    if (e.op == 1 || e.op == 2 || e.op == 8 || e.op == 13 || wheelAtPoint) {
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
    const bool positioned = e.op == 2 || wheelAtPoint || (e.op == 1 && e.seq >= position);
    INPUT move{};
    POINT mouseTarget{};
    if (positioned) {
      position = std::max(position, e.seq);
      auto axis = [](int n, int lo, int len, int origin, int total) {
        double pixel = lo + std::clamp(n, 0, 65535) * (len - 1) / 65535.0;
        return static_cast<LONG>((pixel - origin) * 65535 / (total - 1) + 0.5);
      };
      const int pointerX = wheelAtPoint ? uint32_t(e.x) & 65535 : e.x;
      const int pointerY = wheelAtPoint ? uint32_t(e.x) >> 16 : e.y;
      move = mouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                 axis(pointerX, r.left, r.right - r.left, left, width),
                 axis(pointerY, r.top, r.bottom - r.top, top, height));
      mouseTarget = {left + static_cast<LONG>(int64_t(move.mi.dx) * width / 65536),
                     top + static_cast<LONG>(int64_t(move.mi.dy) * height / 65536)};
    }
    // The motion lane can overtake a reliable click or wheel report. Apply the
    // action at its own coordinates, then leave the cursor at the newer move.
    const auto sendAtPointer = [&](INPUT action) {
      const bool restore = lastMotion && lastMotion->sequence > e.seq;
      INPUT events[] = {move, action, restore ? lastMotion->move : INPUT{}};
      return touch.moveMouse([&] { return SendInput(restore ? 3 : 2, events, sizeof(INPUT)) >= 2; },
                             restore ? lastMotion->point : mouseTarget);
    };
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
      lastMotion.reset();
      if (!pen.event(e, r)) {
        reportBlockedInput();
        puts("pen-error"); fflush(stdout); pen.release(); penConfirmed = false;
      } else if (!penConfirmed && (e.flags & 3) == 0) {
        puts("pen-injected"); fflush(stdout); penConfirmed = true;
      }
    } else if (e.op == 8) {
      if (!(e.flags & touchKeepsMousePosition)) lastMotion.reset();
      std::lock_guard lock(shared);
      const auto &held = shared.state->buttons;
      touch.event(e, r, !(e.flags & touchKeepsMousePosition) &&
          std::none_of(held.begin(), held.end(), [](unsigned n) { return n != 0; }));
    } else if (e.op == 14) {
      toggleHangul(imeFeedback);
    } else if (e.op == 9 && e.x >= 0 && e.x <= 0xffff) {
      INPUT typing[2]{};
      typing[0].type = INPUT_KEYBOARD;
      typing[0].ki.wScan = static_cast<WORD>(e.x);
      typing[0].ki.dwFlags = KEYEVENTF_UNICODE;
      typing[1] = typing[0];
      typing[1].ki.dwFlags |= KEYEVENTF_KEYUP;
      const UINT sent = SendInput(2, typing, sizeof(INPUT));
      if (sent == 1) emit(typing[1]);
      if (!sent) reportBlockedInput();
    } else if (e.op == 1 && positioned) {
      std::lock_guard lock(shared);
      if (!ownsPointer()) { lastMotion.reset(); continue; }
      if (reportMouse(touch.moveMouse([&] { return emit(move); }, mouseTarget)))
        lastMotion = AbsoluteMousePosition{e.seq, move, mouseTarget};
    } else if (e.op == 6) {
      lastMotion.reset();
      std::lock_guard lock(shared);
      if (!ownsPointer()) continue;
      reportMouse(touch.moveMouse([&] {
        return mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE, std::clamp(e.x, -2048, 2048),
                     std::clamp(e.y, -2048, 2048));
      }));
    } else if (e.op == 2 || e.op == 7) {
      const unsigned b = e.flags >> 1;
      const bool pressed = e.flags & 1;
      if (b < 3) {
        bool ok = true;
        {
          std::lock_guard lock(shared);
          auto &holders = shared.state->buttons[b];
          const bool transition = updateHeld(buttons[b], holders, pressed);
          const bool moveToButton = positioned && ownsPointer();
          if (!ownsPointer()) lastMotion.reset();
          if (moveToButton && transition) {
            ok = sendAtPointer(mouseInput(pressed ? down[b] : up[b]));
            if (!ok) reportBlockedInput();
          } else if (moveToButton && (!lastMotion || lastMotion->sequence <= e.seq)) {
            ok = touch.moveMouse([&] { return emit(move); }, mouseTarget);
          } else if (transition) {
            ok = mouse(pressed ? down[b] : up[b]);
          }
          if (ok) {
            setHeld(buttons[b], holders, pressed);
            updatePointerOwner();
          }
        }
        reportMouse(ok);
      }
    } else if (e.op == 3 && e.x > 0 && e.x < 512) {
      const bool pressed = e.flags & 1;
      bool ok;
      {
        std::lock_guard lock(shared);
        auto &holders = shared.state->keys[e.x];
        ok = !updateHeld(keys[e.x], holders, pressed) || key(e.x, pressed);
        if (ok) setHeld(keys[e.x], holders, pressed);
      }
      if (!ok) release();
    } else if (e.op == 4) {
      const auto delta = std::clamp(e.y, -1200, 1200);
      std::lock_guard lock(shared);
      if (!ownsPointer()) lastMotion.reset();
      if (wheelAtPoint && ownsPointer()) {
        if (!sendAtPointer(mouseInput(MOUSEEVENTF_WHEEL, 0, 0, delta))) reportBlockedInput();
      } else {
        mouse(MOUSEEVENTF_WHEEL, 0, 0, delta);
      }
    } else if (e.op == 5)
      release();
  }
  release();
  {
    std::lock_guard lock(shared);
    // A closed helper cannot retry a release when Windows blocks SendInput.
    // Drop only its references so a surviving connection can use these keys.
    for (unsigned i = 0; i < keys.size(); ++i)
      setHeld(keys[i], shared.state->keys[i], false);
    for (unsigned i = 0; i < buttons.size(); ++i)
      setHeld(buttons[i], shared.state->buttons[i], false);
    updatePointerOwner();
    if (--shared.state->helpers == 0 && lockAtEnd) LockWorkStation();
  }
  return 0;
}
