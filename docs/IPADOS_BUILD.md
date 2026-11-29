# iPadOS 빌드

앱은 SwiftUI로 화면을 표시하고 WebRTC 네이티브 라이브러리로 H.264 영상을 수신한다. 최소 지원 버전은 iPadOS 17이다. 배포에 사용하는 Xcode 26.6과 macOS 26은 GitHub 워크플로에 지정되어 있다.

Mac에서 저장소 루트로 이동한 뒤 아래 명령을 실행한다.

```bash
bash clients/ipad/build.sh simulator
xcrun swift test --package-path clients/ipad --scratch-path build/ipad/policy
```

시뮬레이터 앱은 `build/ipad/derived/Build/Products/Debug-iphonesimulator/Desklink.app`에 생성된다. [iPadOS CI](https://github.com/junhy1203/Desklink/actions/workflows/ipados-ci.yml)는 빌드, 로그인 정책 XCTest, iPad 시뮬레이터 설치 및 홈 화면 실행을 점검한다. 실행 로그와 라이트·다크 화면은 각 실행의 비공개 `desklink-ipad-simulator` 아티팩트에 보관된다.

Xcode 프로젝트는 WebRTC 158.0.0의 Git 커밋 `3b7fca3bf68209386d7c9818235bd178281f90af`를 사용한다. 해당 패키지가 검증하는 WebRTC 바이너리 SHA-256은 `dd26ba28fb9c8dbc82f4be3085e8d112a4e2a4e654e1786a9977a748c24c4912`다. [WebRTC 패키지 매니페스트](https://github.com/stasel/WebRTC/blob/158.0.0/Package.swift)

클라우드 Google 로그인에는 별도 MultiServer 프로젝트의 iPad 인증 콜백이 필요하다. 준비된 [서버 변경 패치](../infrastructure/desklink-companion-ipados-security.patch)와 [적용 범위](SECURITY.md)를 확인한다.
