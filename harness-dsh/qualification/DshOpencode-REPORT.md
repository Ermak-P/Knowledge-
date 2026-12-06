# DshOpencode — отчёт о переносе Harness
Дата: 2026-12-06. Статус: **НЕ ЗАВЕРШЕНО / NO-GO для слияния и эксплуатации OpenCode**.

Ветка: `DshOpencode`. Baseline main: `255b2305a4249b9e9a2fbe8c1f10dbea9516eace`.
Этап A принят как завершённый по решению пользователя; повторная квалификация A не проводилась.
Работа выполнена непосредственно в GitHub, без изменений main.

## Реализовано
- 26 исходных общих модулей перенесены в src/core; добавлены общие role-prompts, role-policy, workspace-write-policy и индекс. Старые пути сохранены через реэкспорты.
- DSH engineering, observer, handoffs и handoff-client перенесены в src/adapters/dsh, с сохранением старых точек импорта.
- .NET runner перенесён в src/dotnet; его существующие проверки и native-ресурсы сохранены, относительные пути скорректированы.
- Из DSH извлечены промпты, допуск ролей, заморозка тестов, лимиты проверок, авторизация записи. DSH использует общие функции; семантика правил намеренно не упрощалась.
- Введён начальный AgentHost/AgentRequest/AgentActivation; существующий DSH native activation вызывается через адаптер.
- Экспериментальный OpenCode V2 transport: отдельная дочерняя сессия, сопоставление логического и native ID, schema-only scoped tool, строгая проверка JSON, сверка persisted receipt, отказ при ошибке модели даже при idle succeeded, отмена/повторный interrupt при гонке admission, очистка с блокировкой новых активаций при неудаче.
- Добавлены тесты schema/session/agent-host, команда npm run test:universal и статическая проверка границ. Скорректированы пути coverage и mutation-тестов после переноса.

## B–E: критерии закрытия
| Этап | Статус | Причина |
|---|---|---|
| B. Общее ядро | PARTIAL | Основные модули физически разделены; DSH mountEngineering по-прежнему содержит общий composition root, lifecycle orchestration wiring, tool/evidence gates и управление состоянием. Полная граница host API, независимый пакет и независимая установка Core не завершены. |
| C. Восстановление DSH | PARTIAL / NOT VERIFIED | Старые точки входа и native activation сохранены. Регрессионные тесты DSH, runtime alpha.4 и Windows не прогнаны. |
| D. OpenCode | PARTIAL / EXPERIMENTAL | Только ограниченный transport structured_output. Нет production harness_run, read/edit/write/check bridge, запуска всего lifecycle, UI передачи работ, полноценной регистрации и инсталлятора. |
| E. Квалификация | PARTIAL | Есть переносимые тесты и статическая проверка, но нет подтверждённых нативных прогонов обеих платформ, release/offline-установок, IPM parity. |

## Фактические проверки
- GitHub create tree / commit / update ref подтвердили запись всех коммитов.
- 10 из 10 сценариев из двух новых test-файлов выполнены в V8 через исходный JS с имитацией node:test/assert, AbortController и structuredClone. Это проверка логики с mock SDK, **не** результат npm run test:universal и **не** нативная квалификация.
- При первой проверке обнаружена синтаксическая ошибка вставки schema validator; устранена в 235421a2157d76e7b215a7059e0d0d554ce5b711, после чего проверки повторены.
- Git tree получен без truncation; 296 vendor .tgz присутствуют, lockfile использует локальные file: зависимости. Это не доказывает offline install.
- Проверка границ добавлена, но не выполнена на полном checkout. Старые тесты не запускались.

## Ограничения среды
- В контейнере Node v22.16.0; проект требует ^24.22.3 || >=26.13.1. Нет dotnet и OpenCode executable, Windows/реального IPM workspace.
- Исходный архив deepseek-harness-dsh-v0.2.3-alpha.4.tar.gz содержит upstream source, не готовый runtime и не рабочий harness-dsh checkout. Проверены интерфейсы upstream subagent activation; совместимость alpha.4 не доказана.
- Прямое получение Git checkout в Linux-контейнер не удалось (DNS/network); GitHub connector позволяет редактировать дерево и читать отдельные файлы, но не запустить сборку репозитория в этом контейнере.

## Самостоятельно принятые решения
1. Сохранить каталог harness-dsh и совместимые реэкспорты вместо немедленного разрушительного перехода на новый monorepo. Отдельные пакеты core/dotnet/adapters остаются целью, не выполненной частью.
2. Не переписывать TDD и существующие проверки; извлекать правила из текущей реализации.
3. Не разрешать OpenCode запись/сборку в незавершённом адаптере. Schema-only режим специально не является production Harness.
4. Не менять vendor/lockfile и не подменять реальную безопасность тестовыми заглушками.
5. Не сливать main, не выпускать релиз с неполной функциональностью.

## Оставшаяся реализация (не перекладывать на квалификацию)
1. Извлечь оставшееся общее composition/wiring из DSH mountEngineering: run state, root routing, evidence/check tools, assign scope, transaction guards, event mapping, cancellation and teardown. Оба адаптера должны использовать один orchestrator.
2. Сформировать platform-neutral tool execution/authorization/session/evidence/progress contracts. OpenCode transport обязан реализовать read/edit/write/harness_run_check и structured_output с той же write policy, защитой от alias/TOCTOU, проверками scope и frozen RED; hooks должны быть подтверждены на native SDK. Запретить shell/MCP обходы. Не ослаблять существующие DSH гарантии.
3. Подключить OpenCode к тому же lifecycle и TDD, а не строить второй. Включить автоматический маршрут только после parity тестов. Добавить регистрацию native plugin, конфигурацию и handoff UI.
4. Завершить физическое разделение пакетов и двух установщиков, включая offline dependencies. Проверить release scripts и совместимость DSH alpha.4.
5. Реализовать общий parity test harness и отрицательные сценарии. Проверить отсутствие мутаций вне assignment, ложного RED/GREEN, отмену дочерних процессов, stale evidence, resume и recovery.

## Что можно проверить на своей Windows уже сейчас
Не запускайте experimental OpenCode transport как production plugin. Начните с отдельного checkout исходного репозитория и не используйте IPM до прохождения unit/native тестов.

```powershell
git fetch origin
git switch DshOpencode
git pull --ff-only origin DshOpencode
Set-Location harness-dsh
node --version
npm ci --offline
npm run test:universal
npm run test:universal:boundaries
npm test
npm run test:mutation:safety
npm run test:coverage:critical
npm run test:coverage:critical:per-file
npm run test:coverage:systematic-critical
npm run test:native
npm run test:library
npm run test:systematic-native
npm run test:acceptance
```

Сохранить stdout/stderr, exit code, версии Node/.NET/DSH, результаты TRX и session logs. Каждый nonzero exit или неподтверждённый результат считается незакрытым критерием.
После зелёной регрессии DSH проверить реальную alpha.4 установку на отдельном тестовом workspace; не считать новый OpenCode ready только по результатам mock tests.

## Definition of Done
- [ ] Независимый core без зависимостей на DSH/OpenCode SDK и без host-specific composition.
- [ ] Оба адаптера реально запускают одинаковый workflow, с одинаковой scope/evidence политикой.
- [ ] Пройдены все прежние тесты и новые unit/native/parity проверки.
- [ ] Одинаковый полноценный Calculator TDD, включая настоящие RED/GREEN и независимый review на обеих платформах.
- [ ] Отмена, frozen tests, отказ при нарушении прав, восстановление и продолжение подтверждены на обеих платформах.
- [ ] Передача работ, независимая offline-установка и реальный Windows/IPM сценарий подтверждены.
- [ ] Отчёт не содержит непроверенных PASS, открытых blockers и пропущенных критериев.

**Итог: перенос начат и сохранён в DshOpencode, но ни один из B–E пока не закрыт полностью.**
