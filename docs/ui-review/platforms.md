# Desklink 플랫폼 검증

검증일은 2026-12-06이다. 웹 검증과 APK에는 `index-DXMkOo6O.js`가 들어 있는 동일한 `clients/web/dist` 사본을 사용했다. 웹 테스트는 로컬에서 두 브라우저 피어와 대체 API 응답으로 실행했다.

## Windows WebView2 호스트 빌드

`infrastructure/build-dashboard.ps1 -OutputDirectory build/qa-ui-review/windows`가 종료 코드 0으로 완료됐다. 로컬의 WebView2 SDK `1.0.2903.40` 패키지는 스크립트에 지정된 SHA-256과 일치했다. [실행 파일](../../build/qa-ui-review/windows/DesklinkDashboard.exe), 런타임 로더, 두 DLL, 구성 파일, 라이선스 및 NOTICE가 생성됐다. 실행 파일 SHA-256은 `226954B0DCB06B81652361EB75B12BA2C60CC14EA3F1D70F202AEE50F4ABB7F9`다. 이 확인은 컴파일과 산출물 검증까지 포함한다.

## Android QA APK

[QA APK](../../build/qa-ui-review/Desklink.apk)를 로컬 디버그 키로 서명했다. `apksigner verify --verbose`에서 v2와 v3 서명이 검증됐고, `zipalign -c 4`는 종료 코드 0이었다. `classes.dex`는 29,800바이트다. `index.html`과 동적 유리 엔진 파일을 포함한 웹 파일 5개의 SHA-256이 사용한 웹 번들과 모두 일치했다. APK SHA-256은 `411931D4D68FFEBB66D3D4D3EF1D5DE6817EE8556AC6ECE34A5341DDFAE7FEE4`다.

기존 스크립트의 임시 디렉터리 정리가 샌드박스 권한에 막혀, 동일한 aapt2, javac, D8, zipalign, apksigner 단계를 작업공간의 상대 경로로 실행했다. javac 21.0.3은 플랫폼 JAR을 닫을 때 `AccessDeniedException`을 출력했으나 종료 코드 0으로 클래스 파일을 만들었다. 이후 D8 변환과 APK 서명 검증이 완료됐다. Android 디바이스에서 설치 및 실행 검증은 남아 있다.

## iPadOS 검증 환경

현재 Windows 작업 환경에서 Swift, Xcode, iPadOS 시뮬레이터를 사용할 수 없다. 프로젝트 배포 대상은 iOS 17.0이고, 저장소의 macOS CI는 시뮬레이터 앱 빌드와 Swift 정책 테스트 및 로컬 영상 연결 스모크 테스트를 정의한다. 이번 작업에서 해당 CI 실행은 검증하지 않았다. [iPad CI 정의](../../.github/workflows/ipados-ci.yml), [iPad 빌드 스크립트](../../clients/ipad/build.sh)

## 원격 영상 굴절과 대체 표시

Chromium의 WebGL2 SwiftShader 경로에서 캔버스 영상이 실제 `RTCPeerConnection`을 거쳐 Desklink `.stage`의 `<video>`에 도착했다. 영상 소스를 빨강과 파랑으로 바꿨을 때 세션 버튼 렌즈 캔버스의 중앙 픽셀도 두 색을 반영했다. 영상은 640×360이고, 한 샘플에서 1280×720 목적 사각형이 렌즈 56×86 및 반사 52×67 캔버스에 그려졌다. 증가된 대비, 영상 90도 회전, WebGL 비활성화에서 렌즈 캔버스가 제거되고 불투명 CSS가 표시됐다. WebGL 비활성화 상태에서도 연결과 영상 수신이 유지됐다.

검증은 기능과 대체 표시를 확인했다. WebView2, Android WebView, WKWebView의 실제 기기 성능과 손실률은 측정하지 않았다. [로컬 영상 기본 테스트](../../tests/desk-web.mjs), [영상 굴절 QA 실행본](../../build/qa-ui-review/stage-optics.mjs)

## 추가 의존성 라이선스

| 항목 | 확인한 버전 및 라이선스 |
| --- | --- |
| Liquid Glass UI | MIT. [복사한 원문](../../clients/web/src/components/liquid-glass/LICENSE)의 Git 블롭 해시는 upstream `5ebf61bea63c5331eace3da26f68300aedfcf5bf`와 일치한다. [upstream 원문](https://github.com/bilalgursen/liquid-glass/blob/e02835cd98ed050471b017bdecff44c73a7ee37b/LICENSE) |
| `@ui-sdk/core`, `@ui-sdk/react` | 둘 다 `0.1.0-beta.13`, Apache-2.0. [core 메타데이터](https://registry.npmjs.org/@ui-sdk%2fcore/0.1.0-beta.13), [React 메타데이터](https://registry.npmjs.org/@ui-sdk%2freact/0.1.0-beta.13) |
| `tailwindcss`, `@tailwindcss/vite` | 둘 다 `4.1.18`, MIT. [Tailwind CSS](https://www.npmjs.com/package/tailwindcss/v/4.1.18), [Tailwind Vite 플러그인](https://www.npmjs.com/package/@tailwindcss/vite/v/4.1.18) |

공식 엔진의 MIT 파일은 소스 경로에 있다. 첫 번째 Vite 번들과 QA APK에서는 별도 라이선스 파일이 없었으며, 2차에서는 아래와 같이 추가해 검증했다.

## 2차 Android APK와 웹 번들

2차 [QA APK](../../build/qa-ui-review/Desklink-ui-v2.apk)는 `index-DciHhns2.js`, `index-DUz0PDl0.css`, `devices-Db4Zt7ho.webp`가 포함된 최종 웹 번들을 사용했다. 새 `ViewerActivity.java`를 다시 컴파일하고 DEX에서 `image/webp` 처리 문자열을 확인했다. `zipalign -c 4`, v2·v3 서명 검증과 `classes.dex` 및 내장 웹 파일 7개의 SHA-256 비교를 통과했다. `assets/web/assets/liquid-glass-LICENSE.txt`는 공식 MIT 원문과 일치한다. APK SHA-256은 `D283A877631E837CA43DB46993A2190E6329CAB8411B4B446000C49B241607A6`다. 첫 번째 APK와 웹 스냅샷은 보존했다.

## 2차 영상 굴절

장치 행을 고르고 상세의 연결 버튼으로 세션에 들어갔다. 640×360 영상의 빨강·파랑 전환이 닫힌 상태의 세션 버튼과 열린 패널 제목의 양쪽 렌즈에 반영됐다. 패널 제목 중심을 지나는 수직 색 경계는 영상 투영과 렌즈 캔버스에서 모두 화면 x=1096 CSS px에 있었다. 높인 대비, 영상 90도 회전, WebGL 차단에서 열린 패널 제목에 CSS 대체 표시가 적용됐다. 이 한 지점의 확인은 가장자리 굴절이나 다른 확대 비율을 대표하지 않는다. [2차 영상 검증](../../build/qa-ui-review/stage-optics-v2-final.log), [WebGL 차단 확인](../../build/qa-ui-review/stage-optics-v2-final-fallback.log)

## 2차 웹 영상 성능

1280×720 패턴을 움직이는 두 로컬 브라우저 피어를 연결했다. 송신 캡처는 60 FPS를 요청했고 일반 표시와 고대비 대체 표시를 각 상태에서 7초씩 관측했다. 수신 프레임과 드롭은 `getVideoPlaybackQuality()`의 구간 차이다. p95는 `requestVideoFrameCallback` 호출 간격의 95백분위다. [측정 코드](../../build/qa-ui-review/stage-perf-v2.mjs), [측정 로그](../../build/qa-ui-review/stage-perf-v2.log)

| 상태 | 수신 전체 프레임 | 드롭 | 프레임 콜백 | p95 간격 |
| --- | ---: | ---: | ---: | ---: |
| 패널 닫힘, 렌즈 | 126 | 37 | 97 | 284.7ms |
| 패널 열림, 렌즈 | 101 | 33 | 66 | 340.2ms |
| 패널 열림, 대체 표시 | 148 | 47 | 115 | 263.8ms |
| 패널 닫힘, 대체 표시 | 152 | 40 | 118 | 249.9ms |

그리기 부하를 줄인 패턴으로 다시 실행하고 송신 타이머와 WebRTC 인코딩 수도 기록했다. 송신 타이머는 구간당 435~438회 실행됐고 인코딩은 140~163프레임이었다. [재측정 코드](../../build/qa-ui-review/stage-perf-v2-light.mjs), [재측정 로그](../../build/qa-ui-review/stage-perf-v2-light.log)

| 상태 | 송신 인코딩 | 수신 전체 프레임 | 드롭 | 프레임 콜백 | p95 간격 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 패널 닫힘, 렌즈 | 146 | 140 | 42 | 95 | 283.3ms |
| 패널 열림, 렌즈 | 140 | 141 | 58 | 87 | 283.3ms |
| 패널 열림, 대체 표시 | 152 | 152 | 37 | 126 | 216.6ms |
| 패널 닫힘, 대체 표시 | 163 | 163 | 30 | 140 | 200.0ms |

두 실행 모두 대체 표시 상태에서도 60 FPS에 도달하지 못했다. 재측정의 송신 인코딩은 약 20~23 FPS였고 렌즈 상태의 p95 간격이 대체 표시 상태보다 길었다. 송신 인코딩과 수신 표시가 같은 Windows Chromium 소프트웨어 렌더링 환경에서 자원을 공유하므로 각 원인의 비용과 네이티브 WebView의 지속 프레임률은 별도 측정이 필요하다.

## 최종 Android QA APK

렌즈 과부하 감지가 포함된 `clients/web/dist`의 `index-C5igJt0a.js`와 `glass-layer-DkzkIuhZ.js`를 [최종 QA APK](../../build/qa-ui-review/Desklink-ui-final.apk)에 포함했다. 로컬 디버그 키로 서명했으며, APK v2·v3 서명과 `zipalign -c 4`, DEX와 웹 파일 7개의 SHA-256 일치를 확인했다. APK SHA-256은 `E03D4B1E1D170C45AEBE13997129D5DBCABB2D1F94117508E0760740648011AE`, 내장 `index.html`의 SHA-256은 `94DEBD272E4D75DF2394C37AD3252679EFE08F0408D0E6667AE728DCE229CF48`이다.

기존 Android QA 절차로 빌드했다. javac 21.0.3은 이전과 같이 플랫폼 JAR을 닫을 때 `AccessDeniedException`을 기록했으나 종료 코드는 0이었고 DEX 생성과 최종 검증이 완료됐다. 실기기 설치와 배포 상태는 확인하지 않았다.

## 최종 Windows GPU 측정

같은 PC의 두 Chrome 피어에서 RTX 4060과 Direct3D 11을 사용했다. 합성 송신 영상은 1280×720, 목표 60 FPS였다. 최초 측정은 브라우저가 960×540으로 낮춰 비교에서 제외했다. 이후 테스트 송신자의 해상도를 고정하고 최신 번들로 상태별 7초씩 측정했다. [실측 로그](../../build/qa-ui-review/stage-perf-v2-hardware-fixed.log)

| 구간 | 인코딩 프레임 | 수신 전체 / 드롭 | 표시 콜백 간격 p95 |
| --- | ---: | ---: | ---: |
| 접속 직후, 닫힌 버튼에서 렌즈 자동 해제 | 395 | 392 / 34 | 49.9 ms |
| 열린 패널, 렌즈 활성 | 410 | 410 / 21 | 33.6 ms |
| 열린 패널, 대체 표시 | 411 | 411 / 24 | 33.4 ms |
| 닫힌 패널, 대체 표시 | 406 | 407 / 23 | 33.4 ms |

첫 구간은 측정 중에 렌즈가 해제된 혼합 구간이다. 열린 패널의 차이는 이 환경에서 한 번 관찰한 값이다. 별도 검사에서 1.5초씩 두 구간 연속 40%의 드롭을 주입했다. 첫 구간에는 렌즈를 유지했고 두 번째 구간 후에 광학 캔버스를 해제했다. 재생 중인 영상·트랙·입력 채널은 유지됐고 다음 키 입력이 수신됐다. [드롭 검증 로그](../../build/qa-ui-review/stage-drop-guard.log)
