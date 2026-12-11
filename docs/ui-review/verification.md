# Desklink UI 검증

## 변경 전후 화면

Chrome에서 프로덕션 번들을 열어 같은 테스트 데이터와 가로·세로 크기로 비교했다. 모든 API 응답은 로컬에서 대체했다. 활성 세션에는 두 Chromium 피어를 연결하고 합성 영상 640×360을 보냈다. Windows 호스트 관리 화면은 실제 웹 번들을 렌더링하고 `/manager` 응답을 로컬에서 제공했다.

| 화면 | 변경 전 | 변경 후 |
| --- | --- | --- |
| 로그인 | [전](before/01-web-sign-in.png) | [후](after/01-web-sign-in.png) |
| 기기 목록 | [전](before/02-web-dashboard.png) | [후](after/02-web-dashboard.png) |
| 모바일 기기 목록 | [전](before/03-mobile-browser-dashboard.png) | [후](after/03-mobile-browser-dashboard.png) |
| 웹 설정 | [전](before/04-web-settings.png) | [후](after/04-web-settings.png) |
| 기존 연결 충돌 | [전](before/05-web-session-conflict.png) | [후](after/05-web-session-conflict.png) |
| 원격 화면 | [전](before/06-web-active-viewer.png) | [후](after/06-web-active-viewer.png) |
| 세션 출력 | [전](before/07-web-session-settings.png) | [후](after/07-web-session-settings.png) |
| 세션 입력 | [전](before/08-web-session-input.png) | [후](after/08-web-session-input.png) |
| 세션 연결 | [전](before/09-web-session-network.png) | [후](after/09-web-session-network.png) |
| 가로형 모바일 세션 | [전](before/10-mobile-browser-session.png) | [후](after/10-mobile-browser-session.png) |
| Windows 호스트 홈 | [전](before/11-host-dashboard.png) | [후](after/11-host-dashboard.png) |
| Windows 호스트 설정 | [전](before/12-host-settings.png) | [후](after/12-host-settings.png) |
| Windows 호스트 진단 | [전](before/13-host-diagnostics.png) | [후](after/13-host-diagnostics.png) |
| Windows 호스트 정보 | [전](before/14-host-about.png) | [후](after/14-host-about.png) |
| 로컬 직접 연결 | [전](before/15-local-viewer.png) | [후](after/15-local-viewer.png) |

추가 화면은 [라이트 외관 설정](after/16-light-appearance.png), [등록 링크 없는 라이트 기기 목록](after/17-light-dashboard.png), [전송 품질](after/18-web-transmission.png)에서 확인할 수 있다.

Windows 전용 화면은 [활성 세션](after/19-host-active-session.png)과 [로컬 호스트 응답 오류](after/20-host-server-error.png)도 확인할 수 있다.

## 기능과 화면 크기

- 기기 선택에 따라 상세 정보와 연결 가능 여부가 바뀌고, 검색이 일치하는 행을 남긴다. 390×844에서도 선택 항목과 상세 정보가 함께 업데이트된다.
- 320×690, 360×780, 700×840, 740×360, 1024×768, 1440×960, 3440×1440에서 기기 목록의 가로 스크롤과 세션 패널 경계를 검사했다. 화면이 짧으면 본문을 스크롤하고 연결 종료 버튼은 패널 하단에 표시한다.
- 세션 출력·입력·연결 탭, 라이트·다크 테마, 키보드와 드래그 스위치, 세그먼트 드래그와 방향키, 품질 슬라이더, 세션 버튼 드래그와 위치 저장을 확인했다.
- 프레임 상한을 키보드로 120 FPS로 바꾸고 인코더 프리셋을 3으로 조정했을 때 WebRTC 데이터 채널의 수신 피어가 두 값을 각각 받았다.
- Windows WebView2 브리지 모의 환경에서 설정 화면 열기와 테마 전달을 확인했다. Android·iPad 앱 User-Agent를 적용한 Chrome 터치 모의 환경에서 합성 영상, 터치로 설정 열기, 가로 화면을 확인했다.
- 폴드 크기는 뷰포트로 모의했다. 실제 접힘 센서, 모바일 실기기, 배포 서버, 실제 원격 데스크톱 영상은 검사 범위 밖이다.

## 그래픽

- Chrome 기본 실행에서 NVIDIA GeForce RTX 4060의 ANGLE D3D11 렌더러와 WebGL2 렌즈를 확인했다.
- `--disable-webgl`에서 WebGL2 컨텍스트, 렌즈 캔버스, 렌즈 모듈 요청 없이 같은 조작을 통과했다.
- 로그인 장면과 기기 상세의 800×533 기기 WebP를 디코딩한 뒤 캡처했다. Windows 호스트의 최종 홈은 연결 상태, 등록 계정 및 설정을 표시한다.

## 번들

`clients/web`에서 `npm.cmd run build`가 TypeScript 검사와 Vite 프로덕션 번들을 완료했다. 파일 크기는 Vite 출력값이며 단위는 kB다.

최종 번들 `index-C5igJt0a.js`에서 로그인부터 합성 영상 수신까지의 경로, 세션 설정 조작, Windows 콘솔 기능을 다시 확인했다. Chrome의 하드웨어 WebGL2와 `--disable-webgl` 실행이 모두 통과했다. 재생 프레임 드롭을 모의한 검사에서는 첫 구간에 렌즈가 유지됐고 연속 두 구간이 지난 약 2.94초에 CSS 표시로 전환됐다. 전환 중 영상은 계속 수신됐다. [세션 UI 로그](../../build/ui-review-final-drop-01a2494c/session-ui.log), [대체 표시 로그](../../build/ui-review-final-drop-01a2494c/session-ui-fallback.log), [프레임 드롭 로그](../../build/ui-review-final-drop-01a2494c/injected-drop.log)

| 리소스 | 변경 전 | 변경 후 |
| --- | ---: | ---: |
| 엔트리 JS | 304.28 / gzip 96.13 | 308.60 / gzip 98.55 |
| CSS | 46.90 / gzip 10.61 | 38.74 / gzip 9.29 |
| WebGL 지연 로드 JS | — | 106.47 / gzip 40.23 |
| 기기 WebP | — | 58.98 |

## Windows 호스트 콘솔

최종 호스트 콘솔은 `/manager`를 가로채는 로컬 fixture에서 검증했다. 스위치를 드래그하면 서비스 중지 요청을 보내고 Space를 누르면 다시 시작 요청을 보낸다. 활성 세션 중에는 중지와 재시작 전에 각각 확인 대화상자가 나타난다. 취소 시 상태 변경 요청이 전송되지 않고 확인 시 전송됨을 관찰했다.

품질 설정은 드래그로 호스트 지정으로 전환한 뒤 키보드로 전송 상한을 바꿨다. 모의 서버가 받은 값을 보관했고 페이지 새로고침 뒤 화면에서 같은 값을 읽었다. 저장 실패를 주입하면 오류가 표시되고 이전 값이 유지됐으며, 동일 조작을 재시도하면 성공했다. 모의 503 동안 실행 스위치가 비활성화됐고 계정 상태와 클립보드 접근은 확인 중으로 표시됐다. 다시 확인하면 현재 상태가 복구됐다. 상태 응답을 1900ms로 지연시켜도 새로고침 후 현재 상태가 표시됐고, 폴링 상태 요청은 한 번에 하나만 실행됐다. 최종 프로덕션 JS·CSS에서 테스트 호스트명과 주소, 토큰, 로그 표본의 문자열이 발견되지 않았다.

연결 요청 거절과 승인, 연결 끊기가 모의 서버에 도달했고 화면 상태도 그에 맞게 바뀌었다. 홈, 설정, 정보에서 왼쪽 렌즈가 선택된 버튼의 높이와 위치에 맞고 하단 Windows 호스트 표시에 겹치지 않았다. [Windows 콘솔 스모크 로그](../../build/ui-review-final-drop-01a2494c/host-console.log)

## 성능

같은 Windows PC에서 새 Chrome 프로필로 각 번들을 번갈아 열었다. 로그인은 로컬 fixture가 응답하고, 연결 요청은 503, 429, 500, 408 응답 뒤 로컬 WebRTC 피어를 연결한다. 연결 수치는 이 고정 재시도 시나리오에서 비교한다. 첫 콘텐츠 페인트는 브라우저 Paint Timing, 최초 수신 비디오는 `videoWidth > 0`, 플로팅 버튼과 세션 패널은 각각 처음 표시된 시점을 사용했다.

| 지표 | 변경 전 중앙값 (범위) | 변경 후 중앙값 (범위) |
| --- | ---: | ---: |
| 첫 콘텐츠 페인트 | 616 ms (504–784) | 432 ms (380–608) |
| 진입 → 로그인 버튼 표시 | 370 ms (168–637) | 230 ms (148–355) |
| 기존 연결 종료 후 연결 클릭 → 최초 수신 비디오 | 4389 ms (4307–4434) | 4380 ms (4321–4437) |
| 최초 수신 비디오 → 플로팅 버튼 표시 | 12 ms (4–67) | 7 ms (4–10) |
| 플로팅 버튼 좌표 클릭 → 세션 탭 표시 | 115 ms (50–226) | 46 ms (30–109) |

각 표본은 5회다. 이 수치는 같은 PC의 브라우저 피어와 대체 시그널링에서 측정했다. 측정 번들은 `index-DciHhns2.js`다. [변경 전 원시 로그](../../build/ui-review-baseline-01a2494c/verified-perf.log), [변경 후 원시 로그](../../build/ui-review-verified-01a2494c/verified-perf.log)
