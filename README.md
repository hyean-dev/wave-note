# Wave Note

옵시디언처럼 쓰는 가벼운 노트 앱. 구글 드라이브 미러링 폴더(볼트)의 `.md` 파일을 그대로 읽고 씁니다.

- 윈도우 설치 파일: https://github.com/hyean-dev/wave-note/releases/download/desktop-latest/WaveNote-Setup.exe
- 웹(크롬, 폴더 열기): https://hyean-dev.github.io/wave-note/
- 데모: https://hyean-dev.github.io/wave-note/?demo

## 기능 (0.3)
- 폴더 트리(끌어서 옮기기, 우클릭 메뉴), 탭, 뒤로/앞으로
- 읽기 보기 ↔ 편집 (Ctrl+E), 자동 저장
- `[[링크]]` 자동완성(별칭·제목 포함), Ctrl+클릭으로 이동, 없는 노트는 클릭해서 만들기
- 백링크·링크 안 된 언급·나가는 링크·개요
- 전체 검색(`tag:` `path:`), 빠른 열기(Ctrl+O), 명령(Ctrl+P)
- 이름 바꾸면 다른 노트의 링크도 함께 고침
- 속성(frontmatter), 콜아웃, 체크박스, `==강조==`, `#태그`, `![[임베드]]`
- 다른 곳(드라이브 동기화·Claude)에서 바뀐 노트를 3초마다 확인해 반영, 충돌 시 선택
- 실시간 미리보기 편집(소스 모드 전환), 그래프 보기(Ctrl+G)·노트 주변 그래프, 화면 나누기(Ctrl+Alt+클릭)
- PDF 앱 안 보기·`![[x.pdf#page=2]]` 임베드, 파일 복구(이전 버전·비교·되돌리기), 이미지 붙여넣기·끌어넣기
- 데일리 노트, 템플릿(`{{title}}` `{{date}}` `{{time}}`), 북마크(옵시디언 bookmarks.json 공유), 속성 편집
- 코드 색칠, 수식(KaTeX), 머메이드 도표, 각주, 중첩 태그 트리, 블록 참조 `[[노트#^`, 파일 목록 정렬

## 휴대폰·태블릿 앱 (0.4)
- 설치 파일: https://github.com/hyean-dev/wave-note/releases/download/apk-latest/WaveNote.apk
- 구글 드라이브의 볼트 폴더를 읽고 씀. 한 번 받은 노트는 인터넷 없이 열리고, 고친 내용은 휴대폰에 먼저 저장한 뒤 드라이브에 올림
- 다른 곳에서도 바뀐 노트는 드라이브 쪽을 그대로 두고, 휴대폰에서 고친 내용을 `(충돌 사본 …)` 노트로 따로 저장
- 첫 화면에 고정한 노트(옵시디언 북마크와 공유), 최근 본 노트, 최근 바뀐 노트
- 접은 폴드(한 칸)·펼친 폴드(목록+노트)·태블릿(목록+노트+백링크), 다른 앱에서 "공유"한 글을 새 노트로 저장
- 시험: `node tests/phone.test.js` (Playwright 필요). 브라우저에서 화면만 보려면 `?demo&mobile`

## 새 버전 내는 법
`version.json`의 `version`과 `js/app.js`의 `APP_VERSION`을 같이 올리고 main에 푸시.
GitHub Pages가 웹을, Actions가 exe와 apk를 다시 만듭니다. exe는 켤 때 Pages의 최신 화면을 불러오므로 재설치가 필요 없습니다. apk는 화면 파일을 안에 담고 있어서 새로 받아 덮어 설치합니다(앱이 알려줌).
apk 서명에는 저장소 비밀값 `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`가 필요합니다.

`vendor/`는 `tools/entry-*.js`를 esbuild로 묶은 것입니다.
