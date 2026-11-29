# iPadOS 코드 서명

GitHub의 `iPadOS signed release` 워크플로는 `ipados-signing` 환경에서 수동 실행한다. 환경에는 `main`과 `v*` 태그 규칙이 있다. 태그는 `main`의 이력에 있는 커밋을 가리켜야 한다. 같은 커밋에서 iPadOS CI와 보안 워크플로가 성공해야 서명에 진입한다. [저장소 배포 환경](https://github.com/junhy1203/Desklink/settings/environments)

서명 전에 `main` 브랜치를 보호하고 PR에 iPadOS와 보안 검사를 요구한다. 공개 저장소의 Actions 산출물에 접근할 수 있는 사람은 암호화된 파일도 내려받을 수 있다. IPA와 체크섬을 열려면 수신자의 개인 키가 필요하다. [GitHub 브랜치 보호 문서](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)

Apple Developer Program의 Apple Distribution 인증서를 개인 키 포함 P12로 내보낸다. 명시적 Bundle ID에 맞는 배포 프로파일을 준비한다. Ad Hoc은 기기 UDID가 등록된 프로파일을, TestFlight는 App Store Connect 프로파일을 사용한다. 해당 파일은 아래 이름으로 **환경 Secrets**에 등록한다. [GitHub의 Apple 서명 안내](https://docs.github.com/en/actions/how-tos/deploy/deploy-to-third-party-platforms/sign-xcode-applications)

| Secret | 값 |
| --- | --- |
| `APPLE_TEAM_ID` | Apple Developer 팀 ID |
| `APPLE_BUNDLE_ID` | 등록한 iPad 앱의 명시적 Bundle ID |
| `BUILD_CERTIFICATE_BASE64` | 배포용 P12의 Base64 |
| `P12_PASSWORD` | P12 암호 |
| `BUILD_PROVISION_PROFILE_BASE64` | 배포 프로파일의 Base64 |
| `IPA_ARTIFACT_RECIPIENT_CERT` | 아티팩트 수신자의 RSA 공개 인증서 PEM |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY` | TestFlight 업로드 시에만 사용하는 App Store Connect API 키 |

아티팩트 수신자 키가 없다면 OpenSSL 3에서 다음 명령으로 만든다. 개인 키의 암호를 입력하고, **공개 인증서 파일 내용만** 환경 Secret에 등록한다. `desklink-ipa-private.pem`은 아티팩트 수신자가 보관한다.

```bash
openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 \
  -subj '/CN=Desklink IPA artifacts' -addext 'keyUsage=critical,keyEncipherment' \
  -keyout desklink-ipa-private.pem -out desklink-ipa-recipient.pem
```

Ad Hoc 내보내기는 `release-testing`을 선택한다. App Store Connect 앱 레코드가 준비된 경우 `app-store-connect`를 선택한다. 내부 TestFlight 업로드를 실행하려면 `upload_testflight`를 명시적으로 선택한다. 업로드 후 App Store Connect에서 처리 상태를 확인하고 내부 그룹에 빌드를 지정한다. [Apple의 빌드 업로드 문서](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/)

성공한 서명 작업은 `Desklink-iPadOS.ipa`와 SHA-256 파일을 CMS 암호화 ZIP에 담는다. 검증 스크립트는 arm64, iPhone·iPad 지원, Apple 서명, Team ID와 앱 식별자, 프로파일 만료를 확인한다. 아티팩트 복호화 방법은 [설치 안내](IPADOS_INSTALL.md)에 있다.
