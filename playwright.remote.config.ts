import { defineConfig, devices } from '@playwright/test';
import { readSmokeEnv } from './tests-remote/smoke-env';

/**
 * Fumaça só de leitura contra o ambiente implantado (PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7).
 * `npm run smoke:remote`; runbook em docs/runbooks/fumaca-pos-deploy.md.
 *
 * [PROIBIDO] Importar a `playwright.config.ts` (carrega o `.env`, lê o proxy do
 * front, grava no `%TEMP%`, repete no CI) ou chamar `dotenv`: a conta vem só
 * do ambiente da sessão. Sem `webServer`, sem SQL, sem signup.
 * [PROIBIDO] `trace`/`video` ligados: o trace guarda o valor do campo de senha e
 * os cabeçalhos com o token. Sem `ignoreHTTPSErrors`: certificado inválido no
 * ambiente é falha.
 * `workers: 1` e `retries: 0` sempre: repetir refaz o login, e 20 senhas
 * erradas bloqueiam a conta de vez.
 */
const env = readSmokeEnv();

// [ALERTA] Em toda falha o Playwright grava `error-context.md` com o retrato ARIA
// da página, que leva o valor dos campos, inclusive o de senha (Etapa 461). O
// `_takePageSnapshot` do `playwright/lib/index.js` sai cedo com esta variável;
// os workers herdam o ambiente do processo que carrega a config.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

export default defineConfig({
  testDir: './tests-remote',
  outputDir: './test-results/fumaca-remota',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/fumaca-remota' }]],
  // Um teste só cobre todas as áreas do menu.
  timeout: 15 * 60_000,
  expect: { timeout: 15_000 },

  use: {
    baseURL: env.url,
    trace: 'off',
    video: 'off',
    screenshot: 'only-on-failure',
    serviceWorkers: 'block',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
  },

  projects: [
    {
      name: 'fumaca-remota',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
