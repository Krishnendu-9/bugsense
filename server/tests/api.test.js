import { after, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import supertest from 'supertest';
import { io as ioClient } from 'socket.io-client';
import { startTestServer, stopTestServer, createUser, Bug } from './helpers.js';
import { getPrimaryClientUrl } from '../utils/clientOrigins.js';
import { generateFingerprintV2 } from '../utils/fingerprint.util.js';
import { setAIClientForTests } from '../services/ai.service.js';
import { resetNewBugCapForTests } from '../utils/ingestCap.js';

let server;
let port;
let request;
let reporter;
let otherReporter;
let developer;
let admin;

const auth = (session) => ({ Authorization: `Bearer ${session.token}` });

const createBug = (session, body = {}) =>
  request
    .post('/api/bugs')
    .set(auth(session))
    .send({ title: 'Checkout button broken', description: '<p>Nothing happens</p>', ...body });

before(async () => {
  ({ server, port } = await startTestServer());
  request = supertest(server);
  reporter = await createUser(request, { role: 'reporter' });
  otherReporter = await createUser(request, { role: 'reporter' });
  developer = await createUser(request, { role: 'developer' });
  admin = await createUser(request, { role: 'admin' });
});

after(async () => {
  await stopTestServer(server);
});

describe('auth', () => {
  it('never grants admin through self-registration', async () => {
    const res = await request
      .post('/api/auth/register')
      .send({ name: 'Mallory', email: 'mallory@test.dev', password: 'password123', role: 'admin' });
    assert.equal(res.status, 201);
    assert.equal(res.body.user.role, 'reporter');
  });

  it('runs bcrypt for an unknown email too, so timing does not reveal accounts', async () => {
    const compare = mock.method(bcrypt, 'compare');
    try {
      const unknown = await request.post('/api/auth/login').send({ email: 'nobody@test.dev', password: 'password123' });
      assert.equal(unknown.status, 401);
      assert.equal(compare.mock.callCount(), 1);

      const wrong = await request.post('/api/auth/login').send({ email: 'mallory@test.dev', password: 'not-it-123' });
      assert.equal(wrong.status, 401);
      assert.equal(compare.mock.callCount(), 2);
      assert.equal(unknown.body.message, wrong.body.message);
    } finally {
      compare.mock.restore();
    }
  });

  it('reports a duplicate email as 409', async () => {
    const res = await request
      .post('/api/auth/register')
      .send({ name: 'Mallory', email: 'MALLORY@test.dev', password: 'password123' });
    assert.equal(res.status, 409);
  });

  it('counts password length in bytes, as bcrypt does, at sign-up and on change', async () => {
    const signUp = (suffix, password) =>
      request.post('/api/auth/register').send({ name: 'Bytes', email: `bytes-${suffix}@test.dev`, password });

    // 37 characters but 74 bytes: past bcrypt's 72, so it would be cut short.
    const accented = 'é'.repeat(37);
    const tooLong = await signUp('accented', accented);
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.body.message, /^Password is too long: at most 72 bytes/);
    // 10 emoji are 10 characters (20 UTF-16 units) but 40 bytes: fine.
    assert.equal((await signUp('emoji', '🔥'.repeat(10))).status, 201);
    assert.equal((await signUp('emoji-long', '🔥'.repeat(19))).status, 400, '76 bytes');
    // Exactly 72 bytes is allowed, in ASCII and in two-byte letters alike.
    assert.equal((await signUp('ascii-72', 'a'.repeat(72))).status, 201);
    assert.equal((await signUp('ascii-73', 'a'.repeat(73))).status, 400);
    const fits = 'é'.repeat(36);
    assert.equal((await signUp('accented-72', fits)).status, 201);
    assert.equal(
      (await request.post('/api/auth/login').send({ email: 'bytes-accented-72@test.dev', password: fits })).status,
      200
    );

    const session = await createUser(request);
    const change = (newPassword) =>
      request.put('/api/users/profile').set(auth(session)).send({ currentPassword: session.password, newPassword });
    const refused = await change(accented);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /^New password is too long: at most 72 bytes/);
    assert.equal((await change(fits)).status, 200);
    assert.equal((await request.post('/api/auth/login').send({ email: session.email, password: fits })).status, 200);
  });

  it('invalidates existing sessions when the password changes', async () => {
    const session = await createUser(request);
    const res = await request
      .put('/api/users/profile')
      .set(auth(session))
      .send({ currentPassword: session.password, newPassword: 'new-password-1' });
    assert.equal(res.status, 200);
    assert.ok(res.body.token, 'a fresh token is returned');

    const stale = await request.get('/api/auth/me').set(auth(session));
    assert.equal(stale.status, 401);

    const fresh = await request.get('/api/auth/me').set({ Authorization: `Bearer ${res.body.token}` });
    assert.equal(fresh.status, 200);
  });

  it('rejects a malformed or forged token on an HTTP route', async () => {
    const claims = { id: admin.user._id, v: 0 };
    const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');
    const [header, , signature] = reporter.token.split('.');

    const forged = {
      'not a JWT': 'not-a-jwt',
      'three garbage segments': 'aaa.bbb.ccc',
      'signed with another secret': jwt.sign(claims, 'attacker-secret'),
      'signed with the published dev fallback': jwt.sign(claims, 'bugsense_jwt_secret_dev_key_2026'),
      'unsigned (alg: none)': `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.`,
      // A real reporter signature over a payload rewritten to name the admin.
      'tampered payload': `${header}.${encode({ ...claims, iat: Math.floor(Date.now() / 1000) })}.${signature}`,
    };

    for (const [label, token] of Object.entries(forged)) {
      const res = await request.get('/api/auth/me').set({ Authorization: `Bearer ${token}` });
      assert.equal(res.status, 401, label);
      assert.match(res.body.message, /invalid token/, label);
      // A mutating route refuses it too, before reaching its handler.
      assert.equal((await request.delete('/api/bugs/64b000000000000000000001').set({ Authorization: `Bearer ${token}` })).status, 401, label);
    }
  });
});

describe('developer sign-up and roles', () => {
  const signUp = (role, suffix) =>
    request
      .post('/api/auth/register')
      .send({ name: 'New Dev', email: `newdev-${suffix}@test.dev`, password: 'password123', role });

  it('allows developer sign-up outside production by default', async () => {
    const config = await request.get('/api/auth/config');
    assert.equal(config.body.developerSignup, true);

    const res = await signUp('developer', 'a');
    assert.equal(res.status, 201);
    assert.equal(res.body.user.role, 'developer');
  });

  it('refuses developer sign-up when ALLOW_DEVELOPER_SIGNUP=false', async () => {
    process.env.ALLOW_DEVELOPER_SIGNUP = 'false';
    try {
      const config = await request.get('/api/auth/config');
      assert.equal(config.body.developerSignup, false);

      assert.equal((await signUp('developer', 'b')).status, 403);
      assert.equal((await signUp('reporter', 'c')).body.user.role, 'reporter');
    } finally {
      delete process.env.ALLOW_DEVELOPER_SIGNUP;
    }
  });

  it('lets only admins change roles, never their own', async () => {
    const target = await createUser(request, { role: 'reporter' });
    const url = `/api/users/${target.user._id}/role`;

    assert.equal((await request.put(url).set(auth(developer)).send({ role: 'developer' })).status, 403);
    assert.equal((await request.put(url).set(auth(admin)).send({ role: 'superuser' })).status, 400);
    assert.equal(
      (await request.put(`/api/users/${admin.user._id}/role`).set(auth(admin)).send({ role: 'reporter' })).status,
      400
    );

    const promoted = await request.put(url).set(auth(admin)).send({ role: 'developer' });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.body.role, 'developer');

    // The same token now carries staff rights, because roles are read per request.
    assert.equal((await request.get('/api/audit').set(auth(target))).status, 200);
  });

  it('lists users for admins only', async () => {
    assert.equal((await request.get('/api/users').set(auth(developer))).status, 403);
    const res = await request.get('/api/users').set(auth(admin));
    assert.equal(res.status, 200);
    assert.ok(res.body.every((u) => !('password' in u) && !('webhooks' in u)));
  });
});

describe('stored XSS', () => {
  it('strips scripts and event handlers from bug descriptions', async () => {
    const res = await createBug(reporter, {
      description: '<p>Hi</p><img src=x onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">x</a>',
    });
    assert.equal(res.status, 201);
    assert.doesNotMatch(res.body.description, /onerror|<script|javascript:/i);
    assert.match(res.body.description, /<p>Hi<\/p>/);
  });

  it('stores telemetry descriptions as plain text', async () => {
    const res = await request
      .post('/api/telemetry/report')
      .send({ title: 'XSS probe', description: '<img src=x onerror=alert(1)>hello' });
    assert.equal(res.status, 201);
    const bug = await Bug.findById(res.body.bugId);
    assert.doesNotMatch(bug.description, /<img/i);
  });

  it('stores an SDK crash with no description as empty, not a placeholder sentence', async () => {
    const res = await request.post('/api/telemetry/report').send({ errorLog: 'Error: no description sent\n at x (a.js:1:1)' });
    assert.equal(res.status, 201);
    const bug = await Bug.findById(res.body.bugId);
    assert.equal(bug.description, '');
  });

  it('still requires a description on a person’s report', async () => {
    const res = await createBug(reporter, { description: '' });
    assert.equal(res.status, 400);
  });
});

describe('bug permissions and validation', () => {
  it('rejects operator objects in list filters', async () => {
    const res = await request.get('/api/bugs?status[$ne]=open').set(auth(reporter));
    assert.equal(res.status, 400);
  });

  it('caps the page size', async () => {
    const res = await request.get('/api/bugs?limit=100000').set(auth(reporter));
    assert.equal(res.status, 200);
    assert.equal(res.body.limit, 100);
  });

  it('returns 404 for a malformed id instead of a 500', async () => {
    const res = await request.get('/api/bugs/not-an-id').set(auth(reporter));
    assert.equal(res.status, 404);
  });

  it('forces reporter-created bugs to start open and unassigned', async () => {
    const res = await createBug(reporter, { status: 'resolved', assignedTo: developer.user._id });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'open');
    assert.equal(res.body.assignedTo, null);
  });

  it('does not let a reporter change another reporter\'s screenshot', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await request
      .post(`/api/bugs/${bug._id}/screenshot`)
      .set(auth(otherReporter))
      .attach('screenshot', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { filename: 'x.png', contentType: 'image/png' });
    assert.equal(res.status, 403);
  });

  it('rejects non-image uploads with 400', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await request
      .post(`/api/bugs/${bug._id}/screenshot`)
      .set(auth(reporter))
      .attach('screenshot', Buffer.from('<svg/>'), { filename: 'x.svg', contentType: 'image/svg+xml' });
    assert.equal(res.status, 400);
  });

  it('rejects a file that only claims to be an image, and does not keep it', async () => {
    const { readdirSync } = await import('fs');
    const bug = (await createBug(reporter)).body;
    const filesBefore = readdirSync(process.env.UPLOADS_DIR).length;
    const res = await request
      .post(`/api/bugs/${bug._id}/screenshot`)
      .set(auth(reporter))
      .attach('screenshot', Buffer.from('<html><script>alert(1)</script></html>'), { filename: 'x.png', contentType: 'image/png' });
    assert.equal(res.status, 400);
    assert.equal((await Bug.findById(bug._id)).screenshot, '');
    assert.equal(readdirSync(process.env.UPLOADS_DIR).length, filesBefore, 'the rejected file was deleted');
  });

  it('does not let a reporter overwrite AI insights on someone else\'s bug', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await request
      .post('/api/ai/analyze')
      .set(auth(otherReporter))
      .send({ errorLog: 'TypeError: x is undefined', bugId: bug._id });
    assert.equal(res.status, 403);
  });

  it('labels offline analysis as heuristic', async () => {
    const res = await request
      .post('/api/ai/analyze')
      .set(auth(developer))
      .send({ errorLog: 'TypeError: Cannot read properties of undefined' });
    assert.equal(res.status, 200);
    assert.equal(res.body.source, 'heuristic');
  });

  it('keeps one-off analysis and patches of arbitrary text to staff', async () => {
    for (const path of ['/api/ai/analyze', '/api/ai/generate-patch']) {
      const res = await request.post(path).set(auth(reporter)).send({ errorLog: 'TypeError: x is undefined' });
      assert.equal(res.status, 403, path);
      assert.match(res.body.message, /limited to developers and admins/, path);
    }
    // A reporter can still analyse their own saved bug.
    const bug = (await createBug(reporter, { errorLog: 'TypeError: x is undefined' })).body;
    assert.equal((await request.post('/api/ai/analyze').set(auth(reporter)).send({ bugId: bug._id })).status, 200);
  });

  it('never invents a patch when the AI is unavailable', async () => {
    const res = await request
      .post('/api/ai/generate-patch')
      .set(auth(developer))
      .send({ errorLog: 'TypeError: boom\n    at run (src/app.js:10:5)' });
    assert.equal(res.status, 200);
    assert.equal(res.body.diff, '');
    assert.equal(res.body.source, 'unavailable');
  });

  it('only lets staff assign bugs, and only to staff', async () => {
    const bug = (await createBug(reporter)).body;

    const byReporter = await request.put(`/api/bugs/${bug._id}`).set(auth(reporter)).send({ assignedTo: developer.user._id });
    assert.equal(byReporter.status, 403);

    const toReporter = await request.put(`/api/bugs/${bug._id}`).set(auth(developer)).send({ assignedTo: reporter.user._id });
    assert.equal(toReporter.status, 400);

    const ok = await request.put(`/api/bugs/${bug._id}`).set(auth(developer)).send({ assignedTo: developer.user._id });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.assignedTo._id, developer.user._id);
  });

  it('only lets admins delete bugs', async () => {
    const bug = (await createBug(reporter)).body;
    assert.equal((await request.delete(`/api/bugs/${bug._id}`).set(auth(developer))).status, 403);
    assert.equal((await request.delete(`/api/bugs/${bug._id}`).set(auth(admin))).status, 200);
    assert.equal(await Bug.exists({ _id: bug._id }), null);
  });

  it('restricts GitHub export to staff and validates the repository', async () => {
    const bug = (await createBug(reporter)).body;

    const byReporter = await request
      .post(`/api/bugs/${bug._id}/github`)
      .set(auth(reporter))
      .send({ repoOwner: 'octo', repoName: 'repo', githubToken: 'x' });
    assert.equal(byReporter.status, 403);

    const traversal = await request
      .post(`/api/bugs/${bug._id}/github`)
      .set(auth(developer))
      .send({ repoOwner: '../../user', repoName: 'repo', githubToken: 'x' });
    assert.equal(traversal.status, 400);
  });

  it('uses the server GitHub token only for allowlisted repositories', async () => {
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, authorization: init.headers.Authorization });
      return new Response(JSON.stringify({ html_url: 'https://github.com/octo/allowed/issues/7', number: 7 }), { status: 201 });
    };
    process.env.GITHUB_TOKEN = 'server-token';
    process.env.GITHUB_ALLOWED_REPOS = 'Octo/Allowed';

    try {
      // A fresh bug per export: a bug becomes one issue, once.
      const exportTo = async (body) => {
        const bug = (await createBug(reporter)).body;
        return request.post(`/api/bugs/${bug._id}/github`).set(auth(developer)).send(body);
      };

      const denied = await exportTo({ repoOwner: 'octo', repoName: 'other' });
      assert.equal(denied.status, 400);
      assert.equal(calls.length, 0, 'GitHub is never called for a repo outside the allowlist');

      const ownToken = await exportTo({ repoOwner: 'octo', repoName: 'other', githubToken: 'user-token' });
      assert.equal(ownToken.status, 200);
      assert.equal(calls.at(-1).authorization, 'Bearer user-token');

      const allowed = await exportTo({ repoOwner: 'octo', repoName: 'allowed' });
      assert.equal(allowed.status, 200);
      assert.equal(calls.at(-1).authorization, 'Bearer server-token');

      const config = await request.get('/api/bugs/github-config').set(auth(developer));
      assert.deepEqual(config.body.repos, ['Octo/Allowed']);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_ALLOWED_REPOS;
    }
  });

  describe('GitHub export', () => {
    let realFetch;
    let bodies;
    before(() => {
      realFetch = globalThis.fetch;
    });
    after(() => {
      globalThis.fetch = realFetch;
    });
    const respondWith = (response) => {
      bodies = [];
      globalThis.fetch = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        if (response instanceof Error) throw response;
        return response();
      };
    };
    const exportBug = (bugId) =>
      request.post(`/api/bugs/${bugId}/github`).set(auth(developer)).send({ repoOwner: 'octo', repoName: 'repo', githubToken: 't' });

    it('files one issue per bug, and keeps the log inside its code block', async () => {
      respondWith(() => new Response(JSON.stringify({ html_url: 'https://github.com/octo/repo/issues/9', number: 9 }), { status: 201 }));
      const log = 'Error: boom\n```\n@octocat look here\n```';
      const bug = (await createBug(developer, { errorLog: log, description: '<p>A &amp; B</p><p>C</p>' })).body;

      assert.equal((await exportBug(bug._id)).status, 200);
      const { body } = bodies[0];
      // A four-backtick fence: the log's own ``` cannot end it.
      assert.ok(body.includes(`\`\`\`\`\n${log}\n\`\`\`\``));
      assert.ok(body.includes('A & B\nC'), 'the description is plain text, line breaks kept');

      const again = await exportBug(bug._id);
      assert.equal(again.status, 409);
      assert.equal(again.body.githubIssue.issueNumber, 9);
      assert.equal(bodies.length, 1, 'GitHub is not called a second time');
    });

    it('reports an unreachable GitHub as a gateway error, not a server error', async () => {
      respondWith(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
      const bug = (await createBug(developer)).body;
      assert.equal((await exportBug(bug._id)).status, 504);
    });
  });
});

describe('editing bugs', () => {
  const update = (session, bugId, body) => request.put(`/api/bugs/${bugId}`).set(auth(session)).send(body);

  it('lets the reporter edit the content of their own bug, normalised and sanitised', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await update(reporter, bug._id, {
      title: '  Checkout total shows NaN  ',
      description: '<p>Updated</p><img src=x onerror=alert(1)>',
      steps: ['  Add item ', '', 42, { evil: true }],
      tags: ['Checkout', 'checkout', ' UI '],
      severity: 'major',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.title, 'Checkout total shows NaN');
    assert.equal(res.body.description, '<p>Updated</p>');
    assert.deepEqual(res.body.steps, ['Add item', '42']);
    assert.deepEqual(res.body.tags, ['checkout', 'ui']);
    assert.equal(res.body.severity, 'major');
  });

  it('rejects malformed or empty content', async () => {
    const bug = (await createBug(reporter)).body;
    assert.equal((await update(reporter, bug._id, { steps: 'not a list' })).status, 400);
    assert.equal((await update(reporter, bug._id, { title: '   ' })).status, 400);
    assert.equal((await update(reporter, bug._id, { description: '<script>x</script>' })).status, 400);
    assert.equal((await update(reporter, bug._id, { title: { $ne: 1 } })).status, 400);
  });

  it('does not let a reporter edit someone else\'s bug', async () => {
    const bug = (await createBug(reporter)).body;
    assert.equal((await update(otherReporter, bug._id, { title: 'Hijacked' })).status, 403);
  });

  it('lets a reporter close and reopen their bug, but not triage it', async () => {
    const bug = (await createBug(reporter)).body;

    assert.equal((await update(reporter, bug._id, { status: 'in-progress' })).status, 403);
    assert.equal((await update(reporter, bug._id, { status: 'resolved' })).status, 403);
    assert.equal((await update(reporter, bug._id, { priority: 'critical' })).status, 403);

    const closed = await update(reporter, bug._id, { status: 'closed', statusNote: 'Works after the update' });
    assert.equal(closed.status, 200);

    const reopened = await update(reporter, bug._id, { status: 'open' });
    assert.equal(reopened.status, 200);

    const history = reopened.body.statusHistory;
    assert.deepEqual(history.map((h) => h.status), ['closed', 'open']);
    assert.equal(history[0].note, 'Works after the update');
    assert.equal(history[0].changedBy._id, reporter.user._id);
  });

  it('lets staff move a bug through the whole workflow and change priority', async () => {
    const bug = (await createBug(reporter)).body;
    for (const status of ['in-progress', 'resolved', 'closed', 'open']) {
      assert.equal((await update(developer, bug._id, { status })).status, 200);
    }
    const res = await update(developer, bug._id, { priority: 'critical' });
    assert.equal(res.body.priority, 'critical');
    assert.equal(res.body.statusHistory.length, 4);
  });

  it('accepts an unchanged priority and status from a reporter (full-form saves)', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await update(reporter, bug._id, { priority: 'medium', status: 'open', title: 'Renamed' });
    assert.equal(res.status, 200);
    assert.equal(res.body.statusHistory.length, 0);
  });

  it('ignores a priority a reporter sends when filing; staff may set one', async () => {
    const byReporter = (await createBug(reporter, { priority: 'critical' })).body;
    assert.equal(byReporter.priority, 'medium');

    const byStaff = (await createBug(developer, { priority: 'critical' })).body;
    assert.equal(byStaff.priority, 'critical');
  });
});

describe('automatic analysis of new reports', () => {
  const waitFor = async (check, timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  };

  it('analyses the error log in the background and stores a labelled result', async () => {
    const res = await createBug(reporter, { errorLog: "TypeError: Cannot read properties of undefined (reading 'id')" });
    assert.equal(res.status, 201);
    assert.equal(res.body.analysisQueued, true);

    const analysed = await waitFor(async () => {
      const bug = await Bug.findById(res.body._id);
      return bug.aiInsights?.possibleCause ? bug : null;
    });
    assert.ok(analysed, 'insights were saved');
    assert.equal(analysed.aiInsights.source, 'heuristic');
  });

  it('skips analysis without an error log or once the hourly budget is spent', async () => {
    assert.equal((await createBug(reporter)).body.analysisQueued, false);

    process.env.REPORT_AI_HOURLY_BUDGET = '0';
    try {
      const res = await createBug(reporter, { errorLog: 'Error: over budget' });
      assert.equal(res.body.analysisQueued, false);
    } finally {
      delete process.env.REPORT_AI_HOURLY_BUDGET;
    }
  });
});

describe('comments', () => {
  const addComment = (session, bugId, content = 'Seeing this too') =>
    request.post('/api/comments').set(auth(session)).send({ bugId, content });

  it('adds a comment to a bug and links it', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await addComment(otherReporter, bug._id);
    assert.equal(res.status, 201);
    assert.equal(res.body.author.name, otherReporter.user.name);
    assert.deepEqual((await Bug.findById(bug._id)).comments.map(String), [res.body._id]);
  });

  it('rejects comments on missing bugs, empty and oversized comments', async () => {
    const bug = (await createBug(reporter)).body;
    assert.equal((await addComment(reporter, '64b000000000000000000000')).status, 404);
    assert.equal((await addComment(reporter, 'not-an-id')).status, 404);
    assert.equal((await addComment(reporter, bug._id, '   ')).status, 400);
    assert.equal((await addComment(reporter, bug._id, 'x'.repeat(2001))).status, 400);
  });

  it('lets only the author or an admin delete a comment', async () => {
    const bug = (await createBug(reporter)).body;
    const comment = (await addComment(otherReporter, bug._id)).body;
    const remove = (session) => request.delete(`/api/comments/${comment._id}`).set(auth(session));

    assert.equal((await remove(reporter)).status, 403, 'the bug reporter is not the comment author');
    assert.equal((await remove(developer)).status, 403, 'developers cannot delete other people\'s comments');
    assert.equal((await remove(otherReporter)).status, 200);
    assert.deepEqual((await Bug.findById(bug._id)).comments, []);

    const another = (await addComment(otherReporter, bug._id)).body;
    assert.equal((await request.delete(`/api/comments/${another._id}`).set(auth(admin))).status, 200);
  });
});

describe('profile', () => {
  it('updates the display name and rejects a blank one', async () => {
    const session = await createUser(request);
    const renamed = await request.put('/api/users/profile').set(auth(session)).send({ name: '  Grace Hopper ' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, 'Grace Hopper');
    assert.equal(renamed.body.token, undefined, 'no new token without a password change');

    assert.equal((await request.put('/api/users/profile').set(auth(session)).send({ name: '   ' })).status, 400);
  });

  it('requires the correct current password to change it', async () => {
    const session = await createUser(request);
    const put = (body) => request.put('/api/users/profile').set(auth(session)).send(body);

    assert.equal((await put({ newPassword: 'another-pass' })).status, 400);
    assert.equal((await put({ currentPassword: 'wrong-pass', newPassword: 'another-pass' })).status, 400);
    assert.equal((await put({ currentPassword: session.password, newPassword: '123' })).status, 400);

    const login = await request.post('/api/auth/login').send({ email: session.email, password: session.password });
    assert.equal(login.status, 200, 'failed attempts left the password unchanged');
  });

  it('replaces the avatar and deletes the previous file', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const { UPLOADS_DIR } = await import('../utils/uploads.js');
    const session = await createUser(request);
    const upload = () => request.post('/api/users/avatar').set(auth(session))
      .attach('avatar', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { filename: 'me.png', contentType: 'image/png' });

    const first = await upload();
    assert.equal(first.status, 200);
    const firstFile = path.join(UPLOADS_DIR, path.basename(first.body.avatar));
    assert.ok(fs.existsSync(firstFile));

    const second = await upload();
    assert.notEqual(second.body.avatar, first.body.avatar);
    assert.ok(!fs.existsSync(firstFile), 'the replaced avatar is removed from disk');
  });
});

describe('audit trail', () => {
  const findLog = async (query) => {
    const { default: AuditLog } = await import('../models/AuditLog.model.js');
    // logActivity is fire-and-forget, so give the write a moment to land.
    for (let i = 0; i < 40; i += 1) {
      const log = await AuditLog.findOne(query).sort({ createdAt: -1 });
      if (log) return log;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  };

  it('records sign-ups, failed sign-ins and password changes, never the password', async () => {
    const email = 'audited@test.dev';
    const registered = await request.post('/api/auth/register').send({ name: 'Audited', email, password: 'password123' });
    assert.ok(await findLog({ action: 'USER_REGISTERED', entityId: registered.body.user._id }));

    await request.post('/api/auth/login').send({ email, password: 'guess-attempt-9' });
    const failed = await findLog({ action: 'LOGIN_FAILED', entityId: registered.body.user._id });
    assert.ok(failed);
    assert.ok(!JSON.stringify(failed).includes('guess-attempt-9'));

    const session = { token: registered.body.token };
    await request.put('/api/users/profile').set(auth(session)).send({ currentPassword: 'password123', newPassword: 'password456' });
    assert.ok(await findLog({ action: 'PASSWORD_CHANGED', entityId: registered.body.user._id }));
  });

  it('records comments against the bug they belong to', async () => {
    const bug = (await createBug(reporter)).body;
    const comment = (await request.post('/api/comments').set(auth(developer)).send({ bugId: bug._id, content: 'On it' })).body;
    const added = await findLog({ action: 'COMMENT_ADDED', entityId: bug._id });
    assert.equal(added.entityType, 'comment');
    assert.equal(added.metadata.commentId, comment._id);

    await request.delete(`/api/comments/${comment._id}`).set(auth(developer));
    assert.ok(await findLog({ action: 'COMMENT_DELETED', entityId: bug._id }));
  });

  it('does not label an unanalysed bug as model output', async () => {
    const bug = (await createBug(reporter)).body;
    assert.equal((await Bug.findById(bug._id)).aiInsights?.source, undefined);
  });
});

describe('manual reports', () => {
  it('never merges a manual report into an existing incident', async () => {
    const errorLog = 'RangeError: Maximum call stack size exceeded\n    at loop (src/loop.js:3:1)';
    const first = await createBug(reporter, { title: 'Stack overflow A', errorLog });
    const second = await createBug(otherReporter, { title: 'Stack overflow B', errorLog, description: '<p>Mine</p>' });

    assert.equal(second.status, 201);
    assert.notEqual(second.body._id, first.body._id);
    assert.equal(second.body.description, '<p>Mine</p>');
    assert.equal(second.body.possibleDuplicateOf._id, first.body._id);
  });

  it('keys a manual report with v2 and hints at an SDK bug of the pasted error (P21, P34)', async () => {
    const tag = `hint${Date.now()}`;
    const errorLog = `TypeError: Cannot read properties of undefined (reading '${tag}')\n    at renderReviews (https://shop.example/assets/index-BOtVUl4o.js:17:9933)`;
    // Keys are scoped by project, so both reports name the same one.
    const sdk = await request.post('/api/telemetry/report').send({ project: 'Storefront', title: `Uncaught TypeError: Cannot read properties of undefined (reading '${tag}')`, errorLog });
    const manual = await createBug(reporter, { project: 'Storefront', title: 'The reviews tab is blank for me', errorLog });

    assert.equal(manual.status, 201);
    assert.equal(manual.body.possibleDuplicateOf._id, sdk.body.bugId);
    const stored = await Bug.findById(manual.body._id);
    assert.equal(stored.fingerprintVersion, 2);
    assert.equal(stored.source, 'manual');
  });
});

describe('staff-only endpoints', () => {
  for (const path of ['/api/audit', '/api/health/metrics', '/api/users/assignable']) {
    it(`${path} is closed to reporters and open to developers`, async () => {
      assert.equal((await request.get(path)).status, 401);
      assert.equal((await request.get(path).set(auth(reporter))).status, 403);
      assert.equal((await request.get(path).set(auth(developer))).status, 200);
    });
  }
});

describe('trend statistics', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const trends = async () => (await request.get('/api/bugs/stats/trends').set(auth(reporter))).body;

  it("ends the open-by-day series on the dashboard's live open count", async () => {
    const [series, stats] = await Promise.all([
      trends(),
      request.get('/api/bugs/stats').set(auth(reporter)).then((r) => r.body),
    ]);
    assert.equal(series.openByDay.timezone, 'UTC');
    assert.equal(series.openByDay.days.length, 7);
    assert.equal(series.openByDay.days.at(-1).open, stats.open);
  });

  it('places a backdated bug on exactly the days it was open', async () => {
    const start = await trends();

    // Created five days ago, picked up three days ago. createdAt is immutable
    // through Mongoose, so the history is written with the raw driver.
    const created = await createBug(reporter, { title: 'Backdated trend fixture' });
    const now = Date.now();
    await Bug.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(created.body._id) },
      {
        $set: {
          createdAt: new Date(now - 5 * DAY),
          status: 'in-progress',
          statusHistory: [{ status: 'in-progress', changedAt: new Date(now - 3 * DAY), note: '' }],
        },
      }
    );

    const end = await trends();
    const delta = end.openByDay.days.map((day, i) => day.open - start.openByDay.days[i].open);
    // Oldest first: six days ago (not yet created), five and four days ago
    // (open), then in progress from three days ago onward.
    assert.deepEqual(delta, [0, 1, 1, 0, 0, 0, 0]);
  });

  it('counts a bug once by its first resolution, and never counts a closure', async () => {
    const setStatus = (id, status) =>
      request.put(`/api/bugs/${id}`).set(auth(developer)).send({ status });
    const before = await trends();
    const start = before.timeToResolve;

    const fixed = (await createBug(reporter, { title: 'Resolved, regressed, resolved again' })).body._id;
    for (const status of ['resolved', 'open', 'resolved']) {
      assert.equal((await setStatus(fixed, status)).status, 200);
    }
    const dismissed = (await createBug(reporter, { title: 'Closed without a fix' })).body._id;
    assert.equal((await setStatus(dismissed, 'closed')).status, 200);

    const after = await trends();
    const end = after.timeToResolve;
    assert.equal(end.sampleSize - start.sampleSize, 1);
    // Resolved twice this week is one bug resolved; the closure is none.
    assert.equal(after.resolvedInWindow.count - before.resolvedInWindow.count, 1);
    assert.equal(typeof end.medianMs, 'number');
  });
});

describe('dashboard statistics', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const stats = async () => (await request.get('/api/bugs/stats').set(auth(reporter))).body;

  it('counts named projects, not bugs and not the empty default', async () => {
    const start = await stats();
    const project = `Overview fixture ${Date.now()}`;
    assert.equal((await createBug(reporter, { project })).status, 201);
    assert.equal((await createBug(reporter, { project })).status, 201);
    assert.equal((await createBug(reporter, {})).status, 201);
    const end = await stats();
    assert.equal(end.projects - start.projects, 1);
    assert.equal(end.total - start.total, 3);
    // The delta alone cannot see the empty default being counted: earlier
    // tests already left project-less bugs behind, so it would be counted at
    // both ends and cancel out. Compare the absolute figure as well.
    const named = (await Bug.distinct('project')).filter((name) => name !== '' && name !== null);
    assert.equal(end.projects, named.length);

    // The names come too, sorted, with the empty default left out.
    assert.ok(end.projectNames.includes(project));
    assert.equal(end.projectNames.length, end.projects);
    assert.ok(!end.projectNames.includes(''));
    assert.deepEqual(end.projectNames, [...end.projectNames].sort((a, b) => a.localeCompare(b)));
  });

  it('lists project names alphabetically, not in byte order', async () => {
    // MongoDB's distinct returns byte order, which puts every capitalised name
    // before every lower-case one; a person scanning a dropdown expects A-Z.
    const tag = Date.now();
    await createBug(reporter, { project: `Zebra ${tag}` });
    await createBug(reporter, { project: `apple ${tag}` });
    const names = (await stats()).projectNames;
    assert.ok(names.indexOf(`apple ${tag}`) < names.indexOf(`Zebra ${tag}`), names.join(' | '));
  });

  it('reports when the longest-waiting open bug was created', async () => {
    const created = await createBug(reporter, { title: 'Oldest open fixture' });
    const longAgo = new Date(Date.now() - 40 * DAY);
    await Bug.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(created.body._id) },
      { $set: { createdAt: longAgo } }
    );
    assert.equal((await stats()).oldestOpenAt, longAgo.toISOString());
  });

  it('lists recent bugs by latest activity, with the fields the table needs', async () => {
    const first = (await createBug(reporter, { title: 'Recent fixture A', project: 'Recent fixtures' })).body._id;
    const second = (await createBug(reporter, { title: 'Recent fixture B' })).body._id;
    // Touch the older bug: it must move above the newer one.
    const touched = await request
      .put(`/api/bugs/${first}`)
      .set(auth(developer))
      .send({ priority: 'high', assignedTo: developer.user._id });
    assert.equal(touched.status, 200);

    const { recent } = await stats();
    assert.deepEqual(recent.slice(0, 2).map((bug) => bug._id), [first, second]);
    const row = recent[0];
    assert.equal(row.project, 'Recent fixtures');
    assert.equal(row.assignedTo.name, developer.user.name);
    assert.equal(row.source, 'manual');
    assert.equal(row.occurrences, 1);
    assert.ok(row.updatedAt);
  });
});

describe('bug list', () => {
  const sdkReport = (body) => request.post('/api/telemetry/report').send(body);
  const list = async (query) => (await request.get(`/api/bugs?${query}`).set(auth(reporter))).body;

  it('filters by source: a person or the SDK', async () => {
    const tag = `src${Date.now()}`;
    assert.equal((await createBug(reporter, { title: `Typed by a person ${tag}` })).status, 201);
    assert.equal((await sdkReport({ title: `Thrown in a browser ${tag}`, errorLog: `Error: ${tag}\n    at boom (x.js:1:1)` })).status, 201);

    const sdk = await list(`source=sdk&search=${tag}`);
    const manual = await list(`source=manual&search=${tag}`);
    assert.deepEqual(sdk.bugs.map((b) => b.source), ['sdk']);
    assert.deepEqual(manual.bugs.map((b) => b.source), ['manual']);
    assert.equal((await list(`search=${tag}`)).total, 2);

    const bad = await request.get('/api/bugs?source=robot').set(auth(reporter));
    assert.equal(bad.status, 400);
  });

  it('orders the list by last activity, so the Updated column reads in order', async () => {
    const tag = `order${Date.now()}`;
    const older = (await createBug(reporter, { title: `Older ${tag}` })).body._id;
    const newer = (await createBug(reporter, { title: `Newer ${tag}` })).body._id;
    // Activity on the older bug moves it above the newer one.
    assert.equal((await request.put(`/api/bugs/${older}`).set(auth(developer)).send({ priority: 'high' })).status, 200);

    const { bugs } = await list(`search=${tag}`);
    assert.deepEqual(bugs.map((b) => b._id), [older, newer]);

    const page = (await list('limit=50')).bugs.map((b) => new Date(b.updatedAt).getTime());
    assert.deepEqual(page, [...page].sort((a, b) => b - a));
  });

  it('gives SDK rows their top frame and never sends an error log to a list', async () => {
    const tag = `frame${Date.now()}`;
    await sdkReport({
      title: `Frame fixture ${tag}`,
      errorLog: `TypeError: ${tag}\n    at handleClick (app.js:10:5)\n    at dispatch (react.js:2:2)`,
    });
    await createBug(reporter, { title: `Manual frame fixture ${tag}`, errorLog: 'Error: pasted\n    at somewhere (z.js:1:1)' });

    const { bugs } = await list(`search=${tag}`);
    const sdkRow = bugs.find((b) => b.source === 'sdk');
    const manualRow = bugs.find((b) => b.source === 'manual');
    assert.equal(sdkRow.topFrame, 'at handleClick (app.js:10:5)');
    assert.equal(manualRow.topFrame, null);
    for (const row of bugs) assert.equal('errorLog' in row, false, 'a list row carried its error log');
  });

  it('leaves the SDK 1.4.0 message and component stack out of list rows', async () => {
    const tag = `slim${Date.now()}`;
    await sdkReport({
      title: `Slim fixture ${tag}`,
      errorLog: `TypeError: ${tag}\n    at render (app.js:3:3)`,
      error: { name: 'TypeError', message: tag },
      componentStack: '\n    at Table\n    at Page',
    });
    const { bugs } = await list(`search=${tag}`);
    assert.equal(bugs.length, 1);
    assert.equal('componentStack' in bugs[0], false, 'a list row carried its component stack');
    assert.equal('errorMessage' in bugs[0], false, 'a list row carried its error message');
  });
});

describe('webhooks', () => {
  it('refuses to call arbitrary URLs (SSRF)', async () => {
    for (const url of ['http://169.254.169.254/latest/meta-data', 'https://discord.com.evil.test/api/webhooks/1', 'http://localhost:5000']) {
      const res = await request.post('/api/users/webhooks/test').set(auth(reporter)).send({ type: 'discord', url });
      assert.equal(res.status, 400, url);
    }
  });

  it('refuses to save non-Slack/Discord URLs', async () => {
    const res = await request
      .put('/api/users/webhooks')
      .set(auth(reporter))
      .send({ slackUrl: 'http://10.0.0.1/hook' });
    assert.equal(res.status, 400);
  });
});

describe('telemetry', () => {
  const report = (body) => request.post('/api/telemetry/report').send(body);

  it('deduplicates concurrent reports into one incident without losing counts', async () => {
    const payload = { title: 'Concurrent failure', errorLog: 'Error: race\n    at a (a.js:1:1)', project: 'race-test' };
    const results = await Promise.all(Array.from({ length: 8 }, () => report(payload)));
    assert.ok(results.every((r) => r.status === 200 || r.status === 201));

    const bugs = await Bug.find({ project: 'race-test' });
    assert.equal(bugs.length, 1);
    assert.equal(bugs[0].occurrences, 8);
  });

  it('measures deduplication over SDK reports only, as one population', async () => {
    // The database is shared across this file, so this works in deltas.
    const telemetry = async () =>
      (await request.get('/api/health/metrics').set(auth(developer))).body.telemetry;

    const start = await telemetry();
    const payload = { title: 'Metrics pair', errorLog: 'Error: pair\n    at m (m.js:1:1)', project: 'metrics-pair' };
    for (let i = 0; i < 3; i += 1) await report(payload);
    // A manual report in the same window must move neither half of the pair.
    assert.equal((await createBug(reporter, { title: 'Manual report, never grouped' })).status, 201);
    const end = await telemetry();

    assert.equal(end.sdkCrashesReceived - start.sdkCrashesReceived, 3);
    assert.equal(end.sdkIncidents - start.sdkIncidents, 1);
    assert.equal(end.duplicatesMerged - start.duplicatesMerged, 2);
    assert.equal(end.duplicatesMerged, end.sdkCrashesReceived - end.sdkIncidents);
    assert.equal(typeof end.dedupRate, 'number');
  });

  it('caps new SDK bugs per project and overall each day, but keeps counting repeats', async () => {
    const saved = {
      perProject: process.env.TELEMETRY_NEW_BUGS_PER_PROJECT_DAILY,
      total: process.env.TELEMETRY_NEW_BUGS_DAILY,
    };
    const restore = (name, value) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
    const metrics = async () => (await request.get('/api/health/metrics').set(auth(developer))).body.telemetry;
    // Words, not numbers: the fingerprint strips digits, so "crash 1" and
    // "crash 2" would be one incident.
    const crash = (project, n) => {
      const word = ['alpha', 'bravo', 'charlie'][n - 1];
      return { project, title: `Capped crash ${word}`, errorLog: `Error: capped ${word}\n    at ${word} (${word}.js:1:1)` };
    };

    resetNewBugCapForTests();
    process.env.TELEMETRY_NEW_BUGS_PER_PROJECT_DAILY = '2';
    process.env.TELEMETRY_NEW_BUGS_DAILY = '3';
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      assert.equal((await report(crash('cap-a', 1))).status, 201);
      assert.equal((await report(crash('cap-a', 2))).status, 201);

      // Over the project's cap: refused, stored nowhere, logged and counted.
      const overProject = await report(crash('cap-a', 3));
      assert.equal(overProject.status, 429);
      assert.equal(overProject.body.status, 'dropped');
      assert.match(overProject.body.message, /for this project/);
      // Widget feedback makes a new row too, so it takes a slot as well.
      assert.equal((await report({ kind: 'feedback', project: 'cap-a', title: 'Feedback over cap' })).status, 429);
      assert.equal(await Bug.countDocuments({ project: 'cap-a' }), 2);
      assert.match(warnings.join('\n'), /new-bug cap reached \(project "cap-a"\)/);

      // A repeat of a known crash is still counted, past the cap.
      const repeat = await report(crash('cap-a', 1));
      assert.equal(repeat.status, 200);
      assert.equal(repeat.body.occurrences, 2);

      // Another project has its own allowance, until the overall cap.
      assert.equal((await report(crash('cap-b', 1))).status, 201);
      const overTotal = await report(crash('cap-c', 1));
      assert.equal(overTotal.status, 429);
      assert.doesNotMatch(overTotal.body.message, /for this project/);
      assert.equal(await Bug.countDocuments({ project: 'cap-c' }), 0);

      assert.equal((await metrics()).newReportsDroppedToday, 3);
    } finally {
      console.warn = originalWarn;
      restore('TELEMETRY_NEW_BUGS_PER_PROJECT_DAILY', saved.perProject);
      restore('TELEMETRY_NEW_BUGS_DAILY', saved.total);
      resetNewBugCapForTests();
    }
  });

  it('reopens a resolved incident as a regression', async () => {
    const payload = { title: 'Regressing failure', errorLog: 'Error: back again\n    at b (b.js:1:1)', project: 'regress-test' };
    const created = await report(payload);
    await Bug.updateOne({ _id: created.body.bugId }, { status: 'resolved' });

    await report(payload);
    const bug = await Bug.findById(created.body.bugId);
    assert.equal(bug.status, 'in-progress');
    assert.match(bug.statusHistory.at(-1).note, /Regression/);
  });

  it('clamps oversized fields and coerces invalid enums instead of failing', async () => {
    const res = await report({
      title: 'x'.repeat(500),
      errorLog: 'Error: big',
      priority: 'urgent!!',
      severity: 'catastrophic',
      breadcrumbs: Array.from({ length: 100 }, (_, i) => ({ category: 'bogus', message: `crumb ${i}`, data: { $where: 1 } })),
    });
    assert.equal(res.status, 201);

    const bug = await Bug.findById(res.body.bugId);
    assert.equal(bug.title.length, 200);
    assert.equal(bug.priority, 'high');
    assert.equal(bug.severity, 'major');
    assert.equal(bug.breadcrumbs.length, 30);
    assert.equal(bug.breadcrumbs[0].category, 'console');
    assert.deepEqual(bug.breadcrumbs[0].data, {});
  });

  it('keys new reports with v2, so one error from Chromium and Firefox is one bug', async () => {
    const tag = `engines${Date.now()}`;
    const chromium = {
      project: tag,
      title: "Uncaught TypeError: Cannot read properties of undefined (reading 'price')",
      errorLog: "TypeError: Cannot read properties of undefined (reading 'price')\n    at formatPrice (https://shop.example/app.js:2:54)",
    };
    const firefox = { project: tag, title: 'TypeError: can\'t access property "price", product is undefined', errorLog: 'formatPrice@https://shop.example/app.js:2:46' };

    const first = await report(chromium);
    const second = await report(firefox);
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.bugId, first.body.bugId);

    const bug = await Bug.findById(first.body.bugId);
    assert.equal(bug.fingerprintVersion, 2);
    assert.equal(bug.fingerprint, generateFingerprintV2({ ...chromium, breadcrumbs: [] }));
    assert.equal(bug.occurrences, 2);
  });

  it('leaves bugs the migration merged out of the deduplication metrics (P33)', async () => {
    const telemetry = async () => (await request.get('/api/health/metrics').set(auth(developer))).body.telemetry;
    const created = await report({ title: `Merged away ${Date.now()}`, errorLog: 'Error: merged away', project: 'metrics-merged' });
    const before = await telemetry();
    await Bug.updateOne({ _id: created.body.bugId }, { mergedInto: new mongoose.Types.ObjectId() });
    const after = await telemetry();
    assert.equal(before.sdkIncidents - after.sdkIncidents, 1);
    assert.equal(before.sdkCrashesReceived - after.sdkCrashesReceived, 1);
  });

  // SDK 1.4.0 fields: docs/fingerprint-eval-v2.md, Amendment 1, P15-P16.
  it('stores the SDK 1.4.0 fields, clamped to their caps', async () => {
    const res = await report({
      title: 'v2 SDK report',
      errorLog: 'TypeError: big\n    at f (https://shop.example/app.js:1:1)',
      sdkVersion: '1.4.0'.repeat(20),
      error: { name: 'N'.repeat(500), message: 'm'.repeat(5000) },
      request: { method: 'G'.repeat(40), url: `/api/${'u'.repeat(3000)}`, status: 404 },
      source: { filename: `https://cdn.example/${'f'.repeat(3000)}.js`, lineno: 12, colno: 5 },
      componentStack: 'c'.repeat(10000),
    });
    assert.equal(res.status, 201);

    const bug = await Bug.findById(res.body.bugId);
    assert.equal(bug.source, 'sdk');
    assert.equal(bug.errorName.length, 100);
    assert.equal(bug.errorMessage.length, 1000);
    assert.equal(bug.request.method.length, 16);
    assert.equal(bug.request.url.length, 2000);
    assert.equal(bug.request.status, 404);
    assert.equal(bug.errorLocation.filename.length, 2000);
    assert.equal(bug.errorLocation.lineno, 12);
    assert.equal(bug.errorLocation.colno, 5);
    assert.equal(bug.componentStack.length, 5000);
    assert.equal('sdkVersion' in bug.toObject(), false);
  });

  it('turns SDK 1.4.0 fields of the wrong shape into nulls instead of failing', async () => {
    const res = await report({
      title: 'Hostile v2 fields',
      errorLog: 'Error: hostile',
      error: { name: 7, message: 'kept' },
      request: { method: ['GET'], url: '/api/x', status: '404' },
      source: { filename: { $gt: '' }, lineno: -1, colno: 1.5 },
      componentStack: { $where: 'sleep(1000)' },
    });
    assert.equal(res.status, 201);

    const bug = await Bug.findById(res.body.bugId);
    assert.equal(bug.errorName, null);
    assert.equal(bug.errorMessage, 'kept');
    assert.deepEqual(bug.request.toObject(), { method: '', url: '/api/x', status: null });
    assert.deepEqual(bug.errorLocation.toObject(), { filename: '', lineno: null, colno: null });
    assert.equal(bug.componentStack, '');

    const shapes = [{ error: 'boom' }, { error: { message: 42 } }, { request: ['x'] }, { request: { url: 5 } }, { source: 42 }];
    for (const [i, body] of shapes.entries()) {
      // A distinct error each time, so none is grouped as a repeat of another
      // (in letters: the key in use normalises digits away).
      const name = 'abcde'[i];
      const r = await report({ title: `Wrong shape ${name}`, errorLog: `Error: shape ${name}`, ...body });
      assert.equal(r.status, 201, JSON.stringify(body));
      const b = await Bug.findById(r.body.bugId);
      assert.equal(b.errorMessage, null);
      assert.equal(b.request, null);
      assert.equal(b.errorLocation, null);
    }
  });

  it('stores an older SDK report exactly as before, with the new fields empty', async () => {
    const res = await report({ title: 'Old SDK shape', errorLog: 'Error: old\n    at o (o.js:1:1)', project: 'old-sdk' });
    const bug = await Bug.findById(res.body.bugId);
    assert.equal(bug.title, 'Old SDK shape');
    assert.equal(bug.errorLog, 'Error: old\n    at o (o.js:1:1)');
    assert.equal(bug.errorName, null);
    assert.equal(bug.errorMessage, null);
    assert.equal(bug.request, null);
    assert.equal(bug.errorLocation, null);
    assert.equal(bug.componentStack, '');
  });

  it('never lets a public report claim critical priority or blocker severity', async () => {
    const res = await report({ title: 'Escalation attempt', errorLog: 'Error: loud', priority: 'critical', severity: 'blocker' });
    const bug = await Bug.findById(res.body.bugId);
    assert.equal(bug.priority, 'high');
    assert.equal(bug.severity, 'major');
  });

  it('requires the ingest key when one is configured', async () => {
    process.env.TELEMETRY_INGEST_KEY = 'secret-key';
    try {
      assert.equal((await report({ title: 'keyed' })).status, 401);
      const ok = await request.post('/api/telemetry/report').set('X-BugSense-Key', 'secret-key').send({ title: 'keyed' });
      assert.equal(ok.status, 201);
    } finally {
      delete process.env.TELEMETRY_INGEST_KEY;
    }
  });

  it('allows cross-origin SDK requests', async () => {
    const res = await request
      .options('/api/telemetry/report')
      .set('Origin', 'https://customer-site.example')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-bugsense-key');
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], 'https://customer-site.example');
  });
});

describe('SDK script CORS', () => {
  const customer = 'https://customer-site.example';

  it('serves the SDK to any origin, without credentials', async () => {
    const res = await request.get('/sdk/bugsense.js').set('Origin', customer);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /javascript/);
    assert.equal(res.headers['access-control-allow-origin'], '*');
    assert.equal(res.headers['access-control-allow-credentials'], undefined);
  });

  it('gives the dashboard origin the same header, not its credentialed policy', async () => {
    const res = await request.get('/sdk/bugsense.js').set('Origin', getPrimaryClientUrl());
    assert.equal(res.headers['access-control-allow-origin'], '*');
    assert.equal(res.headers['access-control-allow-credentials'], undefined);
  });

  it('does not widen CORS on the API', async () => {
    const foreign = await request.get('/api/health').set('Origin', customer);
    assert.equal(foreign.status, 200);
    assert.equal(foreign.headers['access-control-allow-origin'], undefined);

    const dashboard = await request.get('/api/health').set('Origin', getPrimaryClientUrl());
    assert.equal(dashboard.headers['access-control-allow-origin'], getPrimaryClientUrl());
    assert.equal(dashboard.headers['access-control-allow-credentials'], 'true');
  });

  it('does not widen CORS on uploads', async () => {
    const res = await request.get('/uploads/missing.png').set('Origin', customer);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });
});

describe('upload storage', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('keeps uploads on local disk when Cloudinary is not configured', async () => {
    const bug = (await createBug(reporter)).body;
    const res = await request.post(`/api/bugs/${bug._id}/screenshot`).set(auth(reporter))
      .attach('screenshot', png, { filename: 'x.png', contentType: 'image/png' });
    assert.equal(res.status, 200);
    // Unguessable: the files are served publicly by name.
    assert.match(res.body.screenshot, /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/);
  });

  it('moves uploads to Cloudinary when CLOUDINARY_URL is set, and removes the replaced image', async () => {
    const { v2: cloudinary } = await import('cloudinary');
    const fs = await import('fs');
    const realUpload = cloudinary.uploader.upload;
    const realDestroy = cloudinary.uploader.destroy;
    const uploaded = [];
    const destroyed = [];
    let n = 0;
    cloudinary.uploader.upload = async (path, options) => {
      uploaded.push({ path, options, existedLocally: fs.existsSync(path) });
      n += 1;
      return { secure_url: `https://res.cloudinary.com/demo/image/upload/v1/bugsense/shot-${n}.png` };
    };
    cloudinary.uploader.destroy = async (publicId) => { destroyed.push(publicId); return { result: 'ok' }; };
    process.env.CLOUDINARY_URL = 'cloudinary://key:secret@demo';

    try {
      const bug = (await createBug(reporter)).body;
      const send = () => request.post(`/api/bugs/${bug._id}/screenshot`).set(auth(reporter))
        .attach('screenshot', png, { filename: 'x.png', contentType: 'image/png' });

      const first = await send();
      assert.equal(first.status, 200);
      assert.equal(first.body.screenshot, 'https://res.cloudinary.com/demo/image/upload/v1/bugsense/shot-1.png');
      assert.equal(uploaded[0].options.folder, 'bugsense');
      assert.ok(uploaded[0].existedLocally, 'Multer stored and validated the file first');
      assert.ok(!fs.existsSync(uploaded[0].path), 'the local copy is removed after upload');

      await send();
      assert.deepEqual(destroyed, ['bugsense/shot-1'], 'the replaced image is deleted from Cloudinary');
    } finally {
      cloudinary.uploader.upload = realUpload;
      cloudinary.uploader.destroy = realDestroy;
      delete process.env.CLOUDINARY_URL;
    }
  });

  it('reports a Cloudinary outage as 502 and leaves no local file behind', async () => {
    const { v2: cloudinary } = await import('cloudinary');
    const fs = await import('fs');
    const realUpload = cloudinary.uploader.upload;
    let localPath;
    cloudinary.uploader.upload = async (path) => { localPath = path; throw new Error('network down'); };
    process.env.CLOUDINARY_URL = 'cloudinary://key:secret@demo';

    try {
      const bug = (await createBug(reporter)).body;
      const res = await request.post(`/api/bugs/${bug._id}/screenshot`).set(auth(reporter))
        .attach('screenshot', png, { filename: 'x.png', contentType: 'image/png' });
      assert.equal(res.status, 502);
      assert.ok(!fs.existsSync(localPath));
      assert.equal((await Bug.findById(bug._id)).screenshot, '');
    } finally {
      cloudinary.uploader.upload = realUpload;
      delete process.env.CLOUDINARY_URL;
    }
  });
});

describe('alerts', () => {
  it('sends operator channels only critical, blocker and regression alerts, never following redirects', async () => {
    const { dispatchWebhookAlert } = await import('../services/webhook.service.js');
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, redirect: init.redirect });
      return new Response(null, { status: 204 });
    };
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/1/abc';

    try {
      const base = { _id: '64b000000000000000000001', title: 'Alert test', status: 'open', occurrences: 1 };
      await dispatchWebhookAlert({ ...base, priority: 'high', severity: 'major' }, 'created');
      assert.equal(calls.length, 0, 'an ordinary new bug does not page anyone');

      await dispatchWebhookAlert({ ...base, priority: 'critical', severity: 'minor' }, 'created');
      await dispatchWebhookAlert({ ...base, priority: 'low', severity: 'blocker' }, 'created');
      await dispatchWebhookAlert({ ...base, priority: 'low', severity: 'minor' }, 'regression');
      assert.equal(calls.length, 3);
      assert.ok(calls.every((c) => c.redirect === 'error'));
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.DISCORD_WEBHOOK_URL;
    }
  });

  describe('who can page the channels', () => {
    let realFetch;
    let calls;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

    before(() => {
      realFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      };
      process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/T1/B1/xyz';
    });
    after(() => {
      globalThis.fetch = realFetch;
      delete process.env.SLACK_WEBHOOK_URL;
    });

    it('does not page for a blocker a reporter files', async () => {
      calls = [];
      assert.equal((await createBug(reporter, { severity: 'blocker' })).status, 201);
      await settle();
      assert.equal(calls.length, 0);
    });

    it('pages when staff escalate a bug, and only on the escalation itself', async () => {
      calls = [];
      const bug = (await createBug(reporter, { title: 'Ping <!channel> & <@U1>' })).body;
      const escalate = () => request.put(`/api/bugs/${bug._id}`).set(auth(developer)).send({ priority: 'critical' });

      assert.equal((await escalate()).status, 200);
      await settle();
      assert.equal(calls.length, 1);
      assert.match(calls[0].body.text, /\[ESCALATED\]/);
      // Report text cannot mention the channel or a user in Slack.
      assert.match(calls[0].body.text, /Ping &lt;!channel&gt; &amp; &lt;@U1&gt;/);

      assert.equal((await escalate()).status, 200);
      await settle();
      assert.equal(calls.length, 1, 'saving an already-critical bug pages no one');
    });

    it('does not let a reporter escalate through the edit form', async () => {
      calls = [];
      const bug = (await createBug(reporter)).body;
      const res = await request.put(`/api/bugs/${bug._id}`).set(auth(reporter)).send({ severity: 'blocker' });
      assert.equal(res.status, 200);
      await settle();
      assert.equal(calls.length, 0);
    });
  });
});

describe('socket.io', () => {
  const connect = (token) =>
    new Promise((resolve) => {
      const socket = ioClient(`http://localhost:${port}`, { auth: token ? { token } : {}, transports: ['websocket'], reconnection: false });
      socket.on('connect', () => { socket.close(); resolve('connected'); });
      socket.on('connect_error', (err) => { socket.close(); resolve(err.message); });
    });

  it('rejects connections without a valid token', async () => {
    assert.equal(await connect(), 'unauthorized');
    assert.equal(await connect('garbage'), 'unauthorized');
  });

  it('accepts connections with a valid token', async () => {
    assert.equal(await connect(reporter.token), 'connected');
  });

  it('broadcasts a slim bug to everyone and the full bug only to its room', async () => {
    const bug = (await createBug(reporter, { errorLog: 'Error: secret stack' })).body;

    const open = () =>
      new Promise((resolve, reject) => {
        const socket = ioClient(`http://localhost:${port}`, { auth: { token: developer.token }, transports: ['websocket'], reconnection: false });
        socket.on('connect', () => resolve(socket));
        socket.on('connect_error', reject);
      });
    const next = (socket, event) =>
      new Promise((resolve) => {
        const handler = (payload) => {
          if (payload._id !== bug._id) return;
          socket.off(event, handler);
          resolve(payload);
        };
        socket.on(event, handler);
      });

    const listViewer = await open();
    const detailViewer = await open();
    try {
      detailViewer.emit('join:bug', bug._id);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const slim = next(listViewer, 'bug:updated');
      const full = next(detailViewer, 'bug:detail:updated');
      let leaked = false;
      listViewer.on('bug:detail:updated', () => { leaked = true; });

      await request.put(`/api/bugs/${bug._id}`).set(auth(developer)).send({ status: 'in-progress' });

      const [slimPayload, fullPayload] = await Promise.all([slim, full]);
      assert.equal(slimPayload.status, 'in-progress');
      assert.equal(slimPayload.errorLog, undefined);
      assert.equal(slimPayload.statusHistory, undefined);
      assert.equal(slimPayload.reporter.name, reporter.user.name, 'list payload is still populated');

      assert.equal(fullPayload.errorLog, 'Error: secret stack');
      assert.equal(fullPayload.statusHistory[0].changedBy.name, developer.user.name);
      assert.equal(leaked, false, 'only room members get the full document');
    } finally {
      listViewer.close();
      detailViewer.close();
    }
  });
});

describe('AI on a saved bug', () => {
  it('analyses a saved bug from its stored log, never from text in the request', async () => {
    const bug = (await createBug(reporter, { errorLog: "TypeError: Cannot read properties of undefined (reading 'id')" })).body;
    const res = await request
      .post('/api/ai/analyze')
      .set(auth(reporter))
      .send({ bugId: bug._id, errorLog: 'MongoServerError: connection refused' });
    assert.equal(res.status, 200);
    assert.match(res.body.possibleCause, /Null or undefined/);

    const noLog = (await createBug(reporter)).body;
    const empty = await request.post('/api/ai/analyze').set(auth(reporter)).send({ bugId: noLog._id, errorLog: 'Error: x' });
    assert.equal(empty.status, 400);
  });

  describe('patches, against a stub model', () => {
    const savedKey = process.env.ANTHROPIC_API_KEY;
    const savedWarn = console.warn;
    let requests;
    let reply;

    before(() => {
      setAIClientForTests({ beta: { messages: { create: async (params) => { requests.push(params); return reply; } } } });
      // A failed model call logs a warning; it is expected here.
      console.warn = () => {};
    });
    after(() => {
      setAIClientForTests(undefined);
      console.warn = savedWarn;
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
    });

    const modelWrites = (diff) => ({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ diff, explanation: 'Guard the access.' }) }],
    });
    // A reporter may patch their own bug; a one-off from request text is staff-only.
    const patch = (body) => request.post('/api/ai/generate-patch').set(auth(body.bugId ? reporter : developer)).send(body);

    it('generates a saved bug\'s patch from its stored data, never from text in the request', async () => {
      process.env.ANTHROPIC_API_KEY = 'test-key-not-used';
      requests = [];
      reply = modelWrites('--- a/cart.js\n+++ b/cart.js\n@@ -1 +1 @@\n-total.toFixed(2)\n+(total ?? 0).toFixed(2)');
      const bug = (await createBug(reporter, {
        errorLog: "TypeError: stored-log-marker (reading 'toFixed')",
        description: '<p>stored-description-marker</p>',
        steps: ['stored-step-marker'],
      })).body;

      const res = await patch({
        bugId: bug._id,
        errorLog: 'request-log-marker',
        bugDescription: 'request-description-marker',
        steps: ['request-step-marker'],
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.source, 'claude');

      // Filing the bug also queued a background analysis through the same
      // stub, so the patch request is picked out by its instructions.
      const patchRequests = requests.filter((params) => /unified Git diff/.test(params.system));
      assert.equal(patchRequests.length, 1);
      const sent = patchRequests[0].messages[0].content;
      for (const marker of ['stored-log-marker', 'stored-description-marker', 'stored-step-marker']) {
        assert.match(sent, new RegExp(marker), `the model saw ${marker}`);
      }
      assert.doesNotMatch(sent, /request-(log|description|step)-marker/, 'no request text reached the model');
      assert.equal((await Bug.findById(bug._id)).gitPatch.diff, res.body.diff);
    });

    it('saves only a patch the model wrote, and never replaces one with nothing', async () => {
      process.env.ANTHROPIC_API_KEY = 'test-key-not-used';
      requests = [];
      const bug = (await createBug(reporter, { errorLog: 'TypeError: x is undefined\n    at run (src/app.js:10:5)' })).body;

      reply = modelWrites('--- a/app.js\n+++ b/app.js\n@@ -10 +10 @@\n-x.run()\n+x?.run()');
      const saved = await patch({ bugId: bug._id });
      assert.equal(saved.body.source, 'claude');
      const kept = saved.body.diff;

      // The model declines: the result is 'unavailable' and must not be saved.
      reply = { stop_reason: 'refusal', content: [] };
      const declined = await patch({ bugId: bug._id });
      assert.equal(declined.status, 200);
      assert.equal(declined.body.source, 'unavailable');
      assert.equal(declined.body.diff, '');
      assert.equal((await Bug.findById(bug._id)).gitPatch.diff, kept, 'a declined call leaves the saved patch alone');

      // No API key at all: also 'unavailable', also not saved.
      delete process.env.ANTHROPIC_API_KEY;
      const offline = await patch({ bugId: bug._id });
      assert.equal(offline.body.source, 'unavailable');
      assert.equal((await Bug.findById(bug._id)).gitPatch.diff, kept, 'an offline call leaves the saved patch alone');

      // And a bug that never had a patch gets none saved.
      const fresh = (await createBug(reporter, { errorLog: 'Error: never patched' })).body;
      await patch({ bugId: fresh._id });
      assert.equal((await Bug.findById(fresh._id)).gitPatch?.diff || '', '');
    });

    it('patches a one-off from the request text alone, saving nothing, and needs a string to work from', async () => {
      process.env.ANTHROPIC_API_KEY = 'test-key-not-used';
      requests = [];
      reply = modelWrites('--- a/api.js\n+++ b/api.js\n@@ -4 +4 @@\n-res.data.items\n+res.data?.items ?? []');
      const patchedBugs = () => Bug.countDocuments({ 'gitPatch.diff': { $nin: ['', null] } });
      const before = await patchedBugs();

      // Nothing to work from, or nothing but non-strings: refused before any model call.
      for (const body of [{}, { errorLog: 42, bugDescription: { html: '<p>x</p>' }, steps: ['ignored'] }]) {
        const refused = await patch(body);
        assert.equal(refused.status, 400, `refused ${JSON.stringify(body)}`);
        assert.match(refused.body.message, /Error log or bug description is required/);
      }
      assert.equal(requests.length, 0, 'a refused request never reaches the model');

      const res = await patch({
        errorLog: "TypeError: request-log-marker (reading 'items')",
        bugDescription: '<p>request-description-marker</p>',
        steps: ['request-step-marker', 7],
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.source, 'claude');
      assert.match(res.body.diff, /res\.data\?\.items/);

      assert.equal(requests.length, 1);
      const sent = requests[0].messages[0].content;
      for (const marker of ['request-log-marker', 'request-description-marker', 'request-step-marker']) {
        assert.match(sent, new RegExp(marker), `the model saw ${marker}`);
      }
      assert.match(sent, /^7$/m, 'non-string steps are sent as text');
      assert.equal(await patchedBugs(), before, 'a patch with no bugId is saved on no bug');
    });

    it('refuses model calls past the daily cap, and charges nothing without a key', async () => {
      const savedCap = process.env.INTERACTIVE_AI_DAILY_BUDGET;
      process.env.INTERACTIVE_AI_DAILY_BUDGET = '0';
      try {
        process.env.ANTHROPIC_API_KEY = 'test-key-not-used';
        requests = [];
        const bug = (await createBug(reporter, { errorLog: 'TypeError: capped' })).body;
        requests = []; // filing queued a background analysis, which has its own budget

        const calls = [
          request.post('/api/ai/analyze').set(auth(developer)).send({ errorLog: 'TypeError: capped' }),
          request.post('/api/ai/analyze').set(auth(reporter)).send({ bugId: bug._id }),
          request.post('/api/ai/generate-patch').set(auth(reporter)).send({ bugId: bug._id }),
          request.post('/api/ai/post-mortem').set(auth(reporter)).send({ bugId: bug._id }),
        ];
        for (const res of await Promise.all(calls)) {
          assert.equal(res.status, 429);
          assert.match(res.body.message, /daily limit on AI calls/);
        }
        assert.equal(requests.length, 0, 'no capped call reached the model');

        // Without a key nothing is spent, so the heuristic still answers.
        delete process.env.ANTHROPIC_API_KEY;
        const offline = await request.post('/api/ai/analyze').set(auth(developer)).send({ errorLog: 'TypeError: capped' });
        assert.equal(offline.status, 200);
        assert.equal(offline.body.source, 'heuristic');
      } finally {
        if (savedCap === undefined) delete process.env.INTERACTIVE_AI_DAILY_BUDGET;
        else process.env.INTERACTIVE_AI_DAILY_BUDGET = savedCap;
      }
    });
  });
});

describe('editing a bug\'s error log', () => {
  it('re-keys a manual bug when its log changes and marks the analysis outdated', async () => {
    const bug = (await createBug(reporter, { errorLog: 'TypeError: first\n    at a (src/a.js:1:1)' })).body;
    await Bug.updateOne({ _id: bug._id }, { aiInsights: { possibleCause: 'c', suggestedFix: 'f', source: 'heuristic' } });
    const before = await Bug.findById(bug._id);

    const res = await request.put(`/api/bugs/${bug._id}`).set(auth(reporter)).send({ errorLog: 'RangeError: second\n    at b (src/b.js:2:2)' });
    assert.equal(res.status, 200);
    const after = await Bug.findById(bug._id);
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.equal(after.aiInsights.outdated, true);

    // A fresh analysis replaces the flag.
    await request.post('/api/ai/analyze').set(auth(reporter)).send({ bugId: bug._id });
    assert.equal((await Bug.findById(bug._id)).aiInsights.outdated, undefined);
  });
});

describe('SDK widget feedback', () => {
  const report = (body) => request.post('/api/telemetry/report').send(body);

  it('files every feedback report separately, and still merges crashes', async () => {
    const feedback = { kind: 'feedback', title: 'Checkout is slow', description: 'Checkout is slow' };
    const first = await report(feedback);
    const second = await report(feedback);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(first.body.bugId, second.body.bugId);
    const stored = await Bug.findById(first.body.bugId);
    assert.deepEqual(stored.tags, ['feedback']);
    assert.equal(stored.fingerprint, null);
    assert.equal(stored.fingerprintVersion, 2, 'the migration must not pick it up');

    const crash = { title: 'TypeError: feedback-test', errorLog: 'TypeError: feedback-test\n    at x (src/x.js:1:1)' };
    await report(crash);
    assert.equal((await report(crash)).body.status, 'deduplicated');
  });

  it('refuses feedback with a blank title and keeps serving', async () => {
    const refused = await report({ kind: 'feedback', title: '   ' });
    assert.equal(refused.status, 400);
    assert.equal((await report({ kind: 'feedback', title: 'Still here' })).status, 201);
  });
});

describe('status history kinds', () => {
  const report = (body) => request.post('/api/telemetry/report').send(body);

  it('marks a telemetry regression with its kind', async () => {
    const crash = { title: 'Error: kinds', errorLog: 'Error: kinds\n    at k (src/k.js:1:1)' };
    const { bugId } = (await report(crash)).body;
    await Bug.updateOne({ _id: bugId }, { status: 'resolved' });
    await report(crash);
    assert.equal((await Bug.findById(bugId)).statusHistory.at(-1).kind, 'regression');
  });
});

describe('regressions and releases', () => {
  const report = (body) => request.post('/api/telemetry/report').send(body);
  const crashIn = (name, release) =>
    report({ title: `Error: ${name}`, errorLog: `Error: ${name}\n    at r (src/r.js:1:1)`, ...(release && { release }) });
  const fixedBug = async (name, release) => {
    const { bugId } = (await crashIn(name, release)).body;
    await Bug.updateOne({ _id: bugId }, { status: 'resolved' });
    return bugId;
  };

  it('counts a crash from a release already seen without reopening the bug', async () => {
    const bugId = await fixedBug('old tab', '1.0.0');
    await crashIn('old tab', '1.0.0');
    const bug = await Bug.findById(bugId);
    assert.equal(bug.status, 'resolved');
    assert.equal(bug.occurrences, 2);
  });

  it('reopens once for a new release, which then counts as seen', async () => {
    const bugId = await fixedBug('new build', '1.0.0');
    await Promise.all(Array.from({ length: 5 }, () => crashIn('new build', '1.1.0')));
    const bug = await Bug.findById(bugId);
    assert.equal(bug.status, 'in-progress');
    assert.equal(bug.statusHistory.filter((entry) => entry.kind === 'regression').length, 1);
    assert.deepEqual([...bug.releases], ['1.0.0', '1.1.0']);
  });

  it('reopens when the report names no release', async () => {
    const bugId = await fixedBug('unnamed', '1.0.0');
    await crashIn('unnamed');
    assert.equal((await Bug.findById(bugId)).status, 'in-progress');
  });

  it('notes each release an open bug is seen in, up to the cap', async () => {
    const { bugId } = (await crashIn('many', 'r0')).body;
    await Bug.updateOne({ _id: bugId }, { releases: Array.from({ length: 50 }, (_, i) => `r${i}`) });
    await crashIn('many', 'r50');
    await crashIn('many', 'r50');
    const { releases } = await Bug.findById(bugId);
    assert.equal(releases.length, 50);
    assert.equal(releases.at(-1), 'r50');
    assert.equal(releases.filter((r) => r === 'r50').length, 1);
  });

  it('ignores a release that is not a string', async () => {
    const res = await report({ title: 'Error: odd release', errorLog: 'Error: odd release', release: { $ne: 1 } });
    assert.equal(res.status, 201);
    assert.deepEqual([...(await Bug.findById(res.body.bugId)).releases], []);
  });
});

describe('merged bugs', () => {
  it('links a merged bug to the one it joined', async () => {
    const survivor = (await createBug(developer, { title: 'Survivor' })).body;
    const merged = (await createBug(developer, { title: 'Merged away' })).body;
    await Bug.updateOne({ _id: merged._id }, { mergedInto: survivor._id, status: 'closed' });
    const res = await request.get(`/api/bugs/${merged._id}`).set(auth(reporter));
    assert.equal(res.body.mergedInto.title, 'Survivor');
  });
});

describe('replacing a screenshot', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('retires the annotation when the screenshot it was drawn on is replaced', async () => {
    const bug = (await createBug(reporter)).body;
    const upload = (path, field) =>
      request.post(`/api/bugs/${bug._id}/${path}`).set(auth(reporter)).attach(field, png, { filename: 'x.png', contentType: 'image/png' });

    await upload('screenshot', 'screenshot');
    assert.ok((await upload('annotation', 'annotation')).body.annotatedScreenshot);
    const replaced = await upload('screenshot', 'screenshot');
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.annotatedScreenshot, '');
    assert.equal((await Bug.findById(bug._id)).annotatedScreenshot, '');
  });
});

describe('post-mortem rights', () => {
  it('only lets people who can edit a bug generate its post-mortem', async () => {
    const bug = (await createBug(reporter)).body;
    const post = (session) => request.post('/api/ai/post-mortem').set(auth(session)).send({ bugId: bug._id });
    assert.equal((await post(otherReporter)).status, 403);
    assert.equal((await post(reporter)).status, 200);
    assert.equal((await post(developer)).status, 200);
  });
});

describe('sockets after a password change', () => {
  it('closes an account\'s sockets when its password changes', async () => {
    const session = await createUser(request, { role: 'developer' });
    const socket = ioClient(`http://localhost:${port}`, { auth: { token: session.token }, transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => {
      socket.on('connect', resolve);
      socket.on('connect_error', reject);
    });

    const disconnected = new Promise((resolve) => socket.on('disconnect', resolve));
    const res = await request
      .put('/api/users/profile')
      .set(auth(session))
      .send({ currentPassword: session.password, newPassword: 'a-new-password' });
    assert.equal(res.status, 200);
    assert.equal(await disconnected, 'io server disconnect');
    socket.close();
  });
});

describe('webhook alert switches', () => {
  it('accepts only booleans for the webhook alert switches', async () => {
    const res = await request.put('/api/users/webhooks').set(auth(reporter)).send({ alertOnCritical: 'false' });
    assert.equal(res.status, 400);
    const ok = await request.put('/api/users/webhooks').set(auth(reporter)).send({ alertOnCritical: false });
    assert.equal(ok.body.webhooks.alertOnCritical, false);
  });
});
