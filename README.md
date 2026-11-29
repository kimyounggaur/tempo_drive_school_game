# 템포 운전학교 · Night GP v0.3

## 실행

- 다운로드판은 `Tempo_Driving_School_Night_GP_v0.3.html`을 브라우저로 연다. 소리를 사용하려면 화면의 ‘주행 시작’을 누른다. 오프라인에서 서킷·효과음·기존 2D 과제를 사용할 수 있다.
- 웹용 실행본은 `dist/` 전체를 정적 서버에서 제공한다. 로컬 확인은 이 폴더에서 `python -m http.server 8080 --directory dist`로 시작한 뒤 `http://localhost:8080`을 연다. 원본 GT 07의 차고 모델은 차고를 열 때 불러온다.
- 터치에서는 ‘박 누르기’와 기어 − / +를 쓴다. 키보드는 Space와 ↑ / ↓다. 기어는 다음으로 가능한 마디의 첫 박에 바뀐다. 바뀐 뒤 첫 네 박은 적응이다.
- 완주 뒤 ‘감속 구간 다시 연습’은 3단에서 시작한다. 정상 예약을 기준으로 한 바퀴는 24초, 감속 연습은 10초다.
- 주행하다 3D가 끊기면 같은 위치와 기록으로 2D 주행을 이어갈 수 있다. 상단의 ‘기존 연습’은 별도로 제공되는 원본 빠르기 과제 67개다.

## 소스와 빌드

`src/`는 랩·입력/오디오·3D·화면을, `assets/`는 경량 GLB와 거리 기준 경로를 담는다. `input/`은 기준 v0.2 및 원본 GLB다. `npm ci` 후 `npm test`, `npm run build`를 실행한다. 빌드는 `dist/index.html`과 `dist/Night_GP_offline.html`을 만든다. 오프라인 결과 위치는 `NIGHT_GP_OFFLINE_OUTPUT`으로 지정할 수 있다. `node scripts/baseline.mjs`는 v0.2 결과와 기존 2D 본문의 해시를 다시 검증한다.

브라우저 시험 스크립트는 `tests/`에 있다. Python Playwright와 Pillow, 해당 브라우저 엔진을 설치한 환경에서 실행한다. 이전 검증 결과는 `verification/`에 있다. PC 브라우저 에뮬레이션 결과는 휴대전화의 터치 지연이나 발열 측정에 사용하지 않는다.

## 릴리스 검수

실기기 성능과 교실 관찰은 실제 Android Chrome, iPhone Safari와 학생이 필요한 단계다. `design/`의 9장에 있는 기종별 기록 양식과 교실 관찰 순서를 사용한다. 이전 실행본으로 돌아갈 때는 [첫 바퀴 v0.2](https://chatgpt.com/library?file_id=libfile_fde3_f-accf4d10b044819198d163efeb6b2616_92460b995f488191a76771d45bb40546&account_id=personal)를 사용한다.
