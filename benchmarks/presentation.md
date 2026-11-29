# 동일 PC에서 관측한 표시 공백

2026-11-25. 실제 Windows 출력 2360×1640을 수신 크기에 맞춰 1036×720으로 전송했다. Chrome의 requestVideoFrameCallback 간격을 12초간 수집했다. 테스트 창에는 Windows 시간의 하위 32비트를 표시하고 브라우저에서 이를 판독한다. 시간은 테스트 창 그리기부터 브라우저 프레임 콜백까지이고, 물리 모니터의 발광 시점은 포함하지 않는다.

| 경로 | 콜백 수 | 판독된 시계 수 | 시계 지연 중앙값 / P95 | 최장 표시 공백 |
|---|---:|---:|---:|---:|
| 기존 DXGI·CPU 축소 | 558 | 558 | 96 / 132 ms | 1104 ms |
| Windows Graphics Capture GPU 축소, 실행 1 | 565 | 258 | 56 / 79 ms | 55 ms |
| 같은 수정본, 실행 2 | 500 | 500 | 51 / 76 ms | 62 ms |

기존 호스트 로그에서 DXGI ACCESS_LOST와 캡처 프로세스 재시작을 세 번 관측했다. 수정 경로는 입력 엔진과 같은 DXGI 출력의 HMONITOR를 Windows Graphics Capture에 전달한다. 출력 크기를 GPU 캡처 단계에서 설정하고 NVENC 출력 지연 옵션을 0으로 설정했다. 로컬 RTP 수신 버퍼를 2 MiB로 늘렸다. 각 변경 효과를 따로 분리한 측정은 아니다. 화면 변화량에 따라 프레임 공급 속도가 달라진다.

테스트 타깃을 빌드한 후 DESK_BENCH=1, DESK_HOST와 DESK_FFMPEG를 지정하고 node tests/browser.mjs를 실행한다. 시계 표식이 보이는 대화형 Windows 세션이 필요하다.
