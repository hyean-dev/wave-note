# Wave Note

옵시디언처럼 쓰는 가벼운 노트 앱. 구글 드라이브 미러링 폴더(볼트)의 `.md` 파일을 그대로 읽고 씁니다.

- 윈도우 설치 파일: https://github.com/hyean-dev/wave-note/releases/download/desktop-latest/WaveNote-Setup.exe
- 웹(크롬, 폴더 열기): https://hyean-dev.github.io/wave-note/
- 데모: https://hyean-dev.github.io/wave-note/?demo

## 기능 (0.1)
- 폴더 트리(끌어서 옮기기, 우클릭 메뉴), 탭, 뒤로/앞으로
- 읽기 보기 ↔ 편집 (Ctrl+E), 자동 저장
- `[[링크]]` 자동완성(별칭·제목 포함), Ctrl+클릭으로 이동, 없는 노트는 클릭해서 만들기
- 백링크·링크 안 된 언급·나가는 링크·개요
- 전체 검색(`tag:` `path:`), 빠른 열기(Ctrl+O), 명령(Ctrl+P)
- 이름 바꾸면 다른 노트의 링크도 함께 고침
- 속성(frontmatter), 콜아웃, 체크박스, `==강조==`, `#태그`, `![[임베드]]`
- 다른 곳(드라이브 동기화·Claude)에서 바뀐 노트를 3초마다 확인해 반영, 충돌 시 선택

## 새 버전 내는 법
`version.json`의 `version`과 `js/app.js`의 `APP_VERSION`을 같이 올리고 main에 푸시.
GitHub Pages가 웹을, Actions가 exe를 다시 만듭니다. exe는 켤 때 Pages의 최신 화면을 불러오므로 재설치가 필요 없습니다.

`vendor/`는 `tools/entry-*.js`를 esbuild로 묶은 것입니다.
