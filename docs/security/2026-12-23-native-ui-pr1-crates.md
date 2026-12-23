# 전용 화면 PR 1 외부 부품 보안 점검 (2026-12-23)

설계 `docs/superpowers/specs/2026-12-23-native-ui-design.md` 8절, 사용자 결정: 딸려 오는 부품까지 전부 4단계 점검.

## 요약

- **위험도: 안전** (위험 0, 주의 = 정보성 3건)
- **대상:** 직접 넣는 3개(`eframe 0.38.1`, `pulldown-cmark 0.13.6`, 시험용 `egui_kittest 0.38.1`)를 넣었을 때 지금 `Cargo.lock`에 **새로 생기는 크레이트 296개** (glow만 쓸 때 278개, wgpu 비교용까지 296개).
- **주요 발견 사항:**
  - 악성 코드·백도어·숨은 네트워크 전송·비밀 파일 읽기·시스템 설정 변경: **없음**.
  - RustSec 기록 3건(RUSTSEC-2026-0370/0371/0372): 취약점이 아니라 **"따로 관리 안 함"** 알림. `zvariant`·`zbus_names`·`zvariant_derive`가 zbus 6.0에 합쳐짐. 리눅스 화면 읽기(accesskit → atspi → zbus)에서만 쓰여 Windows·맥 빌드에는 들어가지 않음. eframe 쪽이 zbus 6으로 올라가면 따라 올린다.
  - zcheapstr에 AI 도우미용 안내 파일이 있음(상류 개발 규칙, 무해). 따르지 않았다.
  - 빌드 때 외부 프로그램을 실행하는 것은 표준 도구뿐: `rustc -vV`, `pkg-config`, `cargo locate-project`, C 컴파일러(cc).
- **권장 조치: 설치 진행.** eframe 기능은 최소(`glow`/비교용 `wgpu`, `accesskit`, `clipboard`, `default_fonts`, `links`, `x11`, `wayland`), pulldown-cmark는 기본 기능 끔(HTML 출력·getopts 제외).

## 방법

1. **출처·공급망:** 격리된 임시 폴더에서 `cargo vendor`로 소스만 내려받음(빌드·실행 안 함, crates.io 체크섬 검증됨). 296개 전부 crates.io API로 소유자·누적 내려받기·최근 갱신·해당 버전 철회(yank) 여부 확인: 철회 0, 소유자 없는 크레이트 0, 가장 적게 받은 것도 280만 회(`accesskit_ios`). 주요 소유자: madsmtm(objc2), simlay, smol-rs, taiki-e, elinorbgr·smithay(wayland), gfx-rs(wgpu), emilk·rerunio(egui), kennykerr(windows), rust-lang-owner 등 잘 알려진 관리자.
2. **악성 행위:** 빌드 스크립트(build.rs) 42개와 코드 생성 부품(proc-macro) 20개는 도우미 4명이 나눠 한 줄씩 읽음. 빌드 때 함께 실행되는 일반 부품 24개는 작은 것은 전부, 큰 파서(quick-xml 등)는 파일·환경 변수·프로세스·네트워크·FFI 사용처를 찾아 직접 확인. 296개 전체에 네트워크·프로세스 실행·홈 폴더·비밀 경로·셸 설정·동적 로딩·Base64/Hex 덩어리 자동 검색 후 걸린 줄을 모두 확인(시험 코드·문서 주석·화면에 필요한 정상 동작).
3. **숨은 지시문:** 보이지 않는 유니코드(U+200B–200F, U+202A–202E, U+2066–2069, U+FEFF, U+E0000–E007F) 검색 → 이모지 결합 문자(ZWJ)와 아랍어 설명의 방향 표시뿐. AI 대상 문구 검색 → zcheapstr 안내 파일뿐.
4. **공개 취약점:** OSV(RustSec 포함) 일괄 조회 → 위 3건(관리 중단 알림)뿐.

정독 범위 참고: jni-macros·zbus_macros·zvariant_derive·quick-xml·zvariant·toml_edit·xml-rs·litrs·semver·simd_cesu8의 큰 파일은 위험 API 검색과 걸린 곳 확인으로 갈음했다(이들의 의존성이 syn/quote 같은 순수 처리 부품뿐이라 검색이 결정적).

## 크레이트별 표

| 크레이트@버전 | 쓰임 | 소유자 | 누적 내려받기 | 판정 | 비고 |
|---|---|---|---|---|---|
| accesskit@0.25.2 | 실행 시 | DataTriny, mwcampbell | 47,342,936 | 안전 |  |
| accesskit_atspi_common@0.21.2 | 실행 시 | DataTriny, mwcampbell | 21,045,755 | 안전 |  |
| accesskit_consumer@0.39.3 | 실행 시 | DataTriny, mwcampbell | 39,543,697 | 안전 |  |
| accesskit_ios@0.3.0 | 실행 시 | DataTriny | 2,839,243 | 안전 |  |
| accesskit_macos@0.27.3 | 실행 시 | DataTriny, mwcampbell | 21,746,636 | 안전 |  |
| accesskit_unix@0.24.2 | 실행 시 | DataTriny, mwcampbell | 24,471,492 | 안전 |  |
| accesskit_windows@0.35.3 | 실행 시 | DataTriny, mwcampbell | 22,727,764 | 안전 |  |
| accesskit_winit@0.34.3 | 실행 시 | DataTriny, mwcampbell | 31,733,396 | 안전 |  |
| ahash@0.8.17 | build.rs | tkaitchuck | 1,034,085,064 | 안전 |  |
| allocator-api2@0.2.22 | wgpu 비교용 | zakarumych | 737,400,979 | 안전 |  |
| android-activity@0.6.2 | build.rs | rib, MarijnS95, github:rust-mobile:android-activity-publishers | 39,512,041 | 안전 |  |
| arboard@3.7.0 | 실행 시 | ArturKovacs, 1PasswordCratePublisher | 87,055,816 | 안전 |  |
| arrayvec@0.7.9 | 실행 시 | bluss, github:rust-bus:maintainers | 818,865,245 | 안전 |  |
| as-raw-xcb-connection@1.0.1 | 실행 시 | psychon | 52,627,820 | 안전 |  |
| ash@0.38.0+1.3.281 | wgpu 비교용, build.rs | MaikKlein, MarijnS95 | 67,847,963 | 안전 |  |
| async-broadcast@0.7.2 | 실행 시 | github:smol-rs:admins | 186,844,930 | 안전 |  |
| async-channel@2.5.0 | 실행 시 | github:smol-rs:admins | 451,794,600 | 안전 |  |
| async-executor@1.14.1 | 실행 시 | github:smol-rs:admins | 229,408,138 | 안전 |  |
| async-io@2.7.0 | build.rs | github:smol-rs:admins | 298,321,479 | 안전 |  |
| async-lock@3.5.0 | 실행 시 | taiki-e, github:smol-rs:admins | 411,917,709 | 안전 |  |
| async-process@2.6.0 | 실행 시 | taiki-e, github:smol-rs:admins | 188,594,929 | 안전 |  |
| async-recursion@1.2.0 | 빌드 때 실행 | dcchut | 211,532,480 | 안전 |  |
| async-signal@0.2.15 | 실행 시 | taiki-e, github:smol-rs:admins | 156,987,217 | 안전 |  |
| async-task@4.8.0 | 실행 시 | taiki-e, github:smol-rs:admins | 261,804,993 | 안전 |  |
| atspi-common@0.13.0 | 실행 시 | TTWNO | 26,997,195 | 안전 |  |
| atspi-proxies@0.13.0 | 실행 시 | TTWNO | 26,967,916 | 안전 |  |
| atspi@0.29.0 | 실행 시 | TTWNO | 27,844,408 | 안전 |  |
| bit-set@0.10.0 | 실행 시 | Gankra, pczarn, github:contain-rs:owners | 647,097,972 | 안전 |  |
| bit-vec@0.9.1 | 실행 시 | Gankra, pczarn, github:contain-rs:owners | 726,846,479 | 안전 |  |
| bitflags@1.3.2 | 실행 시 | KodrAus | 2,642,386,258 | 안전 |  |
| block2@0.5.1 | 실행 시 | simlay, madsmtm | 184,971,662 | 안전 |  |
| block2@0.6.2 | 실행 시 | simlay, madsmtm | 184,971,662 | 안전 |  |
| blocking@1.7.0 | 실행 시 | taiki-e, github:smol-rs:admins | 244,807,079 | 안전 |  |
| bytemuck@1.25.2 | 실행 시 | Lokathor, github:rust-bus:maintainers | 574,427,108 | 안전 |  |
| bytemuck_derive@1.12.1 | 빌드 때 실행 | Lokathor | 231,948,051 | 안전 |  |
| byteorder-lite@0.1.0 | 실행 시 | fintelia, github:image-rs:publish | 213,078,703 | 안전 |  |
| calloop-wayland-source@0.3.0 | 실행 시 | elinorbgr, ids1024, kchibisov | 79,874,430 | 안전 |  |
| calloop-wayland-source@0.4.2 | 실행 시 | elinorbgr, ids1024, kchibisov | 79,874,430 | 안전 |  |
| calloop@0.13.0 | 실행 시 | elinorbgr, github:smithay:publishers | 101,250,290 | 안전 |  |
| calloop@0.14.5 | 실행 시 | elinorbgr, github:smithay:publishers | 101,250,290 | 안전 |  |
| cgl@0.3.2 | 실행 시 | SimonSapin, larsbergstrom, Manishearth | 26,892,301 | 안전 |  |
| clipboard-win@5.5.0 | 실행 시 | DoumanAsh | 95,567,751 | 안전 |  |
| codespan-reporting@0.13.1 | 실행 시 | Marwes, brendanzab, kaleidawave | 197,268,375 | 안전 |  |
| color@0.3.3 | 실행 시 | raphlinus, waywardmonkeys, tomcur | 23,190,409 | 안전 |  |
| concurrent-queue@2.5.0 | 실행 시 | taiki-e, github:crossbeam-rs:admins, github:smol-rs:admins | 472,284,538 | 안전 |  |
| core-foundation@0.9.4 | 실행 시 | larsbergstrom, metajack, mbrubeck | 655,282,677 | 안전 |  |
| core-graphics-types@0.1.3 | 실행 시 | jdm, github:servo:cargo-publish | 113,141,292 | 안전 |  |
| core-graphics@0.23.2 | 실행 시 | larsbergstrom, metajack, mbrubeck | 122,815,009 | 안전 |  |
| crossbeam-utils@0.8.23 | build.rs | jeehoonkang, Amanieu, taiki-e | 1,293,261,470 | 안전 |  |
| crunchy@0.2.4 | build.rs | eira-fransham | 533,732,504 | 안전 |  |
| cursor-icon@1.2.0 | 실행 시 | kchibisov, notgull, github:rust-windowing:common-types | 61,994,254 | 안전 |  |
| dispatch2@0.3.1 | 실행 시 | simlay, marysaka, madsmtm | 135,967,381 | 안전 |  |
| dispatch@0.2.0 | 실행 시 | SSheldon | 52,816,291 | 안전 |  |
| dlib@0.5.3 | 실행 시 | elinorbgr, github:smithay:publishers | 95,889,879 | 안전 |  |
| document-features@0.2.12 | 빌드 때 실행 | ogoffart | 258,931,751 | 안전 | 빌드 때 Cargo.toml 읽기 |
| downcast-rs@1.2.1 | 실행 시 | marcianx | 254,993,229 | 안전 |  |
| dpi@0.1.2 | 실행 시 | daxpedda, madsmtm, kchibisov | 100,664,576 | 안전 |  |
| ecolor@0.38.1 | 실행 시 | emilk, rerunio | 37,645,504 | 안전 |  |
| eframe@0.38.1 | 실행 시 | emilk, rerunio | 30,319,630 | 안전 |  |
| egui-wgpu@0.38.1 | 실행 시 | emilk, rerunio | 23,525,350 | 안전 |  |
| egui-winit@0.38.1 | 실행 시 | emilk, rerunio | 32,755,527 | 안전 |  |
| egui@0.38.1 | 실행 시 | emilk, rerunio | 38,354,967 | 안전 |  |
| egui_glow@0.38.1 | 실행 시 | emilk, rerunio | 30,563,696 | 안전 |  |
| egui_kittest@0.38.1 | 실행 시 | emilk, rerunio | 3,456,191 | 안전 |  |
| either@1.19.0 | 실행 시 | bluss, cuviper, jswrenn | 1,429,229,152 | 안전 |  |
| emath@0.38.1 | 실행 시 | emilk, rerunio | 39,814,025 | 안전 |  |
| endi@1.1.1 | 빌드 때 실행 | zeenix | 102,468,932 | 안전 |  |
| enumflags2@0.7.12 | 빌드 때 실행 | meithecatte | 176,696,187 | 안전 |  |
| enumflags2_derive@0.7.12 | 빌드 때 실행 | meithecatte | 176,637,378 | 안전 |  |
| epaint@0.38.1 | 실행 시 | emilk, rerunio | 38,351,757 | 안전 |  |
| epaint_default_fonts@0.38.1 | 실행 시 | emilk, rerunio | 25,123,687 | 안전 |  |
| errno@0.3.15 | 실행 시 | lambda-fairy, sunfishcode | 1,262,782,442 | 안전 |  |
| error-code@3.4.0 | 실행 시 | DoumanAsh | 92,602,316 | 안전 |  |
| euclid@0.22.14 | 실행 시 | SimonSapin, larsbergstrom, Manishearth | 134,095,515 | 안전 |  |
| event-listener-strategy@0.5.4 | 실행 시 | notgull, github:smol-rs:admins | 392,165,864 | 안전 |  |
| event-listener@5.4.2 | 실행 시 | taiki-e, github:smol-rs:admins | 744,073,595 | 안전 |  |
| fastrand@2.5.0 | 빌드 때 실행 | taiki-e, github:smol-rs:admins | 1,318,756,436 | 안전 |  |
| fax@0.2.7 | 실행 시 | s3bk | 114,128,488 | 안전 |  |
| fdeflate@0.3.7 | 실행 시 | fintelia, github:image-rs:publish | 293,411,082 | 안전 |  |
| fearless_simd@1.4.0 | 실행 시 | raphlinus, DJMcNab, LaurenzV | 32,719,759 | 안전 |  |
| fearless_simd_macros@0.1.0 | 빌드 때 실행 | raphlinus, LaurenzV | 3,736,144 | 안전 |  |
| fixedbitset@0.5.9 | 실행 시 | bluss, jrraymond, james7132 | 702,428,510 | 안전 |  |
| foldhash@0.1.5 | 실행 시 | orlp | 1,071,802,570 | 안전 |  |
| foldhash@0.2.0 | 빌드 때 실행 | orlp | 1,071,802,570 | 안전 |  |
| font-types@0.12.7 | 실행 시 | rictic, wmedrano, cmyr | 75,747,526 | 안전 |  |
| foreign-types-macros@0.2.4 | 빌드 때 실행 | sfackler | 117,295,636 | 안전 |  |
| foreign-types-shared@0.3.1 | 실행 시 | sfackler | 578,451,907 | 안전 |  |
| foreign-types@0.5.0 | 실행 시 | sfackler | 579,116,804 | 안전 |  |
| futures-io@0.3.34 | 실행 시 | rust-lang-owner | 1,190,604,294 | 안전 |  |
| futures-lite@2.7.0 | 실행 시 | taiki-e, github:smol-rs:admins | 413,291,206 | 안전 |  |
| futures-macro@0.3.34 | 빌드 때 실행 | rust-lang-owner | 1,121,586,968 | 안전 |  |
| gethostname@1.1.0 | 실행 시 | swsnr | 189,919,158 | 안전 |  |
| gl_generator@0.14.0 | 빌드 때 실행 | emberian, tomaka, kvark | 62,931,798 | 안전 |  |
| glifo@0.5.0 | 실행 시 | raphlinus, DJMcNab, xStrom | 18,186,926 | 안전 |  |
| glow@0.17.0 | 실행 시 | grovesNL | 74,976,175 | 안전 |  |
| glutin-winit@0.5.0 | build.rs | kchibisov, MarijnS95, github:rust-windowing:publishers | 33,929,782 | 안전 |  |
| glutin@0.32.3 | build.rs | tomaka, kchibisov, MarijnS95 | 47,944,877 | 안전 |  |
| glutin_egl_sys@0.7.1 | build.rs | goddessfreya, github:rust-windowing:publishers | 42,850,103 | 안전 |  |
| glutin_glx_sys@0.6.1 | build.rs | goddessfreya, github:rust-windowing:publishers | 38,844,897 | 안전 |  |
| glutin_wgl_sys@0.6.1 | build.rs | goddessfreya, github:rust-windowing:publishers | 48,486,901 | 안전 |  |
| gpu-allocator@0.28.0 | wgpu 비교용 | Jasper-Bekkers, Traverse-Research-CI-runner | 44,283,487 | 안전 |  |
| guillotiere@0.7.0 | 실행 시 | nical | 32,300,529 | 안전 |  |
| half@2.7.1 | 실행 시 | VoidStarKat | 671,012,992 | 안전 |  |
| harfrust@0.15.0 | 실행 시 | dfrg, rsheeter, drott | 36,962,650 | 안전 |  |
| hashbrown@0.15.5 | 실행 시 | rust-lang-owner | 3,683,647,477 | 안전 |  |
| hashbrown@0.16.1 | wgpu 비교용 | rust-lang-owner | 3,683,647,477 | 안전 |  |
| hermit-abi@0.5.3 | 실행 시 | stlankes, mkroening | 686,927,320 | 안전 |  |
| hex@0.4.3 | 실행 시 | KokaKiwi | 943,524,416 | 안전 |  |
| image@0.25.10 | 실행 시 | theotherphil, fintelia, 197g | 308,711,664 | 안전 |  |
| itertools@0.15.0 | 실행 시 | bluss, jswrenn, phimuemue | 2,127,512,092 | 안전 |  |
| jni-macros@0.22.5 | 빌드 때 실행, build.rs | rib | 113,229,754 | 안전 |  |
| jni-sys-macros@0.4.1 | 빌드 때 실행 | rib | 142,249,023 | 안전 |  |
| jni-sys@0.3.1 | build.rs | sfackler, rib | 324,603,224 | 안전 |  |
| jni-sys@0.4.1 | build.rs | sfackler, rib | 324,603,224 | 안전 |  |
| jni@0.22.5 | build.rs | jrobsonchase, stanislav-tkach, dmitry-timofeev | 305,679,852 | 안전 |  |
| jobserver@0.1.36 | 빌드 때 실행 | rust-lang-owner | 828,069,426 | 안전 |  |
| khronos-egl@6.0.0 | wgpu 비교용, build.rs | timothee-haudebourg | 58,127,648 | 안전 |  |
| khronos_api@3.1.0 | 빌드 때 실행, build.rs | emberian, tomaka, kvark | 60,235,774 | 안전 |  |
| kittest@0.5.0 | 실행 시 | rerunio | 4,577,297 | 안전 |  |
| kurbo@0.13.2 | 실행 시 | raphlinus, waywardmonkeys, richard-uk1 | 93,547,571 | 안전 |  |
| libloading@0.8.9 | 실행 시 | nagisa | 744,088,752 | 안전 | 그래픽 드라이버(OpenGL/Vulkan) 동적 로딩; tests/ 안 DLL 2개는 시험용이며 빌드에 쓰이지 않음 |
| libm@0.2.16 | build.rs | rust-lang-owner | 712,069,913 | 안전 |  |
| libredox@0.1.25 | 실행 시 | jackpot51, 4lDO2 | 302,184,717 | 안전 |  |
| linebender_resource_handle@0.1.1 | 실행 시 | dfrg, DJMcNab | 37,007,280 | 안전 |  |
| linux-raw-sys@0.12.1 | 실행 시 | sunfishcode | 1,549,445,821 | 안전 |  |
| linux-raw-sys@0.4.15 | 실행 시 | sunfishcode | 1,549,445,821 | 안전 |  |
| litrs@1.1.0 | 빌드 때 실행 | LukasKalbertodt | 269,856,423 | 안전 |  |
| lock_api@0.4.14 | 실행 시 | faern, Amanieu | 1,378,453,290 | 안전 |  |
| memmap2@0.9.12 | 실행 시 | tbu-, RazrFalcon, de-vri-es | 507,133,366 | 안전 |  |
| memoffset@0.9.1 | build.rs | Gilnaa, RalfJung | 938,308,765 | 안전 |  |
| miniz_oxide@0.8.9 | 실행 시 | oyvindln, Frommi | 1,332,380,449 | 안전 |  |
| moxcms@0.8.2 | 실행 시 | awxkee | 181,789,072 | 안전 |  |
| naga-types@30.0.2 | 실행 시 | cwfitzgerald, github:gfx-rs:wgpu | 18,030,593 | 안전 |  |
| naga@30.0.2 | build.rs | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 73,151,369 | 안전 |  |
| ndk-context@0.1.1 | 실행 시 | dvc94ch, MarijnS95, github:rust-windowing:publishers | 91,142,606 | 안전 |  |
| ndk-sys@0.6.0+11769913 | 실행 시 | dvc94ch, MarijnS95, github:rust-mobile:publishers | 101,013,314 | 안전 |  |
| ndk@0.9.0 | 실행 시 | dvc94ch, MarijnS95, github:rust-mobile:publishers | 87,419,841 | 안전 |  |
| nohash-hasher@0.2.0 | 실행 시 | parity-crate-owner, github:paritytech:core-devs | 155,779,895 | 안전 |  |
| nom@8.0.0 | 실행 시 | Geal | 1,050,581,101 | 안전 |  |
| num_enum@0.7.6 | 실행 시 | illicitonion | 364,847,976 | 안전 |  |
| num_enum_derive@0.7.6 | 빌드 때 실행 | illicitonion | 364,691,587 | 안전 |  |
| objc-sys@0.3.5 | build.rs | simlay, madsmtm | 56,967,446 | 안전 |  |
| objc2-app-kit@0.2.2 | 실행 시 | simlay, madsmtm | 119,745,632 | 안전 |  |
| objc2-app-kit@0.3.2 | 실행 시 | simlay, madsmtm | 119,745,632 | 안전 |  |
| objc2-cloud-kit@0.2.2 | 실행 시 | simlay, madsmtm | 82,068,273 | 안전 |  |
| objc2-contacts@0.2.2 | 실행 시 | simlay, madsmtm | 24,932,538 | 안전 |  |
| objc2-core-data@0.2.2 | 실행 시 | simlay, madsmtm | 97,099,377 | 안전 |  |
| objc2-core-foundation@0.3.2 | 실행 시 | simlay, madsmtm | 171,017,386 | 안전 |  |
| objc2-core-graphics@0.3.2 | 실행 시 | simlay, madsmtm | 96,752,357 | 안전 |  |
| objc2-core-image@0.2.2 | 실행 시 | simlay, madsmtm | 96,003,931 | 안전 |  |
| objc2-core-location@0.2.2 | 실행 시 | simlay, madsmtm | 70,167,845 | 안전 |  |
| objc2-encode@4.1.0 | 실행 시 | simlay, madsmtm | 171,323,646 | 안전 |  |
| objc2-foundation@0.2.2 | 실행 시 | simlay, madsmtm | 167,560,249 | 안전 |  |
| objc2-foundation@0.3.2 | 실행 시 | simlay, madsmtm | 167,560,249 | 안전 |  |
| objc2-io-surface@0.3.2 | 실행 시 | simlay, madsmtm | 94,783,732 | 안전 |  |
| objc2-link-presentation@0.2.2 | 실행 시 | simlay, madsmtm | 24,478,144 | 안전 |  |
| objc2-metal@0.2.2 | 실행 시 | simlay, madsmtm | 68,082,531 | 안전 |  |
| objc2-metal@0.3.2 | wgpu 비교용 | simlay, madsmtm | 68,082,531 | 안전 |  |
| objc2-quartz-core@0.2.2 | 실행 시 | simlay, madsmtm | 115,523,847 | 안전 |  |
| objc2-quartz-core@0.3.2 | wgpu 비교용 | simlay, madsmtm | 115,523,847 | 안전 |  |
| objc2-symbols@0.2.2 | 실행 시 | simlay, madsmtm | 24,472,674 | 안전 |  |
| objc2-ui-kit@0.2.2 | 실행 시 | simlay, madsmtm | 84,528,112 | 안전 |  |
| objc2-ui-kit@0.3.2 | 실행 시 | simlay, madsmtm | 84,528,112 | 안전 |  |
| objc2-uniform-type-identifiers@0.2.2 | 실행 시 | simlay, madsmtm | 27,984,466 | 안전 |  |
| objc2-user-notifications@0.2.2 | 실행 시 | simlay, madsmtm | 71,443,129 | 안전 |  |
| objc2@0.5.3 | build.rs | simlay, madsmtm | 208,079,017 | 안전 |  |
| objc2@0.6.5 | build.rs | simlay, madsmtm | 208,079,017 | 안전 |  |
| orbclient@0.3.55 | build.rs | jackpot51 | 35,762,755 | 안전 |  |
| ordered-float@5.5.1 | wgpu 비교용 | reem, mbrubeck, github:servo:cargo-publish | 630,717,496 | 안전 |  |
| ordered-stream@0.2.1 | 실행 시 | zeenix, danieldg | 121,757,620 | 안전 |  |
| os_pipe@1.2.4 | 실행 시 | oconnor663 | 146,137,366 | 안전 |  |
| parking@2.2.1 | 실행 시 | taiki-e, github:smol-rs:admins | 518,850,269 | 안전 |  |
| parking_lot@0.12.5 | 실행 시 | faern, Amanieu | 1,467,251,886 | 안전 |  |
| parking_lot_core@0.9.12 | build.rs | faern, Amanieu | 1,502,406,727 | 안전 |  |
| peniko@0.6.1 | 실행 시 | raphlinus, waywardmonkeys, dfrg | 22,512,965 | 안전 |  |
| petgraph@0.8.3 | 실행 시 | bluss, ABorgna, github:petgraph:release-team | 704,710,698 | 안전 |  |
| phf@0.14.0 | 실행 시 | sfackler, abonander, JohnTitor | 879,856,500 | 안전 |  |
| phf_generator@0.14.0 | 빌드 때 실행 | sfackler, abonander, JohnTitor | 680,613,820 | 안전 |  |
| phf_macros@0.14.0 | 빌드 때 실행 | sfackler, abonander, JohnTitor | 437,911,013 | 안전 |  |
| phf_shared@0.14.0 | 빌드 때 실행 | sfackler, abonander, JohnTitor | 937,292,753 | 안전 |  |
| pin-project-internal@1.2.0 | 빌드 때 실행 | taiki-e | 778,319,474 | 안전 |  |
| pin-project@1.2.0 | 실행 시 | taiki-e | 778,142,540 | 안전 |  |
| piper@0.2.5 | 실행 시 | taiki-e, github:smol-rs:admins | 208,446,667 | 안전 |  |
| pkg-config@0.3.34 | 빌드 때 실행 | rust-lang-owner | 1,122,706,963 | 안전 | 빌드 때 `pkg-config` 실행(리눅스 시스템 라이브러리 찾기) |
| plain@0.2.3 | 실행 시 | le-jzr | 158,903,184 | 안전 |  |
| png@0.18.1 | 실행 시 | fintelia, 197g, github:image-rs:publish | 393,836,520 | 안전 |  |
| polling@3.12.0 | 실행 시 | taiki-e, github:smol-rs:admins | 335,607,827 | 안전 |  |
| pollster@1.0.3 | wgpu 비교용 | zesterer | 67,049,339 | 안전 |  |
| polycool@0.4.0 | 실행 시 | raphlinus, jneem, dfrg | 39,310,713 | 안전 |  |
| portable-atomic-util@0.2.8 | build.rs | taiki-e | 211,166,623 | 안전 |  |
| portable-atomic@1.15.0 | build.rs | taiki-e | 714,520,112 | 안전 |  |
| presser@0.3.1 | wgpu 비교용 | embark-studios | 40,236,476 | 안전 |  |
| proc-macro-crate@3.5.0 | 빌드 때 실행 | bkchr | 776,505,566 | 안전 | 빌드 때 `cargo locate-project` 실행, Cargo.toml 읽기(정상) |
| profiling@1.0.18 | 실행 시 | aclysma | 124,678,636 | 안전 |  |
| pulldown-cmark@0.13.6 | build.rs | marcusklaas, raphlinus, Martin1887 | 255,479,039 | 안전 |  |
| pxfm@0.2.3 | 실행 시 | awxkee | 177,534,395 | 안전 |  |
| quick-error@2.0.1 | 실행 시 | tailhook | 552,013,445 | 안전 |  |
| quick-xml@0.41.0 | 빌드 때 실행 | tafia, Mingun, dralley | 665,032,520 | 안전 |  |
| range-alloc@0.1.5 | wgpu 비교용 | kvark, grovesNL, cwfitzgerald | 33,125,619 | 안전 |  |
| raw-window-handle@0.6.2 | 실행 시 | Osspial, Lokathor, kchibisov | 169,369,655 | 안전 |  |
| raw-window-metal@1.1.0 | wgpu 비교용 | msiglreith, daxpedda, madsmtm | 19,934,466 | 안전 |  |
| read-fonts@0.46.0 | 실행 시 | rictic, wmedrano, cmyr | 86,957,702 | 안전 |  |
| redox_syscall@0.4.1 | 실행 시 | jackpot51, 4lDO2 | 980,379,729 | 안전 |  |
| redox_syscall@0.5.18 | 실행 시 | jackpot51, 4lDO2 | 980,379,729 | 안전 |  |
| redox_syscall@0.9.5 | 실행 시 | jackpot51, 4lDO2 | 980,379,729 | 안전 |  |
| renderdoc-sys@1.1.0 | 실행 시 | ebkalderon | 59,656,780 | 안전 |  |
| rustc-hash@1.1.0 | 실행 시 | rust-lang-owner | 1,225,731,791 | 안전 |  |
| rustc_version@0.4.1 | 빌드 때 실행 | Kimundi, djc | 1,065,332,725 | 안전 | 빌드 때 `rustc -vV` 실행 |
| rustix@0.38.44 | build.rs | sunfishcode | 1,644,406,959 | 안전 |  |
| rustix@1.1.7 | build.rs | sunfishcode | 1,644,406,959 | 안전 |  |
| scoped-tls@1.0.1 | 실행 시 | alexcrichton | 259,760,899 | 안전 |  |
| self_cell@1.3.0 | 실행 시 | Voultapher | 118,661,169 | 안전 |  |
| semver@1.0.28 | 빌드 때 실행 | dtolnay | 1,393,801,433 | 안전 |  |
| send_wrapper@0.6.0 | 실행 시 | thk1, github:rust-bus:maintainers | 72,613,035 | 안전 |  |
| serde_repr@0.1.21 | 빌드 때 실행 | dtolnay | 408,725,023 | 안전 |  |
| signal-hook-registry@1.4.9 | 실행 시 | vorner, github:rust-bus:maintainers | 1,059,219,713 | 안전 |  |
| simd_cesu8@1.2.1 | 빌드 때 실행 | seancroach | 115,240,935 | 안전 |  |
| siphasher@1.0.5 | 빌드 때 실행 | jedisct1 | 831,869,541 | 안전 |  |
| skrifa@0.49.0 | 실행 시 | rictic, wmedrano, cmyr | 82,452,166 | 안전 |  |
| slotmap@1.1.1 | build.rs | orlp | 164,990,220 | 안전 |  |
| smithay-client-toolkit@0.19.2 | build.rs | elinorbgr, github:smithay:publishers | 95,704,994 | 안전 |  |
| smithay-client-toolkit@0.20.0 | build.rs | elinorbgr, github:smithay:publishers | 95,704,994 | 안전 |  |
| smithay-clipboard@0.7.3 | 실행 시 | elinorbgr, trimental, github:smithay:publishers | 36,580,834 | 안전 |  |
| smol_str@0.2.2 | 실행 시 | rust-lang-owner | 189,352,659 | 안전 |  |
| spirv@0.4.0+sdk-1.4.341.0 | wgpu 비교용 | kvark, neon64, msiglreith | 62,583,732 | 안전 |  |
| static_assertions@1.1.0 | 실행 시 | nvzqz | 705,988,020 | 안전 |  |
| tempfile@3.27.0 | 실행 시 | Stebalien | 1,162,202,564 | 안전 |  |
| termcolor@1.4.1 | wgpu 비교용 | BurntSushi | 643,919,895 | 안전 |  |
| thiserror-impl@1.0.69 | 빌드 때 실행 | dtolnay | 2,202,272,671 | 안전 |  |
| thiserror@1.0.69 | build.rs | dtolnay | 2,202,150,507 | 안전 |  |
| tiff@0.11.3 | 실행 시 | fintelia, 197g, github:image-rs:publish | 191,066,533 | 안전 |  |
| toml_edit@0.25.22+spec-1.1.0 | 빌드 때 실행 | epage, ordian, github:toml-rs:maintainers | 1,210,833,122 | 안전 |  |
| tracing-attributes@0.1.32 | 빌드 때 실행 | hawkw, github:tokio-rs:publish-tracing | 1,080,353,280 | 안전 |  |
| tree_magic_mini@3.2.2 | 실행 시 | mbrubeck | 40,020,611 | 안전 |  |
| type-map@0.5.1 | 실행 시 | kardeiz | 53,865,095 | 안전 |  |
| uds_windows@1.2.1 | 실행 시 | haraldh | 75,590,285 | 안전 |  |
| unicase@2.10.0 | 실행 시 | seanmonstar | 580,340,542 | 안전 |  |
| unicode-general-category@1.1.0 | build.rs | wezm, github:yeslogic:developers-prince | 98,986,372 | 안전 |  |
| unicode-properties@0.1.5 | 실행 시 | Manishearth | 319,953,314 | 안전 |  |
| unicode-segmentation@1.14.0 | 실행 시 | huonw, SimonSapin, Manishearth | 804,285,037 | 안전 |  |
| unicode-width@0.2.3 | 실행 시 | huonw, SimonSapin, Manishearth | 1,118,983,807 | 안전 |  |
| uuid@1.30.0 | 실행 시 | KodrAus | 1,160,406,148 | 안전 |  |
| vello_common@0.4.0 | 실행 시 | raphlinus, DJMcNab, xStrom | 26,887,139 | 안전 |  |
| vello_cpu@0.4.0 | 실행 시 | raphlinus, DJMcNab, xStrom | 21,637,802 | 안전 |  |
| wayland-backend@0.3.17 | build.rs | elinorbgr, github:smithay:publishers | 90,554,603 | 안전 |  |
| wayland-client@0.31.15 | build.rs | elinorbgr, github:smithay:publishers | 112,741,913 | 안전 |  |
| wayland-csd-frame@0.3.0 | 실행 시 | kchibisov, github:rust-windowing:common-types | 48,352,823 | 안전 |  |
| wayland-cursor@0.31.14 | 실행 시 | elinorbgr, github:smithay:publishers | 71,373,728 | 안전 |  |
| wayland-protocols-experimental@20250721.0.1 | 실행 시 | ids1024, github:smithay:publishers | 23,603,458 | 안전 |  |
| wayland-protocols-misc@0.3.12 | 실행 시 | elinorbgr, github:smithay:publishers | 25,456,039 | 안전 |  |
| wayland-protocols-plasma@0.3.12 | 실행 시 | elinorbgr, github:smithay:publishers | 53,287,428 | 안전 |  |
| wayland-protocols-wlr@0.3.12 | 실행 시 | elinorbgr, github:smithay:publishers | 92,048,024 | 안전 |  |
| wayland-protocols@0.32.13 | 실행 시 | elinorbgr, github:smithay:publishers | 119,129,085 | 안전 |  |
| wayland-scanner@0.31.11 | 빌드 때 실행 | elinorbgr, github:smithay:publishers | 112,848,674 | 안전 | 빌드 때 지정된 Wayland XML 읽기 |
| wayland-sys@0.31.11 | build.rs | elinorbgr, github:smithay:publishers | 125,447,738 | 안전 |  |
| webbrowser@1.2.8 | 실행 시 | amodm | 73,393,001 | 안전 | 링크를 시스템 브라우저로 여는 외부 프로그램 실행(eframe `links` 기능, 웹 화면과 같은 동작) |
| weezl@0.1.12 | 실행 시 | 197g, github:image-rs:publish | 240,344,969 | 안전 |  |
| wgpu-core-deps-apple@30.0.2 | wgpu 비교용 | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 22,500,651 | 안전 |  |
| wgpu-core-deps-emscripten@30.0.2 | wgpu 비교용 | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 17,807,549 | 안전 |  |
| wgpu-core-deps-wasm@30.0.2 | wgpu 비교용 | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 10,419,781 | 안전 |  |
| wgpu-core-deps-windows-linux-android@30.0.2 | 실행 시 | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 38,074,615 | 안전 |  |
| wgpu-core@30.0.2 | build.rs | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 68,489,722 | 안전 |  |
| wgpu-hal@30.0.2 | build.rs | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 66,399,098 | 안전 |  |
| wgpu-naga-bridge@30.0.2 | 실행 시 | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 27,440,526 | 안전 |  |
| wgpu-types@30.0.2 | 실행 시 | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 69,831,151 | 안전 |  |
| wgpu@30.0.2 | build.rs | jimblandy, cwfitzgerald, github:gfx-rs:wgpu | 66,968,961 | 안전 |  |
| winapi-util@0.1.11 | wgpu 비교용 | BurntSushi | 575,807,935 | 안전 |  |
| windows-collections@0.3.2 | 실행 시 | kennykerr | 185,089,200 | 안전 |  |
| windows-future@0.3.2 | 실행 시 | kennykerr | 186,076,442 | 안전 |  |
| windows-link@0.100.0 | 실행 시 | kennykerr | 705,377,456 | 안전 |  |
| windows-link@0.101.0 | 실행 시 | kennykerr | 705,377,456 | 안전 |  |
| windows-numerics@0.3.1 | 실행 시 | kennykerr | 185,083,475 | 안전 |  |
| windows-sys@0.101.0 | 실행 시 | kennykerr | 2,239,278,056 | 안전 |  |
| windows-threading@0.2.1 | 실행 시 | kennykerr | 179,484,302 | 안전 |  |
| windows@0.62.2 | 실행 시 | kennykerr | 481,939,811 | 안전 |  |
| winit@0.30.13 | build.rs | tomaka, daxpedda, madsmtm | 78,172,170 | 안전 |  |
| wl-clipboard-rs@0.9.5 | 실행 시 | bugaevc, YaLTeR | 38,385,174 | 안전 |  |
| x11-dl@2.21.0 | build.rs | ghost_693, erlepereira, AltF02 | 104,304,355 | 안전 |  |
| x11rb-protocol@0.13.2 | 실행 시 | psychon | 113,050,775 | 안전 |  |
| x11rb@0.13.2 | 실행 시 | psychon | 115,216,283 | 안전 | X11 화면 서버 연결(DISPLAY), 리눅스 전용 |
| xcursor@0.3.12 | 실행 시 | esposm03 | 63,828,618 | 안전 |  |
| xkbcommon-dl@0.4.2 | 실행 시 | francesca64, madsmtm, kchibisov | 49,940,115 | 안전 |  |
| xkeysym@0.2.1 | 실행 시 | notgull, github:rust-windowing:common-types | 64,029,975 | 안전 |  |
| xml-rs@0.8.29 | 빌드 때 실행 | tomaka, netvl, kornelski | 187,852,945 | 안전 |  |
| zbus-lockstep-macros@0.5.2 | 빌드 때 실행 | luukvanderduim | 23,843,938 | 안전 | 빌드 때 XML 폴더 읽기(LOCKSTEP_XML_PATH), 쓰기·네트워크 없음 |
| zbus-lockstep@0.5.2 | 빌드 때 실행 | luukvanderduim | 23,848,962 | 안전 |  |
| zbus@5.19.0 | 실행 시 | zeenix | 145,867,771 | 안전 | 리눅스 D-Bus 연결(화면 읽기 프로그램 지원), 리눅스 전용 |
| zbus_macros@5.19.0 | 빌드 때 실행 | zeenix | 145,864,788 | 안전 |  |
| zbus_names@4.3.5 | 빌드 때 실행 | zeenix | 137,074,304 | 주의(정보) | RUSTSEC-2026-0371 관리 중단 알림, 리눅스 전용 |
| zbus_xml@5.2.1 | 빌드 때 실행 | zeenix | 24,498,473 | 안전 |  |
| zcheapstr@1.4.0 | 빌드 때 실행 | zeenix | 34,469,332 | 안전 | AI 도우미용 작업 안내 파일(AGENTS.md·CLAUDE.md·docs/superpowers/plans) 포함 — 상류 저장소의 커밋 규칙 안내, 무해, 따르지 않음 |
| zune-core@0.5.5 | 실행 시 | etemesi254 | 213,683,796 | 안전 |  |
| zune-jpeg@0.5.17 | 실행 시 | etemesi254 | 215,455,733 | 안전 |  |
| zvariant@5.15.1 | 빌드 때 실행 | zeenix | 141,820,783 | 주의(정보) | RUSTSEC-2026-0370 관리 중단 알림, 리눅스 전용 |
| zvariant_derive@5.15.1 | 빌드 때 실행 | zeenix | 141,851,793 | 주의(정보) | RUSTSEC-2026-0372 관리 중단 알림, 리눅스 전용 |
| zvariant_utils@4.2.0 | 빌드 때 실행 | zeenix | 134,091,259 | 안전 |  |
