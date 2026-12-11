# 배포

사용자가 승인한 배포 실행과 배포 후 공개 경로 검증은 Terra 서브에이전트에 맡긴다. 주 에이전트는 배포 범위와 대상 버전을 지정하고 검증 결과를 확인한다.

Desklink 릴리스는 `server/VERSION`의 같은 번호로 Windows 호스트, 앱, 웹을 빌드한다. 각 설치 파일과 웹 산출물이 검증되면 같은 GitHub 릴리스에 게시하고, 운영 웹과 Windows 업데이트 파일을 같은 버전으로 배포한 뒤 공개 응답을 확인한다.

운영 변경이 Desklink 웹 또는 Windows 배포 파일에 한정되면 통합 서버의 `multiserver-remote` 스킬로 `Status.deployment.desklinkWebRelease`를 확인하고 `DeployWeb -App desklink`를 사용한다. 통합 워크스페이스의 `apps/word/web/desklink`에 같은 릴리스 산출물을 반영하고, `desk.junhyuk.site`와 `word.junhyuk.site/remote/`에서 웹과 Windows 업데이트 파일의 버전·해시를 확인한다.

# 모델 선택

독립 조사, 일상적인 구현 검토, 빌드와 테스트처럼 Sol로 처리할 수 있는 작업에는 Sol을 우선 사용한다.

# UI 및 원격 세션

- UI 작업에는 Apple Design Skill을 사용하고 관련 HIG 문서와 실제 렌더링 화면을 확인한다.
- 호환되는 플랫폼은 OneMoreThink Liquid Glass UI를 우선 사용한다. 공개 API로 조정하고 공식 컴포넌트 소스와 라이선스를 보존한다.
- 공통 디자인 토큰과 컨트롤을 재사용한다. 설정의 값 종류에 맞춰 드래그 가능한 스위치, 슬라이더, 세그먼트를 사용한다.
- 불필요한 카드, 장식, 통계, 중복 조작을 추가하지 않는다.
- 일반 설정과 세션 설정의 값 동기화, 원격 입력 분리, 기존 기능과 원격 영상 성능을 회귀 검증한다.
- 플랫폼별 표시 방식과 검증 자료는 [UI 설계 및 검증](docs/ui-review/README.md)을 따른다.
