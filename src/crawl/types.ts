/** Crawl type labels — same values as Geek-Crawler v1; this repo does not call v1. */
export const CrawlTypes = {
  /**
   * Partner competitors: rivals of the tools the operator partners with (Jeff, 2026-10-14). Not
   * rivals of the operator's own business; those are ConsultancyCompetitors.
   */
  Competitors: 'competitors',
  Partner: 'partner',
  /** Geography — local SEO pages. NOT the operator's own site; that is ProjectSite. */
  Local: 'local',
  /** The operator's own site. Source of the site hierarchy that grounds generation. */
  ProjectSite: 'project-site',
  /**
   * A rival IT consultancy (Jeff, 2026-10-14). The ones that belong in this list are in three South
   * Florida counties, Palm Beach (West Palm Beach), Broward and Miami-Dade; nothing checks where a
   * site is. Not `competitors`, which is the partners' rivals a Content Creator project researches.
   */
  ConsultancyCompetitors: 'consultancy-competitors',
  /**
   * A Geek-Receptionist client's own website (Jeff, 2026-11-21: "needs a crawl type = Receptionist"). It is the pages the client's
   * receptionist answers callers from, so it is the client's own site, never partner or competitor evidence and never the
   * operator's own site (ProjectSite). Content Creator resolves runs by an exact type, so a receptionist crawl is never read as either.
   */
  Receptionist: 'receptionist',
  /**
   * A prospect bought from Apollo.io (Jeff, 2026-11-23: "apollo crawl type = prospect"): a business the operator may sell to, crawled
   * so its own words are on hand. It is a third party's site, so it is crawled exactly like a partner, but it is never partner,
   * competitor or own-site evidence, and Content Creator resolves runs by an exact type, so a prospect crawl is never read as any of them.
   */
  Prospect: 'prospect',
  /**
   * One news article verified by Geek-News-Aggregator (geek-news-aggregator.md, M3). A news run is its seed page and nothing
   * else: no sitemap, no link followed. Only the `news` command starts it, with the article's batch and source; `crawl` and the
   * API refuse it, and GeekAPI refuses a news run without both.
   */
  News: 'news',
} as const;

export type CrawlType = (typeof CrawlTypes)[keyof typeof CrawlTypes];

const ALLOWED = new Set<string>(Object.values(CrawlTypes));

/** Accepted values, for error messages and UI lists. Derived, never hand-written. */
export const CRAWL_TYPE_VALUES: readonly CrawlType[] = Object.values(CrawlTypes);

export function parseCrawlType(value: string | undefined): CrawlType {
  const v = (value ?? CrawlTypes.Partner).toLowerCase();
  if (!ALLOWED.has(v)) {
    throw new Error(`Invalid crawlType "${value}". Use: ${CRAWL_TYPE_VALUES.join(' | ')}`);
  }
  return v as CrawlType;
}
