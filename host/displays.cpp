#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <windows.h>
#include <vector>
#include <algorithm>
#include <utility>

static bool isVirtualDisplay(const wchar_t *device) {
  for (DWORD i = 0;; i++) {
    DISPLAY_DEVICEW adapter{};
    adapter.cb = sizeof(adapter);
    if (!EnumDisplayDevicesW(nullptr, i, &adapter, 0)) return false;
    if (wcscmp(adapter.DeviceName, device) == 0) {
      return _wcsicmp(adapter.DeviceID, L"ROOT\\MttVDD") == 0 ||
             _wcsicmp(adapter.DeviceString, L"Virtual Display Driver") == 0;
    }
  }
}

// GDI display numbers can be reassigned during a topology change.
static uint64_t displayKey(const wchar_t *device) {
  DISPLAY_DEVICEW target{};
  target.cb = sizeof(target);
  EnumDisplayDevicesW(device, 0, &target, EDD_GET_DEVICE_INTERFACE_NAME);
  const wchar_t *name = *target.DeviceID ? target.DeviceID : device;
  uint64_t key = 14695981039346656037ULL;
  for (; *name; name++) {
    key ^= static_cast<uint16_t>(*name);
    key *= 1099511628211ULL;
  }
  return key;
}

static BOOL CALLBACK printDisplay(HMONITOR monitor, HDC, LPRECT, LPARAM) {
  MONITORINFOEXW info{};
  info.cbSize = sizeof(info);
  if (!GetMonitorInfoW(monitor, &info)) return TRUE;
  unsigned index = 0;
  swscanf(info.szDevice, L"\\\\.\\DISPLAY%u", &index);
  DEVMODEW mode{};
  mode.dmSize = sizeof(mode);
  EnumDisplaySettingsW(info.szDevice, ENUM_CURRENT_SETTINGS, &mode);
  std::printf(
      "%016llx %llu %u %ld %ld %d %d %lu\n",
      static_cast<unsigned long long>(displayKey(info.szDevice)),
      static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(monitor)),
      index, info.rcMonitor.right - info.rcMonitor.left,
      info.rcMonitor.bottom - info.rcMonitor.top,
      !!(info.dwFlags & MONITORINFOF_PRIMARY), isVirtualDisplay(info.szDevice),
      mode.dmDisplayFrequency > 1 ? mode.dmDisplayFrequency : 0UL);
  return TRUE;
}

int listDisplays() {
  return EnumDisplayMonitors(nullptr, nullptr, printDisplay, 0) ? 0 : 2;
}

struct FitModeRequest {
  uint64_t key;
  bool refreshOnly;
  MONITORINFOEXW monitor{};

  static BOOL CALLBACK find(HMONITOR handle, HDC, LPRECT, LPARAM context) {
    auto &request = *reinterpret_cast<FitModeRequest *>(context);
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (GetMonitorInfoW(handle, &info) && (request.refreshOnly || !(info.dwFlags & MONITORINFOF_PRIMARY)) &&
        displayKey(info.szDevice) == request.key && isVirtualDisplay(info.szDevice)) {
      request.monitor = info;
      return FALSE;
    }
    return TRUE;
  }
};

static int fitVirtualDisplayMode(const char *id, int w, int h, int hz, bool refreshOnly) {
  char *end = nullptr;
  const auto key = std::strtoull(id, &end, 16);
  if (end - id != 16 || *end || (!refreshOnly && (w < 160 || w > 8192 || h < 90 || h > 8192)) ||
      hz < 1 || hz > 120) return 2;
  FitModeRequest request{key, refreshOnly};
  EnumDisplayMonitors(nullptr, nullptr, FitModeRequest::find, reinterpret_cast<LPARAM>(&request));
  const auto *device = request.monitor.szDevice;
  DEVMODEW current{};
  current.dmSize = sizeof(current);
  if (!*device || !EnumDisplaySettingsW(device, ENUM_CURRENT_SETTINGS, &current)) return 3;
  if (refreshOnly) {
    if (current.dmDisplayFrequency <= 1 || current.dmDisplayFrequency >= static_cast<DWORD>(hz)) return 0;
    w = current.dmPelsWidth;
    h = current.dmPelsHeight;
  }

  struct Candidate {
    DEVMODEW mode;
    double distance;
    std::pair<bool, int> refreshRank;
    bool rotated;
  };
  std::vector<Candidate> candidates;
  DEVMODEW mode{};
  mode.dmSize = sizeof(mode);
  const int desiredRefresh = refreshOnly ? hz : std::max(60, hz);
  auto consider = [&](DEVMODEW candidate) {
    const double x = std::log(double(candidate.dmPelsWidth) / w);
    const double y = std::log(double(candidate.dmPelsHeight) / h);
    const int refresh = int(candidate.dmDisplayFrequency);
    candidates.push_back({candidate, std::abs(x) + std::abs(y) + std::abs(x - y),
        {refresh < hz, std::abs(refresh - desiredRefresh)},
        candidate.dmDisplayOrientation != current.dmDisplayOrientation});
  };
  for (DWORD i = 0; EnumDisplaySettingsW(device, i, &mode); i++) {
    if (mode.dmBitsPerPel != current.dmBitsPerPel ||
        mode.dmDisplayOrientation != current.dmDisplayOrientation ||
        !mode.dmPelsWidth || !mode.dmPelsHeight || mode.dmDisplayFrequency <= 1) continue;
    if (refreshOnly && (mode.dmPelsWidth != current.dmPelsWidth || mode.dmPelsHeight != current.dmPelsHeight ||
        mode.dmDisplayFrequency < static_cast<DWORD>(hz))) continue;
    consider(mode);
    if (!refreshOnly && (w < h) != (mode.dmPelsWidth < mode.dmPelsHeight)) {
      auto rotated = mode;
      std::swap(rotated.dmPelsWidth, rotated.dmPelsHeight);
      rotated.dmDisplayOrientation = (mode.dmDisplayOrientation & 1) ? DMDO_DEFAULT : DMDO_90;
      consider(rotated);
    }
  }
  // Prefer a mode that can deliver the requested frame rate when sizes fit equally well.
  std::stable_sort(candidates.begin(), candidates.end(), [](const auto &a, const auto &b) {
    if (a.distance != b.distance) return a.distance < b.distance;
    if (a.refreshRank != b.refreshRank) return a.refreshRank < b.refreshRank;
    return a.rotated < b.rotated;
  });
  const DWORD flags = refreshOnly ? 0 : CDS_UPDATEREGISTRY;
  for (auto &candidate : candidates) {
    auto &fit = candidate.mode;
    if (current.dmPelsWidth == fit.dmPelsWidth && current.dmPelsHeight == fit.dmPelsHeight &&
        current.dmDisplayFrequency == fit.dmDisplayFrequency && !candidate.rotated) return 0;
    fit.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
    if (candidate.rotated) fit.dmFields |= DM_DISPLAYORIENTATION;
    if (ChangeDisplaySettingsExW(device, &fit, nullptr, CDS_TEST, nullptr) == DISP_CHANGE_SUCCESSFUL &&
        ChangeDisplaySettingsExW(device, &fit, nullptr, flags, nullptr) == DISP_CHANGE_SUCCESSFUL) return 0;
  }
  if (refreshOnly && candidates.empty()) return 0;
  return 4;
}

int fitDisplayMode(const char *id, const char *width, const char *height, const char *refresh) {
  return fitVirtualDisplayMode(id, std::atoi(width), std::atoi(height), std::atoi(refresh), false);
}

int raiseDisplayRefresh(const char *id, const char *refresh) {
  return fitVirtualDisplayMode(id, 0, 0, std::atoi(refresh), true);
}

int restoreDisplayMode(const char *number,const char *width,const char *height,const char *refresh) {
  int id=atoi(number),w=atoi(width),h=atoi(height);
  if(id<1||id>1024||w<200||h<200||w>16384||h>16384)return 2;
  wchar_t device[32]{};
  swprintf(device,32,L"\\\\.\\DISPLAY%d",id);
  DEVMODEW mode{};mode.dmSize=sizeof(mode);
  if(!EnumDisplaySettingsW(device,ENUM_CURRENT_SETTINGS,&mode))return 3;
  mode.dmFields=DM_PELSWIDTH|DM_PELSHEIGHT;
  if ((mode.dmPelsWidth < mode.dmPelsHeight) != (w < h)) {
    mode.dmDisplayOrientation = (mode.dmDisplayOrientation & 1) ? DMDO_DEFAULT : DMDO_90;
    mode.dmFields |= DM_DISPLAYORIENTATION;
  }
  const int hz = refresh ? atoi(refresh) : 0;
  if (hz > 1) {
    mode.dmDisplayFrequency = hz;
    mode.dmFields |= DM_DISPLAYFREQUENCY;
  }
  mode.dmPelsWidth=w;mode.dmPelsHeight=h;
  if(ChangeDisplaySettingsExW(device,&mode,nullptr,CDS_TEST,nullptr)!=DISP_CHANGE_SUCCESSFUL)return 4;
  return ChangeDisplaySettingsExW(device,&mode,nullptr,CDS_UPDATEREGISTRY,nullptr)==DISP_CHANGE_SUCCESSFUL?0:5;
}

static bool sameAdapter(LUID a,LUID b){return a.LowPart==b.LowPart && a.HighPart==b.HighPart;}

static LONG topology(UINT32 flags,std::vector<DISPLAYCONFIG_PATH_INFO>& paths,
                     std::vector<DISPLAYCONFIG_MODE_INFO>& modes){
  for(int i=0;i<3;i++){
    UINT32 n=0,m=0;
    LONG rc=GetDisplayConfigBufferSizes(flags,&n,&m);
    if(rc!=ERROR_SUCCESS)return rc;
    paths.resize(n);modes.resize(m);
    rc=QueryDisplayConfig(flags,&n,paths.data(),&m,modes.data(),nullptr);
    if(rc==ERROR_INSUFFICIENT_BUFFER)continue;
    if(rc==ERROR_SUCCESS){paths.resize(n);modes.resize(m);}
    return rc;
  }
  return ERROR_RETRY;
}

// Retain all active sources, their desktop positions and mode indices. Only
// attach available, inactive MttVDD targets to unused sources of that adapter.
static bool mttTarget(const DISPLAYCONFIG_PATH_INFO &p) {
  DISPLAYCONFIG_TARGET_DEVICE_NAME target{};
  target.header={DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,sizeof(target),p.targetInfo.adapterId,p.targetInfo.id};
  constexpr wchar_t prefix[]=L"\\\\?\\DISPLAY#MTT1337#";
  return DisplayConfigGetDeviceInfo(&target.header)==ERROR_SUCCESS &&
      (!_wcsnicmp(target.monitorDevicePath,prefix,std::size(prefix)-1) || !_wcsicmp(target.monitorFriendlyDeviceName,L"VDD by MTT"));
}

int virtualCount(const char *value){
  std::vector<DISPLAYCONFIG_PATH_INFO> active,all;
  std::vector<DISPLAYCONFIG_MODE_INFO> modes,unused;
  if(topology(QDC_ONLY_ACTIVE_PATHS,active,modes)!=ERROR_SUCCESS ||
     topology(QDC_ALL_PATHS,all,unused)!=ERROR_SUCCESS)return 2;
  std::vector<std::pair<uint64_t,UINT32>> targets;
  for(const auto& p:all){
    if(!p.targetInfo.targetAvailable || !mttTarget(p))continue;
    const LUID a=p.targetInfo.adapterId;
    auto key=std::make_pair((uint64_t(uint32_t(a.HighPart))<<32)|a.LowPart,p.targetInfo.id);
    if(std::find(targets.begin(),targets.end(),key)==targets.end())targets.push_back(key);
  }
  if(!value){printf("%u\n",static_cast<unsigned>(targets.size()));return targets.empty()?2:0;}
  if(value[0]<'1'||value[0]>'8'||value[1])return 2;
  int desired=value[0]-'0';
  if(desired>static_cast<int>(targets.size()))return 5;
  int count=static_cast<int>(std::count_if(active.begin(),active.end(),mttTarget));
  if(count==desired)return 0;
  // Remove the last secondary virtual outputs first. Keep physical displays
  // and the source at desktop origin (the user's primary screen).
  for(size_t i=active.size();i-->0 && count>desired;){
    const auto& p=active[i];
    if(!mttTarget(p))continue;
    auto idx=p.sourceInfo.modeInfoIdx;
    if(idx>=modes.size())continue;
    const auto pos=modes[idx].sourceMode.position;
    if(pos.x==0 && pos.y==0)continue;
    active.erase(active.begin()+i);
    --count;
  }
  const size_t existingPaths = active.size(), existingModes = modes.size();
  DISPLAYCONFIG_SOURCE_MODE preferred{1920, 1080, DISPLAYCONFIG_PIXELFORMAT_32BPP, {}};
  DISPLAYCONFIG_RATIONAL refresh{60, 1};
  POINTL nextPosition{};
  bool foundVirtualMode = false;
  for (const auto &path : active) {
    const auto index = path.sourceInfo.modeInfoIdx;
    if (index >= modes.size() || modes[index].infoType != DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE) continue;
    const auto &source = modes[index].sourceMode;
    const LONG right = source.position.x + static_cast<LONG>(source.width);
    if (right > nextPosition.x) nextPosition = {right, source.position.y};
    const bool primary = source.position.x == 0 && source.position.y == 0;
    if ((!foundVirtualMode || primary) && mttTarget(path)) {
      preferred = source;
      foundVirtualMode = true;
      const auto rate = path.targetInfo.refreshRate;
      if (rate.Denominator && rate.Numerator / double(rate.Denominator) >= 59.9)
        refresh = rate;
    }
  }
  std::vector<DISPLAYCONFIG_RATIONAL> defaultRefreshRates;
  for(auto p:all){
    if(count>=desired)break;
    if(p.flags&DISPLAYCONFIG_PATH_ACTIVE || !p.targetInfo.targetAvailable) continue;
    if(!mttTarget(p))continue;
    if(std::any_of(active.begin(),active.end(),[&](const auto& a){
        return (sameAdapter(a.targetInfo.adapterId,p.targetInfo.adapterId) && a.targetInfo.id==p.targetInfo.id) ||
               (sameAdapter(a.sourceInfo.adapterId,p.sourceInfo.adapterId) && a.sourceInfo.id==p.sourceInfo.id);
    }))continue;
    p.flags=DISPLAYCONFIG_PATH_ACTIVE;
    p.targetInfo.modeInfoIdx=DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
    defaultRefreshRates.push_back(p.targetInfo.refreshRate);
    p.targetInfo.refreshRate = refresh;
    p.sourceInfo.modeInfoIdx = static_cast<UINT32>(modes.size());
    DISPLAYCONFIG_MODE_INFO mode{};
    mode.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE;
    mode.id = p.sourceInfo.id;
    mode.adapterId = p.sourceInfo.adapterId;
    mode.sourceMode = preferred;
    mode.sourceMode.position = nextPosition;
    nextPosition.x += static_cast<LONG>(preferred.width);
    modes.push_back(mode);
    active.push_back(p);
    ++count;
  }
  if(count!=desired)return 5;
  UINT32 flags=SDC_USE_SUPPLIED_DISPLAY_CONFIG|SDC_ALLOW_CHANGES;
  auto apply=[&](UINT32 action){return SetDisplayConfig(static_cast<UINT32>(active.size()),active.data(),
      static_cast<UINT32>(modes.size()),modes.data(),flags|action);};
  if (apply(SDC_VALIDATE) != ERROR_SUCCESS) {
    if (defaultRefreshRates.empty()) return 3;
    // A driver may only accept Windows-selected modes for newly active paths.
    modes.resize(existingModes);
    for (size_t i = existingPaths; i < active.size(); ++i) {
      active[i].sourceInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
      active[i].targetInfo.refreshRate = defaultRefreshRates[i - existingPaths];
    }
    if (apply(SDC_VALIDATE) != ERROR_SUCCESS) return 3;
  }
  return apply(SDC_APPLY|SDC_SAVE_TO_DATABASE)==ERROR_SUCCESS?0:4;
}

