import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { crawlProfileFor, sectionQuotasFor } from './crawl-profile.js';
import { CrawlTypes, type CrawlType } from './types.js';
import { MAX_PAGES_PER_SITE } from './crawl-limits.js';

const ALL = Object.values(CrawlTypes) as CrawlType[];

/**
 * Every type but the operator's own sites and the seed-only news type. Derived, so a type added later is held to Partner's
 * settings by these tests without anyone remembering to list it here. News is a single article, not a third party's site
 * crawl, so it has a profile of its own, tested below.
 */
const OWN_SITE_TYPES: readonly string[] = [CrawlTypes.ProjectSite, CrawlTypes.Receptionist];
const NOT_THIRD_PARTY_TYPES: readonly string[] = [...OWN_SITE_TYPES, CrawlTypes.News];
const THIRD_PARTY_TYPES = ALL.filter((t) => !NOT_THIRD_PARTY_TYPES.includes(t));

describe('news profile', () => {
  it('is seed-only: one page, no sitemap, no link followed', () => {
    const news = crawlProfileFor(CrawlTypes.News);
    assert.equal(news.seedOnly, true);
    assert.equal(news.defaultMaxPages, 1);
    assert.equal(news.useSectionQuotas, false);
    assert.equal(sectionQuotasFor(CrawlTypes.News), null);
  });

  it('is the only seed-only type, so no third-party or own-site crawl loses its links', () => {
    for (const t of ALL) {
      assert.equal(crawlProfileFor(t).seedOnly, t === CrawlTypes.News, `${t} seedOnly`);
    }
  });

  it('is a type of its own, never partner, competitor, prospect or own-site evidence', () => {
    assert.equal(CrawlTypes.News, 'news');
    for (const other of [...THIRD_PARTY_TYPES, ...OWN_SITE_TYPES]) {
      assert.notEqual(CrawlTypes.News, other);
    }
  });
});

describe('crawlProfileFor', () => {
  it('gives every third-party type one identical profile', () => {
    // Reversed deliberately on 2026-09-30. The previous rule was that each type must be configured
    // for its own purpose, because an earlier version had collapsed them behind a ternary by
    // accident. Jeff: "All three Content Types are to be the same across the board. No thin slices."
    // A competitor is a partner you are not affiliated with, so it gets a partner's crawl.
    //
    // Jeff, 2026-10-14, adding consultancy-competitors: "Local, competitors,
    // consultancy-competitors, and Partner's have identical settings, if different set to mirror
    // Partner."
    //
    // Jeff, 2026-11-23, adding prospect (a prospect bought from Apollo.io): crawled like a partner.
    //
    // Composition is controlled by EDITORIAL_SHARE now, not by shrinking a type's page budget.
    assert.deepEqual(
      [...THIRD_PARTY_TYPES].sort(),
      [
        CrawlTypes.Competitors,
        CrawlTypes.ConsultancyCompetitors,
        CrawlTypes.Local,
        CrawlTypes.Partner,
        CrawlTypes.Prospect,
      ].sort(),
    );
    const third = THIRD_PARTY_TYPES.map((t) => JSON.stringify(crawlProfileFor(t)));
    assert.equal(new Set(third).size, 1, 'every third-party type must share one profile');
  });

  it('still refuses to let project-site inherit the third-party profile', () => {
    // The structural guarantee survives the collapse: sharing a value is deliberate, inheriting one
    // by accident is what the Record-with-no-fallback exists to prevent.
    assert.notEqual(
      JSON.stringify(crawlProfileFor(CrawlTypes.ProjectSite)),
      JSON.stringify(crawlProfileFor(CrawlTypes.Partner)),
    );
  });

  it('gives a receptionist crawl the project-site profile, because it is a business crawling its own site', () => {
    assert.equal(
      JSON.stringify(crawlProfileFor(CrawlTypes.Receptionist)),
      JSON.stringify(crawlProfileFor(CrawlTypes.ProjectSite)),
    );
    assert.notEqual(
      JSON.stringify(crawlProfileFor(CrawlTypes.Receptionist)),
      JSON.stringify(crawlProfileFor(CrawlTypes.Partner)),
    );
  });

  it('is a type of its own, never partner, competitor or project-site evidence', () => {
    assert.equal(CrawlTypes.Receptionist, 'receptionist');
    for (const other of [CrawlTypes.Partner, CrawlTypes.Competitors, CrawlTypes.Local, CrawlTypes.ProjectSite, CrawlTypes.ConsultancyCompetitors]) {
      assert.notEqual(CrawlTypes.Receptionist, other);
    }
  });

  it('prospect is a third-party type of its own, crawled like a partner and never read as another type', () => {
    assert.equal(CrawlTypes.Prospect, 'prospect');
    assert.ok(THIRD_PARTY_TYPES.includes(CrawlTypes.Prospect));
    assert.equal(JSON.stringify(crawlProfileFor(CrawlTypes.Prospect)), JSON.stringify(crawlProfileFor(CrawlTypes.Partner)));
    for (const other of [CrawlTypes.Partner, CrawlTypes.Competitors, CrawlTypes.Local, CrawlTypes.ProjectSite, CrawlTypes.ConsultancyCompetitors, CrawlTypes.Receptionist]) {
      assert.notEqual(CrawlTypes.Prospect, other);
    }
  });

  it('disables section quotas for the two own-site types only', () => {
    assert.equal(sectionQuotasFor(CrawlTypes.ProjectSite), null);
    assert.equal(sectionQuotasFor(CrawlTypes.Receptionist), null);
    for (const t of THIRD_PARTY_TYPES) {
      const limits = sectionQuotasFor(t);
      assert.ok(limits, `${t} must keep quotas`);
      // /tools is evidence on any site — operator-set to 100.
      assert.equal(limits.get('tools'), 100);
    }
  });

  it('budgets every third-party type exactly like partner: 2,500 pages', () => {
    // Was: "thin slice, must not be budgeted like partner evidence". The 150 and 100 were marked
    // PROPOSED pending operator confirmation and were never confirmed; this is the confirmation,
    // in the other direction.
    const partner = crawlProfileFor(CrawlTypes.Partner).defaultMaxPages;
    assert.equal(partner, 2500);
    for (const t of THIRD_PARTY_TYPES) {
      assert.equal(crawlProfileFor(t).defaultMaxPages, partner, `${t} must match partner`);
    }
  });

  it('leaves depth unlimited where the whole site is the point', () => {
    // project-site means the whole of your own site. A depth cap truncated it to 24% on a real
    // site, because depth is link hops from the seed rather than path segments.
    assert.equal(crawlProfileFor(CrawlTypes.ProjectSite).maxDepth, null);
    assert.equal(crawlProfileFor(CrawlTypes.Partner).maxDepth, null);
  });

  it('caps depth on no crawl type', () => {
    // maxDepth counts link hops from the seed, not path segments, so a cap of 2 dropped exactly the
    // nested product pages this work exists to reach -- /solutions/category/product is three hops
    // behind a nav. The page budget is the guardrail; depth was never the right one.
    for (const t of ALL) {
      assert.equal(crawlProfileFor(t).maxDepth, null, `${t} must not cap depth`);
    }
  });

  it('never proposes a budget above the per-site cap', () => {
    for (const t of ALL) {
      assert.ok(crawlProfileFor(t).defaultMaxPages <= MAX_PAGES_PER_SITE, `${t} exceeds the cap`);
    }
  });

  it('refuses an unknown crawl type rather than inheriting a profile', () => {
    assert.throws(() => crawlProfileFor('made-up' as CrawlType), /No crawl profile/);
  });
});
