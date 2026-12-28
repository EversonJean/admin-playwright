import { BrowserContext } from '@playwright/test';

/**
 * Trava de escrita da fumaça remota (PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7,
 * regra 2). Todo pedido da página passa por aqui: leitura segue, escrita é
 * abortada antes de sair e vira falha do passo em curso (`area`).
 */

/** Métodos que não gravam. `OPTIONS` é o preflight de CORS quando a API está em outra origem. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Escritas permitidas, por caminho EXATO: o prefixo `/api/auth/` deixaria
 * passar `signup`, `step-up` e `mfa/disable`.
 */
export const LOGIN_PATH = '/api/auth/login'; // a entrada; contada, uma só por execução
const REFRESH_PATH = '/api/auth/refresh'; // renova a sessão da própria conta a cada carga de página (shared/boot/auth-boot.ts) e só troca o token dela
export const LOGOUT_PATH = '/api/auth/logout'; // encerra a sessão no fim

export interface WriteGuard {
  /** Rota do passo em curso, para a mensagem de falha. */
  area: string;
  logins: number;
  refreshes: number;
  logouts: number;
  blocked: number;
  /** Falhas na ordem em que aconteceram; o passo lê as que nasceram durante ele. */
  failures: string[];
}

export function pathOf(url: string): string {
  return new URL(url).pathname;
}

export function throttledMessage(area: string): string {
  return `O ambiente recusou por limite de requisições (429 em ${area}): espere 1 minuto e rode de novo.`;
}

export function guardSummary(guard: WriteGuard): string {
  return `Trava: entradas=${guard.logins}, renovações=${guard.refreshes}, saídas=${guard.logouts}, barradas=${guard.blocked}`;
}

export async function installWriteGuard(context: BrowserContext): Promise<WriteGuard> {
  const guard: WriteGuard = { area: '', logins: 0, refreshes: 0, logouts: 0, blocked: 0, failures: [] };

  await context.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    if (READ_METHODS.has(method)) return route.continue();

    const path = pathOf(request.url());
    if (method === 'POST' && path === LOGIN_PATH) {
      guard.logins++;
      if (guard.logins === 1) return route.continue();
      guard.blocked++;
      guard.failures.push('Segundo pedido de entrada na mesma execução.');
      return route.abort('blockedbyclient');
    }
    if (method === 'POST' && path === REFRESH_PATH) {
      guard.refreshes++;
      return route.continue();
    }
    if (method === 'POST' && path === LOGOUT_PATH) {
      guard.logouts++;
      return route.continue();
    }

    guard.blocked++;
    guard.failures.push(`A tela ${guard.area} tentou gravar: ${method} ${path}. A fumaça só lê.`);
    return route.abort('blockedbyclient');
  });

  context.on('response', (response) => {
    if (response.status() === 429) guard.failures.push(throttledMessage(guard.area));
  });

  return guard;
}
