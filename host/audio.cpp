#define WIN32_LEAN_AND_MEAN
#include <audioclient.h>
#include <cstdint>
#include <cstdio>
#include <endpointvolume.h>
#include <mmdeviceapi.h>
#include <vector>
#include <windows.h>
#include "stream-priority.h"

int muteAudio() {
  if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)))
    return 2;
  IMMDeviceEnumerator *devices{};
  IMMDevice *endpoint{};
  IAudioEndpointVolume *volume{};
  BOOL wasMuted{};
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                              __uuidof(IMMDeviceEnumerator),
                              reinterpret_cast<void **>(&devices))) ||
      FAILED(devices->GetDefaultAudioEndpoint(eRender, eConsole, &endpoint)) ||
      FAILED(endpoint->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL,
                                nullptr, reinterpret_cast<void **>(&volume))) ||
      FAILED(volume->GetMute(&wasMuted)) ||
      FAILED(volume->SetMute(TRUE, nullptr)))
    return 3;
  puts("ready");
  fflush(stdout);
  getchar(); // host closes this pipe on disconnect, including unexpected exit
  return (!wasMuted && FAILED(volume->SetMute(FALSE, nullptr))) ? 4 : 0;
}

// This short-lived child owns the COM objects until the approved audio stream
// ends.
int captureAudio() {
  StreamingThreadPriority priority(L"Audio");
  if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)))
    return 2;
  IMMDeviceEnumerator *devices{};
  IMMDevice *endpoint{};
  IAudioClient *client{};
  IAudioCaptureClient *capture{};
  WAVEFORMATEX *format{};
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                              __uuidof(IMMDeviceEnumerator),
                              reinterpret_cast<void **>(&devices))) ||
      FAILED(devices->GetDefaultAudioEndpoint(eRender, eConsole, &endpoint)) ||
      FAILED(endpoint->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                reinterpret_cast<void **>(&client))) ||
      FAILED(client->GetMixFormat(&format)) ||
      FAILED(client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                                AUDCLNT_STREAMFLAGS_LOOPBACK, 200000, 0, format,
                                nullptr)) ||
      FAILED(client->GetService(__uuidof(IAudioCaptureClient),
                                reinterpret_cast<void **>(&capture))) ||
      FAILED(client->Start()))
    return 3;

  auto word = [](uint32_t n) { return fwrite(&n, 4, 1, stdout) == 1; };
  uint32_t size = 18 + format->cbSize;
  if (!fwrite("RIFF", 4, 1, stdout) || !word(UINT32_MAX) ||
      !fwrite("WAVEfmt ", 8, 1, stdout) || !word(size) ||
      !fwrite(format, size, 1, stdout) || !fwrite("data", 4, 1, stdout) ||
      !word(UINT32_MAX) || fflush(stdout))
    return 4;
  std::vector<BYTE> silence;
  for (;;) {
    UINT32 pending{};
    if (FAILED(capture->GetNextPacketSize(&pending)))
      return 5;
    if (!pending) {
      Sleep(4);
      continue;
    }
    BYTE *data{};
    UINT32 frames{};
    DWORD flags{};
    if (FAILED(capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr)))
      return 5;
    size_t bytes = size_t(frames) * format->nBlockAlign;
    if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
      silence.resize(bytes);
      data = silence.data();
    }
    bool ok = fwrite(data, 1, bytes, stdout) == bytes && !fflush(stdout);
    if (FAILED(capture->ReleaseBuffer(frames)) || !ok)
      return 5;
  }
}
