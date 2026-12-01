# Desklink 보안 점검

2026년 11월 29일 기준. 데스크톱과 모바일 클라이언트, Windows 호스트, 웹 패키지, MultiServer 인증·시그널링 경계, GitHub Actions를 점검했다.

| 범위 | 수정 및 검증 |
| --- | --- |
| Windows 호스트 | 클립보드와 호스트 설정 변경을 기본 차단하고 호스트의 개별 허용 설정을 적용했다. 취소된 제어 채널의 입력을 차단하고 세션 정리 후 새 세션을 받도록 변경했다. Go 테스트·vet·GUI/콘솔 빌드가 통과했다. |
| Windows 공급망 | 자동 설치 FFmpeg에 파일 크기와 SHA-256 고정을 추가했다. Gorilla WebSocket과 Go x/net을 업데이트했다. 로컬 `govulncheck`에서 호출 가능 취약점 0건, 사용하지 않는 경로를 포함한 모듈 단위 권고 12건을 확인했다. |
| 웹 | Vite를 업데이트했다. 웹 빌드와 클라우드 클라이언트 테스트가 통과했고, 웹 `npm audit`에서 등록된 취약점 0건을 확인했다. |
| Android | 메인 프레임 탐색과 네이티브 브리지에 정확한 TLS 출처와 경로 제한을 적용했다. APK를 에뮬레이터에 설치해 앱 시작을 확인했다. 전체 에뮬레이터 UI 자동화와 실제 외부 로그인은 미검증이다. |
| iPadOS | 시스템 인증 세션의 콜백 출처와 state를 검증하고 PKCE를 사용한다. 네이티브 토큰은 잠금 해제된 현재 기기에서만 읽을 수 있는 Keychain에 저장한다. 직접 연결은 신뢰되는 TLS 호스트만 사용한다. |
| MultiServer | 기존 세션을 회전하고 계정별 세션·코드·기기 수를 제한했다. 시그널링 본문과 ICE 후보를 검증하고, 기기 등록은 계정별 트랜잭션으로 처리하며, 구형 Word 뷰어에는 프레임 삽입 차단을 추가했다. 인증 테스트 23건과 격리 PostgreSQL 통합 테스트 79건, Caddy 설정 검증을 통과했다. |
| 배포 | Actions 의존성은 커밋 SHA로 고정했다. 일반 CI와 서명 작업의 권한 및 입력을 분리했다. 웹과 Windows 호스트 CI가 CycloneDX SBOM 및 점검 결과를 생성하도록 구성했다. |

[Gorilla WebSocket 권고](https://pkg.go.dev/vuln/GO-2026-6278) · [Go x/net 권고](https://pkg.go.dev/vuln/GO-2026-5942) · [GitHub 보안 점검 실행](https://github.com/junhy1203/Desklink/actions/workflows/security.yml)

## 서버 변경 적용 범위

[MultiServer 패치](../infrastructure/desklink-companion-ipados-security.patch)는 Desklink R1 호환 런타임 파일 여섯 개의 변경분이다. R1 릴리스 소스를 재현한 로컬 복사본에 패치를 적용하고 파일 내용을 대조했다. 운영 릴리스 `0.1.5-desklink-ios-followup-20261129-r2`에는 Word 로그인 브리지와 OAuth 런타임의 iOS 앱 복귀 변경이 적용됐다. 공개 경로에서 인증 요청 전달을 검증했으며 실제 Apple 기기에서 Google 계정 로그인 완료는 확인이 필요하다. 나머지 패치 파일은 이 릴리스 범위에서 제외됐다.

## 남은 항목

- MultiServer 운영 의존성 감사에서 중간 6건, 낮음 1건이 남았다. 공용 의존성 변경이 필요한 업데이트는 별도로 검증해야 한다.
- Windows 실행 파일의 Authenticode 서명과 Android 배포용 서명 키 전환이 남아 있다. 기존 Android 설치본과의 서명 호환성을 확인해야 한다.
- iPad 서명, 실제 기기 설치, Google 로그인, 클라우드와 LAN 원격 제어, 영상 품질 및 입력 지연 실측이 남아 있다.
- iPad 자동 서명은 보호된 `main` 이력에서만 실행한다. 서명 환경에는 Apple 자격 증명과 아티팩트 수신자의 공개 인증서가 필요하다. 공개 저장소의 산출물에는 암호화된 IPA만 포함된다.
- 기존 클라이언트와 호환되도록 유지한 로컬 페어링 만료 계약은 서버와 발급 인터페이스 모두에서 재검증이 필요하다.
