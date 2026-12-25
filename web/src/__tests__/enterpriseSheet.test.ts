/** @vitest-environment happy-dom */
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { EnterpriseSheetView } from '../components/EnterpriseSheetView';
import { buildDemoEnterpriseStore } from '../lib/demoEnterprise';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('EnterpriseSheetView', () => {
  it('renders Master Overview with all 23 enterprise companies and neutralizes XSS payloads', () => {
    const store = buildDemoEnterpriseStore();
    const xssOverview = {
      ...store.overview,
      companies: [
        {
          ...store.overview.companies[0]!,
          name: '<script>alert(1)</script> CCTV ERP',
        },
        ...store.overview.companies.slice(1),
      ],
    };

    const html = renderToStaticMarkup(
      createElement(EnterpriseSheetView, {
        overview: xssOverview,
        companyDetails: store.details,
        loadingCompanySlug: null,
        onRefreshOverview: vi.fn(async () => undefined),
        onSelectCompany: vi.fn(async () => undefined),
        onRecordHealth: vi.fn(async () => undefined),
        onUpsertWork: vi.fn(async () => undefined),
        onUpsertFact: vi.fn(async () => undefined),
        onUpsertKpi: vi.fn(async () => undefined),
      }),
    );

    expect(html).toContain('Enterprise Single Source of Truth');
    expect(html).toContain('Master Overview (23)');
    expect(html).toContain('company-1.example');
    expect(html).toContain('company-23.example');
    expect(html).not.toContain('<script>');
  });

  it('switches to a company tab and renders all 4 structured tables', async () => {
    const store = buildDemoEnterpriseStore();
    const onSelectCompany = vi.fn(async () => undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        createElement(EnterpriseSheetView, {
          overview: store.overview,
          companyDetails: store.details,
          loadingCompanySlug: null,
          onRefreshOverview: vi.fn(async () => undefined),
          onSelectCompany,
          onRecordHealth: vi.fn(async () => undefined),
          onUpsertWork: vi.fn(async () => undefined),
          onUpsertFact: vi.fn(async () => undefined),
          onUpsertKpi: vi.fn(async () => undefined),
        }),
      );
    });

    const filter = container.querySelector('input[aria-label="Filter companies"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, 'company-23.example');
      filter.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody')?.textContent).toContain('company-23.example');

    const snxwTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((btn) =>
      (btn.textContent ?? '').includes('company-1.example'),
    );
    expect(snxwTab).toBeTruthy();

    await act(async () => {
      snxwTab!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(onSelectCompany).toHaveBeenCalledWith('company-1.example');
    const text = container.textContent ?? '';
    expect(text).toContain('1. Live Health & Infra');
    expect(text).toContain('2. Work & Progress');
    expect(text).toContain('3. Ultimate Facts & Decisions');
    expect(text).toContain('4. Investor & Business KPIs');
    expect(text).toContain('What is the latency target?');

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
