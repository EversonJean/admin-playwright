/**
 * Áreas do menu do Gestor que a fumaça remota abre (PLANO-COBERTURA-DOS-CENARIOS-DE-TESTE §7, regra 2).
 *
 * Uma por item de topo de `NAV_SECTIONS` (admin-frontend `core/layout/nav-items.ts`)
 * que o Gestor vê (`Permissions.ForRole(UserRole.Manager)` no back): a primeira
 * de lista ou painel, na rota final (o Início é `/app`, não o alias `/app/home`).
 * Nunca formulário (`/new`, `new-*`, `/budgets/quick`) nem detalhe de festa.
 * `ready` é um `data-testid` que o template mostra sempre, fora de `@if`.
 *
 * Fora, pelo perfil: "Auditoria" (`auditlogs.read`) e as telas de plano e
 * fatura (`billing.read`); "Plano & assinatura" entra pelo "Uso de IA".
 * [DECISAO] Eventos entra pela "Lista" e não pela "Torre de controle", e
 * Configurações pela "Empresa" e não pela "Configuração da empresa": as duas
 * primeiras não têm `data-testid` fora de `@if`, e a fumaça não muda o front.
 * Central de ajuda entra pela "Documentação": o "Assistente" é conversa, não lista.
 * O "Assistente de IA" entra pela conversa (`/app/ai/chat`) porque é a única tela
 * desse item de topo; abrir não grava (só o `GET /api/ai/chat/capabilities`; a
 * conversa só sai no envio da pergunta, que a fumaça não faz).
 * `addOn` é o add-on de `ENTITLEMENT_GATES` (`shared/guards/entitlement-gates.ts`)
 * que a rota exige, para a mensagem de área bloqueada.
 */
export interface SmokeArea {
  label: string;
  route: string;
  ready: string;
  addOn?: string;
}

export const MANAGER_AREAS: SmokeArea[] = [
  { label: 'Início', route: '/app', ready: 'home-page' },
  { label: 'Painel', route: '/app/dashboard', ready: 'dashboard' },
  { label: 'Assistente de IA', route: '/app/ai/chat', ready: 'ai-chat-thread', addOn: 'feature_ai (IA)' },
  { label: 'Leads', route: '/app/leads', ready: 'leads-kanban', addOn: 'feature_leads (Leads)' },
  { label: 'Orçamentos', route: '/app/budgets/list', ready: 'budgets-list-page' },
  { label: 'Eventos', route: '/app/events/list', ready: 'events-list-page' },
  { label: 'Agenda', route: '/app/schedule/calendar', ready: 'calendar-page' },
  { label: 'Clientes', route: '/app/clients/list', ready: 'clients-list-page' },
  { label: 'Parceiros', route: '/app/partners/list', ready: 'partners-list-page' },
  {
    label: 'Identidades',
    route: '/app/contacts',
    ready: 'contacts-total',
    addOn: 'feature_leads (Leads) ou feature_whatsapp (WhatsApp)',
  },
  {
    label: 'Conversas',
    route: '/app/conversations',
    ready: 'conversations-total',
    addOn: 'feature_whatsapp (WhatsApp) ou feature_conversations (Conversas)',
  },
  { label: 'Mensagens ao cliente', route: '/app/client-messages', ready: 'client-messages-page' },
  { label: 'Contratos', route: '/app/contracts/list', ready: 'contracts-title' },
  { label: 'Modelos', route: '/app/budget-templates/list', ready: 'budget-templates-search' },
  { label: 'Equipe', route: '/app/collaborators/list', ready: 'collaborator-list-page' },
  { label: 'Catálogo', route: '/app/products/list', ready: 'products-list-page' },
  {
    label: 'Equipamentos',
    route: '/app/rentals',
    ready: 'rentals-dashboard-types',
    addOn: 'feature_equipment_rental (Locação de equipamentos)',
  },
  { label: 'Financeiro', route: '/app/finance/receipts', ready: 'receipts-kpi-total-received' },
  { label: 'Plano & assinatura', route: '/app/ai/usage', ready: 'ai-usage-month-nav', addOn: 'feature_ai (IA)' },
  { label: 'Usuários', route: '/app/users/list', ready: 'users-total' },
  { label: 'Perfis & permissões', route: '/app/roles/list', ready: 'roles-to-matrix' },
  { label: 'Configurações', route: '/app/settings/company', ready: 'company-page' },
  { label: 'Central de ajuda', route: '/app/help/docs', ready: 'help-docs-title' },
];
