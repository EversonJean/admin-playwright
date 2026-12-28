import { test } from '@playwright/test';
import { MANAGER_AREAS } from './manager-areas';
import { readSmokeEnv } from './smoke-env';
import { checkAccount, openArea, proveWriteGuard, signIn, signOut } from './smoke-steps';
import { guardSummary, installWriteGuard } from './write-guard';

/**
 * Fumaça só de leitura contra o ambiente implantado (PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7).
 * Runbook: docs/runbooks/fumaca-pos-deploy.md. Comando: `npm run smoke:remote`.
 *
 * Um teste só, um login e uma página: cada carga de página renova a sessão por
 * `POST /api/auth/refresh`, que troca o cookie, então nada de `storageState`
 * nem de contexto novo (o cookie antigo levaria a sessão a ser revogada por
 * `RefreshTokenReuseDetected`). Importa só `helpers/smoke.ts` e `tests-remote/`:
 * nada de fixture (signup), `db-helper` (SQL) nem `api-client`.
 */
test('abre cada área do menu do Gestor', async ({ page, context }) => {
  const env = readSmokeEnv();
  console.log(`Fumaça remota em ${env.url} com a conta ${env.email}`);

  const guard = await installWriteGuard(context);
  const failures: string[] = [];
  let signedIn = false;
  try {
    await test.step('prova da trava de escrita', () => proveWriteGuard(page, guard, env.url));
    await test.step('entra e confere a conta', async () => {
      const me = await signIn(page, guard, env);
      signedIn = true;
      await checkAccount(me);
    });
    for (const area of MANAGER_AREAS) {
      await test.step(`${area.label} (${area.route})`, async () => {
        const failure = await openArea(page, guard, area);
        if (failure) failures.push(failure);
      });
    }
  } finally {
    if (signedIn) await test.step('sai da conta', () => signOut(page, guard));
    console.log(guardSummary(guard));
  }

  if (failures.length > 0) throw new Error(`Áreas que falharam (${failures.length}):\n${failures.join('\n')}`);
});
