const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findPassedTree } = require('./ci-reuse.cjs');
const context = { repo: { owner: 'qaml-ai', repo: 'camel-bots' }, runId: 99 };
const tree = 'a'.repeat(40);
function fixture(overrides = {}, artifactOverrides = {}) {
  const run = { workflow_id: 1, status: 'completed', conclusion: 'success',
    repository: { full_name: 'qaml-ai/camel-bots' },
    head_repository: { full_name: 'qaml-ai/camel-bots' },
    event: 'pull_request', head_branch: 'feature', html_url: 'https://example.test/run/10', ...overrides };
  return { rest: { actions: {
    getWorkflow: async () => ({ data: { id: 1 } }),
    listArtifactsForRepo: async (query) => {
      assert.equal(query.name, `ci-tested-tree-${tree}`);
      return { data: { artifacts: [{ expired: false, workflow_run: { id: 10 }, ...artifactOverrides }] } };
    },
    getWorkflowRun: async () => ({ data: run }),
  } } };
}
test('reuses the successful full CI run owning the exact-tree marker', async () => {
  for (const event of ['pull_request', 'workflow_dispatch', 'push']) {
    assert.equal(await findPassedTree({ github: fixture({ event }), context, tree }), 'https://example.test/run/10');
  }
});
test('rejects failed, cancelled, incomplete, foreign, wrong-workflow and main runs', async () => {
  for (const change of [ { conclusion: 'failure' }, { conclusion: 'cancelled' },
    { status: 'in_progress' }, { workflow_id: 2 }, { head_branch: 'main' },
    { event: 'workflow_run' }, { repository: { full_name: 'other/repo' } },
    { head_repository: { full_name: 'fork/camel-bots' } } ]) {
    assert.equal(await findPassedTree({ github: fixture(change), context, tree }), null);
  }
});
test('ignores expired, orphaned and current-run markers', async () => {
  for (const change of [{ expired: true }, { workflow_run: null }, { workflow_run: { id: 99 } }]) {
    assert.equal(await findPassedTree({ github: fixture({}, change), context, tree }), null);
  }
});
test('manual deploy may use a successful main run with a tested-tree marker', async () => {
  assert.equal(await findPassedTree({ github: fixture({ head_branch: 'main' }), context, tree, allowMain: true }), 'https://example.test/run/10');
});
test('missing proof or API failure defaults to running checks', async () => {
  const reuse = require('./ci-reuse.cjs');
  const outputs = [];
  const core = { setOutput: (...args) => outputs.push(args), warning: () => {} };
  const github = fixture();
  github.rest.actions.getWorkflow = async () => { throw new Error('rate limited'); };
  assert.equal(await reuse({ github, context, core }), false);
  assert.deepEqual(outputs, [['passed', 'false']]);
});
