/**
 * Path / glob / logical-scope normalization and intersection matching.
 *
 * Determines whether two claimed scopes (e.g. `src/auth/**` and `src/auth/login.ts`,
 * or `src/auth` and `src/auth/tokens.ts`) can match any common target.
 */

export function normalizeScope(raw: string): string {
  let s = raw.trim().replace(/\\/g, '/');
  // Collapse repeated slashes
  s = s.replace(/\/+/g, '/');
  // Strip leading ./ sequences
  while (s.startsWith('./')) {
    s = s.slice(2);
  }
  // Strip leading slash unless entire string is "/"
  if (s.length > 1 && s.startsWith('/')) {
    s = s.slice(1);
  }
  // Strip trailing slash unless entire string is "/"
  if (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  if (s === '' || s === '.' || s === '/') {
    return '**';
  }
  return s;
}

export function hasGlobSyntax(scope: string): boolean {
  return scope.includes('*') || scope.includes('?');
}

/**
 * Exact 2D DP check: does there exist at least one string matched by BOTH
 * single-segment wildcard patterns `p1` and `p2` (supporting `*` and `?`)?
 */
function segmentWildcardsOverlap(p1: string, p2: string): boolean {
  if (p1 === p2) return true;
  if (p1 === '*' || p2 === '*') return true;

  const m = p1.length;
  const n = p2.length;
  const memo = new Int8Array((m + 1) * (n + 1)); // 0 = unknown, 1 = true, -1 = false

  const solve = (i: number, j: number): boolean => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;

    let res = false;
    if (i === m && j === n) {
      res = true;
    } else if (i < m && p1[i] === '*') {
      // `*` matches empty, or consumes one char matched by p2[j]
      res = solve(i + 1, j) || (j < n && solve(i, j + 1));
    } else if (j < n && p2[j] === '*') {
      res = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n) {
      if (p1[i] === '?' || p2[j] === '?' || p1[i] === p2[j]) {
        res = solve(i + 1, j + 1);
      }
    }

    memo[idx] = res ? 1 : -1;
    return res;
  };

  return solve(0, 0);
}

/**
 * Segment-level 2D DP check: does there exist a path matched by both segment
 * arrays `segsA` and `segsB` (where `**` matches 0 or more segments)?
 */
function segmentArraysOverlap(segsA: string[], segsB: string[]): boolean {
  const m = segsA.length;
  const n = segsB.length;
  const memo = new Int8Array((m + 1) * (n + 1));

  const solve = (i: number, j: number): boolean => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;

    let res = false;
    if (i === m && j === n) {
      res = true;
    } else if (i < m && segsA[i] === '**') {
      res = solve(i + 1, j) || (j < n && solve(i, j + 1));
    } else if (j < n && segsB[j] === '**') {
      res = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n) {
      if (segmentWildcardsOverlap(segsA[i], segsB[j])) {
        res = solve(i + 1, j + 1);
      }
    }

    memo[idx] = res ? 1 : -1;
    return res;
  };

  return solve(0, 0);
}

function looksLikeFileWithExtension(segment: string): boolean {
  // Leading dotfiles like `.github` or `.vscode` are directories/dotfiles, not `name.ext` files
  const lastDot = segment.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === segment.length - 1) return false;
  const ext = segment.slice(lastDot + 1);
  return /^[a-zA-Z0-9_-]{1,12}$/.test(ext);
}

function isDirectoryCapable(raw: string, normalized: string): boolean {
  if (hasGlobSyntax(normalized)) return false;
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (trimmed.endsWith('/')) return true;
  const lastSeg = normalized.split('/').pop() ?? '';
  return !looksLikeFileWithExtension(lastSeg);
}

/**
 * Returns true if two normalized (or raw) scopes can overlap.
 *
 * Plain non-glob directory paths (e.g. `src/auth` or `v1.0/`) match both the
 * exact path AND any descendant path (`src/auth/**`), whereas plain files with
 * extensions (e.g. `src/auth/login.css`) only match that file so they do not
 * falsely collide with unrelated globs like `src/**\/*.ts`.
 */
export function scopesOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeScope(rawA);
  const b = normalizeScope(rawB);

  if (a === b) return true;
  if (a === '**' || b === '**') return true;

  const segsA = a.split('/');
  const segsB = b.split('/');

  const variantsA = isDirectoryCapable(rawA, a) ? [segsA, [...segsA, '**']] : [segsA];
  const variantsB = isDirectoryCapable(rawB, b) ? [segsB, [...segsB, '**']] : [segsB];

  for (const va of variantsA) {
    for (const vb of variantsB) {
      if (segmentArraysOverlap(va, vb)) {
        return true;
      }
    }
  }
  return false;
}

export function describeOverlap(requested: string, existing: string): string {
  const a = normalizeScope(requested);
  const b = normalizeScope(existing);
  if (a === b) {
    return `exact match on "${a}"`;
  }
  return `"${a}" overlaps with active claim "${b}"`;
}
