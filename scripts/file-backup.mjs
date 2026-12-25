// Keeps a second copy of the uploaded files (documents, invoices, receipts) on
// the data branch, so one deleted or overwritten by mistake can be brought back.
// Run daily by .github/workflows/backup.yml. See docs/file-backups.md.
//
//   file-backups/current/<path>               the newest copy of every file
//   file-backups/removed/<YYYY-MM-DD>/<path>  what was deleted or replaced that
//                                             day, kept for KEEP_DAYS
//
// A copy is a second name for the same git blob: nothing is downloaded or
// decrypted (there is no key here) and unchanged files add no storage.

export const KEEP_DAYS = 90;
const CURRENT = 'file-backups/current/';
const REMOVED = /^file-backups\/removed\/(\d{4}-\d{2}-\d{2})\/.+/;
// The app's upload folders; its own manual "backup" sub-folders are skipped.
const SOURCE = /^(Properties|Clients|People|invoices|expenses\/receipts)\/(?!(?:.*\/)?backup\/)/i;

/** entries: [{path, sha}] of the branch. Returns [{path, sha}] to write; sha null deletes. */
export function planFileBackup(entries, today, keepDays = KEEP_DAYS) {
  const sources = new Map(), current = new Map(), changes = new Map();
  for (const { path, sha } of entries) {
    if (SOURCE.test(path)) sources.set(path, sha);
    else if (path.startsWith(CURRENT)) current.set(path.slice(CURRENT.length), sha);
    else {
      const m = REMOVED.exec(path);
      if (m && (Date.parse(today) - Date.parse(m[1])) / 86400000 > keepDays) changes.set(path, null);
    }
  }
  const setAside = (rel, sha) => changes.set(`file-backups/removed/${today}/${rel}`, sha);
  for (const [rel, sha] of sources) {
    const old = current.get(rel);
    if (old === sha) continue;
    if (old) setAside(rel, old);
    changes.set(CURRENT + rel, sha);
  }
  for (const [rel, sha] of current) {
    if (sources.has(rel)) continue;
    setAside(rel, sha);
    changes.set(CURRENT + rel, null);
  }
  return [...changes].map(([path, sha]) => ({ path, sha }));
}

export async function backUpFiles({ api, repo, branch, token, today, fetchImpl = fetch, attempts = 4, wait = 5000, log = console.log }) {
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${api}/repos/${repo}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      body: body && JSON.stringify(body)
    });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path.split('/').slice(0, 2).join('/')} failed (${res.status})`), { status: res.status });
    return res.json();
  };
  for (let attempt = 1; ; attempt++) {
    const head = (await call('GET', `git/ref/heads/${branch}`)).object.sha;
    const baseTree = (await call('GET', `git/commits/${head}`)).tree.sha;
    const listing = await call('GET', `git/trees/${baseTree}?recursive=1`);
    // A cut-off listing would make files look deleted.
    if (listing.truncated) throw new Error('The file list was cut off by GitHub - nothing was changed.');
    const changes = planFileBackup(listing.tree.filter(e => e.type === 'blob'), today);
    if (!changes.length) { log('File copies are up to date.'); return 0; }
    const tree = await call('POST', 'git/trees', {
      base_tree: baseTree,
      tree: changes.map(c => ({ path: c.path, mode: '100644', type: 'blob', sha: c.sha }))
    });
    const commit = await call('POST', 'git/commits', { message: `Back up files (${today})`, tree: tree.sha, parents: [head] });
    try {
      // Not forced: refused if the app saved in the meantime, and we start over.
      await call('PATCH', `git/refs/heads/${branch}`, { sha: commit.sha, force: false });
      log(`Updated ${changes.length} file copies.`);
      return changes.length;
    } catch (e) {
      if (e.status !== 422 || attempt >= attempts) throw e;
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

// Command line: GITHUB_TOKEN and GITHUB_REPOSITORY from Actions, branch as argument.
if (process.argv[1]?.endsWith('file-backup.mjs')) {
  const [branch] = process.argv.slice(2);
  if (!branch) throw new Error('usage: node file-backup.mjs <data-branch>');
  await backUpFiles({
    api: process.env.GITHUB_API_URL || 'https://api.github.com',
    repo: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN,
    branch,
    today: new Date().toISOString().slice(0, 10)
  });
}
