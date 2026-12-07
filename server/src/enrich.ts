import PQueue from 'p-queue';
import { http } from './http.js';
import { websiteDomain, primaryPhone } from './dedup.js';
import type { Lead } from './types.js';

/**
 * Optional website enricher. For a lead that has a website but is missing an
 * email and/or phone, it fetches ONLY that business's own site (homepage +
 * common contact pages) and extracts a public contact email and phone. This is
 * compliant: we read the business's own public website, not a third-party
 * directory — and it fills the gaps the map sources leave.
 */

// Dedicated, gentle queue so enrichment never floods a single small site.
const enrichQueue = new PQueue({ concurrency: 3, interval: 1000, intervalCap: 5 });

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

// Emails we never want (image/tracking/placeholder noise).
const JUNK_EMAIL =
  /(sentry|example\.|domain\.(com|ru)|yourdomain|your-?email|email@email|test@|noreply|no-reply|\.(png|jpe?g|gif|webp|svg|css|js)$|wixpress|@2x|u002|@sentry|mysite|@(opencart|1c-bitrix|bitrix24|wordpress|tilda|joomla|insales|ucoz|nethouse|wix|jquery|w3)\.)/i;

/** Fallback paths, tried when the homepage doesn't link to a contact page. */
const FALLBACK_PATHS = ['/contacts', '/contact', '/kontakty', '/contacts/', '/about', '/o-kompanii', '/company'];

/** Link text / href that points at a contacts-like page. */
const CONTACT_LINK = /(contact|kontakt|контакт|about|o-kompanii|о компании|о нас|rekvizit|реквизит|company|svyaz|связ)/i;

const MAX_PAGES = 7;

/** Decode Cloudflare's email protection (data-cfemail="hex"). */
function decodeCfEmail(hex: string): string | undefined {
  try {
    const key = parseInt(hex.slice(0, 2), 16);
    let out = '';
    for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
    return out;
  } catch {
    return undefined;
  }
}

/** Pull every email-looking string from raw HTML, including common obfuscations. */
function emailsFromHtml(html: string): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/data-cfemail="([0-9a-f]+)"/gi)) {
    const e = decodeCfEmail(m[1]);
    if (e) found.push(e);
  }
  for (const m of html.matchAll(/\/cdn-cgi\/l\/email-protection#([0-9a-f]+)/gi)) {
    const e = decodeCfEmail(m[1]);
    if (e) found.push(e);
  }
  for (const m of html.matchAll(/mailto:([^"'?>\s]+)/gi)) {
    try {
      found.push(decodeURIComponent(m[1]));
    } catch {
      found.push(m[1]);
    }
  }
  const text = html
    .replace(/&#64;|&#x40;|&commat;/gi, '@')
    .replace(/&#46;|&#x2e;|&period;/gi, '.')
    .replace(/\s*[\[(]\s*(at|собака)\s*[\])]\s*/gi, '@')
    .replace(/\s*[\[(]\s*(dot|точка)\s*[\])]\s*/gi, '.');
  found.push(...(text.match(EMAIL_RE) ?? []));
  return found;
}

function pickBestEmail(candidates: string[], siteDomain?: string): string | undefined {
  const cleaned = candidates
    .map((e) => e.trim().toLowerCase().replace(/^[.\-_]+|[.\-_]+$/g, ''))
    .filter((e) => e.length <= 100 && /^[^@]+@[^@]+\.[a-z]{2,}$/.test(e) && !JUNK_EMAIL.test(e));
  if (cleaned.length === 0) return undefined;
  const unique = [...new Set(cleaned)];
  // Prefer an email on the business's own domain.
  if (siteDomain) {
    const own = unique.filter((e) => e.split('@')[1]?.endsWith(siteDomain));
    if (own.length) return own.find((e) => /^(info|sales|office|mail|zakaz|order|opt|shop)@/.test(e)) ?? own[0];
  }
  // Otherwise prefer common business inbox prefixes.
  const preferred = unique.find((e) => /^(info|sales|office|mail|zakaz|order|opt|shop)@/.test(e));
  return preferred ?? unique[0];
}

interface SiteContacts {
  email?: string;
  phone?: string;
}

async function getHtml(url: string): Promise<string | undefined> {
  try {
    const res = await http.get<string>(url, {
      responseType: 'text',
      timeout: 10_000,
      maxRedirects: 5,
      headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'ru,en;q=0.8' },
      validateStatus: () => true,
    });
    if (typeof res.data !== 'string' || res.status >= 400) return undefined;
    return res.data;
  } catch {
    return undefined;
  }
}

/** Same-site links on the page that look like contacts/about pages. */
function contactLinks(html: string, base: string, domain: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1];
    const label = m[2].replace(/<[^>]+>/g, ' ');
    if (!CONTACT_LINK.test(href) && !CONTACT_LINK.test(label)) continue;
    if (/^(mailto|tel|javascript):/i.test(href)) continue;
    try {
      const u = new URL(href, base + '/');
      if (u.hostname.replace(/^www\./, '') !== domain) continue;
      out.push(u.toString().replace(/\/$/, ''));
    } catch {
      /* ignore */
    }
  }
  return out;
}

async function fetchContactsFromSite(website: string, countryCode?: string): Promise<SiteContacts> {
  const domain = websiteDomain(website);
  if (!domain) return {};
  let base = /^https?:\/\//.test(website) ? new URL(website).origin : `https://${domain}`;

  const emails: string[] = [];
  const phones: string[] = [];

  const scan = (html: string) => {
    emails.push(...emailsFromHtml(html));
    // Phones: tel: links are reliable (the site's own click-to-call).
    for (const m of html.matchAll(/tel:([+\d()\s-]{7,})/gi)) {
      const norm = primaryPhone(m[1], countryCode);
      if (norm) phones.push(norm);
    }
  };

  // Homepage first (fall back to http:// if https fails).
  let home = await getHtml(website.startsWith('http') ? website : base);
  if (!home && base.startsWith('https://')) {
    base = base.replace('https://', 'http://');
    home = await getHtml(base);
  }
  if (!home) return {};
  scan(home);

  const queue = [...new Set([...contactLinks(home, base, domain), ...FALLBACK_PATHS.map((p) => base + p)])];
  const seen = new Set<string>([base, website]);
  let pages = 1;
  for (const url of queue) {
    if (pickBestEmail(emails, domain) && phones.length) break;
    if (pages >= MAX_PAGES) break;
    if (seen.has(url)) continue;
    seen.add(url);
    const html = await getHtml(url);
    pages += 1;
    if (html) scan(html);
  }
  return { email: pickBestEmail(emails, domain), phone: phones[0] };
}

/**
 * Enrich a lead (returns a new object). Fills a missing email and/or phone from
 * the business's own website. No-op if it has no website, or already has both.
 */
export async function enrichLead(lead: Lead, countryCode?: string): Promise<Lead> {
  if (!lead.website || (lead.email && lead.phone)) return lead;
  const found = await enrichQueue.add(() => fetchContactsFromSite(lead.website!, countryCode));
  if (!found) return lead;
  return {
    ...lead,
    email: lead.email ?? found.email,
    phone: lead.phone ?? found.phone,
  };
}
