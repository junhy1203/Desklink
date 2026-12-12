#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cwchar>
#include <stdexcept>
#include <string>
#include <thread>
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <roapi.h>
#include <winstring.h>
#include <wrl/client.h>
#include <nvEncodeAPI.h>
#include "capture-wgc.h"
#include "stream-priority.h"

namespace {
using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

void check(HRESULT result, const char* operation) {
    if (FAILED(result)) {
        char message[160];
        std::snprintf(message, sizeof(message), "%s failed (0x%08lX)", operation, static_cast<unsigned long>(result));
        throw std::runtime_error(message);
    }
}

template<class T>
ComPtr<T> query(IUnknown* object, REFIID iid) {
    ComPtr<T> result;
    object->QueryInterface(iid, reinterpret_cast<void**>(result.GetAddressOf()));
    return result;
}

class WinRT {
    HMODULE module = LoadLibraryExW(L"combase.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    decltype(&RoUninitialize) uninitialize = nullptr;
    decltype(&RoGetActivationFactory) activation = nullptr;
    decltype(&WindowsCreateStringReference) makeString = nullptr;
public:
    ~WinRT() {
        if (uninitialize) uninitialize();
        if (module) FreeLibrary(module);
    }

    void initialize() {
        if (!module) throw std::runtime_error("WinRT is unavailable");
        auto init = reinterpret_cast<decltype(&RoInitialize)>(GetProcAddress(module, "RoInitialize"));
        auto uninit = reinterpret_cast<decltype(&RoUninitialize)>(GetProcAddress(module, "RoUninitialize"));
        activation = reinterpret_cast<decltype(activation)>(GetProcAddress(module, "RoGetActivationFactory"));
        makeString = reinterpret_cast<decltype(makeString)>(GetProcAddress(module, "WindowsCreateStringReference"));
        if (!init || !uninit || !activation || !makeString) throw std::runtime_error("WinRT entry points are unavailable");
        check(init(RO_INIT_MULTITHREADED), "RoInitialize");
        uninitialize = uninit;
    }

    template<class T>
    ComPtr<T> factory(const wchar_t* name, REFIID iid) const {
        HSTRING_HEADER header{};
        HSTRING type = nullptr;
        check(makeString(name, static_cast<UINT32>(std::wcslen(name)), &header, &type), "WinRT class name");
        ComPtr<T> result;
        check(activation(type, iid, reinterpret_cast<void**>(result.GetAddressOf())), "WinRT activation");
        return result;
    }
};

ComPtr<IDXGIAdapter1> nvidiaAdapter(HMONITOR monitor) {
    ComPtr<IDXGIFactory1> factory;
    check(CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf())), "DXGI factory");
    ComPtr<IDXGIAdapter1> fallback;
    for (UINT i = 0;; ++i) {
        ComPtr<IDXGIAdapter1> adapter;
        const auto hr = factory->EnumAdapters1(i, adapter.GetAddressOf());
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        check(hr, "DXGI adapter enumeration");
        DXGI_ADAPTER_DESC1 description{};
        check(adapter->GetDesc1(&description), "DXGI adapter description");
        if (description.VendorId != 0x10de || (description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) continue;
        if (!fallback) fallback = adapter;
        for (UINT j = 0;; ++j) {
            ComPtr<IDXGIOutput> output;
            const auto outputResult = adapter->EnumOutputs(j, output.GetAddressOf());
            if (outputResult == DXGI_ERROR_NOT_FOUND) break;
            check(outputResult, "DXGI output enumeration");
            DXGI_OUTPUT_DESC desc{};
            if (SUCCEEDED(output->GetDesc(&desc)) && desc.Monitor == monitor) return adapter;
        }
    }
    if (!fallback) throw std::runtime_error("no NVIDIA display adapter");
    return fallback;
}

struct ItemClosedHandler : IUnknown {
    virtual HRESULT STDMETHODCALLTYPE Invoke(wgc::Item*, IInspectable*) = 0;
};

class ClosedSignal final : public ItemClosedHandler {
    std::atomic<ULONG> refs{1};
public:
    std::atomic<bool> closed{false};

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** result) override {
        *result = nullptr;
        if (iid != __uuidof(IUnknown) && iid != __uuidof(IAgileObject) && iid != wgc::itemClosedHandlerID) return E_NOINTERFACE;
        *result = static_cast<ItemClosedHandler*>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override {
        const auto remaining = --refs;
        if (!remaining) delete this;
        return remaining;
    }
    HRESULT STDMETHODCALLTYPE Invoke(wgc::Item*, IInspectable*) override {
        closed.store(true);
        return S_OK;
    }
};

class Capture {
    static constexpr INT32 bufferCount = 3;
    ComPtr<wgc::Item> item;
    ComPtr<ClosedSignal> closed;
    INT64 closedToken = 0;
    ComPtr<wgc::Pool> pool;
    ComPtr<wgc::Session> session;
public:
    wgc::Size size{};

    Capture(const WinRT& winrt, ID3D11Device* device, HMONITOR monitor, bool hideCursor) {
        ComPtr<IDXGIDevice> dxgi;
        check(device->QueryInterface(IID_PPV_ARGS(dxgi.GetAddressOf())), "D3D11 DXGI device");
        ComPtr<IInspectable> winrtDevice;
        check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), winrtDevice.GetAddressOf()), "WinRT D3D11 device");
        auto itemInterop = winrt.factory<wgc::ItemInterop>(L"Windows.Graphics.Capture.GraphicsCaptureItem", wgc::itemInteropID);
        check(itemInterop->CreateForMonitor(monitor, wgc::itemID, reinterpret_cast<void**>(item.GetAddressOf())), "capture monitor");
        check(item->GetSize(&size), "capture monitor size");
        auto factory = winrt.factory<wgc::PoolFactory>(L"Windows.Graphics.Capture.Direct3D11CaptureFramePool", wgc::poolFactoryID);
        check(factory->CreateFreeThreaded(winrtDevice.Get(), DXGI_FORMAT_B8G8R8A8_UNORM, bufferCount, size, pool.GetAddressOf()), "capture frame pool");
        check(pool->CreateCaptureSession(item.Get(), session.GetAddressOf()), "capture session");
        auto cursor = query<wgc::Session2>(session.Get(), wgc::session2ID);
        if (cursor) check(cursor->SetCursorCaptureEnabled(!hideCursor), "capture cursor setting");
        else if (hideCursor) throw std::runtime_error("capture cursor control is unavailable");
        // Keep WGC on the display cadence. The encoder consumes the latest
        // frame on its own clock instead of skipping display refreshes when
        // the requested stream rate and the monitor rate are different.
        if (auto timing = query<wgc::Session5>(session.Get(), wgc::session5ID)) timing->SetMinUpdateInterval(10000); // 1 ms in 100 ns units.
        closed.Attach(new ClosedSignal);
        check(item->Closed(closed.Get(), &closedToken), "watch capture source");
        check(session->StartCapture(), "start monitor capture");
    }

    ~Capture() {
        item->RemoveClosed(closedToken);
        if (auto close = query<wgc::Closable>(session.Get(), wgc::closableID)) close->Close();
        if (auto close = query<wgc::Closable>(pool.Get(), wgc::closableID)) close->Close();
    }

    ComPtr<wgc::Frame> latest() {
        if (closed->closed.load()) throw std::runtime_error("capture source closed");
        ComPtr<wgc::Frame> newest;
        for (INT32 i = 0; i < bufferCount; ++i) {
            ComPtr<wgc::Frame> next;
            check(pool->TryGetNextFrame(next.GetAddressOf()), "capture frame");
            if (!next) break;
            newest = std::move(next);
        }
        return newest;
    }
};

class Converter {
    ID3D11Device* device;
    ID3D11DeviceContext* context;
    ComPtr<ID3D11VideoDevice> videoDevice;
    ComPtr<ID3D11VideoContext> videoContext;
    ComPtr<ID3D11VideoProcessorEnumerator> formats;
    ComPtr<ID3D11VideoProcessor> processor;
    ComPtr<ID3D11VideoProcessorOutputView> output;
    ComPtr<ID3D11Texture2D> copy;
    ComPtr<ID3D11VideoProcessorInputView> copyView;

public:
    ComPtr<ID3D11Texture2D> texture;

    Converter(ID3D11Device* device, ID3D11DeviceContext* context, wgc::Size size, UINT width, UINT height, UINT fps)
        : device(device), context(context) {
        check(device->QueryInterface(IID_PPV_ARGS(videoDevice.GetAddressOf())), "D3D11 video device");
        check(context->QueryInterface(IID_PPV_ARGS(videoContext.GetAddressOf())), "D3D11 video context");
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC content{};
        content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        content.InputFrameRate = content.OutputFrameRate = {fps, 1};
        content.InputWidth = size.width;
        content.InputHeight = size.height;
        content.OutputWidth = width;
        content.OutputHeight = height;
        content.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
        check(videoDevice->CreateVideoProcessorEnumerator(&content, formats.GetAddressOf()), "D3D11 conversion formats");
        check(videoDevice->CreateVideoProcessor(formats.Get(), 0, processor.GetAddressOf()), "D3D11 video processor");

        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_NV12;
        desc.SampleDesc.Count = 1;
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        check(device->CreateTexture2D(&desc, nullptr, texture.GetAddressOf()), "NV12 texture");
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC view{};
        view.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        check(videoDevice->CreateVideoProcessorOutputView(texture.Get(), formats.Get(), &view, output.GetAddressOf()), "NV12 output view");

        const RECT source{0, 0, size.width, size.height};
        const RECT target{0, 0, static_cast<LONG>(width), static_cast<LONG>(height)};
        videoContext->VideoProcessorSetStreamFrameFormat(processor.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        videoContext->VideoProcessorSetStreamAutoProcessingMode(processor.Get(), 0, FALSE);
        videoContext->VideoProcessorSetStreamSourceRect(processor.Get(), 0, TRUE, &source);
        videoContext->VideoProcessorSetStreamDestRect(processor.Get(), 0, TRUE, &target);
        videoContext->VideoProcessorSetOutputTargetRect(processor.Get(), TRUE, &target);
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE rgb{}, yuv{};
        yuv.YCbCr_Matrix = 1;
        yuv.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
        videoContext->VideoProcessorSetStreamColorSpace(processor.Get(), 0, &rgb);
        videoContext->VideoProcessorSetOutputColorSpace(processor.Get(), &yuv);
    }

    void convert(ID3D11Texture2D* source) {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc{};
        desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        ComPtr<ID3D11VideoProcessorInputView> input;
        if (!copy && FAILED(videoDevice->CreateVideoProcessorInputView(source, formats.Get(), &desc, input.GetAddressOf()))) {
            D3D11_TEXTURE2D_DESC compatible{};
            source->GetDesc(&compatible);
            compatible.BindFlags = D3D11_BIND_RENDER_TARGET;
            compatible.MiscFlags = 0;
            check(device->CreateTexture2D(&compatible, nullptr, copy.GetAddressOf()), "capture compatibility texture");
            check(videoDevice->CreateVideoProcessorInputView(copy.Get(), formats.Get(), &desc, copyView.GetAddressOf()), "BGRA input view");
        }
        if (copy) {
            context->CopyResource(copy.Get(), source);
            input = copyView;
        }
        D3D11_VIDEO_PROCESSOR_STREAM stream{};
        stream.Enable = TRUE;
        stream.pInputSurface = input.Get();
        check(videoContext->VideoProcessorBlt(processor.Get(), output.Get(), 0, 1, &stream), "BGRA to NV12 conversion");
        context->Flush();
    }
};

void nvcheck(NVENCSTATUS status, const char* operation) {
    if (status != NV_ENC_SUCCESS) throw std::runtime_error(std::string(operation) + " (NVENC " + std::to_string(status) + ")");
}

class Encoder {
    HMODULE module = nullptr;
    NV_ENCODE_API_FUNCTION_LIST api{};
    void* session = nullptr;
    NV_ENC_REGISTERED_PTR registeredInput = nullptr;
    NV_ENC_OUTPUT_PTR output = nullptr;
    UINT width = 0, height = 0;

public:
    ~Encoder() {
        if (output) api.nvEncDestroyBitstreamBuffer(session, output);
        if (registeredInput) api.nvEncUnregisterResource(session, registeredInput);
        if (session) api.nvEncDestroyEncoder(session);
        if (module) FreeLibrary(module);
    }

    void open(ID3D11Device* device, ID3D11Texture2D* texture, UINT w, UINT h, UINT fps, UINT mbps, UINT preset, bool av1) {
        width = w;
        height = h;
        module = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!module) throw std::runtime_error("NVIDIA encoder library is unavailable");
        auto create = reinterpret_cast<decltype(&NvEncodeAPICreateInstance)>(GetProcAddress(module, "NvEncodeAPICreateInstance"));
        if (!create) throw std::runtime_error("NVIDIA encoder entry point is unavailable");
        api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        nvcheck(create(&api), "NVENC function table");

        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS opening{};
        opening.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        opening.apiVersion = NVENCAPI_VERSION;
        opening.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        opening.device = device;
        nvcheck(api.nvEncOpenEncodeSessionEx(&opening, &session), "open NVENC session");

        const GUID presets[] = {NV_ENC_PRESET_P1_GUID, NV_ENC_PRESET_P2_GUID, NV_ENC_PRESET_P3_GUID};
        NV_ENC_PRESET_CONFIG previous{};
        previous.version = NV_ENC_PRESET_CONFIG_VER;
        previous.presetCfg.version = NV_ENC_CONFIG_VER;
        const auto tuning = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
        const auto selected = presets[preset - 1];
        const auto codec = av1 ? NV_ENC_CODEC_AV1_GUID : NV_ENC_CODEC_H264_GUID;
        nvcheck(api.nvEncGetEncodePresetConfigEx(session, codec, selected, tuning, &previous), "NVENC low-latency preset");

        auto& config = previous.presetCfg;
        config.profileGUID = av1 ? NV_ENC_AV1_PROFILE_MAIN_GUID : NV_ENC_H264_PROFILE_BASELINE_GUID;
        config.frameIntervalP = 1;
        // Native capture can answer PLI/FIR in place. Keep a periodic fallback
        // without sending a full AV1 picture twice a second on healthy links.
        config.gopLength = av1 ? 2 * fps : fps;
        config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_VBR;
        config.rcParams.averageBitRate = config.rcParams.maxBitRate = mbps * 1000000;
        // The AV1 speed preset uses a one-frame budget to limit bursts on scene changes.
        const UINT bufferFrames = (av1 && preset != 1) || preset == 3 ? 2 : 1;
        config.rcParams.vbvBufferSize = config.rcParams.vbvInitialDelay = bufferFrames * config.rcParams.averageBitRate / fps;
        config.rcParams.enableAQ = av1 || preset == 3;
        config.rcParams.enableLookahead = config.rcParams.enableTemporalAQ = 0;
        config.rcParams.zeroReorderDelay = 1;
        if (av1) {
            auto& a = config.encodeCodecConfig.av1Config;
            a.idrPeriod = config.gopLength;
            a.chromaFormatIDC = 1;
            a.outputAnnexBFormat = 0;
            a.disableSeqHdr = 0;
            a.repeatSeqHdr = 1;
        } else {
            auto& h264 = config.encodeCodecConfig.h264Config;
            h264.idrPeriod = fps;
            h264.repeatSPSPPS = 1;
            h264.disableSPSPPS = 0;
            h264.entropyCodingMode = NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC;
        }

        NV_ENC_INITIALIZE_PARAMS init{};
        init.version = NV_ENC_INITIALIZE_PARAMS_VER;
        init.encodeGUID = codec;
        init.presetGUID = selected;
        init.tuningInfo = tuning;
        init.encodeWidth = init.maxEncodeWidth = init.darWidth = width;
        init.encodeHeight = init.maxEncodeHeight = init.darHeight = height;
        init.frameRateNum = fps;
        init.frameRateDen = 1;
        init.enablePTD = 1;
        init.encodeConfig = &config;
        nvcheck(api.nvEncInitializeEncoder(session, &init), "initialize NVENC");

        NV_ENC_REGISTER_RESOURCE resource{};
        resource.version = NV_ENC_REGISTER_RESOURCE_VER;
        resource.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        resource.width = width;
        resource.height = height;
        resource.resourceToRegister = texture;
        resource.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        resource.bufferUsage = NV_ENC_INPUT_IMAGE;
        nvcheck(api.nvEncRegisterResource(session, &resource), "register NV12 texture");
        registeredInput = resource.registeredResource;

        NV_ENC_CREATE_BITSTREAM_BUFFER bitstream{};
        bitstream.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        nvcheck(api.nvEncCreateBitstreamBuffer(session, &bitstream), "allocate NVENC output");
        output = bitstream.bitstreamBuffer;
    }

    bool writeFrame(HANDLE pipe, uint64_t pts, bool keyframe) {
        NV_ENC_MAP_INPUT_RESOURCE mapped{};
        mapped.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        mapped.registeredResource = registeredInput;
        nvcheck(api.nvEncMapInputResource(session, &mapped), "map NV12 texture");

        NV_ENC_PIC_PARAMS picture{};
        picture.version = NV_ENC_PIC_PARAMS_VER;
        picture.inputBuffer = mapped.mappedResource;
        picture.bufferFmt = mapped.mappedBufferFmt;
        picture.inputWidth = width;
        picture.inputHeight = height;
        picture.outputBitstream = output;
        picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        picture.inputTimeStamp = pts;
        if (keyframe) picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR;
        const auto submitted = api.nvEncEncodePicture(session, &picture);
        if (submitted != NV_ENC_SUCCESS) {
            api.nvEncUnmapInputResource(session, mapped.mappedResource);
            nvcheck(submitted, "encode desktop frame");
        }

        NV_ENC_LOCK_BITSTREAM result{};
        result.version = NV_ENC_LOCK_BITSTREAM_VER;
        result.outputBitstream = output;
        const auto locked = api.nvEncLockBitstream(session, &result);
        api.nvEncUnmapInputResource(session, mapped.mappedResource);
        nvcheck(locked, "read NVENC output");
        const auto size = result.bitstreamSizeInBytes;
        unsigned char header[12];
        for (int i = 0; i < 4; ++i) header[i] = static_cast<unsigned char>(size >> (8 * i));
        for (int i = 0; i < 8; ++i) header[i + 4] = static_cast<unsigned char>(pts >> (8 * i));
        const bool written = write(pipe, header, sizeof(header)) && write(pipe, result.bitstreamBufferPtr, size);
        nvcheck(api.nvEncUnlockBitstream(session, output), "release NVENC output");
        return written;
    }

    static bool write(HANDLE pipe, const void* data, DWORD size) {
        DWORD bytes = 0;
        return WriteFile(pipe, data, size, &bytes, nullptr) && bytes == size;
    }
};

bool pollInput(HANDLE input, bool& pending) {
    DWORD count = 0;
    if (!PeekNamedPipe(input, nullptr, 0, nullptr, &count, nullptr)) return false;
    if (!count) return true;
    char commands[64];
    if (!ReadFile(input, commands, std::min<DWORD>(count, sizeof(commands)), &count, nullptr)) return false;
    pending = pending || std::find(commands, commands + count, 'I') != commands + count;
    return true;
}

class FrameTimer {
    // Available on Windows 10 1803 or later.
    static constexpr DWORD highResolution = 0x00000002;
    HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, highResolution, TIMER_MODIFY_STATE | SYNCHRONIZE);

public:
    ~FrameTimer() { if (timer) CloseHandle(timer); }

    void waitUntil(Clock::time_point deadline) const {
        const auto remaining = std::chrono::duration_cast<std::chrono::nanoseconds>(deadline - Clock::now());
        if (remaining.count() <= 0) return;
        LARGE_INTEGER due{};
        due.QuadPart = -std::max<int64_t>(1, remaining.count() / 100);
        if (timer && SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE)) {
            WaitForSingleObject(timer, INFINITE);
        } else {
            std::this_thread::sleep_until(deadline);
        }
    }
};

constexpr Clock::time_point captureTick(Clock::time_point scheduled, Clock::time_point awake, Clock::duration interval) {
    // A late wake can miss a slot, but the output clock stays on the same grid.
    return scheduled + std::max(Clock::duration::zero(), awake - scheduled) / interval * interval;
}

constexpr Clock::time_point captureWake(Clock::time_point next, Clock::time_point awake, Clock::duration interval) {
    // Recover a late sample over the next tick without sampling twice in a burst.
    // Only captureTick skips slots that have actually elapsed.
    return std::max(next, awake + interval / 2);
}

constexpr bool captureCadence(int fps) {
    constexpr Clock::time_point start{};
    const auto period = std::chrono::nanoseconds(1000000000 / fps);
    const auto late = start + period * 3 / 4;
    const auto next = captureTick(start, late, period) + period;
    const auto wake = captureWake(next, late, period);
    return captureWake(start + period, start, period) == start + period &&
           wake - late >= period / 2 && captureTick(next, wake, period) == start + period &&
           captureWake(next + period, wake, period) == start + period * 2 &&
           captureTick(next, late + period * 2, period) == start + period * 2;
}
static_assert(captureCadence(60) && captureCadence(75) && captureCadence(120));

int run(char** args, bool av1) {
    const auto monitor = reinterpret_cast<HMONITOR>(static_cast<uintptr_t>(std::stoull(args[1])));
    const wgc::Size expected{std::stoi(args[2]), std::stoi(args[3])};
    const UINT width = std::stoul(args[4]), height = std::stoul(args[5]);
    const UINT fps = std::stoul(args[6]), mbps = std::stoul(args[7]), preset = std::stoul(args[8]);
    if (!monitor || expected.width < 2 || expected.height < 2 || width < 2 || height < 2 || width > 8192 || height > 8192 ||
        width % 2 || height % 2 || !fps || fps > 120 || !mbps || mbps > 500 || !preset || preset > 3) {
        throw std::runtime_error("invalid capture parameters");
    }

    WinRT winrt;
    winrt.initialize();
    auto adapter = nvidiaAdapter(monitor);
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                            nullptr, 0, D3D11_SDK_VERSION, device.GetAddressOf(), nullptr, context.GetAddressOf()), "D3D11 device");
    ComPtr<ID3D11Multithread> multithread;
    if (SUCCEEDED(context.As(&multithread))) multithread->SetMultithreadProtected(TRUE);
    Capture capture(winrt, device.Get(), monitor, std::string(args[9]) == "true");
    if (capture.size.width != expected.width || capture.size.height != expected.height) {
        throw std::runtime_error("monitor dimensions changed before capture started");
    }
    Converter converter(device.Get(), context.Get(), capture.size, width, height, fps);
    Encoder encoder;
    encoder.open(device.Get(), converter.texture.Get(), width, height, fps, mbps, preset, av1);

    const auto input = GetStdHandle(STD_INPUT_HANDLE);
    const auto output = GetStdHandle(STD_OUTPUT_HANDLE);
    StreamingThreadPriority priority(L"Capture");
    if (!Encoder::write(output, av1 ? "DLA1" : "DLV1", 4)) return 0;
    const auto interval = std::chrono::nanoseconds(1000000000 / fps);
    const FrameTimer frameTimer;
    const auto startupDeadline = Clock::now() + std::chrono::seconds(3);
    const auto origin = Clock::now();
    uint64_t lastPTS = 0;
    auto next = origin;
    auto lastIDR = next - std::chrono::seconds(1);
    bool initialized = false, requestIDR = true;
    while (pollInput(input, requestIDR)) {
        const auto awake = Clock::now();
        const auto tick = captureTick(next, awake, interval);
        next = tick + interval;
        if (auto frame = capture.latest()) {
            wgc::Size size{};
            check(frame->ContentSize(&size), "capture frame size");
            if (size.width != expected.width || size.height != expected.height) throw std::runtime_error("monitor dimensions changed during capture");
            ComPtr<IInspectable> surface;
            check(frame->Surface(surface.GetAddressOf()), "capture surface");
            auto access = query<wgc::SurfaceAccess>(surface.Get(), wgc::surfaceAccessID);
            if (!access) throw std::runtime_error("capture surface is unavailable");
            ComPtr<ID3D11Texture2D> texture;
            check(access->GetInterface(IID_PPV_ARGS(texture.GetAddressOf())), "capture D3D11 texture");
            converter.convert(texture.Get());
            initialized = true;
        }
        const auto now = Clock::now();
        if (initialized) {
            const bool idr = requestIDR && now - lastIDR >= std::chrono::milliseconds(250);
            // GPU conversion can finish at a different offset on each tick.
            // Timestamp both fresh and reused textures at the sampling tick.
            const auto tickUs = std::chrono::duration_cast<std::chrono::microseconds>(tick - origin).count();
            const auto pts = std::max<uint64_t>(lastPTS + 100, tickUs);
            if (!encoder.writeFrame(output, pts, idr)) return 0;
            lastPTS = pts;
            if (idr) {
                requestIDR = false;
                lastIDR = now;
            }
        } else if (now >= startupDeadline) {
            throw std::runtime_error("monitor capture produced no initial frame");
        }
        frameTimer.waitUntil(captureWake(next, awake, interval));
    }
    return 0;
}
}

int main(int argc, char** argv) {
    if (argc == 2 && std::string(argv[1]) == "--self-test") return 0;
    if (argc != 10 && (argc != 11 || std::string(argv[10]) != "av1")) {
        std::fputs("usage: desk-capture monitor sourceWidth sourceHeight width height fps mbps preset hideCursor [av1]\n", stderr);
        return 2;
    }
    try {
        return run(argv, argc == 11);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "native desktop capture: %s\n", error.what());
        return 1;
    }
}
