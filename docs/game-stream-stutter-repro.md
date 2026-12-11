# Desklink 게임 중 끊김 확인

게임 부하 재현, 빌드, 테스트, 설치는 요청받은 뒤 실행한다. 실행 중인 PC와 세션은 지금 상태로 사용한다.

## 준비한 검사

Windows 작업 폴더의 `server`에서 다음을 실행한다. `DESK_FFMPEG`가 가리키는 설치본은 비교 양쪽에서 동일해야 한다.

```powershell
$deskGo = "$env:LOCALAPPDATA\dev-tools\go-1.27.4\go\bin\go.exe"
$env:DESK_FFMPEG = 'C:\Program Files\Desklink-Administrator-1.0.12\ffmpeg.exe'
$env:DESK_TEST_AV1_SYNTHETIC = '1'
& $deskGo test -count=1 -run 'TestAV1NVENCOutputMatchesRTP|TestHostRelay|TestPacer|TestVideoDiagnostics|TestAV1.*Repair|TestRTX|TestVideo(RTPDiagnostics|PacketPath)|TestRelayPacketPath' .
if ($LASTEXITCODE -ne 0) { throw 'Desklink focused tests failed' }
& $deskGo test ./...
if ($LASTEXITCODE -ne 0) { throw 'Desklink host tests failed' }
```

AV1 검사는 60 FPS 정지 화면을 75 FPS로 송출하고, 별도 60 FPS 입력에 캡처 공백을 넣는다. 두 경우 모두 출력 프레임 수, 설정 FPS에 해당하는 RTP 타임스탬프 간격, 시퀀스 헤더를 확인한다.

## 실제 증상이 돌아왔을 때

- 호스트 중계에서 보고한 짧은 끊김은 2360×1640, AV1, 70 FPS, 260 Mbps, P1 프로필로 비교한다. 12월 11일 GTA 실행 중 직접 UDP에서 보고된 손실은 85 FPS, 160 Mbps로 비교한다. 12월 10일 직접 UDP에서 기록된 2초 송출 정지와 비교할 때는 80 FPS, 200 Mbps를 사용한다. 같은 뷰어에서 같은 GTA 장면과 카메라 움직임으로 비교한다. 실사용 설정이 다르면 그 값을 기록하고 비교 전체에서 유지한다.
- 재부팅하기 전에 증상 시각, PC 부팅 시각, 호스트 시작 시각과 `%LOCALAPPDATA%\Desklink\Diagnostics\video.jsonl` 및 `video.jsonl.1`을 저장한다. 같은 부팅 상태에서 세션 재연결과 호스트 재시작 전후를 비교해야 PC 상태와 세션 상태를 구별할 수 있다. 뷰어와 호스트의 시각, 모니터 주사율, ICE 경로와 전송 프로토콜도 기록한다.
- 같은 시각의 Windows System 이벤트에서 GPU 드라이버 오류와 TCP 포트 할당 실패를 확인한다. GPU 3D·Video Encode 부하와 프레임 수를 같은 구간으로 맞춘다. 드라이버 이벤트와 TCP 경고는 별도 증거로 기록한다.
- 기록의 `LongestSupplyWaitMs`는 앞 프레임 송출 종료부터 다음 프레임 송출 시작까지다. `LongestPublishMs`는 한 프레임의 송출 시작부터 끝까지다. 송출이 50 ms 이상 걸리면 `WorstPublish`에서 해당 프레임의 바이트·패킷 수, 속도 조절 타이머가 요청한 대기와 실제 대기, 가장 큰 초과 대기, WebRTC 쓰기 시간을 비교한다. WebRTC 쓰기에는 SRTP와 ICE 처리도 포함된다.
- 끊김은 전경 화면 정지 횟수, 수신 손실, 재전송 요청, 수신·디코딩·표시 프레임 수를 비교한다. `RTPWriteFailed`는 WebRTC 송신 경로에서 오류 또는 0바이트를 반환한 영상 RTP 쓰기 횟수다. 이 값과 수신 손실을 함께 읽는다. 호스트 중계에서 손실이 남으면 호스트가 TURN으로 보낸 패킷, TURN이 받아 외부 UDP에 쓴 패킷, 뷰어가 받은 패킷을 RTP 시퀀스로 대조한다. 호스트의 `Sent`는 WebRTC 쓰기가 완료된 프레임 수다.
- 직접 UDP 비교에서는 1초 송신량이 100 Mbps 이상인 게임 구간과 22 Mbps 미만인 구간을 각각 본다. 손실 시 송출을 16개 크기의 패킷 묶음으로 제한한 후보에서 수신 손실과 프레임 공백이 줄고 실제 송신량·프레임률이 유지되는지 확인한다. 손실이 남으면 동일 RTP 패킷이 호스트 NIC를 나가는지와 수신기에 도착하는지를 양쪽에서 대조한다.
- AV1 재전송에서는 `RTXDeferred`, `RTXDeferredExpired`, `RTXDeferredFull`을 `RTXSent`, 수신 손실, 표시 공백과 비교한다. 대기열은 원본 RTP가 기존 예산을 채울 때만 다시 보내며, 같은 순번을 중복 등록하지 않는다.
- `SpreadFrames`는 분산 송신된 작은 AV1 프레임 수다. 첫 손실 전과 회복 뒤에도 분산되는지 확인한다. 연결 요청과 장면을 고정한 상태로 짧은 구간의 송신량, 수신 손실, 표시 공백을 비교한다. `RTXSuperseded`는 다량 손실 중 새 AV1 시퀀스 전송이 끝나 이전 시퀀스에서 생략한 오래된 재전송 요청을 센다.
- `lost`는 구간에서 증가한 수신 손실 수다. 수신기가 제공할 때 `packetsLostTotal`은 지연 도착으로 이전 수가 줄어드는 경우까지 기록하고, `retransmittedPacketsReceived`는 해당 구간의 재전송 수신을 기록한다. 재전송 수신만으로 프레임 표시 기한 안에 복구됐다고 판단할 수 없다.
- 호스트의 `PrimaryRTPPackets`, `PrimaryRTPBytes`, `RepairRTPBytes`는 WebRTC 쓰기가 성공한 원본 패킷 수와 원본·재전송 바이트다. 각 `Viewer`에는 지원 브라우저가 제공하는 지터, 마지막 패킷 이후 경과, 버퍼에서 나온 프레임 수, 폐기 패킷, NACK·PLI 및 키프레임 수가 추가된다. `ViewerReportAgeMs`와 `intervalMs`를 함께 보면 호스트와 뷰어 표본의 시간 차이를 알 수 있다. 같은 초의 두 카운터를 개별 패킷 일치로 해석할 수 없다.
- 내장 로그는 `%LOCALAPPDATA%\Desklink\Diagnostics\video.jsonl`과 `video.jsonl.1`에 각 최대 8MiB를 보존한다. 이전 호스트 또는 뷰어와 연결하면 그쪽이 지원하는 필드까지 기록한다.
- `relay-transport`의 프로토콜은 호스트에서 TURN 서버까지의 전송이다. 수신기의 `relayProtocol` 값은 수신기가 자신이 사용하는 TURN 서버와 통신하는 프로토콜이다. 해당 값이 있는 경우 `route`의 릴레이 후보 프로토콜과 함께 대조한다.
- 같은 설정에서 짧은 끊김과 송출 공백이 줄었는지 확인한다. 게임 중 250 ms 이상의 공백이 반복되면 해당 프레임의 계측값을 바탕으로 남은 조사를 이어간다.
- 90Hz 화면에서 AV1 70 FPS를 요청하는 경우 `capture-backend`와 호스트 송출·수신·표시 FPS를 함께 확인한다. 움직이는 장면에서는 서로 다른 표시 프레임도 대조한다. 뷰어가 지원하면 `bufferMs`, `bufferTargetMs`, `bufferMinimumMs`로 실제·목표·최소 수신 버퍼를 비교하고, `presentationP95Ms`로 마지막 패킷 수신부터 예상 표시까지의 시간을 확인한다.

## RTP 패킷 유실 구간

`video.jsonl`의 `PacketPath`에는 뷰어가 재전송을 요청한 원본 RTP 패킷을 기록한다. 최근 약 1.25초의 호스트 기록을 대조하며, 같은 순번의 반복 요청은 최근 기록이 남아 있는 동안 한 번만 센다. 각 단계별로 건수와 대표 순번, RTP 시각을 보존한다. 영상 본문, 주소, 접속 키를 기록하지 않는다.

| 값 | 관측한 마지막 지점 |
|---|---|
| `host_write_failed` | 호스트 RTP 쓰기가 오류나 0바이트를 반환했다. |
| `host_write_pending` | 뷰어가 요청했을 때 호스트 쓰기 결과가 아직 기록되지 않았다. |
| `relay_ingress_unseen` | 호스트 중계가 선택된 때 쓰기는 완료됐으나 중계 수신 기록이 없다. 경로가 전환된 직후에는 `route`도 대조한다. |
| `relay_egress_unseen` 또는 `relay_write_failed` | 내장 중계가 원본을 받았고, 외부 UDP 쓰기가 기록되지 않았거나 실패했다. |
| `after_host_write` 또는 `after_relay_write` | 호스트 또는 내장 중계의 쓰기가 완료된 뒤에도 뷰어가 해당 순번을 다시 요청했다. |
| `no_recent_host_packet` | 해당 순번에 대응하는 최근 호스트 기록이 없다. |

### Windows NIC까지 대조

직접 UDP에서 `after_host_write`가 잡히면 `route`의 `LocalSocketPort`와 `video-rtp`의 `SSRC`를 사용한다. 관리자 PowerShell에서 `pktmon status`와 `pktmon filter list`로 기존 캡처와 필터가 없는지 확인한다. 아래 명령의 `$deskPort`에 현재 경로의 포트를 넣어 NIC에서 해당 UDP 흐름의 헤더 앞부분만 원형 파일에 기록한다. 자동 재연결로 포트가 바뀌면 다음 기록에 새 포트를 사용한다.

```powershell
$deskTrace = Join-Path $env:LOCALAPPDATA 'Desklink\Diagnostics\gta-nic.etl'
pktmon filter add DesklinkGTA -t UDP -p $deskPort
pktmon start --capture --comp nics --pkt-size 96 --file-size 64 --log-mode circular --file-name $deskTrace
# 끊김 시각을 기록한 뒤 중지하고 변환한다.
pktmon stop
pktmon etl2pcap $deskTrace --out "$deskTrace.pcapng"
pktmon filter remove
```

손실 표본의 SSRC, 순번, RTP 시각을 호스트 NIC에서 찾는다. 호스트 NIC에서 확인된 패킷이 수신기에 도착했는지 보려면 수신기 NIC나 해당 기기의 AP에서도 같은 패킷을 기록해야 한다. 호스트 로그만으로는 공유기·인터넷 경로·수신기 내부를 더 구분할 수 없다.
