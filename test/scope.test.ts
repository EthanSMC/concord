import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScope, scopesOverlap } from '../src/scope.js';

describe('scope normalization & overlap detection', () => {
  it('normalizes slashes, leading ./, and empty paths', () => {
    assert.equal(normalizeScope('src\\auth\\login.ts'), 'src/auth/login.ts');
    assert.equal(normalizeScope('./src/auth/'), 'src/auth');
    assert.equal(normalizeScope('/src//auth///'), 'src/auth');
    assert.equal(normalizeScope('.'), '**');
    assert.equal(normalizeScope('/'), '**');
  });

  it('detects exact file and directory prefix overlaps without false prefix hits', () => {
    assert.equal(scopesOverlap('src/auth/login.ts', 'src/auth/login.ts'), true);
    assert.equal(scopesOverlap('src/auth', 'src/auth/login.ts'), true);
    assert.equal(scopesOverlap('src/auth/login.ts', 'src/auth'), true);
    assert.equal(scopesOverlap('src/auth', 'src/auth/oauth/google.ts'), true);
    // Sibling prefix must NOT collide
    assert.equal(scopesOverlap('src/auth', 'src/auth-utils/hash.ts'), false);
    assert.equal(scopesOverlap('src/auth.ts', 'src/auth.test.ts'), false);
  });

  it('handles single-segment * vs recursive ** globs accurately', () => {
    assert.equal(scopesOverlap('src/auth/*', 'src/auth/login.ts'), true);
    assert.equal(scopesOverlap('src/auth/*', 'src/auth/oauth/google.ts'), false);
    assert.equal(scopesOverlap('src/auth/**', 'src/auth/oauth/google.ts'), true);
    assert.equal(scopesOverlap('src/**/*.ts', 'src/auth/login.ts'), true);
    assert.equal(scopesOverlap('src/**/*.ts', 'src/auth/login.css'), false);
    assert.equal(scopesOverlap('src/**/*.ts', 'src/auth/*.js'), false);
    assert.equal(scopesOverlap('src/**/*.ts', 'src/auth/login.*'), true);
    assert.equal(scopesOverlap('src/api/*.ts', 'src/ui/*.ts'), false);
    assert.equal(scopesOverlap('src/auth', 'src/**/*.ts'), true);
    assert.equal(scopesOverlap('.github', '.github/workflows/ci.yml'), true);
    assert.equal(scopesOverlap('v1.0/', 'v1.0/api.ts'), true);
  });

  it('handles whole-repo and logical module scopes', () => {
    assert.equal(scopesOverlap('**', 'src/auth/login.ts'), true);
    assert.equal(scopesOverlap('api:/users', 'api:/users/profile'), true);
    assert.equal(scopesOverlap('api:/users', 'api:/orders'), false);
  });
});
