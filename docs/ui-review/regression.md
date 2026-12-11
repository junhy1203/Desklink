# Desklink UI 회귀 검증

2026-12-06에 새 접속기와 세션 패널을 Chrome의 두 로컬 WebRTC 피어로 확인했다. 계정·승인 응답과 Windows 호스트 측 영상·도구는 테스트에서 제공했다. 브라우저는 운영 서비스로 요청을 전송하지 않았다. TypeScript 검사, 별도 Vite 빌드와 아래 Chromium 실행 5종이 모두 종료 코드 0으로 통과했다.

## 재현 방법

저장소 루트에서 아래 PowerShell 명령으로 별도 번들을 빌드하고 검사한다.

```powershell
Push-Location clients/web
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vite/bin/vite.js build --configLoader runner --base=./ --outDir ../../build/ui-review/regression-v2
Pop-Location
$env:DESK_TEST_WEB_DIST = (Resolve-Path build/ui-review/regression-v2).Path
node tests/desk-web.mjs
```

같은 스크립트의 실행 모드는 각각 새 PowerShell에서 `DESK_TEST_WEB_DIST`와 아래 모드 변수를 함께 지정한다.

| 모드 | 확인 범위 |
| --- | --- |
| 기본 | 기기 선택과 연결, 기존 연결 교체, Trickle ICE, 모니터 선택, 회전, 브라우저 상대 마우스와 Escape, 클립보드, 자가 복구 및 보기 전용 전환 |
| `DESK_TEST_SESSION_UI=1` | 기기 검색, 설정 분류, 패널 입력 격리와 키 상태 해제, 닫은 뒤 영상 포커스 복귀·입력 재개, 같은 영상 및 연결 유지, 접속기와 세션의 공유 설정 및 새로고침 후 복원 |
| `DESK_TEST_VIEW_ONLY=1` | 함께 보기에서 영상 및 별도 화질 유지, 마우스와 키보드 입력 차단 |
| `DESK_TEST_NATIVE_MOUSE=android` 또는 `ipad` | 지원 앱 UA와 웹 쪽 네이티브 상대 마우스 이벤트, iPad의 이전 화질값 복원과 수동 조정 |

세션 격리 검사는 접속기에서 55 FPS로 설정한 뒤 세션에서 이어받는지 확인한다. 숫자 입력 후 Enter가 슬라이더에 포커스를 옮기고 방향키로 값이 바뀌는지, 프리셋 P3와 24 Mbps·46 FPS가 호스트 품질 채널에 도착하는지 검사한다. 새로고침 후에도 화질, 포인터 150%, 커서 모드, 라이트 테마가 유지되는지 확인한다.

실제 Android WebView, iOS WKWebView, Windows WebView2와 네이티브 입력·캡처, 서명·설치는 이 브라우저 검사와 별도의 검증 범위다.

[브라우저 테스트](../../tests/desk-web.mjs)

## Windows 호스트와 영상 전송

Windows에서 `go test -count=1`로 승인·세션 권한·입력·화질 관련 테스트 13개와 영상 전송 테스트 5개를 실행했다. 두 실행 모두 종료 코드 0이었다. 서명과 등록 계정 검증, 승인 기본값, 취소 뒤 입력 차단, 새 캡처 수신 후 입력 복구, 품질 상한을 확인했다. 전송 검사에서는 조각 송신 간격, 완성 프레임 감시, 정체 프레임 취소, RTP 시각 연속성, 인코더 전환 시 프레임 경계를 확인했다. 실제 UAC 창이나 관리자 프로그램으로의 입력 및 하드웨어 인코딩 성능은 이 단위 검사의 범위 밖이다.
