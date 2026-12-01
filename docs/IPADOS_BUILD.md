# iPadOS 빌드

앱은 WKWebView에서 배포된 Desklink 웹 클라이언트를 열고 WebKit WebRTC로 H.264 영상을 재생한다. Google 로그인은 시스템 인증 창을 이용한다. 최소 지원 버전은 iPadOS 17이다. 빌드 환경은 GitHub 워크플로에 지정되어 있다.

Mac에서 저장소 루트로 이동한 뒤 아래 명령을 실행한다.

```bash
bash clients/ipad/build.sh simulator
xcrun swift test --package-path clients/ipad --scratch-path build/ipad/policy
```

시뮬레이터 앱은 `build/ipad/derived/Build/Products/Debug-iphonesimulator/Desklink.app`에 생성된다. [iPadOS CI](https://github.com/junhy1203/Desklink/actions/workflows/ipados-ci.yml)는 앱 빌드와 로그인 정책, 시뮬레이터 기기에서 공유 웹 플레이어가 테스트 H.264 프레임의 실제 색을 표시하는지 확인한다. 연결 로그와 스크린샷은 `desklink-ipad-simulator` 아티팩트에 보관된다.

클라우드 Google 로그인에는 별도 MultiServer 프로젝트의 iPad 인증 콜백이 필요하다. 준비된 [서버 변경 패치](../infrastructure/desklink-companion-ipados-security.patch)와 [적용 범위](SECURITY.md)를 확인한다.
