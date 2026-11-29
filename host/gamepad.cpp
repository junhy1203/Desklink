#define WIN32_LEAN_AND_MEAN
#include <cstdio>
#include <windows.h>
#include <xinput.h>

// The optional x64 client talks to an already installed ViGEmBus driver.
int gamepad() {
  HMODULE dll = LoadLibraryExW(L"ViGEmClient.dll", nullptr,
                               LOAD_LIBRARY_SEARCH_APPLICATION_DIR |
                                   LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!dll)
    return 2;
  using Alloc = void *(*)();
  using Free = void (*)(void *);
  using Connect = DWORD (*)(void *);
  using Target = DWORD (*)(void *, void *);
  using Update = DWORD (*)(void *, void *, XINPUT_GAMEPAD);
  auto load = [&](const char *name) { return GetProcAddress(dll, name); };
  auto alloc = (Alloc)load("vigem_alloc"),
       xbox = (Alloc)load("vigem_target_x360_alloc");
  auto connect = (Connect)load("vigem_connect");
  auto add = (Target)load("vigem_target_add"),
       remove = (Target)load("vigem_target_remove");
  auto update = (Update)load("vigem_target_x360_update");
  auto freeTarget = (Free)load("vigem_target_free"),
       disconnect = (Free)load("vigem_disconnect"),
       freeClient = (Free)load("vigem_free");
  if (!alloc || !xbox || !connect || !add || !remove || !update ||
      !freeTarget || !disconnect || !freeClient)
    return 3;
  constexpr DWORD ok = 0x20000000;
  void *bus = alloc();
  if (!bus || connect(bus) != ok)
    return 4;
  void *target = xbox();
  if (!target || add(bus, target) != ok)
    return 5;
  puts("ready");
  fflush(stdout);
  XINPUT_GAMEPAD state{};
  static_assert(sizeof(state) == 12);
  while (fread(&state, 1, sizeof(state), stdin) == sizeof(state)) {
    if (update(bus, target, state) != ok)
      break;
  }
  update(bus, target, {});
  remove(bus, target);
  freeTarget(target);
  disconnect(bus);
  freeClient(bus);
  return 0;
}
