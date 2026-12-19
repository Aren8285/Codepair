import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { CompatibilityResultView } from '../src/components/accounts/Compatibility';
import type { CompatibilityResult } from '../src/lib/compatibilityTypes';

const profile = (username: string) => ({username, githubUsername: username, githubUrl: 'https://github.com/' + username});
const data = { from: '2026-06-16', to: '2026-12-16', fetchedAt: 1797421829282, publicRepositories: 0, commits: 0, humanReviews: 0 };
const result: CompatibilityResult = {
  version: 1, status: 'insufficient_evidence', computedAt: data.fetchedAt, score: null, factors: [],
  warnings: ['original-repository metadata missing'], you: profile('sender'), other: profile('teammate'),
  evidence: { you: {...data, publicRepositories: 1, commits: 22}, other: data },
  technology: {languageSimilarity: 0, topicSimilarity: 0, sharedLanguages: [], sharedTopics: []}
};
it('explains previously saved empty comparisons without mislabeling an authenticated profile', () => {
  const html = renderToStaticMarkup(createElement(CompatibilityResultView, {result, shared:true}));
  expect(html).toContain('GitHub authentication successful');
  expect(html).toContain('0<span> / 100');
  expect(html).toContain('Limited public data');
  expect(html).toContain('reviews for @teammate');
  expect(html).toContain('Public commit contributions · 22');
  expect(html).not.toMatch(/original-repository|0% similarity|Not available/);
});
it('preserves a real zero score when the activity is measurable', () => {
  const html = renderToStaticMarkup(createElement(CompatibilityResultView, {result: {...result,status:'ready', score:0, warnings:[], evidence:{...result.evidence,other:{...data,commits:3}}}}));
  expect(html).toContain('0<span> / 100');
  expect(html).not.toContain('Limited public data');
});

it('does not turn a failed GitHub lookup into a zero score', () => {
  const html = renderToStaticMarkup(createElement(CompatibilityResultView, {result: {...result,status:'unavailable'}}));
  expect(html).toContain('Not available');
  expect(html).not.toContain('0<span> / 100');
});
it('keeps existing positive totals', () => {
  const html = renderToStaticMarkup(createElement(CompatibilityResultView, {result: {...result,status:'ready',score:84}}));
  expect(html).toContain('84<span> / 100');
});
