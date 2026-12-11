# Desklink Windows 관리 창 검증

2026-12-06에 [대시보드 빌드](../../infrastructure/build-dashboard.ps1)로 만든 기본 실행 경로의 `build/desktop/DesklinkDashboard.exe`와 Microsoft Edge WebView2 158.0.4370.61에서 Windows 호스트 화면을 확인했다. 최종 실행은 종료 코드 0으로 통과했다.

## 실행 범위

대시보드는 제품과 같은 JSON 표준 입력으로 실행했다. 계정 없이 별도 프로필과 임시 루프백 포트를 사용하고, 상태·품질·로그에는 로컬 테스트 응답을 제공했다. 운영 DesklinkHost와 실제 계정·자동 시작은 그대로 유지했다. 실제 호스트 실행은 같은 Windows 세션에서 이름이 고정된 뮤텍스를 사용하며, Go 관리 API의 상태 조회도 실제 로그온 작업을 조회한다.

최종 검증은 기본 WebView2 보안 설정을 사용한 Windows 실행기에서 통과했다. 앞선 제한 실행기의 GPU 하위 프로세스는 `0xC0000022`로 종료됐다. 원인을 좁히는 동안 환경 옵션을 바꾼 격리 실행과 Chrome 렌더링을 별도로 사용했다.

## 확인 결과

- 실제 Windows 150% 배율에서 초기 창 외곽 920×650을 논리 좌표로 측정했다. 외곽 440×420, 850×620, 1280×800 모두에서 다크·라이트 전환을 확인했다. DWM 제목 표시줄 모드도 다크 1과 라이트 0으로 바뀌었다.
- 실제 WebView2의 `window.chrome.webview` 연결을 확인했다. 표준 입력의 설정 명령으로 호스트 설정이 열렸으며 사이드바에서 호스트 홈·연결 계정·호스트 설정·진단 및 로그·정보로 이동했다. 품질 변경과 로그 읽기는 격리된 API까지 전달됐고 자바스크립트 오류는 없었다.
- 여섯 가지 크기·테마에서 WebGL2 컨텍스트, 사이드바 렌즈의 `data-glass-ready` 및 표시 캔버스를 확인했다. 각 창의 문서 너비는 WebView2 뷰포트를 넘지 않았다.
- 같은 웹 빌드의 Chrome 렌더링도 별도로 확인했다. Chrome 캡처에는 네이티브 제목 표시줄과 WebView2 메시지 연결이 포함되지 않는다.

## 캡처

| Windows 창 외곽 | WebView2 다크 | WebView2 라이트 |
| --- | --- | --- |
| 440×420 | [호스트 설정](windows/default/440x420-dark.png) | [호스트 설정](windows/default/440x420-light.png) |
| 850×620 | [호스트 설정](windows/default/850x620-dark.png) | [호스트 설정](windows/default/850x620-light.png) |
| 1280×800 | [호스트 설정](windows/default/1280x800-dark.png) | [호스트 설정](windows/default/1280x800-light.png) |

표의 캡처는 실제 Windows 창의 WebView2 본문이다. [440×420 다크 홈](windows/default/home-440x420-dark.png)과 [920×650 라이트 홈](windows/default/home-920x650-light.png)도 확인했다. [920×650 전체 창](windows/default/home-920x650-light-window.png)에는 네이티브 제목 표시줄까지 보인다. Win32 창 크기, DWM 모드와 WebGL 확인값은 [WebView2 결과](windows/default/webview2.json)에 기록했다. [별도 Chrome 확인](windows/chrome-preview.json)
