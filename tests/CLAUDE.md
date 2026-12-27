# tests/

## Papel desta pasta

Specs por área de negócio, numerados como os fluxos de `docs/fluxos/`: `tests/<N>-<area>/<N.M>-<fluxo>.spec.ts`. `0-infra/` guarda os transversais (isolamento multi-tenant, gates de permission e entitlement, idempotência de webhook, invariantes de dinheiro, rejeição de transição de estado, paginação/filtros, health). `fluxos-completos/` encadeia várias áreas.

## Forma de um spec novo

```ts
import { authTest as test, expect } from '../../fixtures/auth.fixture';   // ou tenantTest / twoTenantsTest / superAdminTest
import { smokeRoute } from '../../helpers/smoke';
import { apiCompleteOnboarding, apiCreateClient } from '../../helpers/api-entities';

/**
 * Fluxo: <N.M> — <nome>
 * Diagrama: docs/fluxos/negocio-<N.M>-<nome>.mmd
 */
test.describe('Fluxo <N.M> — <nome>', () => {
  test.beforeEach(async ({ authApi }) => { await apiCompleteOnboarding(authApi); });   // tela do tenant: sem isto cai no assistente

  test('@smoke tela carrega autenticada', async ({ authPage }) => {
    await smokeRoute(authPage, '/app/<rota>', { ready: '<feature>-page' });   // data-testid da raiz do template
  });

  test('@flow cria via API e aparece na listagem', async ({ authApi }) => { const c = await apiCreateClient(authApi); … });

  test('@crud cria via UI e valida no back', async ({ authPage, authApi }) => {
    await authPage.goto('/app/<rota>/new');
    await authPage.getByTestId('<feature>-form-name').fill(`E2E ${Date.now()}`);
    await authPage.getByTestId('<feature>-form-save').click();
    await authPage.waitForURL(/\/app\/<rota>\/list/);
    const res = await authApi.get('/api/<recurso>'); expect(res.ok()).toBe(true);
  });
});
```

- Cabeçalho com número do fluxo e caminho do diagrama.
- Tags: `@smoke` (um por área, caminho crítico), `@flow` (via API), `@crud` (via UI). `npm run test:smoke` filtra `@smoke`.
- Fixture escolhida pelo que o teste prova: `twoTenantsTest` para isolamento; `superAdminTest` para `16-super-admin`.
- Pré-condição via `helpers/api-entities`; se falta helper para a entidade nova, criar lá (padrão `apiCreate{X}` com `expectOk`).
- Dado único por `Date.now()`; nunca depender de dado semeado.
- Integração externa: agir, depois ler `/_control/inbox` do fake com filtro por `tenantId`/`path`.

## Checklist ao criar

1. Número livre na área (ou área nova `<N>-<area>` se não existe). 2. Diagrama `.mmd` em `docs/fluxos/` com o mesmo número e linha em `FLUXOS.md`. 3. `data-testid` no front para tudo que o spec toca. 4. Rodar só o spec novo antes de rodar a área. 5. Cenário de teste manual do fluxo em `docs/cenarios-de-teste/<N>-<area>/` com o MESMO nome do spec (`docs/CLAUDE.md`, "Cenários de teste por fluxo") e a massa dele em `seeds/flows/` (`../seeds/CLAUDE.md`); cada cenário que o spec cobre cita o título do teste na linha Automação. `node .claude/scripts/check-scenarios.js` acusa spec sem cenário e variante `N.M.K` não citada.

## O que NÃO vai aqui

- Teste de componente isolado (spec Karma no front). Chamada a provedor real. Sleep fixo (`waitFor*`).

## Armadilhas

- Criar pré-condição pela UI: lento e frágil; um `getByTestId` renomeado derruba dez specs.
- Assumir formato do envelope na resposta da API: o `authApi` recebe o JSON cru do back (`{ isError, data, errors }`); ler `data`.
- Spec sem `data-testid` novo no front: o seletor por texto quebra na primeira tradução.
- [ALERTA] **Tenant recém-criado cai no assistente de configuração.** O `onboardingGuard` do front (Etapa 109) redireciona para `/app/onboarding` a cada `page.goto` (o "uma vez por sessão" dele reinicia a cada carga de página), e o spec de UI espera um `data-testid` que nunca aparece. Regra: spec de UI do tenant chama `apiCompleteOnboarding(authApi)` no `beforeEach` (`1.3`, `2.x`, `3.1`) ou no teste, antes do primeiro `goto` (`7.x`).
- [ALERTA] **Festa de hoje não nasce por orçamento.** A validade do orçamento fica entre hoje e a véspera da festa (o back mede pela data do tenant), e a véspera da festa de hoje já passou. Crie a festa no futuro e mova a data depois do aceite com `PATCH /api/events/{id}` (`apiPatchEvent`); o `setupAcceptedEvent` já faz isso sozinho quando a véspera cai antes da data UTC de hoje — o que, na sexta das 21:00 à meia-noite de Brasília, desloca também a festa de amanhã, por folga (o produto aceitaria).
- [ALERTA] **Canal WhatsApp é por tenant, e o webhook do fake tem de dizer qual.** O back acha o tenant pelo `phone_number_id` do payload. Use o id que `seedWhatsappChannelDirect` devolve e passe-o em `fakeWhatsApp.triggerWebhook({ phoneNumberId })`. Com o `fake_phone` compartilhado, um spec em outro worker (ou a cópia de um `--repeat`) desligava o canal no meio do teste, e o webhook seguinte caía no tenant alheio com 200 (11.2.1, 2026-10-07). O `mode: 'serial'` só serializa dentro do arquivo.
- [ALERTA] **`fake*.clear()` apaga o inbox dos outros specs.** O fake é um só para todos os workers; o `clear()` do 11.2 apagava o envio que o 17.11 E144 ainda esperava, e o `expect.poll` caía com `null` (e2e do PLANO-ISOLAMENTO, 2026-12-06). Recorte o inbox por `since` e `path`/telefone/`phoneNumberId` únicos do teste, nunca limpe.
- [ALERTA] **`smokeRoute` sem `ready` passava antes de a tela abrir.** Checar URL e ausência de erro logo depois do `goto` roda antes dos guards: o redirect do `onboardingGuard` vinha depois e o teste passava ou caía pela velocidade (Etapa 244). O `ready` é obrigatório e é o `data-testid` da raiz do template (`<feature>-page`; criar no front se faltar); a URL é conferida depois dele, com a rota escapada e ancorada. Rodar a área com `run-tests.js e2e <specs> --repeat 2` pega a dependência de ordem e de banco sujo.
- Asserção por texto contra a tela inteira casa com o nome do tenant de teste, que leva sufixo hex no topo ("Festinha 796403a6"): número solto no regex vai entre `\b` (o `403` do `smokeRoute` derrubou o 9.5 uma vez em quatro, Etapa 244).
- `<mat-tab data-testid>` não chega ao cabeçalho renderizado: aba por `getByRole('tab', { name, exact: true })` (sem `exact`, "Equipe" casa "Roteiro da equipe").
- [ALERTA] **Diálogo fechado continua no DOM durante a animação de saída.** Cancelar o `ConfirmDialog` e abrir outro logo depois deixa dois `confirm-ok`, e o clique cai no strict mode; o resumo do `run-tests.js` mostra só o `waitForResponse: Target page ... closed` que sobra pendente, e o motivo real fica no `error-context.md` (1.8 E96, 2026-12-06). Depois de fechar, `await expect(page.getByTestId('confirm-ok')).toHaveCount(0)` antes de abrir o próximo.
- [ALERTA] **Add-on ou plano gravado por SQL depois do primeiro uso da empresa não vale por até 60 s.** Desde a Etapa 347 (PLANO-PERFORMANCE §3) o back guarda o efetivo de entitlements por empresa e só o invalida quando a gravação passa pelo `SaveChanges`; o `enableFeatureFlagDirect`, o `disableFeatureFlagDirect`, o `forceFeatureFlagOffDirect` e o `setSubscriptionPlanDirect` não passam. O sintoma vem nas duas direções: 403 `Entitlement.NotIncludedInPlan` com o add-on recém-ligado, 200 com o plano recém-trocado para `plan_free` (e2e do PLANO-PERFORMANCE, 2026-12-12). Regra: ligue por SQL no começo do teste, antes de qualquer chamada da empresa (o `setupAcceptedEvent`, o `setupPaidEvent` e quase todo setup de orçamento, festa, locação, estoque ou checkout já leem entitlements; o `apiCompleteOnboarding` e o `apiCreateClient` hoje não leem, mas ligar antes deles não custa nada); a troca de plano depois do uso vai pelo painel, `apiChangeTenantPlanBySuperAdmin` (`helpers/platform-panel.ts`), que invalida e leva junto o add-on gravado por SQL antes dela. Helpers que ligam add-on por SQL por dentro e por isso só valem como a primeira chamada que lê: `setupReservedRental` (`feature_equipment_rental`; com o add-on já ligado no topo, `enableAddOn: false`), `setupDraftContract` e quem o usa (`setupFormalizedContract`, `setupManuallyFormalizedContract`, `setupFormalizedContractWithPlan`: `feature_digital_signature`), `enableWhatsAppFeaturesDirect`, `seedPaymentReminderWhatsApp`/`seedBudgetAcceptedWhatsApp` (`feature_whatsapp`) e `setupHomeStock` (`feature_stock`, que o plano do signup já traz). Na massa (`seeds/`), o `feature(lot, ...)` liga no meio da carga e por isso reaplica o plano pelo painel depois do SQL. Nunca `waitForTimeout` de 60 s nem rota de "limpar cache" no back.
- Snackbar de erro aparece duas vezes por instantes: o `errorInterceptor` global notifica e a feature substitui pela mensagem do tradutor. Localize com `.last()`.
- [ALERTA] **`test.skip(() => condição)` no `describe` é avaliado uma vez por grupo, não por teste.** Num `describe` serial ou com `beforeAll`/`afterAll`, condição que depende da hora vai dentro de cada teste (`test.skip(condição, motivo)` na primeira linha): o grupo que começa antes do horário proibido roda os testes seguintes já dentro dele (FC-45, silêncio das 22h às 8h, 2026-12-27).

## Veja também

Pai: `../CLAUDE.md`. `docs/fluxos/FLUXOS.md`.
