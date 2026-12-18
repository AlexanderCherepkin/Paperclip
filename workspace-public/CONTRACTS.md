# CONTRACTS.md v0.3 — факты API Paperclip (Nexus Works)

- stand: http://127.0.0.1:3100 (local_trusted, embedded-postgres)
- probes: CT-1, CT-1b, CT-1c, CT-1d (2026-12-13/14); CT-2 (2026-12-14); CT-3 (2026-12-14)
- сырьё: workspace\ct\ct1{,b,c,d}\, ct2\, ct3\
- ids стенда (меняются после пересборки): companyId 26398ef0-b096-435c-83cb-e4cac51361ea;
  issueId e3f8121c-4707-4682-a72c-5e324fd29a50 (NEX-14, archived+done); agentId 56ee7eca-3c58-4718-a020-d93b9d0ed193 (Alias-frontend)
- статус: v0.3 — гейт G1 закрыт; unknowns имеют временное правило и назначенный тест (§6)

## 0. Глобальные соглашения

- Ошибка: два конверта.
  - Простой: `{"error": "<строка>"}` на 400 и 404. 400 = маршрут есть, не хватило скоупа/валидации;
    404 = маршрута нет. Текст подсказки машинно-читаем («Use /api/companies/{companyId}/issues»).
  - Validation: `{"error":"Validation error","details":[{code,values,path,message}]}`. Поле `values`
    перечисляет весь допустимый enum (например, issue.status).
- Скоуп списков — только путь: `/api/companies/{companyId}/…`. Query-скоуп отклоняется (400).
- Детали — глобальные маршруты (см. §1). Скоуп-детали → 404.
- Порядок всех списков — DESC по createdAt (comments n=32, runs n=17). Мост сортирует ASC сам;
  порядок выдачи API — запрещённое допущение для потребления.
- `limit` работает (32→5). offset игнорируется (limit=2&offset=2 вернул тот же первый элемент, что limit=2) → U-08.
- Самораскрытия нет: `/`, `/api`, `/openapi.json`, `/health` → 404. Контракт снимается только probes.
- Auth стенда: без заголовков (local_trusted). В probes зарезервирован PAPERCLIP_TOKEN (env).
- Redact probes: значения ключей token|secret|password|api_key|authorization|cookie|jwt|plaintext|material
  скрываются; имена — нет. Exempt: metadata.authorizationReason (не секрет). usageJson.*Tokens скрыты
  излишне (числа) — безопасная сторона.

## 1. Маршруты (проверено)

| Маршрут | Метод | Код | Shape |
|---|:---:|---:|---|
| /api/health | GET | 200 | объект |
| /api/companies | GET | 200 | list[company] |
| /api/companies/{cid} | GET | 200 | company |
| /api/companies/{cid}/issues | GET | 200 | list[issue] (без cid → 400) |
| /api/companies/{cid}/issues?limit=N | GET | 200 | list[issue], limit применён |
| /api/companies/{cid}/issues | POST | 201 | issue (создание; без cid → 400) |
| /api/companies/{cid}/agents | GET | 200 | list[agent] |
| /api/companies/{cid}/skills | GET | 200 | list[skill] |
| /api/companies/{cid}/activity | GET | 200 | list[event] |
| /api/companies/{cid}/secrets | GET | 200 | list[secret-meta] (без значений) |
| /api/issues/{id} | GET | 200 | issue |
| /api/issues/{id} | PATCH | 200 | issue (статус-переход; см. §4.11) |
| /api/issues/{id}/comments | GET | 200 | list[comment], DESC |
| /api/issues/{id}/comments?limit=N | GET | 200 | list[comment], первые N самых новых |
| /api/issues/{id}/runs | GET | 200 | list[run], DESC |
| /api/issues/{id}/activity | GET | 200 | list[event] |
| /api/issues/{id}/checkout | POST | 200/400 | checkout {agentId, expectedStatuses} |
| /api/issues/{id}/inbox-archive | POST | 200 | archive issue |
| /api/agents/{id} | GET | 200 | agent |

404-множество (маршрутов нет): /api/tickets, /api/tasks, /api/models, /api/agents (список),
/api/runs (список), /api/runs/{rid}, /api/issues/{id}/runs/{rid}, /api/companies/{cid}/runs,
…/execution-runs, …/execution_runs, …/events, …/wakes, …/env, …/heartbeat_run_events,
…/issues/{id} (scoped), …/agents/{id} (scoped), …/agents/{id}/skills (scoped),
/api/issues/{id}/events, /api/issues/{id}/wake, /api/issues/{id}/execution_runs,
/api/issues/{id}/comments (scoped), /api/issues/{id}/archive, /api/issues/{id}/claim,
/api/issues/{id}/acquire, /api/issues/{id}/lock, /api/runs/{rid}/logs,
/api/agent-runs/{rid}/logs, /api/issues/{id}/runs/{rid}/logs.

## 2. Сущности (ключевые поля; полные карты — в артефактах ct1c/ct1d)

- company: id, name, status, issuePrefix ("NEX"), issueCounter, defaultResponsibleUserId,
  feedbackDataSharingEnabled, budgetMonthlyCents, spentMonthlyCents, createdAt/updatedAt.
- agent: id, companyId, name, role, urlKey, status, lifecycleState, lifecycleVersion, reportsTo,
  adapterType, adapterConfig{command,args}, runtimeConfig.heartbeat{enabled,maxConcurrentRuns},
  permissions{canCreateAgents,canCreateSkills}, access{canAssignTasks,taskAssignSource,membership,grants[]},
  lastHeartbeatAt, orgChainHealth, createdAt/updatedAt.
- issue: id, companyId, identifier ("NEX-14"), issueNumber, title, description, status, displayStatus,
  statusVersion, priority, visibility, scope, workMode, parentId, assigneeAgentId, assigneeUserId,
  responsibleUserId, createdByUserId/AgentId, checkoutRunId, executionRunId, executionLockedAt,
  claimEpoch, claimHolderAgentId, claimHolderUserId, claimLeasedAt, claimLeaseExpiresAt, claimAttemptCount,
  executionWorkspaceId, executionWorkspacePreference, executionWorkspaceSettings{mode},
  currentExecutionWorkspace{id,cwd,mode,strategyType,name,status,providerType,config{environmentId}},
  monitorNextCheckAt, monitorWakeRequestedAt, monitorLastTriggeredAt, monitorAttemptCount, monitorNotes,
  monitorScheduledBy, startedAt, completedAt, cancelledAt, archivedAt, archivedByActorType,
  ancestors, blockedBy, blocks, relatedWork, referencedIssueIdentifiers, interruption{…},
  blockerAttention{…}, reviewAttention{…}, createdAt/updatedAt.
- comment: id, companyId, issueId, authorAgentId, authorUserId, onBehalfOfUserId, authorType,
  createdByRunId, origin, body, presentation, metadata{version,authorizationReason,sections},
  clientRequestId, kvLabels, schemaBlocks, noSync, deletedAt/…, createdAt, updatedAt.
  isFromMe и wakeCommentId в комментарии НЕТ (см. §4.2).
- run: runId, runtimeMode, wakeupRequestId, wakeCommentId, wakeCommentIds[], contextCommentId,
  contextIssueId, status, livenessState, livenessReason, agentId, adapterType, startedAt, finishedAt,
  createdAt, invocationSource, errorCode, error, failureCause, usageJson{inputTokens,outputTokens,…},
  resultJson{stopReason,timeoutFired,timeoutSource,timeoutConfigured,effectiveTimeoutSec},
  retryOfRunId, scheduledRetryAt, scheduledRetryAttempt, scheduledRetryReason, retriedBy{kind,summary},
  continuationAttempt, lastUsefulActionAt, execution{canStop,phase,label,attempt,maxAttempts,
  permittedActions,predecessorRunId,successorRunId,…}, environment{id,name,driver},
  environmentLease{id,status,leasePolicy,provider,executionWorkspaceId,acquiredAt,releasedAt}, logBytes.
- activity event: id, companyId, actorType, actorId, actorName, action, entityType, entityId,
  agentId, runId, responsibleUserId, details{}, createdAt.
- skill: id, companyId, folderId, folderPath, key, slug, name, description, sourceType, sourceLocator,
  trustLevel, compatibility, fileInventory[], sharingScope, publicShareToken (СЕКРЕТ), currentVersionId,
  attachedAgentCount, editable, editableReason, sourceLabel, sourceBadge.
- secret-meta: id, companyId, scope, systemPurpose, ownerUserId/AgentId/ProjectId/PluginId,
  userSecretDefinitionId, key, name, provider, status, managedMode, externalRef, providerConfigId,
  providerMetadata, latestVersion, description, lastResolvedAt, lastRotatedAt, referenceCount.
  Value-подобных ключей нет.

## 3. Enum'ы (факты, расширены CT-2/CT-3)

- issue.status: **backlog, todo, in_progress, in_review, done, blocked, cancelled** (7 значений, из validation-ошибки CT-2). Дефолт при создании = backlog. priority {medium}; visibility {open}; scope {board}; workMode {standard}; originKind {manual}.
- agent.status {idle, paused}; lifecycleState {ready, verifying}; role {ceo, general} (U-07).
- run.status {succeeded}; livenessState {completed}; execution.phase {completed};
  runtimeMode {legacy}; invocationSource {automation}; resultJson.stopReason {completed}.
- comment.authorType {agent, user, system}; comment.origin {comment}.
- skill.sourceType {local_path, managed, catalog}; sourceBadge {paperclip, catalog};
  trustLevel {markdown_only, assets, scripts_executables}; sharingScope {company}.
- lease.status {released}; leasePolicy {ephemeral}; provider/driver {local}; providerType {local_fs};
  workspace mode {shared_workspace}; strategyType {project_primary}; preference {reuse_existing}.
- activity.action: issue.inbox_archived, issue.read_marked, issue.updated, issue.recovery_action_resolved,
  issue.comment_added, issue.disposition_repair_escalated, issue.disposition_repair_scheduled,
  issue.scheduled_retry_retry_now, agent.resumed, agent.paused, agent.lifecycle_retried,
  environment.lease_acquired, environment.lease_released, cost.reported.

## 4. Механизмы

4.1 checkout/claim (факт CT-3): серверная поверхность — `POST /api/issues/{id}/checkout` с телом
  `{agentId: string, expectedStatuses: string[]}`. Поля claim* на issue (claimEpoch, claimHolderAgentId,
  claimLeasedAt, claimLeaseExpiresAt, claimAttemptCount) — **read-only** для прямого PATCH (PATCH принят
  200, но значения не записались). Управляются только через checkout-эндпоинт. Мост не может подделать
  claim вручную. Для реального теста checkout нужен JWT агента (CT-6).

4.2 wake-цепочка: wake request → run.wakeupRequestId; комментарий-триггер → run.wakeCommentId /
  wakeCommentIds[] / contextCommentId. GET-поверхности wake-запросов нет (U-03). Идемпотентность wake
  проверяется уникальностью wakeCommentId по ранам (CT-7). isFromMe = (authorAgentId === PAPERCLIP_AGENT_ID).

4.3 ретраи: автосретраи Paperclip (execution.maxAttempts=3, scheduledRetryReason=issue_disposition_repair,
  retriedBy.kind=automatic, predecessorRunId/successorRunId) ПЛЮС наш watchdog ≤2 → риск умножения ранов.
  Правило координации (модуль watchdog, микрофаза 2): перед реанимацией смотреть retryOfRunId/predecessorRunId.

4.4 executionWorkspace: cwd = C:\Users\shyri\.paperclip\instances\default\isolated-workspaces\{companyId}\{issueId};
  lease ephemeral, acquired/released на ран. Песочница моста workspace\<ISSUE_KEY> — отдельный слой.
  Наследование cwd дочерним тикетом — свойство рана (environmentLease.executionWorkspaceId), не тикета.
  U-04 переносится на уровень рана → CT-4.

4.5 идентификаторы: identifier = {issuePrefix}-{issueCounter}; counter компании = 14 на момент проб.

4.6 bundled vs company skills: bundled = sourceBadge "paperclip" / folderPath "bundled/…" / editable false
  (+editableReason); company = sourceType "managed", editable true. Инвариант 3 enforce по этим полям;
  поле `source` из словаря §15 — опровергнуто.

4.7 секреты: GET отдаёт только метаданные; инъекция имён в env process-агента → U-05, мишень CT-6.

4.8 телеметрия продукта: feedbackDataSharingEnabled=false — факт; хвост P1 закрыт.

4.9 Trust-профиль скиллов (факт CT-1d): наши три company-скилла (sourceType: managed, editable: true) —
  deep-reasoning-architect, universal-web-architect, universal-bot-engineer — все имеют trustLevel:
  markdown_only. Это совпадает с хартией: скилл = инструкция, не исполняемый код.
  Риск-факт: bundled-скилл `paperclip` имеет trustLevel: scripts_executables; `complain` и `suggestion-box`
  — assets. Ни один из них не прикрепляется к ролям роя без ручного ревью.

4.10 Гранты агента (факт CT-1d, снято с Alias-frontend, role=ceo): 15 грантов: agents:configure,
  agents:read, agents:suggest-changes, audit:view_agent_actions, inbox:manage (scope={responsibleUserOnly:true}),
  skills:create, skills:suggest-changes, tasks:assign, tasks:assign_scope (scope={subtreeRootAgentId:<agentId>}),
  tasks:manage_active_checkouts, tools:manage_connections, tools:manage_profiles, tools:manage_runtime,
  tools:use, tools:view_audit. canAssignTasks: true, taskAssignSource: "ceo_role". Матрица привилегий
  роя по-прежнему живёт в коде моста (хартия 10); гранты API — справочные, не источник безопасности.

4.11 Status-arbiter (факт CT-2): переходы статусов через PATCH /api/issues/{id} {status}. Правила отказа:
  - in_progress требует assignee (422).
  - blocked требует unresolved blockers / pending interaction / unblockDescriptor (422).
  - bogus-статус → 400 validation с полным enum в details[].values.
  Остальные переходы без assignee свободны (наблюдённые пары).

4.12 statusVersion (факт CT-2): инкремент на каждый принятый PATCH, включая no-op (todo→todo: v0→1).
  Не детектор изменений. Правило моста: read-before-write, иначе плодит версии и activity-шум.

4.13 Status-arbiter: done не терминален (факт CT-3): переходы из done работают:
  done→todo→backlog→in_review→cancelled→done. Правило хартии «done — только дети» переформулируется:
  done можно reopen'уть, но мост не должен делать это автоматически без явного wake. Фундамент для CT-7.

4.14 Archive (факт CT-3): маршрут `POST /api/issues/{id}/inbox-archive` → 200. U-12 закрыт.

4.15 ParentId и наследование cwd (факт CT-3): поле parentId работает на уровне тикета. Но
  currentExecutionWorkspace.cwd = null у issue без рана. Наследование cwd — свойство рана
  (environmentLease.executionWorkspaceId), не тикета. U-04 переносится на уровень рана → CT-4.

4.16 Offset-пагинация (факт CT-2): offset игнорируется (limit=2&offset=2 вернул тот же первый элемент,
  что limit=2). Пагинация = только limit. Interim-правило U-08: читать всё + реверсить; риск при
  тысячах записей.

## 5. Отклонения стенда от хартии (known, плановые)

- maxConcurrentRuns=20 у всех агентов (хартия: 1) → Фаза 3.
- heartbeat enabled=false (хартия: удлинённый heartbeat) → Фаза 3.
- Ростер: Alias-frontend (role=ceo), Alias-Director-General (ceo), Atlas-CSS (general, paused, verifying);
  агента Bot-Engineer нет; скилла audit-reviewer нет → Фаза 3.
- archived+done issue виден в дефолтном списке → мусорные CT- issue тоже останутся видимыми;
  уборка = закрытие/архив по матрице CT-2.

## 6. Unknowns → временное правило + назначенный тест

| # | Unknown | Временное правило (запрещённое допущение) | Тест |
|---|---|---|---|
| U-02 | семантика checkout-конфликта (два рана на один тикет) | на claim не полагаться; один ран гарантируем своей очередью + gpu-lock | CT-3 (JWT агента) |
| U-03 | POST-поверхность wake и имя wake-события в activity | мост не зовёт wake до доказательства | CT-5/CT-7 |
| U-04 | наследование cwd дочерним раном | delegate передаёт parent cwd явно в теле child-тикета | CT-4 (уровень рана) |
| U-05 | имена секретов в env process-агента | мост читает только то, что передал адаптер; имён не угадывает | CT-6 |
| U-06 | поверхность логов рана (logBytes>0, маршрута нет) | мост ведёт собственные логи | боковой зонд CT-2 |
| U-07 | полный enum role | маппинг ролей в мосту по name/urlKey, не по role | Фаза 3 |
| U-08 | пагинация списков сверх limit (offset/cursor) | читать без limit и реверсить; риск при тысячах записей | факт: offset игнорируется |

Закрытые: U-01 (enum статусов — факт), U-09 (гранты — факт), U-10 (trustLevel — факт), U-11 (scope грантов — факт), U-12 (archive — факт), U-13 (reopen из done — факт).

## 7. Запрещённые допущения (явный список)

1. Query-скоуп companyId. 2. Скоуп-детали маршрутов. 3. ASC-порядок от API. 4. isFromMe/wakeCommentId
   на комментарии. 5. Поле skill.source. 6. Detail-маршрут рана. 7. GET wake. 8. maxConcurrentRuns=1
   на стенде. 9. Телеметрия включена. 10. cwd рана == песочница моста. 11. ASC у runs. 12. Offset-пагинация.
   13. Клиентская запись claim-полей через PATCH. 14. Терминальность done.

## 8. Гигиена

- Мусорные тикеты: префикс CT-; после проб закрыть/архивировать по матрице CT-2.
- Все probes до CT-2 — строго GET; write-пробы начинаются с CT-2 и только на CT- тикетах.
- Cleanup в finally: done + inbox-archive.