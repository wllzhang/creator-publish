import { spawn } from 'node:child_process';
import { fetchWithTimeout } from '../lib/public_web.mjs';
import { cleanText, classifyHttpStatus, makeItem, ReachError } from '../lib/result.mjs';
import { assertPublicHttpUrl, hostMatches } from '../lib/security.mjs';

function runGhApi(endpoint, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', ['api', endpoint], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new ReachError('TIMEOUT', `gh api 超时: ${endpoint}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new ReachError('NEED_SETUP', `gh CLI 不可用: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        if (stderr.includes('404')) reject(new ReachError('NOT_FOUND', `GitHub 资源不存在: ${endpoint}`));
        else if (stderr.includes('403') || stderr.includes('rate limit')) {
          reject(new ReachError('RATE_LIMITED', `GitHub API 限流: ${stderr.trim().slice(0, 200)}`));
        } else {
          reject(new ReachError('UPSTREAM_BROKEN', `gh api 失败: ${stderr.trim().slice(0, 200)}`));
        }
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new ReachError('UPSTREAM_BROKEN', `gh api 返回非 JSON: ${err.message}`));
      }
    });
  });
}

async function fetchGithubRest(endpoint, { timeoutMs = 20_000, accept = 'application/vnd.github+json' } = {}) {
  const url = `https://api.github.com/${endpoint.replace(/^\/+/, '')}`;
  const res = await fetchWithTimeout(url, {
    timeoutMs,
    headers: {
      Accept: accept,
      'User-Agent': 'ego-reach',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw classifyHttpStatus(res.status, text);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function ghGet(endpoint, { preferCli = true, timeoutMs = 20_000 } = {}) {
  if (preferCli) {
    try {
      return await runGhApi(endpoint, timeoutMs);
    } catch (err) {
      if (err instanceof ReachError && err.isFinal) throw err;
    }
  }
  return fetchGithubRest(endpoint, { timeoutMs });
}

function parseGithubTarget(raw) {
  const s = String(raw || '').trim();
  const shortMatch = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) {
    return { kind: 'repo', owner: shortMatch[1], repo: shortMatch[2] };
  }
  const cleanUrl = assertPublicHttpUrl(s, { allowDomains: ['github.com', 'api.github.com'] });
  const u = new URL(cleanUrl);
  const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length < 2) {
    throw new ReachError('BAD_INPUT', '请提供完整的 GitHub 仓库、Issue 或 PR 链接');
  }
  const [owner, repo, sub, num] = parts;
  if ((sub === 'issues' || sub === 'pull') && num && /^\d+$/.test(num)) {
    return { kind: sub === 'pull' ? 'pr' : 'issue', owner, repo, number: Number(num), url: cleanUrl };
  }
  return { kind: 'repo', owner, repo: repo.replace(/\.git$/i, ''), url: cleanUrl };
}

export default {
  name: 'github',
  description: 'GitHub 仓库、README、Issue/PR 与公开搜索（优先 gh CLI，自动降级 REST API）',
  tier: 'public',
  readOnly: true,
  liveTest: { action: 'read', params: { url: 'https://github.com/octocat/Hello-World' } },
  matchUrl(url) {
    return hostMatches(url, 'github.com');
  },
  actions: {
    search: {
      description: '搜索 GitHub 仓库或 Issue/PR',
      paramOrder: ['query'],
      isSearch: true,
      params: {
        query: { required: true, type: 'string' },
        kind: { required: false, type: 'string', enum: ['repos', 'issues', 'code'], default: 'repos' },
        limit: { required: false, type: 'int', default: 8, min: 1, max: 30 },
      },
      backends: [
        {
          name: 'github_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const typeMap = { repos: 'repositories', issues: 'issues', code: 'code' };
            const endpoint = `search/${typeMap[params.kind]}?q=${encodeURIComponent(params.query)}&per_page=${params.limit}`;
            const data = await ghGet(endpoint, { preferCli: true, timeoutMs });
            const rows = Array.isArray(data?.items) ? data.items : [];
            const items = rows.slice(0, params.limit).map((r) => {
              if (params.kind === 'repos') {
                return makeItem({
                  title: r.full_name,
                  url: r.html_url,
                  author: r.owner?.login,
                  published_at: r.pushed_at || r.updated_at,
                  text: `${r.description || ''}\n[stars: ${r.stargazers_count ?? 0}, forks: ${r.forks_count ?? 0}, lang: ${r.language || 'N/A'}]`,
                  raw: { stars: r.stargazers_count, forks: r.forks_count, language: r.language },
                });
              }
              if (params.kind === 'issues') {
                return makeItem({
                  title: r.title,
                  url: r.html_url,
                  author: r.user?.login,
                  published_at: r.created_at,
                  text: cleanText(r.body, 800),
                  raw: { state: r.state, comments: r.comments, number: r.number },
                });
              }
              return makeItem({
                title: `${r.repository?.full_name || ''} — ${r.path}`,
                url: r.html_url,
                author: r.repository?.owner?.login,
                text: r.name,
                raw: { path: r.path, sha: r.sha },
              });
            });
            return { items };
          },
        },
      ],
    },
    read: {
      description: '读取 GitHub 仓库（含 README）或 Issue/PR 详情与评论',
      paramOrder: ['url'],
      params: {
        url: { required: true, type: 'string' },
      },
      backends: [
        {
          name: 'github_api',
          mode: 'public',
          async run({ params, timeoutMs }) {
            const target = parseGithubTarget(params.url);
            if (target.kind === 'repo') {
              const repo = await ghGet(`repos/${target.owner}/${target.repo}`, { timeoutMs });
              let readmeText = '';
              try {
                const rm = await ghGet(`repos/${target.owner}/${target.repo}/readme`, { timeoutMs });
                if (rm?.content) {
                  readmeText = Buffer.from(rm.content, 'base64').toString('utf8');
                }
              } catch {
                readmeText = '';
              }
              const summary = [
                repo.description ? `Description: ${repo.description}` : null,
                `Stars: ${repo.stargazers_count ?? 0} | Forks: ${repo.forks_count ?? 0} | Language: ${repo.language || 'N/A'} | License: ${repo.license?.spdx_id || 'N/A'}`,
                readmeText ? `\n--- README ---\n${cleanText(readmeText, 14000)}` : null,
              ]
                .filter(Boolean)
                .join('\n');
              return {
                items: [
                  makeItem({
                    title: repo.full_name,
                    url: repo.html_url,
                    author: repo.owner?.login,
                    published_at: repo.pushed_at || repo.updated_at,
                    text: summary,
                    raw: {
                      stars: repo.stargazers_count,
                      forks: repo.forks_count,
                      default_branch: repo.default_branch,
                      topics: repo.topics || [],
                    },
                  }),
                ],
              };
            }

            const base = `repos/${target.owner}/${target.repo}/issues/${target.number}`;
            const issue = await ghGet(base, { timeoutMs });
            let comments = [];
            try {
              const rawComments = await ghGet(`${base}/comments?per_page=30`, { timeoutMs });
              if (Array.isArray(rawComments)) comments = rawComments;
            } catch {
              comments = [];
            }
            const commentText = comments
              .map((c, idx) => `[#${idx + 1} @${c.user?.login || 'unknown'} ${c.created_at || ''}]\n${cleanText(c.body, 1500)}`)
              .join('\n\n');
            const body = [cleanText(issue.body, 8000), commentText ? `\n--- COMMENTS (${comments.length}) ---\n${commentText}` : null]
              .filter(Boolean)
              .join('\n');
            return {
              items: [
                makeItem({
                  title: `#${issue.number} ${issue.title}`,
                  url: issue.html_url,
                  author: issue.user?.login,
                  published_at: issue.created_at,
                  text: body,
                  raw: { state: issue.state, comments_count: issue.comments, is_pr: Boolean(issue.pull_request) },
                }),
              ],
            };
          },
        },
      ],
    },
  },
};
