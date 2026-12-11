#pragma once

#include <windows.h>
#include <avrt.h>

class StreamingThreadPriority {
    HANDLE multimedia = nullptr;

public:
    explicit StreamingThreadPriority(const wchar_t* task) {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        DWORD taskIndex = 0;
        multimedia = AvSetMmThreadCharacteristicsW(task, &taskIndex);
        if (multimedia) AvSetMmThreadPriority(multimedia, AVRT_PRIORITY_HIGH);
    }

    ~StreamingThreadPriority() {
        if (multimedia) AvRevertMmThreadCharacteristics(multimedia);
    }

    StreamingThreadPriority(const StreamingThreadPriority&) = delete;
    StreamingThreadPriority& operator=(const StreamingThreadPriority&) = delete;
};
