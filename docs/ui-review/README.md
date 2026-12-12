# Desklink 인터페이스

기기 탐색기, 설정, Windows 호스트 관리 창, 세션 제어판을 새로 구성했다. 웹 뷰어의 React 진입점에서 기존 대시보드·콘솔·세션 스타일시트 열 개를 제외했다. 호스트 연결, 영상 표시, 포인터 입력은 기존 세션 구현을 사용한다.

## 전후 화면

[Windows 실제 실행 화면과 조작 검증](windows.md)에서 제목 표시줄을 포함한 기본 창과 테마·창 크기별 캡처를 볼 수 있다.

동일한 로컬 테스트 계정과 모의 호스트를 사용한 실제 브라우저 렌더다. 원격 화면에는 로컬 WebRTC 피어가 보내는 테스트 영상이 표시된다. 기기 선택 화면의 모니터 일러스트는 제품 자산이다.

| 화면 | 개편 전 | 새 UI |
| --- | --- | --- |
| 로그인 | [기존](before/01-web-sign-in.png) | [새 로그인](after/01-web-sign-in.png) |
| 기기 탐색 | [기존](before/02-web-dashboard.png) | [새 기기 탐색기](after/02-web-dashboard.png) |
| 모바일 | [기존](before/03-mobile-browser-dashboard.png) | [모바일 기기 탐색기](after/03-mobile-browser-dashboard.png) |
| 설정 | [기존](before/04-web-settings.png) | [영상 설정](after/04-web-settings.png) |
| 연결 충돌 | [기존](before/05-web-session-conflict.png) | [세션 선택](after/05-web-session-conflict.png) |
| 접속 중 | [기존](before/06-web-active-viewer.png) | [원격 화면](after/06-web-active-viewer.png) |
| 세션 제어판 | [기존](before/07-web-session-settings.png) | [출력](after/07-web-session-settings.png) · [입력](after/08-web-session-input.png) · [연결](after/09-web-session-network.png) |
| 모바일 가로 | [기존](before/10-mobile-browser-session.png) | [새 제어판](after/10-mobile-browser-session.png) |
| Windows 관리 콘텐츠 | [기존](before/11-host-dashboard.png) | [홈](after/11-host-dashboard.png) · [설정](after/12-host-settings.png) · [진단](after/13-host-diagnostics.png) · [정보](after/14-host-about.png) |
| 직접 연결 | [기존](before/15-local-viewer.png) | [새 초대 화면](after/15-local-viewer.png) |

## 화면 구성

- 기기 탐색기는 이름·운영체제 검색, 선택, 연결 순서로 작동한다. 온라인 기기를 먼저 정렬한다. 선택한 기기의 연결 가능 여부와 업데이트 요구 사항은 상세 영역에 표시한다. 등록 해제는 기기의 더보기 메뉴에 있다.
- 웹 접속기는 데스크톱의 상단 탐색과 좁은 화면의 하단 탐색을 사용한다. 설정 분류를 선택하면 해당 설정만 표시한다.
- Windows 호스트는 왼쪽에 홈·계정·정보 아이콘을 세로로 배치한다. 클릭, 세로 드래그, 방향키로 이동한다. 홈에서 실행 상태와 계정·세션을 확인하고 화면 테마를 바꾼다. 계정에서 접속 승인과 권한을 관리하고, 정보에 버전·업데이트·진단·로그를 모은다.
- 등록 계정의 주 제어 세션에서 ‘PC 설정 변경 허용’ 권한이 있으면 연결 → 호스트 설정에서 자동 실행, Windows 전원 설정 열기, 앱 테마와 중계를 제어한다. 공유·보기 전용 세션에는 변경 기능을 제공하지 않는다. 출력 → 전송 품질에서 정한 FPS와 비트레이트에 PC별 추가 상한을 적용하지 않는다. 중계를 꺼도 기존 중계 경로는 세션 종료까지 유지한다.
- 세션에서는 가장자리로 옮길 수 있는 버튼 하나를 표시한다. 제어판은 이 버튼에서 펼쳐지고 닫을 때도 같은 위치로 돌아간다. 열린 제어판은 화면의 안전 영역 위쪽에서 4px 여백을 두며, 본문은 스크롤바 없이 휠과 터치로 스크롤할 수 있다. 출력·입력·연결은 Liquid Glass 탭 순서에 따라 좌우로 전환된다. 모니터는 이름과 선택 체크를 담은 16:9 카드로 한 줄에 세 개씩 표시한다. 호스트 종료와 다시 시작은 모든 탭에서 연결 종료와 닫기 위에 표시된다. 상세 연결 진단에서 화면 표시를 켜면 왼쪽 위에 지연·손실률·프레임을 계속 볼 수 있다.
- 등록 다이얼로그는 HTML dialog의 기본 포커스 처리와 Escape를 사용한다. 계정별 바로 연결, 원격 요청 승인, 공유 세션, 권한 제한, 보안 화면 대기와 같은 결정은 실제 앱 상태에 연결한다.

## 로컬 미리보기

`clients/web`에서 `npm run preview:session`을 실행한 뒤 [로컬 세션 테스트](http://127.0.0.1:4175/session-preview)를 연다. **테스트 연결**을 누르면 모의 영상이 재생되고, 화면 가장자리의 버튼으로 실제 뷰어에 쓰이는 제어판을 열 수 있다. FPS와 비트레이트는 출력 탭에 늘 표시되며, 고급 영상 설정은 필요할 때 펼칠 수 있다.

## 공통 컴포넌트와 소재

| 구성 | 사용 원칙 |
| --- | --- |
| AppBar, SettingsBook | 현재 위치를 표시한다. 설정 항목이 있는 분류만 등록한다. |
| SlidingToggle | 명시적 ON/OFF 값, 실제 권한과 비활성 상태를 전달한다. 드래그 중 포인터를 캡처하고 손을 떼면 값을 확정한다. |
| ScrubField | 드래그 중에는 숫자의 각 자릿수를 굴려 표시하고 끝에서 저장한다. 방향키로도 조절할 수 있다. 비트레이트와 재생 지연 상한은 10단위, 프레임 상한·확대 배율·터치 감도는 5단위로 조절한다. P1–P3는 단계 이름을 읽는 스냅 슬라이더다. |
| GlassSlideToConfirm | 호스트 종료 또는 다시 시작을 누르면 제어판 헤더에서 확인한다. 슬라이더를 끝까지 밀고 손을 놓으면 흰 막대가 3.5초 동안 줄어든다. 대기가 끝나면 요청을 전송하고 기존 헤더로 돌아간다. 오른쪽 위 X로 대기를 취소할 수 있다. |
| Segments | 서로 배타적인 소수 옵션에는 radio 그룹과 하나의 이동 인디케이터를 사용한다. 터치·마우스 드래그, 클릭, 방향키를 지원한다. |
| DockDetails, DockSection | 빈번하지 않은 도구는 요약값과 함께 접는다. 오류와 필수 승인 알림은 해당 작업의 상태로 표시한다. |
| Lens | 공식 OneMoreThink GlassLayer를 지연 로드한다. 기능적인 버튼, 현재 탐색 위치, 조절 손잡이, 제어판 제목에 사용한다. |

수신 비디오와 같은 스테이지 안에서 렌즈 영역을 샘플링한다. 재생 감시에 사용하는 단일 영상 프레임 콜백이 표시 중인 렌즈의 측정 이벤트를 함께 깨우며 React 상태를 프레임마다 갱신하지 않는다. 샘플링 상한은 초당 8회다. 회전, 고대비, 투명도 감소, WebGL2 사용 불가 시 CSS 표면을 사용한다. 설정 컨트롤은 기존 브라우저 입력 시맨틱과 호스트 권한을 유지하기 위해 공개 GlassLayer를 조합한다. 공식 소스는 registry 버전을 그대로 보관한다. [렌더링·라이선스 근거](material.md)

## 디자인 토큰과 HIG

Desklink 화면은 Pretendard Variable 1.3.9를 사용한다. 가변 WOFF2와 SIL Open Font License 1.1 원문은 웹 번들에 포함한다. 본문은 16px, 조작 라벨은 주로 14px, 보조 정보는 12–13px다. 일반 컨트롤 반경은 9–10px다. 저감 모션 설정에서는 이동 애니메이션을 줄인다. 고대비 모드에서도 손잡이와 선택 표시의 테두리를 유지한다. [Pretendard 라이선스](../../clients/web/src/fonts/Pretendard-OFL.txt)

| 색상 역할 | 다크 | 라이트 |
| --- | --- | --- |
| 바탕 / 본문 | #13191C / #F4F7F7 | #F9FAF8 / #162722 |
| 보조 본문 | #A6B5B9 | #53655F |
| 주요 조작 바탕 / 글자 | #95E9CF / #102C25 | #065D47 / #FFFFFF |

정적 토큰의 계산 대비는 다크·라이트 순으로 본문 16.47:1·14.89:1, 보조 본문 8.39:1·5.91:1, 주요 조작 10.53:1·7.88:1이다. 광학 효과가 적용된 영상 위의 순간 대비는 배경에 따라 달라진다.

기기 선택의 정보 계층에는 HIG 목록·레이아웃 원칙을, 설정에는 의미별 그룹화와 보조 항목의 단계적 공개를 적용했다. 세션 화면은 콘텐츠를 우선하고 소재를 조작부에 집중한다. Desklink의 자체 로고와 아이콘을 사용한다. [Apple HIG Layout](https://developer.apple.com/design/human-interface-guidelines/layout) · [Settings](https://developer.apple.com/design/human-interface-guidelines/settings) · [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility) · [Materials](https://developer.apple.com/design/human-interface-guidelines/materials)

Windows에서 시스템 설정처럼 같은 위치에서 분류를 오갈 수 있도록 사이드바를 고정했다. OneMoreThink 탭 데모의 이동 렌즈를 세로 탐색에 적용하고, 움직이는 동안 글자가 겹쳐 보인 첫 캡처를 검토한 뒤 광학 샘플에서 버튼 글자를 제외했다. 본문 바탕과 일반·보조 글자의 계산 대비는 라이트 13.81:1·6.55:1, 다크 13.28:1·8.91:1이다. [Apple HIG Sidebars](https://developer.apple.com/design/human-interface-guidelines/sidebars) · [OneMoreThink Tabs](https://liquidglass.onemorethink.dev/docs/tabs) · [Switch](https://liquidglass.onemorethink.dev/docs/switch)

## 변경 범위

- 새 웹 파일은 `workbench.tsx`, `studio.css`, `session-studio.css`, `host-console.css`, `controls.css`, `glass.tsx`, `material.css`, `devices.webp`, 공식 `components/liquid-glass/`다. `host/dashboard/DesklinkDashboard.cs`에서 Windows 창의 기본 크기와 시스템 테마를 적용한다.
- 변경한 UI 파일은 `main.tsx`, `dashboard.tsx`, `host-dashboard.tsx`, `design.tsx`, `floating-control.tsx`, `dock-ui.tsx`, `input-settings.tsx`, `panels.tsx`다. 기존 작업 트리에 있던 파일은 기존 변경을 보존했다.
- 빌드·설치 파일은 `clients/web/components.json`, `vite.config.ts`, `tsconfig.json`, `package.json`, `package-lock.json`이다. Android WebView의 `ViewerActivity.java`는 번들 WebP를 올바른 MIME으로 제공한다.
- `tests/desk-web.mjs`, `AGENTS.md`, 이 폴더의 문서·캡처가 검증 및 유지보수 범위다. 원본 기능 계약은 [기능 조사](features.md), 플랫폼별 산출물은 [플랫폼 검증](platforms.md), 측정 수치는 [UI 검증](verification.md), 세션 검사는 [회귀 결과](regression.md)에 있다.
- React와 React DOM은 19.2.0을 유지한다. 공식 registry가 요구한 UI SDK core/react 0.1.0-beta.13은 Apache-2.0, Liquid Glass는 MIT다. 빌드에는 Tailwind CSS 및 Vite 플러그인 4.1.18(MIT), React 타입 19.2.10(MIT)을 사용한다. 광학 라이선스는 빌드의 assets 디렉터리에도 포함한다.
