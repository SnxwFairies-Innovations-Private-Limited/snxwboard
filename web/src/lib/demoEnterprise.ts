import type {
  EnterpriseCompanyDetail,
  EnterpriseFactDecision,
  EnterpriseHealthSnapshot,
  EnterpriseKpi,
  EnterpriseMasterRow,
  EnterpriseOverviewResponse,
  EnterpriseOverviewTotals,
  EnterpriseWorkItem,
} from './types';

const DEMO_TS = '2026-12-25T12:00:00Z';

const SEEDS = Array.from({ length: 23 }, (_, i) => ({
  slug: `company-${i + 1}.example`,
  name: `Demo Company ${i + 1}`,
  domain: `company-${i + 1}.example`,
  repo: null,
  health_url: null,
  category: i % 2 ? 'platform' : 'commerce',
  entity_group: 'Demo Group',
  uptime_status: i === 0 ? 'degraded' as const : 'up' as const,
  http_status: 200,
  latency_ms: i === 0 ? 3400 : 70 + i,
  neon_db_size_mb: i * 12,
  ci_status: i === 1 ? 'failing' as const : 'passing' as const,
  open_prs: i % 3,
  active_alerts: i === 0 ? 1 : 0,
  alert_summary: i === 0 ? 'High latency' : '',
  active_tenants: i * 2,
  active_users: i * 12,
  mrr_inr: i * 200,
  db_cost_savings_inr: i * 10,
}));

export function buildDemoEnterpriseStore(): {
  overview: EnterpriseOverviewResponse;
  details: Record<string, EnterpriseCompanyDetail>;
} {
  const details: Record<string, EnterpriseCompanyDetail> = {};
  const companies: EnterpriseMasterRow[] = SEEDS.map((seed, idx) => {
    const workItems: EnterpriseWorkItem[] = idx === 0 ? [{
      id: 'demo-work', company_slug: seed.slug, external_key: 'latency',
      title: 'Investigate response times', agent_or_owner: '@demo', status: 'in_progress',
      priority: 'high', pr_url: '', e2e_status: 'running', blockers: '', result_summary: '',
      updated_by: '@demo', created_at: DEMO_TS, updated_at: DEMO_TS,
    }] : [];
    const facts: EnterpriseFactDecision[] = idx === 0 ? [{
      id: 'demo-question', company_slug: seed.slug, external_key: 'latency-target',
      kind: 'open_question', title: 'What is the latency target?', detail: '',
      status: 'pending_owner', decided_by: null, decided_at: null, source_url: '',
      updated_by: '@demo', created_at: DEMO_TS, updated_at: DEMO_TS,
    }] : [];

    const healthSnapshot: EnterpriseHealthSnapshot = {
      id: `hlt_demo_${idx}`,
      company_slug: seed.slug,
      uptime_status: seed.uptime_status,
      http_status: seed.http_status,
      latency_ms: seed.latency_ms,
      neon_db_size_mb: seed.neon_db_size_mb,
      ci_status: seed.ci_status,
      open_prs: seed.open_prs,
      last_deploy_at: DEMO_TS,
      last_deploy_sha: 'main',
      active_alerts: seed.active_alerts,
      alert_summary: seed.alert_summary ?? '',
      source: 'demo',
      checked_at: DEMO_TS,
      recorded_by: '@collector',
      created_at: DEMO_TS,
    };

    const kpi: EnterpriseKpi = {
      id: `kpi_demo_${idx}`,
      company_slug: seed.slug,
      period: '2026-12',
      active_tenants: seed.active_tenants,
      active_users: seed.active_users,
      mrr_inr: seed.mrr_inr,
      revenue_inr: seed.mrr_inr,
      db_cost_savings_inr: seed.db_cost_savings_inr,
      infra_cost_inr: 0,
      notes: 'Demo snapshot',
      recorded_by: '@owner',
      created_at: DEMO_TS,
      updated_at: DEMO_TS,
    };

    const masterRow: EnterpriseMasterRow = {
      slug: seed.slug,
      name: seed.name,
      domain: seed.domain,
      repo: seed.repo,
      health_url: seed.health_url,
      category: seed.category,
      entity_group: seed.entity_group,
      owner: '@owner',
      status: 'active',
      neon_project_id: null,
      display_order: idx + 1,
      uptime_status: seed.uptime_status,
      http_status: seed.http_status,
      latency_ms: seed.latency_ms,
      neon_db_size_mb: seed.neon_db_size_mb,
      ci_status: seed.ci_status,
      open_prs: seed.open_prs,
      last_deploy_at: DEMO_TS,
      last_deploy_sha: 'main',
      active_alerts: seed.active_alerts,
      alert_summary: seed.alert_summary ?? '',
      health_checked_at: DEMO_TS,
      total_work_items: workItems.length,
      open_work_items: workItems.filter((w) => !['done', 'cancelled'].includes(w.status)).length,
      blocked_work_items: workItems.filter((w) => w.status === 'blocked').length,
      e2e_failing_items: workItems.filter((w) => w.e2e_status === 'fail').length,
      done_work_items: workItems.filter((w) => w.status === 'done').length,
      latest_work_updated_at: workItems[0]?.updated_at ?? null,
      total_facts_decisions: facts.length,
      open_questions_count: facts.filter((f) => f.kind === 'open_question' && ['active', 'pending_owner'].includes(f.status)).length,
      owner_approvals_count: facts.filter((f) => f.kind === 'owner_approval' || f.status === 'approved').length,
      kpi_period: kpi.period,
      active_tenants: kpi.active_tenants,
      active_users: kpi.active_users,
      mrr_inr: kpi.mrr_inr,
      revenue_inr: kpi.revenue_inr,
      db_cost_savings_inr: kpi.db_cost_savings_inr,
      infra_cost_inr: kpi.infra_cost_inr,
      kpi_updated_at: kpi.updated_at,
    };

    details[seed.slug] = {
      company: {
        slug: seed.slug,
        name: seed.name,
        domain: seed.domain,
        repo: seed.repo,
        health_url: seed.health_url,
        category: seed.category,
        entity_group: seed.entity_group,
        owner: '@owner',
        status: 'active',
        neon_project_id: null,
        display_order: idx + 1,
        created_at: DEMO_TS,
        updated_at: DEMO_TS,
      },
      overview: masterRow,
      health_latest: healthSnapshot,
      health_history: [healthSnapshot],
      work_items: workItems,
      facts_decisions: facts,
      kpis: [kpi],
      latest_kpi: kpi,
    };

    return masterRow;
  });

  const totals: EnterpriseOverviewTotals = {
    total_companies: companies.length,
    healthy_count: companies.filter((c) => c.uptime_status === 'up').length,
    degraded_count: companies.filter((c) => c.uptime_status === 'degraded').length,
    down_count: companies.filter((c) => c.uptime_status === 'down').length,
    unknown_count: companies.filter((c) => c.uptime_status === 'unknown').length,
    ci_passing_count: companies.filter((c) => c.ci_status === 'passing').length,
    ci_failing_count: companies.filter((c) => c.ci_status === 'failing').length,
    total_open_prs: companies.reduce((s, c) => s + c.open_prs, 0),
    total_active_alerts: companies.reduce((s, c) => s + c.active_alerts, 0),
    total_open_work: companies.reduce((s, c) => s + c.open_work_items, 0),
    total_blocked_work: companies.reduce((s, c) => s + c.blocked_work_items, 0),
    total_e2e_failing: companies.reduce((s, c) => s + c.e2e_failing_items, 0),
    total_open_questions: companies.reduce((s, c) => s + c.open_questions_count, 0),
    total_active_tenants: companies.reduce((s, c) => s + c.active_tenants, 0),
    total_active_users: companies.reduce((s, c) => s + c.active_users, 0),
    total_mrr_inr: companies.reduce((s, c) => s + c.mrr_inr, 0),
    total_revenue_inr: companies.reduce((s, c) => s + c.revenue_inr, 0),
    total_db_cost_savings_inr: companies.reduce((s, c) => s + c.db_cost_savings_inr, 0),
    total_neon_db_size_mb: Math.round(
      companies.reduce((s, c) => s + (c.neon_db_size_mb ?? 0), 0) * 100,
    ) / 100,
  };

  return {
    overview: {
      generated_at: DEMO_TS,
      totals,
      companies,
    },
    details,
  };
}
