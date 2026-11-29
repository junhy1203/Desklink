# 설치된 원격 앱과 Desklink

2026-11-25에 Windows 설치 정보와 로컬 프로그램 리소스를 확인했다. 실제 계정을 열거나 원격 세션을 조작하지 않았다. 아래 문구는 설치 버전에 포함된 기능의 근거이며 모든 환경에서 보이는 메뉴를 뜻하지 않는다.

| 앱 | 로컬 근거 | Desklink에 적용할 점 |
|---|---|---|
| StarDesk 1.4.2.9048 | Terra가 실행 파일에서 Image Quality, Follow Host Resolution, Keep Client Resolution, Auto-Switch Mouse Mode, Keyboard Layout, Configure keyboard shortcuts를 확인했다. General과 Security가 나뉘며 프록시, Privacy Overlay, 호스트 음소거 문구도 있다. | 호스트 원본 유지와 수신 크기 맞춤을 구체적인 선택지로 표시한다. 포인터 모드와 키보드 동작은 화질과 별도로 배치한다. |
| Jump Desktop 10.15.8.0 | Sol이 Windows 클라이언트에서 Connect, Disconnect, AddNewComputerDialog, Ask to Share Screen, 일시적인 네트워크 오류 및 절전 복귀에 대한 재연결 상태 문구를 확인했다. | 기기 목록에서 연결을 시작하고 세션이 멈추면 재연결 상태와 취소 동작을 보여 준다. |
| Jump Desktop Connect 10.15.53.0 | Sol이 자동 시작된 Connect 서비스와 Ready for remote access, Fluid Remote Desktop, Advanced, Diagnostics 리소스를 확인했다. | 호스트 첫 화면에서 접속 가능 여부를 보여 주고 진단은 보조 화면에 둔다. |

재연결 횟수·간격, 실제 렌더링 성능, 현재 화면상의 레이아웃과 색상은 이 조사에서 검증하지 않았다.

## 연결 중 메뉴 추가 조사

모바일 공식 화면과 로컬 설치 정보를 각각 조사했다. 설치 레지스트리 표기는 1.4.2.9048, 현재 실행 파일 버전은 1.6.1.241이다. 모바일 화면과 Windows 설치 버전은 메뉴 구성이 다를 수 있다.

| 공식 모바일 메뉴 | Desklink에서의 동작 |
|---|---|
| [플로팅 버튼과 빠른 조작](https://www.stardesk.net/help/black-borders-fix.html) | 오른쪽 버튼 하나에서 종료, 회전, 소리, 전체 화면, 키보드와 바탕 화면을 연다. |
| [터치·커서·가상 마우스](https://www.stardesk.net/blog/stardesk-touch-cursor-mode.html) | Windows 멀티터치, 상대 커서, 가상 마우스 버튼과 휠을 제공한다. |
| [게임 키 매핑](https://www.stardesk.net/blog/stardesk-key-mapping.html) | 사용자 프로필, 키·마우스·컨트롤러 버튼 매핑, 위치, 크기, 불투명도, 진동을 지원한다. 게임별 제조사 프리셋은 미포함이다. |
| [디스플레이](https://www.stardesk.net/blog/counter-strike2-mobile-stardesk.html) | 원본·수신 화면 맞춤·고정 해상도, FPS, 비트레이트, 화질 및 저지연 설정이 있다. |
| [외부 장치와 단축키](https://www.stardesk.net/blog/use-sql-server-management-studio-on-mobile.html) | 표준 Xbox 입력, 상대 마우스 고정, 키보드 레이아웃, 사용자 단축키, 작업 관리자, 잠금, 다시 시작, 종료를 지원한다. |
| [보안](https://www.stardesk.net/blog/stardesk-privacy-mode-guide.html) | 종료 시 잠금, 호스트 음소거, 캡처 제외 오버레이, 텍스트 클립보드 동기화를 제공한다. Windows 로그인 자동 해제와 전용 가상 디스플레이를 통한 물리 모니터 전원 차단은 미구현이다. |

## StarDesk 2.0 전송·제어 분석

2026-11-29에 Windows 백업의 `2.0.0.268` 폴더와 Android 패키지 `com.stardesk` 2.0.0(버전 코드 200000)을 정적으로 대조했다. 아래 Windows 파일명은 버전 폴더 기준이며, `config/`와 `log/`는 백업 루트 기준이다. Android 경로는 APK 내부 경로다.

| 영역 | 자료에서 확인한 내용 | Desklink에서 배울 점 |
|---|---|---|
| 연결과 품질 진단 | Windows `streamer.dll`에 ICE 후보, STUN/TURN 서버, P2P 연결 관련 문자열이 있다. Android에 네트워크 상태 화면과 패킷 손실률·프레임 네트워크 지연·대역폭·인코더/디코더 표시 항목이 있다. | 이미 수집하는 왕복 시간, 손실률, 버퍼 대기, 디코딩 시간을 활용한다. 끊김이 발생하면 네트워크 손실과 수신기 디코딩 지연을 구별해 보여 줄 수 있다. |
| 화면·코덱·소리 | Windows에는 인코더 능력 캐시 33개 항목과 디코더 캐시 66개 항목이 있다. 두 번째 화면 설정에는 60fps가 저장돼 있다. Android 기능 맵에는 90/144fps, HDR, 크로마, 사용자 비트레이트, 다중 화면, 로컬·원격 해상도 따르기가 있고, 스트리머 설정에는 H.265 제한과 소프트웨어 디코더 강제 목록이 있다. 음성 설정, 원격 음소거, 오디오 캡처 허용 항목도 구별된다. | 높게 설정한 FPS가 실제 수신 FPS로 오해되지 않게 한다. 호스트 인코더와 수신기 디코더가 함께 지원하는 옵션을 제시하고, 화면 선택·오디오 수신·호스트 음소거는 독립적으로 다룬다. |
| 터치·포인터·키보드 | Android 기능 맵은 터치, 가상·외장 마우스, 외장 키보드를 구분한다. 제스처 자료에는 드래그·확대·휠이 있고 전체 키보드에는 Home·End·PgUp·PgDn이 있다. Windows에는 가상 입력 및 마우스 필터 드라이버가 들어 있다. | 모니터 전환 후 손가락으로 누른 위치와 클릭 위치가 일치하는지, 드래그나 키 조합 중 모드를 바꾸거나 연결을 끊었을 때 눌림이 해제되는지를 별도로 검증한다. |
| 게임패드·주변기기 | Android 가상 키 배치는 WASD와 마우스 좌우 버튼을 위치·가시성·잠금 속성과 함께 표현한다. Windows에는 ViGEmBus와 USB/IP 클라이언트·서버 구성요소가 있다. | 화면 위 키 매핑, 가상 Xbox 패드, USB 장치 전달은 서로 다른 기능이다. 각각 지원 장치, 활성 상태와 연결 해제 동작을 판정해야 한다. |
| 파일·클립보드 | Android 기능 맵에서 파일 전송과 클립보드는 각각 여러 버전으로 선언된다. DEX에 파일 작업의 일시정지·계속·실패·성공·연결 끊김 상태명이 있다. Windows 클라이언트에는 원격 지원 모드 설정 때문에 파일 전송이 차단됐다는 진단 문구가 있다. | 현재 Desklink에서 확인한 공유 기능은 유니코드 텍스트 복사·붙여넣기다. 파일 전송을 설계할 때는 별도 권한과 파일별 진행 상태를 두고, 대용량 전송 중에도 입력과 영상이 지연되지 않는지 확인한다. |
| 세션 권한·종료 | Android에는 원격 지원 요청·인증 코드·세션 종료 관련 이름이 있고, 기능 맵에는 유휴 시간 제한, 종료 시 잠금, 프라이버시 화면, 장치 잠금·재시작·종료가 있다. Windows에는 원격 터미널 문구 및 PTY 구성요소가 있다. | Desklink의 일회용 초대와 호스트 승인을 기준으로 화면 보기, 입력, 데이터 공유 각각에 허용된 범위를 표시한다. 연결 종료 시 입력 해제와 호스트 잠금은 개별 결과로 확인한다. |

**우선 적용할 설계 원칙**은 양 끝의 지원 기능과 현재 세션 권한을 구분하는 것이다. Android의 `assets/device/default_controlled_ability_map.json`은 플랫폼과 시작 버전별로 기능을 나열한다. 예를 들어 `platform=1`에는 파일 전송 항목이 있고 `platform=4` 목록에는 클립보드만 있고 파일 전송 항목은 없다. Windows에는 기능이 있어도 지원 모드에서 사용을 제한하는 흔적이 있다. Desklink도 상대가 지원하고 호스트가 허용한 기능만 조작할 수 있게 하면, 파일 전송이 막혔을 때 버전 문제인지 권한 문제인지 설명할 수 있다.

주요 대조 지점은 Android의 `assets/streamer/streamer-config.json`, `assets/vkplan/default_vk_plan.json`, `res/layout/fragment_network_status.xml`, Windows의 `config/streamer/`, `config/server/second_screen.ini`, `drivers/`다. Desklink의 실제 채널과 승인은 [프로토콜](../shared/protocol.md), 수신 지표와 적응형 비트레이트는 [웹 세션 구현](../clients/web/src/session.ts), 파일 공유와 구별되는 클립보드 처리는 [세션 도구](../server/session_tools.go)에서 확인할 수 있다.

**검증 범위.** APK 매니페스트는 ABI·화면 밀도 분할 패키지를 요구하며 첨부 APK에는 네이티브 `.so` 파일이 없다. Windows의 바이너리 세션 로그에서 통화별 지표를 추출하지 않았다. 기능 맵과 구성요소만으로 플랫폼 숫자의 OS 대응, 실제 선택된 경로·코덱, 파일 이어받기의 바이트 단위 동작, 실측 지연·화질은 확정할 수 없다.
