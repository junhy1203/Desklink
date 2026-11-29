# iPad 설치

## 내부 TestFlight

App Store Connect에서 처리된 빌드를 내부 테스트 그룹에 지정한다. 등록된 테스터는 iPad의 TestFlight 앱에서 초대를 열고 Desklink를 설치한다. [Apple 내부 테스터 문서](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/)

## Ad Hoc

iPad의 UDID를 Apple Developer 계정에 등록한 뒤, 그 기기가 포함된 프로비저닝 프로파일로 IPA를 내보낸다. GitHub의 `desklink-ipados-encrypted` 아티팩트를 내려받아 바깥 ZIP을 푼 후, 등록한 수신자 키로 CMS 파일을 복호화하고 체크섬을 확인한다.

```bash
openssl cms -decrypt -binary -inform DER -in Desklink-iPadOS.zip.cms \
  -recip desklink-ipa-recipient.pem -inkey desklink-ipa-private.pem -out Desklink-iPadOS.zip
unzip Desklink-iPadOS.zip
shasum -a 256 -c Desklink-iPadOS.ipa.sha256
```

Mac의 Apple Configurator에서 연결한 iPad를 선택하고 IPA를 추가한다. 새 기기를 등록했거나 프로파일이 만료되면 프로파일을 다시 발급한 후 새 IPA로 설치한다. [Apple Configurator 앱 설치 문서](https://support.apple.com/guide/apple-configurator-mac/add-apps-to-a-device-cadbf9e04d/mac)

무료 Apple 계정으로 개발 중이면 Mac의 Xcode에서 Personal Team을 선택하고 연결한 본인 iPad로 실행할 수 있다. 이 방식에는 Apple의 프로비저닝과 재서명 제한이 적용된다. TestFlight와 Ad Hoc 배포에는 Apple Developer Program 멤버십이 필요하다. [Apple 멤버십 비교](https://developer.apple.com/support/compare-memberships/)
