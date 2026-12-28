#!/usr/bin/env node
/**
 * Syncs Open Source Contributions into README.md and generates
 * self-hosted GitHub analytics SVG cards in assets/.
 *
 * Zero external dependencies — uses Node 20+ built-in fetch.
 * Auth: reads GITHUB_TOKEN env var (provided automatically in GitHub Actions,
 * or passed locally via `GITHUB_TOKEN=$(gh auth token) node scripts/update-profile.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const USERNAME = process.env.GITHUB_USERNAME || 'mahdikarray';
const MIN_NOTABLE_STARS = 100;
// Repositories excluded from the OSS section (lowercased full names)
const EXCLUDED_REPOS = new Set(['hiveforensics-ai/knolo-core']);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README_PATH = path.join(REPO_ROOT, 'README.md');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');

// Optional domain metadata for known projects to keep descriptions sharp & high-signal
const REPO_METADATA = {
  'redis/node-redis': {
    label: 'Redis Node.js Client',
    focus: 'Socket lifecycle, Sentinel & Cluster Pub/Sub failover, client reliability',
  },
  'recharts/recharts': {
    label: 'Recharts',
    focus: 'Bundle & runtime perf (immer removal, es-toolkit), NODE_ENV builds, CSS calc parsing',
  },
  'supabase/supabase-js': {
    label: 'Supabase JS Client',
    focus: 'Storage byte-range & perf, PostgREST, Auth OAuth, Realtime presence',
  },
  'dreamshiftdev/dreamshift': {
    label: 'Dreamshift',
    focus: 'AI-agent bot handover lifecycle & push notification routing',
  },
  'tauri-apps/tauri': {
    label: 'Tauri',
    focus: 'Wry runtime lock safety & deferred WebContext cleanup (Rust)',
  },
  'hoppscotch/hoppscotch': {
    label: 'Hoppscotch',
    focus: 'cURL URL-protocol inference & local IP regex anchoring',
  },
  'fastify/fastify': {
    label: 'Fastify',
    focus: 'Core 404 router & URL-matching option forwarding',
  },
  'better-auth/better-auth': {
    label: 'Better Auth',
    focus: 'Session & API-key core database error propagation',
  },
  'calcom/cal.diy': {
    label: 'Cal.com',
    focus: 'Design system & autofill theme fidelity',
  },
  'scalar/scalar': {
    label: 'Scalar',
    focus: 'OpenAPI snippet generation escaping & JSON parsing safety',
  },
  'getdozer/dozer': {
    label: 'Dozer',
    focus: 'SQL three-valued NULL semantics in streaming IN-list queries (Rust)',
  },
};

function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  try {
    return execSync('gh auth token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error('GITHUB_TOKEN is not set and `gh auth token` failed.');
  }
}

const TOKEN = getToken();

async function ghFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': `${USERNAME}-profile-sync`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API ${res.status} for ${url}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function ghGraphQL(query, variables = {}) {
  const data = await ghFetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (data.errors?.length) {
    throw new Error(`GraphQL error: ${JSON.stringify(data.errors)}`);
  }
  return data.data;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeMd(str) {
  return String(str).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatStars(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatNumber(n) {
  return Number(n).toLocaleString('en-US');
}

async function fetchExternalPRs() {
  const q = encodeURIComponent(`author:${USERNAME} type:pr -user:${USERNAME}`);
  const allItems = [];
  for (let page = 1; page <= 5; page++) {
    const search = await ghFetch(
      `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=100&page=${page}`
    );
    const batch = search.items || [];
    allItems.push(...batch);
    if (batch.length < 100) break;
  }

  // Keep merged or currently open PRs (skip closed-without-merge)
  const relevant = allItems.filter(
    (item) => item.state === 'open' || Boolean(item.pull_request?.merged_at)
  );

  const repoMap = new Map();
  for (const item of relevant) {
    const fullName = item.repository_url.replace('https://api.github.com/repos/', '');
    if (EXCLUDED_REPOS.has(fullName.toLowerCase())) continue;
    if (!repoMap.has(fullName)) {
      repoMap.set(fullName, { fullName, prs: [] });
    }
    repoMap.get(fullName).prs.push({
      number: item.number,
      title: item.title,
      url: item.html_url,
      merged: Boolean(item.pull_request?.merged_at),
      state: item.pull_request?.merged_at ? 'merged' : 'open',
      createdAt: item.created_at,
      mergedAt: item.pull_request?.merged_at || null,
    });
  }

  // Enrich each repo with live metadata (stars, language, description)
  const enriched = [];
  for (const [fullName, entry] of repoMap.entries()) {
    try {
      const repo = await ghFetch(`https://api.github.com/repos/${fullName}`);
      if ((repo.stargazers_count || 0) < MIN_NOTABLE_STARS && !REPO_METADATA[fullName]) {
        continue;
      }
      // Sort PRs: merged first (newest merged first), then open (newest created first)
      entry.prs.sort((a, b) => {
        if (a.merged !== b.merged) return a.merged ? -1 : 1;
        if (a.merged && b.merged) {
          return new Date(b.mergedAt) - new Date(a.mergedAt);
        }
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
      enriched.push({
        fullName,
        url: repo.html_url,
        stars: repo.stargazers_count || 0,
        language: repo.language || 'TypeScript',
        description: repo.description || '',
        focus: REPO_METADATA[fullName]?.focus || repo.description || 'Core contributions',
        label: REPO_METADATA[fullName]?.label || repo.name,
        mergedCount: entry.prs.filter((p) => p.merged).length,
        openCount: entry.prs.filter((p) => !p.merged).length,
        prs: entry.prs,
      });
    } catch (err) {
      console.warn(`Skipping ${fullName}: ${err.message}`);
    }
  }

  // Sort repos: repos with merged PRs first (by stars desc), then remaining by stars desc
  enriched.sort((a, b) => {
    const aHasMerged = a.mergedCount > 0 ? 1 : 0;
    const bHasMerged = b.mergedCount > 0 ? 1 : 0;
    if (aHasMerged !== bHasMerged) return bHasMerged - aHasMerged;
    return b.stars - a.stars;
  });

  return enriched;
}

async function fetchProfileStats() {
  const query = `
    query($login: String!) {
      user(login: $login) {
        followers { totalCount }
        contributionsCollection {
          totalCommitContributions
          totalPullRequestContributions
          totalIssueContributions
          totalPullRequestReviewContributions
          restrictedContributionsCount
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                contributionCount
                date
              }
            }
          }
        }
        repositories(first: 100, ownerAffiliations: OWNER, isFork: false) {
          totalCount
          nodes {
            stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node { name color }
              }
            }
          }
        }
      }
    }
  `;
  const data = await ghGraphQL(query, { login: USERNAME });
  const user = data.user;

  // Aggregate language bytes across owned non-fork repositories
  const langTotals = new Map();
  let totalStars = 0;
  for (const repo of user.repositories.nodes || []) {
    totalStars += repo.stargazerCount || 0;
    for (const edge of repo.languages.edges || []) {
      const name = edge.node.name;
      // Ignore noisy non-programming / generated boilerplate languages if tiny
      const prev = langTotals.get(name) || { name, color: edge.node.color || '#8b949e', size: 0 };
      prev.size += edge.size;
      langTotals.set(name, prev);
    }
  }

  const languages = [...langTotals.values()]
    .sort((a, b) => b.size - a.size)
    .slice(0, 6);
  const totalLangBytes = languages.reduce((acc, l) => acc + l.size, 0) || 1;
  for (const lang of languages) {
    lang.pct = (lang.size / totalLangBytes) * 100;
  }

  // Flatten daily contributions
  const days = (user.contributionsCollection.contributionCalendar.weeks || []).flatMap(
    (w) => w.contributionDays || []
  );

  return {
    followers: user.followers.totalCount,
    ownedRepos: user.repositories.totalCount,
    ownedStars: totalStars,
    totalContributionsYear: user.contributionsCollection.contributionCalendar.totalContributions,
    commitsYear:
      user.contributionsCollection.totalCommitContributions +
      user.contributionsCollection.restrictedContributionsCount,
    prsYear: user.contributionsCollection.totalPullRequestContributions,
    issuesYear: user.contributionsCollection.totalIssueContributions,
    days,
    languages,
  };
}

function buildOssMarkdown(ossRepos) {
  const totalProjects = ossRepos.length;
  const combinedStars = ossRepos.reduce((sum, r) => sum + r.stars, 0);
  const totalMerged = ossRepos.reduce((sum, r) => sum + r.mergedCount, 0);
  const totalOpen = ossRepos.reduce((sum, r) => sum + r.openCount, 0);
  const combinedStarsLabel = `${Math.floor(combinedStars / 1000)}k%2B`;

  const lines = [];

  lines.push('<p align="center">');
  lines.push(
    `  <img src="https://img.shields.io/badge/Notable%20OSS%20Projects-${totalProjects}-58a6ff?style=for-the-badge&logo=opensourceinitiative&logoColor=white" alt="Notable OSS Projects" />`
  );
  lines.push(
    `  <img src="https://img.shields.io/badge/Combined%20Repo%20Stars-${combinedStarsLabel}-e3b341?style=for-the-badge&logo=github&logoColor=white" alt="Combined Repo Stars" />`
  );
  lines.push(
    `  <img src="https://img.shields.io/badge/Merged%20PRs-${totalMerged}-8957e5?style=for-the-badge&logo=git&logoColor=white" alt="Merged PRs" />`
  );
  lines.push(
    `  <img src="https://img.shields.io/badge/Active%20PRs-${totalOpen}-238636?style=for-the-badge&logo=github&logoColor=white" alt="Active PRs" />`
  );
  lines.push('</p>');
  lines.push('');

  // High-impact overview table
  lines.push('| Repository | Stars | Engineering Focus | Status |');
  lines.push('| :--- | :---: | :--- | :---: |');

  for (const r of ossRepos) {
    const starBadge = `![stars](https://img.shields.io/github/stars/${r.fullName}?style=flat-square&logo=github&label=&color=1f2937)`;
    const statusParts = [];
    if (r.mergedCount > 0) {
      statusParts.push(
        `![Merged](https://img.shields.io/badge/${r.mergedCount}%20Merged-8957e5?style=flat-square)`
      );
    }
    if (r.openCount > 0) {
      statusParts.push(
        `![Open](https://img.shields.io/badge/${r.openCount}%20Open-238636?style=flat-square)`
      );
    }
    lines.push(
      `| [**\`${r.fullName}\`**](${r.url})<br/><sub>${escapeMd(r.label)} · ${escapeMd(r.language)}</sub> | ${starBadge} | ${escapeMd(r.focus)} | ${statusParts.join('<br/>')} |`
    );
  }

  lines.push('');
  lines.push('#### Highlighted Pull Requests');
  lines.push('');

  for (const r of ossRepos) {
    lines.push(
      `**[${r.fullName}](${r.url})** <sub>(${formatStars(r.stars)} ★ · ${r.language})</sub>`
    );
    for (const pr of r.prs) {
      const pill = pr.merged
        ? '![Merged](https://img.shields.io/badge/Merged-8957e5?style=flat-square)'
        : '![Open](https://img.shields.io/badge/Open-238636?style=flat-square)';
      lines.push(`- ${pill} [**#${pr.number}**](${pr.url}) — ${escapeMd(pr.title)}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

function generateStatsSvg(stats, ossRepos) {
  const combinedStars = ossRepos.reduce((sum, r) => sum + r.stars, 0);
  const totalMerged = ossRepos.reduce((sum, r) => sum + r.mergedCount, 0);
  const totalOpen = ossRepos.reduce((sum, r) => sum + r.openCount, 0);

  const rows = [
    { label: 'Contributions (Past Year)', value: formatNumber(stats.totalContributionsYear), color: '#58a6ff' },
    { label: 'Commits (Public + Private)', value: formatNumber(stats.commitsYear), color: '#79c0ff' },
    { label: 'Notable OSS Projects', value: `${ossRepos.length} (${formatStars(combinedStars)} ★)`, color: '#e3b341' },
    { label: 'External OSS PRs', value: `${totalMerged} Merged · ${totalOpen} Open`, color: '#a371f7' },
    { label: 'Owned Repositories', value: formatNumber(stats.ownedRepos), color: '#3fb950' },
  ];

  const rowMarkup = rows
    .map((row, idx) => {
      const y = 66 + idx * 27;
      return `
  <g transform="translate(24, ${y})">
    <circle cx="5" cy="-4" r="4" fill="${row.color}" />
    <text x="18" y="0" class="label">${escapeXml(row.label)}</text>
    <text x="392" y="0" text-anchor="end" class="value">${escapeXml(row.value)}</text>
  </g>`;
    })
    .join('');

  return `<svg width="440" height="205" viewBox="0 0 440 205" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Mahdi Karray GitHub Overview">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="440" y2="205" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#0d1117" />
      <stop offset="100%" stop-color="#131926" />
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="440" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#58a6ff" />
      <stop offset="50%" stop-color="#a371f7" />
      <stop offset="100%" stop-color="#3fb950" />
    </linearGradient>
  </defs>
  <style>
    .title { font: 700 15px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; fill: #e6edf3; }
    .sub { font: 500 11px ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; fill: #8b949e; }
    .label { font: 500 12.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; fill: #c9d1d9; }
    .value { font: 700 12.5px ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; fill: #f0f6fc; }
  </style>
  <rect x="0.5" y="0.5" width="439" height="204" rx="12" fill="url(#bg)" stroke="#30363d" />
  <rect x="1" y="1" width="438" height="3" rx="1.5" fill="url(#accent)" />
  <text x="24" y="34" class="title">GitHub Engineering Overview</text>
  <text x="416" y="34" text-anchor="end" class="sub">@${escapeXml(USERNAME)}</text>
  <line x1="24" y1="45" x2="416" y2="45" stroke="#21262d" stroke-width="1" />${rowMarkup}
</svg>
`;
}

function generateTopLanguagesSvg(stats) {
  const langs = stats.languages.slice(0, 6);
  const barWidth = 392;
  let offset = 0;
  const segments = langs
    .map((l) => {
      const w = Math.max(2, (l.pct / 100) * barWidth);
      const seg = `<rect x="${offset.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="10" fill="${escapeXml(l.color)}" />`;
      offset += w;
      return seg;
    })
    .join('\n      ');

  const legendMarkup = langs
    .map((l, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = 24 + col * 200;
      const y = 102 + row * 30;
      return `
  <g transform="translate(${x}, ${y})">
    <circle cx="5" cy="-4" r="4.5" fill="${escapeXml(l.color)}" />
    <text x="16" y="0" class="lang">${escapeXml(l.name)}</text>
    <text x="${col === 0 ? 180 : 192}" y="0" text-anchor="end" class="pct">${l.pct.toFixed(1)}%</text>
  </g>`;
    })
    .join('');

  return `<svg width="440" height="205" viewBox="0 0 440 205" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Top Languages across repositories">
  <defs>
    <linearGradient id="bg2" x1="0" y1="0" x2="440" y2="205" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#0d1117" />
      <stop offset="100%" stop-color="#131926" />
    </linearGradient>
    <linearGradient id="accent2" x1="0" y1="0" x2="440" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#3178c6" />
      <stop offset="50%" stop-color="#f1e05a" />
      <stop offset="100%" stop-color="#3572A5" />
    </linearGradient>
    <clipPath id="barClip">
      <rect x="0" y="0" width="${barWidth}" height="10" rx="5" />
    </clipPath>
  </defs>
  <style>
    .title { font: 700 15px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; fill: #e6edf3; }
    .sub { font: 500 11px ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; fill: #8b949e; }
    .lang { font: 600 12.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; fill: #c9d1d9; }
    .pct { font: 600 12px ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; fill: #8b949e; }
  </style>
  <rect x="0.5" y="0.5" width="439" height="204" rx="12" fill="url(#bg2)" stroke="#30363d" />
  <rect x="1" y="1" width="438" height="3" rx="1.5" fill="url(#accent2)" />
  <text x="24" y="34" class="title">Most Used Languages</text>
  <text x="416" y="34" text-anchor="end" class="sub">${stats.ownedRepos} Owned Repos</text>
  <line x1="24" y1="45" x2="416" y2="45" stroke="#21262d" stroke-width="1" />
  <g transform="translate(24, 62)" clip-path="url(#barClip)">
      ${segments}
  </g>${legendMarkup}
</svg>
`;
}

function generateActivityGraphSvg(stats) {
  // Show last 30 days of contribution activity as a crisp area chart
  const recent = stats.days.slice(-30);
  const maxVal = Math.max(4, ...recent.map((d) => d.contributionCount));
  const total30d = recent.reduce((s, d) => s + d.contributionCount, 0);

  const width = 890;
  const height = 225;
  const padLeft = 48;
  const padRight = 24;
  const padTop = 64;
  const padBottom = 34;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const stepX = chartW / Math.max(1, recent.length - 1);
  const points = recent.map((d, i) => {
    const x = padLeft + i * stepX;
    const y = padTop + chartH - (d.contributionCount / maxVal) * chartH;
    return { x, y, count: d.contributionCount, date: d.date };
  });

  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${(padTop + chartH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padTop + chartH).toFixed(1)} Z`;

  // Horizontal gridlines (4 ticks)
  const ticks = 4;
  const gridLines = [];
  for (let t = 0; t <= ticks; t++) {
    const val = Math.round((maxVal / ticks) * (ticks - t));
    const y = padTop + (chartH / ticks) * t;
    gridLines.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" stroke="#21262d" stroke-dasharray="3 3" />`,
      `<text x="${padLeft - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="axis">${val}</text>`
    );
  }

  // X-axis date labels every 5 days + last day
  const xLabels = points
    .filter((_, i) => i % 5 === 0 || i === points.length - 1)
    .map((p) => {
      const shortDate = p.date.slice(5); // MM-DD
      return `<text x="${p.x.toFixed(1)}" y="${height - 12}" text-anchor="middle" class="axis">${shortDate}</text>`;
    })
    .join('\n  ');

  // Highlight active day dots
  const dots = points
    .filter((p) => p.count > 0)
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" fill="#0d1117" stroke="#58a6ff" stroke-width="2" />`
    )
    .join('\n  ');

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="30-Day Contribution Activity Graph">
  <defs>
    <linearGradient id="bg3" x1="0" y1="0" x2="${width}" y2="${height}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#0d1117" />
      <stop offset="100%" stop-color="#131926" />
    </linearGradient>
    <linearGradient id="areaFill" x1="0" y1="${padTop}" x2="0" y2="${padTop + chartH}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#58a6ff" stop-opacity="0.38" />
      <stop offset="100%" stop-color="#58a6ff" stop-opacity="0.02" />
    </linearGradient>
    <linearGradient id="lineStroke" x1="0" y1="0" x2="${width}" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#58a6ff" />
      <stop offset="60%" stop-color="#a371f7" />
      <stop offset="100%" stop-color="#3fb950" />
    </linearGradient>
  </defs>
  <style>
    .title { font: 700 15px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; fill: #e6edf3; }
    .sub { font: 500 11.5px ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; fill: #8b949e; }
    .axis { font: 500 10.5px ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; fill: #6e7681; }
  </style>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="url(#bg3)" stroke="#30363d" />
  <rect x="1" y="1" width="${width - 2}" height="3" rx="1.5" fill="url(#lineStroke)" />
  <text x="24" y="34" class="title">Contribution Activity (Last 30 Days)</text>
  <text x="${width - 24}" y="34" text-anchor="end" class="sub">${formatNumber(total30d)} contributions (30d) · ${formatNumber(stats.totalContributionsYear)} past year</text>
  ${gridLines.join('\n  ')}
  <path d="${areaPath}" fill="url(#areaFill)" />
  <path d="${linePath}" fill="none" stroke="url(#lineStroke)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />
  ${dots}
  ${xLabels}
</svg>
`;
}

function updateReadme(ossMarkdown) {
  const startMarker = '<!-- OSS-START -->';
  const endMarker = '<!-- OSS-END -->';
  const content = fs.readFileSync(README_PATH, 'utf8');
  const startIdx = content.indexOf(startMarker);
  const endIdx = content.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error('Could not find <!-- OSS-START --> ... <!-- OSS-END --> markers in README.md');
  }
  const updated =
    content.slice(0, startIdx + startMarker.length) +
    '\n' +
    ossMarkdown +
    '\n' +
    content.slice(endIdx);
  fs.writeFileSync(README_PATH, updated, 'utf8');
}

async function main() {
  console.log(`Syncing GitHub profile data for @${USERNAME}...`);
  const [ossRepos, stats] = await Promise.all([fetchExternalPRs(), fetchProfileStats()]);

  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.writeFileSync(path.join(ASSETS_DIR, 'github-stats.svg'), generateStatsSvg(stats, ossRepos), 'utf8');
  fs.writeFileSync(path.join(ASSETS_DIR, 'top-languages.svg'), generateTopLanguagesSvg(stats), 'utf8');
  fs.writeFileSync(path.join(ASSETS_DIR, 'activity-graph.svg'), generateActivityGraphSvg(stats), 'utf8');

  const ossMarkdown = buildOssMarkdown(ossRepos);
  updateReadme(ossMarkdown);

  console.log(
    `Done! Synced ${ossRepos.length} notable OSS repos (${ossRepos.reduce((s, r) => s + r.prs.length, 0)} PRs) and generated 3 SVG cards.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
