import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VerdictBadge } from '../components/ReviewInbox';
import type { ReviewerVerdict } from '../lib/types';

function render(verdict: ReviewerVerdict | string, reviewer?: string): string {
  return renderToStaticMarkup(
    createElement(VerdictBadge, { verdict: verdict as ReviewerVerdict, reviewer }),
  );
}

describe('VerdictBadge', () => {
  it('renders known verdicts with their labels', () => {
    expect(render('approved', 'Bot')).toContain('Bot: Approved');
    expect(render('warning')).toContain('Reviewer: Warning');
    expect(render('changes_requested')).toContain('Reviewer: Changes Requested');
    expect(render('pending')).toContain('Reviewer: Pending');
  });

  it('falls back to Pending for an unknown verdict instead of throwing', () => {
    expect(() => render('something_new')).not.toThrow();
    expect(render('something_new', 'Bot')).toContain('Bot: Pending');
    expect(render('')).toContain('Reviewer: Pending');
    for (const name of ['constructor', 'toString', '__proto__']) {
      expect(() => render(name)).not.toThrow();
      expect(render(name)).toContain('Reviewer: Pending');
    }
  });
});
