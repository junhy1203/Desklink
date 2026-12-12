# Desklink

## Google 계정으로 시작

Windows에서는 [Desklink 설치·업데이트 MSI](https://desk.junhyuk.site/Desklink-Windows.msi)를 실행하고 시작 메뉴의 **Desklink → Google 계정 추가 → 이 PC 등록**을 선택한다. MSI는 사용자별 프로그램 폴더에 설치하고 Windows 작업 스케줄러에 즉시 실행되는 로그온 작업을 등록한다. 로그인한 계정이 화면을 잠가도 호스트는 계속 실행된다. 재부팅 후 첫 로그인과 Windows 보안 화면은 운영체제가 처리한다.

관리자 권한으로 실행 중인 앱이나 프로그램 제거 마법사를 원격 조작하려면 호스트도 관리자 권한으로 실행해야 한다. 관리자 전용 설치본이 있는 PC에서는 알림 영역의 Desklink 메뉴에서 실행 중인 호스트를 종료한 뒤, Program Files 아래에 준비된 관리자 설치본의 `DesklinkHost.exe`를 **관리자 권한으로 실행**한다. 알림 영역에 **Desklink (관리자)**가 표시되면 다시 연결한다.

관리자 설치본은 계정과 권한을 일반 호스트와 분리해 저장한다. 구버전 관리자 호스트에서 처음 전환할 때는 기존 자동 업데이트가 새 준비 신호를 읽지 못하므로 호스트를 종료하고 관리자 설치본을 별도로 교체한다. 일반 설치본의 등록 정보는 유지된다. 관리자 호스트에서는 계정을 다시 등록하고 필요한 계정에만 **바로 연결**을 허용한다. 등록·바로 연결 허용·개별 연결 승인은 관리자 호스트의 확인 창에서 결정한다.

관리자 설치본의 기본 제어 연결에서는 Windows 콘솔에 뜬 UAC 동의 창을 보고 **예** 또는 **아니요**를 직접 누를 수 있다. 키보드로 자격 증명을 입력하거나 Windows 잠금을 해제할 때는 호스트 PC에서 직접 조작한다. UAC 창이 닫히고 일반 화면의 새 영상이 도착하면 같은 연결에서 원격 입력을 재개한다.

웹·Android·iPhone·iPad에서 [Desklink](https://desk.junhyuk.site/)에 같은 Google 계정으로 로그인한 뒤 온라인 PC의 **연결**을 누른다. PC에서 계정의 바로 연결을 허용하면 화면이 즉시 열린다. 이미 연결 중이면 최대 두 기기까지 **함께 보기**를 선택할 수 있다. 각 뷰어는 영상 품질과 표시할 모니터를 따로 설정할 수 있다. [계정 및 영상 설정](docs/google-connect.md)

호스트와 뷰어를 함께 업데이트한다. 기존 PC 등록은 유지되며 승인 없이 연결하려면 Windows 호스트의 계정 설정에서 **이 계정은 PC 승인 없이 바로 연결**을 켠다. iPhone과 iPad 앱은 WebKit으로 웹과 같은 화면을 표시한다. 빌드와 서명, 설치 방법은 [iOS 빌드](docs/IPADOS_BUILD.md), [서명](docs/IPADOS_SIGNING.md), [설치](docs/IPADOS_INSTALL.md)에 정리되어 있다.

## GitHub 릴리스

`server/VERSION`에서 릴리스 번호를 올린다. 웹과 Windows 호스트, iPad 빌드가 이 값을 읽는다. `main`의 검증된 커밋에 같은 버전으로 `vMAJOR.MINOR.PATCH` 태그를 푸시하면, Windows MSI·Android APK·iPad 무서명 IPA·웹 ZIP이 모두 준비된 뒤 체크섬과 함께 하나의 [GitHub Release](https://github.com/junhy1203/Desklink/releases)에 게시된다.

운영 배포에는 같은 릴리스의 웹 ZIP과 Windows 설치·업데이트 파일을 사용한다. 공개 접속기가 배포한 웹 자산 및 Windows 다운로드를 제공하는지 확인하고, iPad 앱의 연결 진단에서 앱·웹·호스트 버전을 대조한다. iPad 무서명 IPA는 설치 전에 서명한다.

Android 서명에는 저장소의 `DESKLINK_ANDROID_KEYSTORE_BASE64`, `DESKLINK_ANDROID_STORE_PASSWORD`, `DESKLINK_ANDROID_KEY_PASSWORD` 시크릿을 사용한다. 별칭은 `DESKLINK_ANDROID_KEY_ALIAS` 변수로 지정하며 기본값은 `desklink`다. 기존 앱에서 업데이트하려면 앞서 배포한 APK와 같은 서명 키를 유지한다.

## 이 PC에서 시작

### Android 직접 연결

Android 설치본은 [빌드 스크립트](clients/android/build.ps1)로 생성한다. 앱은 Desklink 운영 웹을 열고 Google 로그인, 클립보드, 포인터 캡처와 전체 화면을 기기 기능에 연결한다. `build/android/Desklink.apk`를 설치하고 홈에서 Google 계정으로 로그인하면 앱의 기기 목록으로 돌아온다. 주소를 직접 입력하려면 **설정 → 고급 연결**을 열고 신뢰하는 Windows 호스트 주소를 입력한다.

Android Studio 가상 기기나 USB로 연결한 휴대폰에서는 Windows 호스트를 `.\infrastructure\start.ps1 -UsbMediaPort 8181`로 시작할 수 있다. 해당 기기에만 ADB reverse로 TCP 8180(페이지·초대)과 8181(영상·제어)을 각각 같은 번호의 Windows 포트로 전달한다. 앱에는 `http://127.0.0.1:8180/`을 입력한다. 이 모드에서 두 리스너는 Windows 루프백을 사용하며, 호스트 승인이 끝나야 미디어 포트가 열린다.

USB의 HTTP 주소만으로는 상대를 확인할 수 없어 앱의 클립보드 브리지와 마우스 포인터 캡처를 사용할 수 없다. 이 기능이 필요하면 신뢰하는 HTTPS 호스트를 사용한다. 직접 연결은 호스트와 웹 뷰어를 함께 업데이트해야 한다.

### Windows 시작

프로젝트 루트의 PowerShell에서 실행한다. 빌드된 호스트와 웹 앱을 사용하며, 첫 실행에 영상 엔진을 사용자별 캐시에 설치한다.

```powershell
.\infrastructure\start.ps1
```

1. 같은 PC의 브라우저에서 http://127.0.0.1:8180 을 연다.
2. 호스트 콘솔의 `PAIR` 뒤에 표시된 코드를 브라우저에 입력하고 **연결 요청**을 누른다. 초대는 2분 동안 유효하고 한 번만 쓸 수 있다.
3. 브라우저와 콘솔의 요청 ID를 대조한 뒤 호스트 콘솔에 `allow 요청ID`를 입력한다. 거절은 `deny 요청ID`다. 45초가 지나면 요청이 만료된다.
4. 원격 영상 위를 클릭하면 키보드 포커스가 이동한다. 클릭·드래그·휠·키보드를 사용할 수 있다. **전체 화면** 버튼은 전체 화면을 전환한다.
5. **연결 종료** 또는 콘솔의 `stop`으로 세션을 끝낸다. 다음 접속은 콘솔에서 `pair`로 새 코드를 발급한다. `quit`은 호스트를 종료한다.

`-Fps 30 -Mbps 8`처럼 시작 옵션을 바꿀 수 있다. 허용 범위는 1–120 FPS, 1–500 Mbps다. 기본은 60 FPS, 12 Mbps다. **연결 환경설정 → 화질 및 프레임 설정**에서 문서 작업·빠른 조작·데이터 절약을 선택하거나 각 값을 직접 바꿀 수 있다.

연결 중에는 화면 오른쪽의 **세션 설정**을 연다. **조작**에서 터치·키보드·게임패드를, **디스플레이**에서 모니터와 영상 품질을, **호스트**에서 클립보드·프라이버시·전원을 관리한다. **연결 품질**은 실제 수신 FPS·비트레이트, 직접 또는 중계 경로, 왕복 시간, 최근 손실률과 버퍼 대기를 보여 준다. 왕복 시간은 네트워크 측정값이며 화면 표시까지 걸리는 시간은 별도로 측정해야 한다.

## LAN의 다른 기기에서 연결

호스트 LAN 주소에 바인딩하려면 **클라이언트가 이미 신뢰하고 접속 이름과 일치하는 TLS 인증서**와 개인 키(PEM)가 필요하다. 아래 주소와 경로는 사용자 환경에 맞춰 바꾼다.

```powershell
.\infrastructure\start.ps1 -Listen '192.168.1.20:8180' -Certificate 'C:\certs\desktop-chain.pem' -PrivateKey 'C:\certs\desktop-key.pem'
```

같은 LAN의 클라이언트에서 인증서에 해당하는 이름으로 `https://desktop.example:8180`에 접속한다. IP로 접속한다면 인증서의 SAN에 해당 IP가 있어야 한다. 네트워크에서 시그널링 TCP 포트와 호스트·클라이언트 간 ICE UDP 트래픽을 허용해야 한다. 라우터 포트 포워딩, 방화벽 예외 추가, 루트 인증서 설치는 실행 스크립트에 포함하지 않았다. 이 버전은 host 후보로 직접 연결하며 TURN 중계나 인터넷용 사용자 계정은 후속 단계다.

## 새 Windows 11 PC에서 빌드

- 개발 도구는 CMake 3.21 이상, Visual Studio 2022 C++ 데스크톱 워크로드 및 Windows SDK, Go 1.25 이상, Node.js 22.12 이상이 필요하다. 이 PC에서는 CMake 4.1.2, Zig 0.13.0의 Clang, Go 1.27.4, Node.js 24.22.1로 빌드했다.
- 인터랙티브 Windows 세션과 NVIDIA GPU 및 호환 드라이버가 필요하다. 호스트는 `gfxcapture`의 `dup_frames`와 `h264_nvenc`를 지원하는 FFmpeg 빌드를 내려받고 체크섬을 확인한다. 같은 기능을 지원하는 FFmpeg는 `DESK_FFMPEG`로 지정할 수 있다.
- Go와 웹 의존성은 `server/go.mod`, `go.sum`, `clients/web/package-lock.json`에 고정했다. 웹 정적 파일은 호스트가 직접 제공한다.

프로젝트 루트에서 실행한다. 다음은 MSVC용 구성이다.

```powershell
cmake -S . -B build/native -G "Visual Studio 17 2022" -A x64 -DDESKLINK_TEST_TARGET=ON
cmake --build build/native --config Release
Copy-Item build/native/Release/desk-input.exe,build/native/Release/desk-capture.exe,build/native/Release/input-target.exe build
.\infrastructure\build-dashboard.ps1
Push-Location server
go build -o ../build/desklink.exe .
go build -ldflags "-H=windowsgui" -o ../DesklinkHost.exe .
go test ./...
go vet ./...
Pop-Location
Push-Location clients/web
npm ci
npm run build
Pop-Location
.\infrastructure\start.ps1
```

이 PC에서 검증한 CMake 대체 구성은 다음과 같다. Ninja가 PATH에 있어야 한다. 이후 Go 및 웹 빌드는 위와 같다.

```powershell
$d = "$env:LOCALAPPDATA\RemoteDeskTools"
$cm = "$d\cmake-py\cmake\data\bin\cmake.exe"
& $cm -S . -B build/cmake-zig -G Ninja "-DCMAKE_CXX_COMPILER=$d\package\zig.exe;c++" "-DCMAKE_CXX_FLAGS=-target x86_64-windows-gnu" -DCMAKE_BUILD_TYPE=Release -DDESKLINK_TEST_TARGET=ON
& $cm --build build/cmake-zig
Copy-Item build/cmake-zig/desk-input.exe,build/cmake-zig/input-target.exe build -Force
# 이 PC의 Go 실행 파일
& "$d\go\bin\go.exe" version
```

## 실제 화면을 이용한 검증

아래 테스트는 임시 로컬 호스트와 브라우저, 입력을 받을 작은 Windows 창을 실행한다. 테스트 중에는 마우스·키보드 조작을 잠시 멈춘다. 코드는 테스트 프로세스의 메모리 안에서만 사용한다. 화면 녹화 파일은 생성하지 않는다.

시험 창은 **시험 종료**, 제목 표시줄의 **×**, **Esc**, **Alt+F4**로 닫을 수 있다. 조작하지 않아도 시작한 지 3분이 지나면 시험 창 프로세스가 종료된다. 실제 사용자 세션을 종료하려면 제어 메뉴의 **연결 종료**를 사용한다.

```powershell
node tests/browser.mjs
# 테스트 호스트의 인코더만 중단하여 자동 복구까지 확인
$env:DESK_RECOVERY = '1'
node tests/browser.mjs
Remove-Item Env:DESK_RECOVERY
```

`DESK_BROWSER`에 Chrome 또는 Edge 실행 파일 경로를 지정할 수 있다. `DESK_VIDEO_ONLY=1`은 OS 입력 테스트를 건너뛰고 영상과 연결 종료 버튼을 검사한다. 실제 입력 테스트는 자체 테스트 창이 대상 좌표를 점유하고 그 창의 색상 표식이 원격 영상에 나타난 뒤에만 클릭한다.

## 구현 경로와 범위

Windows 호스트는 AV1 연결에서 `desk-capture.exe`가 있으면 네이티브 캡처를 우선 사용한다. 시작 또는 실행 중 문제가 생기면 같은 품질 설정으로 FFmpeg 캡처를 사용한다. `-capture-backend auto`는 H.264에도 네이티브 경로를 사용하고, `-capture-backend ffmpeg`는 FFmpeg를 지정한다. 네이티브 경로는 Windows Graphics Capture에서 가장 최근 프레임을 가져와 D3D11에서 변환하고 NVENC로 인코딩한다. 브라우저가 키프레임을 요청하면 실행 중인 인코더에서 IDR을 생성한다. Go 호스트는 영상 프레임을 RTP 패킷으로 나누어 Pion WebRTC로 전송한다. 브라우저는 영상의 비율과 회전을 반영해 입력 좌표를 변환한다. Windows 호스트는 마우스·키보드에 SendInput, 직접 멀티터치에 InjectTouchInput, 오디오에 WASAPI 루프백을 사용한다. 세션이 끝나면 키, 버튼, 터치 접촉과 가상 게임패드를 해제한다.

연결 중 설정과 게임 입력은 [사용 안내](docs/google-connect.md), StarDesk 기능별 대응 범위는 [비교 기록](docs/installed-app-comparison.md)에 정리했다. 성능 수치와 재현 절차는 [터치 및 고속 영상 검증](benchmarks/touch-stream.md), 메시지 형식은 [공통 프로토콜](shared/protocol.md)을 참고한다.

통합에 참고한 공식 문서는 [FFmpeg ddagrab](https://ffmpeg.org/ffmpeg-filters.html#ddagrab), [Pion RTP 브리지 예제](https://github.com/pion/webrtc/tree/main/examples/rtp-to-webrtc), [Microsoft SendInput](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-sendinput)이다.

