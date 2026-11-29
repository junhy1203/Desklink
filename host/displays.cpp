#define WIN32_LEAN_AND_MEAN
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <windows.h>
#include <vector>
#include <algorithm>

// Use the monitor device interface for selection. A GDI display number alone
// can be reassigned when the virtual adapter recreates its outputs.
static BOOL CALLBACK printDisplay(HMONITOR monitor, HDC, LPRECT, LPARAM) {
  MONITORINFOEXW info{};
  info.cbSize = sizeof(info);
  if (!GetMonitorInfoW(monitor, &info))
    return TRUE;
  DISPLAY_DEVICEW target{}, adapter{};
  target.cb = sizeof(target);
  EnumDisplayDevicesW(info.szDevice, 0, &target, EDD_GET_DEVICE_INTERFACE_NAME);
  bool virtualDriver = false;
  for (DWORD i = 0;; i++) {
    adapter = {};
    adapter.cb = sizeof(adapter);
    if (!EnumDisplayDevicesW(nullptr, i, &adapter, 0))
      break;
    if (wcscmp(adapter.DeviceName, info.szDevice) == 0) {
      virtualDriver =
          _wcsicmp(adapter.DeviceID, L"ROOT\\MttVDD") == 0 ||
          _wcsicmp(adapter.DeviceString, L"Virtual Display Driver") == 0;
      break;
    }
  }
  const wchar_t *name = *target.DeviceID ? target.DeviceID : info.szDevice;
  uint64_t key = 14695981039346656037ULL;
  for (; *name; name++) {
    key ^= static_cast<uint16_t>(*name);
    key *= 1099511628211ULL;
  }
  unsigned index = 0;
  swscanf(info.szDevice, L"\\\\.\\DISPLAY%u", &index);
  std::printf(
      "%016llx %llu %u %ld %ld %d %d\n", static_cast<unsigned long long>(key),
      static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(monitor)),
      index, info.rcMonitor.right - info.rcMonitor.left,
      info.rcMonitor.bottom - info.rcMonitor.top,
      !!(info.dwFlags & MONITORINFOF_PRIMARY), virtualDriver);
  return TRUE;
}

int listDisplays() {
  return EnumDisplayMonitors(nullptr, nullptr, printDisplay, 0) ? 0 : 2;
}

int restoreDisplayMode(const char *number,const char *width,const char *height) {
  int id=atoi(number),w=atoi(width),h=atoi(height);
  if(id<1||id>1024||w<200||h<200||w>16384||h>16384)return 2;
  wchar_t device[32]{};
  swprintf(device,32,L"\\\\.\\DISPLAY%d",id);
  DEVMODEW mode{};mode.dmSize=sizeof(mode);
  if(!EnumDisplaySettingsW(device,ENUM_CURRENT_SETTINGS,&mode))return 3;
  mode.dmFields=DM_PELSWIDTH|DM_PELSHEIGHT;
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
  for(auto p:all){
    if(count>=desired)break;
    if(p.flags&DISPLAYCONFIG_PATH_ACTIVE || !p.targetInfo.targetAvailable) continue;
    if(!mttTarget(p))continue;
    if(std::any_of(active.begin(),active.end(),[&](const auto& a){
        return (sameAdapter(a.targetInfo.adapterId,p.targetInfo.adapterId) && a.targetInfo.id==p.targetInfo.id) ||
               (sameAdapter(a.sourceInfo.adapterId,p.sourceInfo.adapterId) && a.sourceInfo.id==p.sourceInfo.id);
    }))continue;
    p.flags=DISPLAYCONFIG_PATH_ACTIVE;
    p.sourceInfo.modeInfoIdx=DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
    p.targetInfo.modeInfoIdx=DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
    active.push_back(p);
    ++count;
  }
  if(count!=desired)return 5;
  UINT32 flags=SDC_USE_SUPPLIED_DISPLAY_CONFIG|SDC_ALLOW_CHANGES;
  auto apply=[&](UINT32 action){return SetDisplayConfig(static_cast<UINT32>(active.size()),active.data(),
      static_cast<UINT32>(modes.size()),modes.data(),flags|action);};
  if(apply(SDC_VALIDATE)!=ERROR_SUCCESS)return 3;
  return apply(SDC_APPLY|SDC_SAVE_TO_DATABASE)==ERROR_SUCCESS?0:4;
}

