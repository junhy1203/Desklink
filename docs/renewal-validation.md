# Desklink 리뉴얼과 검증

2026년 11월 29일 리뉴얼 빌드 기준. Android APK는 기존 개발용 키로 빌드했다. Windows 산출물은 독립 창을 포함한 ZIP이다. 운영에는 MultiServer 런타임 `0.1.5-desklink-renewal-20261129-r1`과 Windows 배치 개선을 담은 정적 버전 `word-desklink-renewal-native-20261129-r2`를 적용했다.

## 변경 전 확인

기존 구조는 React 웹 수신기, Android 직접 연결용 WebView와 외부 브라우저 Google 로그인, Go Windows 호스트의 Edge 앱 관리 창, C++ 캡처 보조 도구, MultiServer의 Google 인증 및 계정별 기기 레코드로 구성됐다. WebRTC, H.264 NVENC, WASAPI, 마우스·키보드·Windows 멀티터치, 모니터 도구와 화질 채널을 기존 구현에서 사용한다. Google 계정별 등록 및 해제, 온라인 하트비트, 접속 승인, 등록별 직접 접근 설정, 설치 파일 다운로드도 기존 진입점을 유지한다.

독립 스냅숏에서 웹·Windows·Android를 빌드하고 Go 단위 검사와 Chromium 테스트를 통과했다. 실제 로컬 스트림에서 456프레임, Windows 마우스 기반 터치와 두 손가락 동시 입력을 확인했다. 변경 전 스크린샷과 원본 성능 수치는 `build/renewal-qa/before`에 있다.

## 화면과 동작

| 영역 | 변경 후 |
| --- | --- |
| 웹 | 좌측 작업 공간, 컴퓨터 상태 요약, 검색·상태·이름 정렬, 계정 메뉴, 등록 안내, 설치 링크를 구성했다. 좁은 화면에서 카드와 하단 내비게이션으로 바뀐다. 서버 상태는 인증된 기기 목록 요청 성공 시 그 서비스의 응답 상태만 표시한다. |
| Android | 번들에 포함된 공통 대시보드를 앱에서 표시한다. 설정의 고급 연결에 기존 주소를 저장한다. Google 선택은 외부 브라우저를 사용하고, 인증 후 앱으로 돌아오는 경로는 상태값과 일회용 PKCE 코드로 검증한다. |
| Windows | 실제 호스트 상태, 접속 요청, 세션, 계정 및 접근 설정, 화질 상한, 자동 실행, 전원 설정, 진단을 독립 Windows 창에 표시한다. 대시보드를 그리는 WebView2는 앱에 포함된 컨트롤로 실행된다. Windows 알림 영역에서 같은 창과 호스트를 제어할 수 있다. |
| 원격 제어 | 첫 영상 프레임을 받은 뒤 정상 연결 화면에는 영상과 38px Desklink 버튼을 표시한다. 터치 환경의 버튼 입력 영역은 48px이다. 버튼 위치를 저장하고 가장자리에 정렬한다. 정보·화질·화면·입력·세션 기능은 오버레이에 모았다. |
| 최근 연결 | 최근 연결 페이지·내비게이션·정렬·지난 연결 시간을 표시하지 않는다. 연결 승인과 종료 로그는 기존 경로에서 유지한다. |

색상, 글꼴, 버튼과 카드 모서리, 상태 표시, 아이콘은 `clients/web/src/design.tsx`와 `design.css`에서 관리한다. Windows는 동일한 웹 컴포넌트를 사용하며 Android 런처와 Windows 트레이 아이콘에 같은 모니터 문양을 사용한다. 다크가 기본이며 라이트와 시스템 설정을 선택할 수 있다. Android 화면 전환은 실제 상태줄과 내비게이션 여백을 반영한다.

직접 터치는 기존 Windows 멀티터치 입력을 전달한다. 커서 모드에서는 한 손가락 이동과 탭, 두 손가락 우클릭·스크롤·핀치, 연속 탭 후 끌기를 제공한다. 게임 조작 버튼은 세션 패널에 배치했으며 등록된 물리 게임패드와 키 매핑은 기존 설정을 사용한다. Ctrl+Alt+Del과 절전 상태에서의 원격 접속 UI는 현재 호스트 지원 범위에 포함되지 않는다.

MultiServer는 기존 기기 테이블에 즐겨찾기 기본값이 있는 열을 추가한다. 변경된 목록과 수정 요청은 Google 계정 소유권과 기존 CSRF 검증을 사용한다. Android 인증의 앱 반환 경로와 함께 운영에 반영됐다. 앱 도움말에서 브라우저 연결을 열 수 있다.

## 로컬 빌드 및 실행

기존 [도구 설치 및 네이티브 빌드 안내](../README.md#새-windows-11-pc에서-빌드)를 따라 `build/desk-input.exe`를 먼저 준비한다. 웹 정적 빌드와 APK는 다음 명령으로 생성한다.

```powershell
Push-Location clients/web
npm ci
npm run build
Pop-Location
.\clients\android\build.ps1 -WebDist (Resolve-Path clients/web/dist).Path
```

Go와 Windows 네이티브 런타임이 준비된 개발 PC에서 Windows ZIP을 만든다.

```powershell
$desktopBuild = Join-Path (Get-Location) 'build/renewal-qa/work/DesklinkHost.exe'
$webRelease = Join-Path (Get-Location) 'build/renewal-qa/release'
Push-Location server
go build -ldflags '-H=windowsgui' -o $desktopBuild .
Pop-Location
.\infrastructure\package.ps1 -WebDestination $webRelease -HostExecutable $desktopBuild -AndroidApk (Resolve-Path build/android/Desklink.apk).Path
```

Windows ZIP을 새 폴더에 풀고 `DesklinkHost.exe`를 실행한다. Android는 `adb install -r build/android/Desklink.apk` 후 Desklink 앱을 연다. PC의 신뢰된 HTTPS 주소나 테스트용 ADB 리버스 연결은 Android 고급 연결을 사용한다. 운영 웹 인증이 필요한 대시보드는 MultiServer와 함께 실행한다. 로컬 초대 기반 직접 연결을 확인하려면 `infrastructure/start.ps1`의 기존 안내를 따른다.

Windows ZIP 빌드는 `infrastructure/build-dashboard.ps1`을 실행해 WinForms 대시보드 실행 파일과 WebView2 로더를 포함한다. 리포지토리에서 실행할 때는 해당 스크립트를 먼저 실행한 뒤 `Desklink.cmd`를 연다. 대시보드가 있는 PC의 WebView2 Runtime을 사용하며, 계정 등록 링크를 누르면 시스템 기본 브라우저가 열린다.

## 실행 검증과 증거

| 검사 | 증거 및 범위 |
| --- | --- |
| 웹 | 360×800, 390×844, 412×915, 768×1024, 1366×768, 1920×1080, 2560×1440. 실제 Chromium에서 렌더링했다. 목록은 격리된 계정 응답을 주입했다. 검색·정렬·필터·등록 UI, 48px 터치 영역, 서버 오류와 복구, 테마를 확인했다. `build/renewal-qa/after/web` |
| Android | API 35 에뮬레이터에 APK를 설치했다. 다크·라이트, 세로·가로, 고급 연결, 기기 목록·즐겨찾기를 확인했다. 목록 이미지는 동일한 렌더링 번들을 사용한 격리 WebView에서 테스트 서비스 응답을 사용했다. 실제 APK에서 ADB 리버스로 Windows Go 호스트와 연결해 영상, 버튼 드래그·가장자리 저장, 패널, 키보드 표시, 뒤로가기와 화면 회전을 확인했다. 원격 영상 소스는 화면 공개를 피하기 위한 테스트 패턴이다. `build/renewal-qa/after/android` |
| Windows | ZIP을 풀고 호스트를 실행해 Desklink 소유 창과 내부 WebView2가 열리는 것을 확인했다. 새 Edge 브라우저 프로세스는 생기지 않았다. 시작·중지·재시작, 로그, 테마, 닫아서 숨기기, 동일 창 복원, 트레이 메뉴의 설정, 전체 종료를 실제 프로그램에서 확인했다. 실제 150% 배율에서 사이드바 여섯 항목의 한 줄 표시를 확인했다. 별도 브라우저 검사는 100·125·150·200%에서 수행했다. `build/renewal-qa/after/windows-native` |
| 원격 A/B | 실제 Windows 화면 캡처와 NVENC, WebRTC를 확인했다. 화면에는 테스트용 Windows 창을 띄워 가린 상태에서만 촬영했다. 패널을 다섯 번 반복 전환해 영상 배치와 전송 치수 유지, 단일 WebRTC 연결 유지, Escape·외부 터치·드래그 입력 격리를 확인했다. `build/renewal-qa/after/remote-windows` |
| 회귀 | `go test ./...`, `go vet ./...`, CMake 빌드, Android APK 서명 검증, `node tests/desk-web.mjs`가 통과했다. Windows 로컬 스트림에서 네이티브 터치, 거부·승인, 화질과 인코더 복구를 시험했다. 최종 재실행에서 영상 398프레임, 입력 후 화면 픽셀 변화 32.6~72.2ms를 기록했다. `build/renewal-qa/browser-final.log` |
| 계정과 즐겨찾기 | 격리 PostgreSQL 통합 테스트 79개와 인증·브리지·라우팅 테스트 6개가 통과했다. 기존 기기 레코드를 보존한 상태에서 스키마를 적용하고 계정별 즐겨찾기 저장·조회와 권한 거부를 확인했다. |

실제 스크린샷을 검토하면서 360px 목록의 연결 버튼 폭, Android APK 자산 경로, 가로형 Android의 목록 배치, 패널을 닫을 때 Escape 키가 원격 PC로 전달되는 문제를 수정했다. 첨부 시안의 최근 연결 요소, 상단 원격 상태 표시, 지원 범위 밖의 호스트 기능은 제거했다.

## 성능과 확인 범위

1106×768 테스트 패턴과 실제 NVENC·Chromium에서 각 상태를 6초간 측정했다. CPU는 논리 프로세서 12개에 정규화한 평균이고 GPU는 엔진별 최고 표본이다.

| 항목 | 변경 전 닫힘 / 열림 | 변경 후 닫힘 / 열림 |
| --- | ---: | ---: |
| 디코딩 프레임 | 360 / 362 | 361 / 361 |
| 프레임 표시 간격 p95 | 32.23 / 28.00ms | 33.30 / 33.20ms |
| 브라우저 CPU | 1.19 / 2.76% | 1.24 / 4.19% |
| 호스트 CPU | 0.92 / 0.87% | 0.63 / 0.66% |
| 브라우저 GPU 3D | 32 / 32% | 30 / 33% |
| 브라우저 GPU 디코드 | 2 / 2% | 3 / 3% |
| 호스트 GPU 인코드 | 2 / 2% | 3 / 3% |

같은 조건에서 15초씩 다시 측정했다. 닫힘/열림 디코딩 프레임은 901/901에서 900/902, 표시 간격 p95는 33.10/17.10ms에서 33.20/17.10ms로 바뀌었다. 브라우저 CPU는 1.92/0.86%에서 1.63/0.93%, 호스트 CPU는 0.90/1.04%에서 1.06/0.87%였다. 6초 열린 패널에서 관찰한 CPU 증가는 이 표본에서 재현되지 않았다. 실행별 편차가 있어 장시간 안정성과 회선별 성능은 별도 검증 범위다. 원본은 `build/renewal-qa/before/remote-perf*.json`과 `build/renewal-qa/after/remote/remote-perf*.json`에 있다.

실제 Google 계정으로 Android 인증을 끝까지 완료하는 동작, 운영 계정 기기 등록과 동기화, Windows 시스템에서 100·125·200%로 바꿔 실행하는 검증, Windows 로그인 후 실제 자동 실행, 다중 물리 모니터·TURN 회선별 검사와 장시간 성능은 남아 있다. Windows 호스트 활성 세션의 검색·승인 로직은 테스트했으며 운영 계정으로 실행된 호스트 대시보드에서의 검사는 남아 있다.
