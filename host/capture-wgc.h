#pragma once

// Minimal WinRT ABI for builds where the Windows SDK C++ projections are absent.
// Interface IDs and method order are from the Windows SDK metadata.
#include <d3d11.h>
#include <inspectable.h>

extern "C" HRESULT WINAPI CreateDirect3D11DeviceFromDXGIDevice(IDXGIDevice*, IInspectable**);

namespace wgc {
struct Size { INT32 width, height; };

struct ItemInterop : IUnknown {
    virtual HRESULT STDMETHODCALLTYPE CreateForWindow(HWND, REFIID, void**) = 0;
    virtual HRESULT STDMETHODCALLTYPE CreateForMonitor(HMONITOR, REFIID, void**) = 0;
};
inline constexpr GUID itemInteropID{0x3628e81b, 0x3cac, 0x4c60, {0xb7, 0xf4, 0x23, 0xce, 0x0e, 0x0c, 0x33, 0x56}};

struct Item : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE DisplayName(HSTRING*) = 0;
    virtual HRESULT STDMETHODCALLTYPE GetSize(Size*) = 0;
    virtual HRESULT STDMETHODCALLTYPE Closed(IUnknown*, INT64*) = 0;
    virtual HRESULT STDMETHODCALLTYPE RemoveClosed(INT64) = 0;
};
inline constexpr GUID itemID{0x79c3f95b, 0x31f7, 0x4ec2, {0xa4, 0x64, 0x63, 0x2e, 0xf5, 0xd3, 0x07, 0x60}};
inline constexpr GUID itemClosedHandlerID{0xe9c610c0, 0xa68c, 0x5bd9, {0x80, 0x21, 0x85, 0x89, 0x34, 0x6e, 0xee, 0xe2}};

struct Frame : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE Surface(IInspectable**) = 0;
    virtual HRESULT STDMETHODCALLTYPE SystemRelativeTime(INT64*) = 0;
    virtual HRESULT STDMETHODCALLTYPE ContentSize(Size*) = 0;
};

struct Session : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE StartCapture() = 0;
};
struct Session2 : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE IsCursorCaptureEnabled(boolean*) = 0;
    virtual HRESULT STDMETHODCALLTYPE SetCursorCaptureEnabled(boolean) = 0;
};
inline constexpr GUID session2ID{0x2c39ae40, 0x7d2e, 0x5044, {0x80, 0x4e, 0x8b, 0x67, 0x99, 0xd4, 0xcf, 0x9e}};
struct Session5 : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE MinUpdateInterval(INT64*) = 0;
    virtual HRESULT STDMETHODCALLTYPE SetMinUpdateInterval(INT64) = 0;
};
inline constexpr GUID session5ID{0x67c0ea62, 0x1f85, 0x5061, {0x92, 0x5a, 0x23, 0x9b, 0xe0, 0xac, 0x09, 0xcb}};

struct Pool : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE Recreate(IInspectable*, INT32, INT32, Size) = 0;
    virtual HRESULT STDMETHODCALLTYPE TryGetNextFrame(Frame**) = 0;
    virtual HRESULT STDMETHODCALLTYPE FrameArrived(IUnknown*, INT64*) = 0;
    virtual HRESULT STDMETHODCALLTYPE RemoveFrameArrived(INT64) = 0;
    virtual HRESULT STDMETHODCALLTYPE CreateCaptureSession(Item*, Session**) = 0;
};
struct PoolFactory : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE CreateFreeThreaded(IInspectable*, INT32, INT32, Size, Pool**) = 0;
};
inline constexpr GUID poolFactoryID{0x589b103f, 0x6bbc, 0x5df5, {0xa9, 0x91, 0x02, 0xe2, 0x8b, 0x3b, 0x66, 0xd5}};

struct SurfaceAccess : IUnknown {
    virtual HRESULT STDMETHODCALLTYPE GetInterface(REFIID, void**) = 0;
};
inline constexpr GUID surfaceAccessID{0xa9b3d012, 0x3df2, 0x4ee3, {0xb8, 0xd1, 0x86, 0x95, 0xf4, 0x57, 0xd3, 0xc1}};

struct Closable : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE Close() = 0;
};
inline constexpr GUID closableID{0x30d5a829, 0x7fa4, 0x4026, {0x83, 0xbb, 0xd7, 0x5b, 0xae, 0x4e, 0xa9, 0x9e}};
}
