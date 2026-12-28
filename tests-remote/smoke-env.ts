/**
 * Conta da fumaça remota (PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7, regras 1 e 5).
 *
 * As três variáveis vêm só do ambiente da sessão: nada de `.env` nem `dotenv`,
 * porque a senha nunca vai para arquivo. A config e o spec leem por aqui.
 */
export interface SmokeEnv {
  /** Endereço do front implantado, sem barra no fim. */
  url: string;
  email: string;
  password: string;
}

const NAMES = ['SMOKE_URL', 'SMOKE_EMAIL', 'SMOKE_PASSWORD'] as const;

export function readSmokeEnv(): SmokeEnv {
  const missing = NAMES.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `Faltam as variáveis ${missing.join(', ')}. Defina SMOKE_URL, SMOKE_EMAIL e SMOKE_PASSWORD na sessão ` +
        '(docs/runbooks/fumaca-pos-deploy.md §3); a senha nunca vai para arquivo.',
    );
  }
  return {
    url: process.env.SMOKE_URL!.trim().replace(/\/+$/, ''),
    email: process.env.SMOKE_EMAIL!.trim(),
    password: process.env.SMOKE_PASSWORD!,
  };
}
