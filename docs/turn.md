# Windows TURN 운영

`server`에서 `go build -o ../build/desklink-turn.exe ./cmd/desklink-turn`으로 빌드한다. 운영 서버 LAN IPv4, 공유기 WAN IPv4, 단기 자격 증명 발급용 공유 비밀을 사용한다. 보호된 서비스 환경 변수 `DESKLINK_TURN_SECRET` 또는 ACL이 제한된 단일 줄 파일 `-secret-file`로 비밀을 전달한다.

| 용도 | 기본 포트 |
| --- | --- |
| TURN 접속 | TCP 및 UDP 3478 |
| 미디어 중계 | UDP 49160–49223 |
| 인증서를 설정한 TURN TLS | TCP 5349 |

공유기에서 운영 서버의 LAN 주소에 같은 번호로 전달하고 방화벽을 실행 파일과 LAN 주소에 한정한다. `-bind`는 LAN IPv4, `-public-ip`는 외부에 광고하는 IPv4, `-realm`은 서비스의 고정 인증 영역이다. DNS를 사용한다면 공유기 WAN 주소를 가리키는 DNS 전용 레코드를 사용한다. WAN 주소가 바뀌면 광고 주소와 전달할 TURN URL도 갱신한다.

MultiServer는 `settings.desklinkTurn`에 `bind`와 `publicIP`를 저장한다. TURN 공유 비밀은 운영 서버에서 생성해 DPAPI로 저장하고, Relay와 Word API에만 전달한다. 방화벽 규칙은 서명된 업데이트의 관리자 단계에서 적용한다. `settings.desklinkTurn: null`은 중계 프로세스를 중지하며 다음 관리자 업데이트에서 방화벽 규칙을 제거한다. 공개 주소에 접속할 수 있는 별도 네트워크에서 승인 후 연결하고, 세션의 **연결 품질**이 **중계 연결**을 표시하는지 확인한다.
