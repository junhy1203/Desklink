#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dxgi.h>
#include <cstdio>
#include <cstring>
#include <cstdlib>

static constexpr int closeButtonId = 100;
static constexpr UINT centerMouse = WM_APP + 1;
static DWORD WINAPI fixtureCommands(void* arg) {
    char command[32];
    while (fgets(command, sizeof(command), stdin))
        if (!strcmp(command, "center\n"))
            PostMessageW(static_cast<HWND>(arg), centerMouse, 0, 0);
    return 0;
}
static DWORD WINAPI expireTarget(void* arg) {
    Sleep(static_cast<DWORD>(reinterpret_cast<ULONG_PTR>(arg)));
    // This independent deadline also works if the UI thread stops dispatching.
    ExitProcess(0);
}

LRESULT CALLBACK proc(HWND w, UINT m, WPARAM k, LPARAM l) {
    static bool clicked=false;
    if (m == centerMouse) {
        POINT point{200, 80};
        ClientToScreen(w, &point);
        INPUT in{};
        in.type = INPUT_MOUSE;
        in.mi.dx = MulDiv(point.x - GetSystemMetrics(SM_XVIRTUALSCREEN), 65535, GetSystemMetrics(SM_CXVIRTUALSCREEN)-1);
        in.mi.dy = MulDiv(point.y - GetSystemMetrics(SM_YVIRTUALSCREEN), 65535, GetSystemMetrics(SM_CYVIRTUALSCREEN)-1);
        in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        if (WindowFromPoint(point) == w && SendInput(1, &in, sizeof(in)) == 1)
            puts("MOUSE_CENTERED");
        else puts("MOUSE_TARGET_OBSCURED");
        return 0;
    }
    if ((m == WM_KEYDOWN && k == VK_ESCAPE) ||
        (m == WM_COMMAND && LOWORD(k) == closeButtonId) || m == WM_CLOSE) {
        DestroyWindow(w);
        return 0;
    }
    if(m==WM_POINTERDOWN || m==WM_POINTERUP) {
        POINTER_INPUT_TYPE type{};
        if(GetPointerType(GET_POINTERID_WPARAM(k),&type) && type==PT_PEN) {
            puts(m==WM_POINTERDOWN?"PEN_DOWN":"PEN_UP");
            return 0;
        }
        if(type==PT_TOUCH) {
            if(m==WM_POINTERDOWN){clicked=!clicked;InvalidateRect(w,nullptr,FALSE);UpdateWindow(w);}
            puts(m==WM_POINTERDOWN?"TOUCH_DOWN":"TOUCH_UP");
            return 0;
        }
    }
    if(m==WM_LBUTTONDOWN) {clicked=!clicked;InvalidateRect(w,nullptr,FALSE);UpdateWindow(w);puts("CLICK_DOWN");}
    if(m==WM_LBUTTONUP) puts("CLICK_UP");
    if(m==WM_RBUTTONDOWN) puts("RIGHT_DOWN");
    if(m==WM_RBUTTONUP) puts("RIGHT_UP");
    if(m==WM_INPUT) {
        RAWINPUT input{}; UINT size=sizeof(input);
        if(GetRawInputData(reinterpret_cast<HRAWINPUT>(l),RID_INPUT,&input,&size,sizeof(RAWINPUTHEADER))==size &&
           input.header.dwType==RIM_TYPEMOUSE && !(input.data.mouse.usFlags&MOUSE_MOVE_ABSOLUTE) &&
           (input.data.mouse.lLastX || input.data.mouse.lLastY))
            printf("RELATIVE %ld %ld\n",input.data.mouse.lLastX,input.data.mouse.lLastY);
    }
    if(m==WM_KEYDOWN && k=='A') puts("KEY_DOWN");
    if(m==WM_KEYUP && k=='A') puts("KEY_UP");
    if(m==WM_TIMER){
        static unsigned ticks=0;
        if(++ticks%90==0){POINT p{200,112};ClientToScreen(w,&p);fprintf(stderr,"clock target tick %u, visible=%d\n",ticks,WindowFromPoint(p)==w);}
        InvalidateRect(w,nullptr,FALSE);return 0;
    }
    if(m==WM_PAINT){
        PAINTSTRUCT ps;auto dc=BeginPaint(w,&ps);
        RECT r;GetClientRect(w,&r);
        SetTextColor(dc,RGB(25,80,50));SetBkMode(dc,TRANSPARENT);
        DrawTextW(dc,L"Desklink   \u00b7   Esc / Alt+F4",-1,&r,DT_CENTER|DT_SINGLELINE|DT_VCENTER);
        RECT patch{150,20,250,60};
        auto brush=CreateSolidBrush(clicked?RGB(30,60,220):RGB(30,210,60));
        FillRect(dc,&patch,brush);DeleteObject(brush);
        // Encode wall-clock milliseconds in a row of tiles for the loopback latency test.
        FILETIME ft;GetSystemTimePreciseAsFileTime(&ft);
        ULARGE_INTEGER stamp;stamp.LowPart=ft.dwLowDateTime;stamp.HighPart=ft.dwHighDateTime;
        DWORD ms=static_cast<DWORD>(stamp.QuadPart/10000-11644473600000ULL);
        for(int i=0;i<32;i++){RECT tile{40+i*10,100,50+i*10,124};FillRect(dc,&tile,(HBRUSH)GetStockObject((ms>>i)&1?WHITE_BRUSH:BLACK_BRUSH));}
        EndPaint(w,&ps);return 0;
    }
    if(m==WM_DESTROY){PostQuitMessage(0);return 0;}
    return DefWindowProcW(w,m,k,l);
}
int main(int argc,char** argv){
    int timeoutSeconds = 180;
    const char* displayNumber = nullptr;
    for (int i = 1; i < argc; ++i) {
        if (i + 1 >= argc) return 4;
        if (!strcmp(argv[i], "--display")) displayNumber = argv[++i];
        else if (!strcmp(argv[i], "--timeout-seconds")) {
            char* end;
            long seconds = strtol(argv[++i], &end, 10);
            if (*end || seconds < 1 || seconds > 180) return 4;
            timeoutSeconds = static_cast<int>(seconds);
        } else return 4;
    }
    SetThreadExecutionState(ES_CONTINUOUS|ES_DISPLAY_REQUIRED|ES_SYSTEM_REQUIRED);
    setvbuf(stdout,nullptr,_IONBF,0);SetProcessDPIAware();
    MONITORINFO mainDisplay{};mainDisplay.cbSize=sizeof(mainDisplay);
    if(!GetMonitorInfoW(MonitorFromPoint({0,0},MONITOR_DEFAULTTOPRIMARY),&mainDisplay))return 1;
    auto r=mainDisplay.rcMonitor;
    if(displayNumber) {
        struct Lookup {char name[32];RECT rect;bool found;} lookup{};
        std::snprintf(lookup.name,sizeof(lookup.name),"\\\\.\\DISPLAY%s",displayNumber);
        EnumDisplayMonitors(nullptr,nullptr,[](HMONITOR monitor,HDC,LPRECT,LPARAM value)->BOOL{
            auto& item=*reinterpret_cast<Lookup*>(value);
            MONITORINFOEXA info{};info.cbSize=sizeof(info);
            if(GetMonitorInfoA(monitor,&info) && !strcmp(info.szDevice,item.name)){
                item.rect=info.rcMonitor;item.found=true;return FALSE;
            }
            return TRUE;
        },reinterpret_cast<LPARAM>(&lookup));
        if(!lookup.found)return 4;
        r=lookup.rect;
    }
    WNDCLASSW wc{};wc.lpfnWndProc=proc;wc.hInstance=GetModuleHandle(nullptr);wc.lpszClassName=L"DesklinkVerification";wc.hbrBackground=(HBRUSH)(COLOR_WINDOW+1);RegisterClassW(&wc);
    constexpr DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    RECT frame{0, 0, 400, 160};
    if (!AdjustWindowRect(&frame, style, FALSE)) return 2;
    HANDLE deadline = CreateThread(nullptr, 0, expireTarget,
        reinterpret_cast<void*>(static_cast<ULONG_PTR>(timeoutSeconds * 1000)), 0, nullptr);
    if (!deadline) return 2;
    CloseHandle(deadline);
    HWND w=CreateWindowExW(0,wc.lpszClassName,L"Desklink \uc785\ub825 \uc2dc\ud5d8",style,
        (r.left+r.right)/2-200+frame.left,(r.top+r.bottom)/2-80+frame.top,
        frame.right-frame.left,frame.bottom-frame.top,nullptr,nullptr,wc.hInstance,nullptr);
    if(!w)return 2;
    HANDLE commands = CreateThread(nullptr, 0, fixtureCommands, w, 0, nullptr);
    if (!commands) return 2;
    CloseHandle(commands);
    RAWINPUTDEVICE mouseDevice{1,2,0,w};
    if(!RegisterRawInputDevices(&mouseDevice,1,sizeof(mouseDevice)))return 2;
    if (!CreateWindowW(L"BUTTON",L"\uc2dc\ud5d8 \uc885\ub8cc",WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
        280,12,108,36,w,reinterpret_cast<HMENU>(closeButtonId),wc.hInstance,nullptr)) return 2;
    ShowWindow(w,SW_SHOW);
    SetForegroundWindow(w);UpdateWindow(w);
    POINT center{(r.left+r.right)/2,(r.top+r.bottom)/2};
    for (int i=0;WindowFromPoint(center)!=w && i<40;++i) {
        center.x=r.left+(r.right-r.left)*(i%2?3:1)/4;
        center.y=r.top+(r.bottom-r.top)*((i/2)%2?3:1)/4;
        SetWindowPos(w,HWND_TOP,center.x-200+frame.left,center.y-80+frame.top,0,0,SWP_NOSIZE|SWP_SHOWWINDOW);
        UpdateWindow(w);
        Sleep(100);
    }
    if(WindowFromPoint(center)!=w){
        RECT actual{}; GetWindowRect(w,&actual); char name[80]{};
        GetClassNameA(WindowFromPoint(center),name,sizeof(name));
        fprintf(stderr,"Test center %ld,%ld, target %ld,%ld..%ld,%ld, visible %d, hit class %s\n",
            center.x,center.y,actual.left,actual.top,actual.right,actual.bottom,IsWindowVisible(w),name);
        return 3;
    }
    SetTimer(w,1,33,nullptr);
    printf("READY %.6f %.6f %ld %ld\n",double(center.x-r.left)/(r.right-r.left),double(center.y-r.top)/(r.bottom-r.top),r.right-r.left,r.bottom-r.top);
    MSG msg;
    while(GetMessage(&msg,nullptr,0,0)>0){
        if(msg.message==WM_KEYDOWN && msg.wParam==VK_ESCAPE) SendMessageW(w,WM_CLOSE,0,0);
        else { TranslateMessage(&msg); DispatchMessage(&msg); }
    }
    return 0;
}
