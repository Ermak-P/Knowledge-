# DshOpencode — отчёт о переносе Harness
Дата: 2026-12-06. Статус: **IMPLEMENTED FOR QUALIFICATION / NO-GO для production и слияния в main**.

Ветка: `DshOpencode`. Baseline main: `255b2305a4249b9e9a2fbe8c1f10dbea9516eace`. Этап A принят как завершённый пользователем, повторно не квалифицировался. Main не изменён.

## Реализация B–E
| Этап | Реализация | Квалификация |
|---|---|---|
| B. Общее ядро | Единый composition root `src/core/engineering.ts`, `mountEngineeringCore`; общий runtime contract, регистрации пяти инженерных инструментов, политики, guards, state, evidence, TDD, lifecycle, отмена. | Boundary check прошёл в Windows CI; полный Node suite не завершён. |
| C. DSH | Адаптер `src/adapters/dsh/engineering.ts` использует core; сохранены native services, observer, старые точки входа, имена инструментов и DSH sandbox. | Регрессия старых тестов и реальный alpha.4 ещё не подтверждены. |
| D. OpenCode | V2 server plugin с тем же composition root; scoped child sessions, dispatch, filesystem tools, trusted-local .NET transport, JSON receipts, progress, TUI sidebar. | Реальный SDK, модель, Windows Job Object и RED/GREEN ещё не подтверждены. |
| E. Поставка | Offline release targets Core/OpenCode, DSH release сохраняется отдельно; контрактные и parity тесты, PowerShell qualification driver, Windows CI на отдельной ветке. | Offline npm ci прошёл в Windows CI; release и native suites пока не подтверждены. |

## Что изменилось после первого отчёта
- `3738951`: вынесен оставшийся mountEngineering. Только DSH adapter знает native Cordis API. OpenCode не имеет собственного TDD/lifecycle.
- `6d3b3f5`: общий normalized dispatcher, проверка схемы, регистрации, authorization/guard/middleware/settled observer; повторная проверка write authorization на границе мутации.
- `cccd2db`: ограниченные инструменты файловой системы и Windows trusted-local shell transport к существующему .NET runner, без shell для LLM.
- `78cfc0f`: OpenCode plugin и native-shaped runtime bridge подключены к общему движку.
- `bf5230c`, `62ef760`: stable session identity, отмена, обработка stream events, отказ при неполном cleanup, сверка всех успешных persisted tool calls с guarded receipts, устойчивые номера пользовательских turns.
- `119d5c7`: отдельные offline build targets для Core/OpenCode. SHA-256/SHA-512 проверяются при сборке, dependency closure извлекается из существующего lockfile.
- `1f62336`: тесты guarded dispatcher, transcript и OpenCode bridge.
- `1d58a35`: TUI sidebar «Передача работ», последние восемь handoff steps из общего journal и persisted Host result, русские подписи и приглушённые цвета. GUI/Desktop отдельное представление не реализовано.
- `b6eca32`: полный file-only parity fixture с реальным Git/filesystem и mock OpenCode API, Windows qualification driver.
- `bf9960c`: Windows CI на DshOpencode (native suites, regression и offline package). Первый прогон завершился FAIL на parity; см. результаты ниже.

## Фактические проверки
- GitHub подтвердил все записи и обновления ref, без force.
- Предыдущий этап: 10/10 schema/session/agent-host сценариев в изолированной V8-среде.
- Текущий этап: 8/8 новых тестов dispatcher/transcript/runtime выполнены повторно из фактического содержимого файлов ветки на `b6eca32` в V8 с имитацией Node assert/test, AbortSignal, filesystem canonicalization и OpenCode SDK. Проверены порядок guards, блокировка запрещённых/невалидных/отменённых запросов, отсутствие параллельной мутации, settle, отравление результата при ошибке observer, сверка receipts, стабильность turn ID, создание/удаление дочерней сессии, отказ при подменённом structured output. Это не npm test и не реальная сборка.
- Исполнена функция commonLock с реальным package-lock.json: 13 библиотек в closure, все resolved через file:vendor/*.tgz, ни одного пакета @deepseek-ai/* или @opencode/*. Сами архивы и npm install в этом прогоне не проверены.
- Исполнена проверка round-trip формата handoffProgress/readHandoffProgress.
- Первый Windows CI выявил лишнее поле expectedFailures в fake Testing output: строгая схема обоснованно заблокировала его. В 40735b5 исправлен fixture (без ослабления схемы), сохранён диагностический detail при ошибке активации. Повторный Windows CI подтвердил parity PASS. Это file-only fixture, не RED/GREEN.
- Старые тесты, mutation, нативная квалификация, реальные release scripts и UI ещё не имеют подтверждённого результата. Не заменять результаты V8 на PASS этих проверок.

## Ограничения и самостоятельные решения
1. Сохранено исходное дерево harness-dsh и совместимые reexports; вместо npm workspaces используются независимые offline distributions из одного исходного дерева. Core и OpenCode не устанавливают SDK DSH; UI SDK предоставляется runtime. DSH legacy release остаётся отдельным.
2. DSH использует native dispatcher с тем же shared guard/handlers/observer; OpenCode использует normalized registry. Не дублировались TDD, планирование, приёмка, evidence и восстановление.
3. OpenCode требует явное `trustedLocalExecution:true`. Нативная DSH OS sandbox/AppContainer не предоставляется OpenCode; сборка доверенного репозитория выполняется Windows Host runner под учётной записью пользователя. Не включать в недоверенном checkout. Внешние MCP reads пока запрещены, пока не квалифицированы реальные API и allowlist. Не выдавать это за полное security parity.
4. Ограничения native provider reasoning и conclude-turn не эмулируются: сохраняется выбранная модель/вариант, authoritative Host result обязателен. DSH семантика не ослаблялась.
5. TUI: использованы документированные slots и tool progress, не выдуманный RPC. События в реальном OpenCode, версия TUI renderer, полный Desktop/GUI handoff panel не проверены; отдельный Desktop panel ещё не реализован. Не выводить fake success по idle.
6. В среде Node 22.16.0 вместо требуемых 24.22.3/26.13.1, нет Windows, dotnet, native OpenCode, локального IPM; Git checkout недоступен из-за DNS. Архив DSH alpha.4 — upstream source, не работающий runtime. Реальный native qualification невозможен в текущем контейнере; CI позволяет выполнить Windows/Node проверки; реальная DSH/OpenCode модель, IPM и OS sandbox всё ещё не доступны.
7. Main и рабочий IPM не тронуты; worktree не используется. Не менять vendor/lockfile и не подменять evidence заглушками в production.

## Следующая квалификация
На отдельном обычном checkout ветки, с подходящими Node/.NET и установленными DSH/OpenCode:
```powershell
git fetch origin
git switch DshOpencode
git pull --ff-only origin DshOpencode
Set-Location harness-dsh
powershell -NoProfile -File scripts/qualify-universal.ps1
```
Driver выполняет offline install, universal/boundary/parity, DSH regression, mutation/native/library/systematic-native/acceptance и Core/OpenCode release. Любой nonzero exit — FAIL. Драйвер не запускает реальные модельные задачи и не заявляет их PASS.

Затем выполнить одинаковые Calculator и Orders на реальных DSH и OpenCode по qualification/local, проверить genuine RED/GREEN, scope и отсутствие обхода, заморозку тестов, остановку процесса, recovery/resume, handoff UI, runtime alpha.4, offline установку, IPM. Подключать OpenCode только по INSTALL-OPENCODE.md в тестовом репозитории. CI: .github/workflows/harness-universal.yml.

## Definition of Done
- [x] Один исходный composition root и общие регистрации пяти инженерных инструментов в обоих адаптерах.
- [x] Реализован OpenCode server transport с общей политикой и offline build scripts.
- [x] Написаны mock SDK tests, parity fixture и Windows qualification driver.
- [ ] Полная регрессия, native SDK и проверка независимости пакетов при offline install.
- [x] Windows CI: npm ci --offline, 18 universal tests, boundary check, file-only parity (OpenCode SDK double).
- [ ] Native DSH/OpenCode Calculator/Orders, genuine RED/GREEN, recovery/resume, отмена и lock cleanup.
- [ ] Native TUI, Desktop/GUI handoff parity.
- [ ] Эквивалентность isolation/MCP, если требуются в production.
- [ ] Реальный Windows/IPM прогон.

**Итог: главные исходные P0 задачи реализованы. Остаются проверка реализации в реальной среде и явно обозначенные функциональные ограничения. Статус production — NO-GO до подтверждённой квалификации и закрытия оставшихся требований.**

## Дополнение: фактический Windows CI
- [47696216931](https://github.com/Ermak-P/Knowledge-/actions/runs/47696216931): Node 24.22.3, offline install PASS, 18/18 universal PASS, boundary PASS, parity FAIL на Testing. Последующие этапы были пропущены.
- [47696445229](https://github.com/Ermak-P/Knowledge-/actions/runs/47696445229), commit 40735b5: offline install PASS, universal PASS, boundaries PASS, parity PASS; остальные шаги ещё не завершились на момент фиксации. CI теперь продолжает независимые проверки после failure, сохраняя общий FAIL.
- be84553: восстановлен недостающий импорт discoveryTools в DSH adapter; [47696505893](https://github.com/Ermak-P/Knowledge-/actions/runs/47696505893) проверяет этот коммит. Не переносить результаты предыдущего SHA на этот без проверки.
