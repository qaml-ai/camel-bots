const { execFileSync } = require('node:child_process');

// Artifacts name the tree actually checked out (the merge tree on a PR). A marker
// is only evidence when its owning CI run finished successfully in this repo.
async function findPassedTree({ github, context, tree, allowMain = false }) {
  const repo = context.repo;
  const { data: workflow } = await github.rest.actions.getWorkflow({
    ...repo, workflow_id: 'ci.yml',
  });
  const { data } = await github.rest.actions.listArtifactsForRepo({
    ...repo, name: `ci-tested-tree-${tree}`, per_page: 100,
  });
  for (const artifact of data.artifacts.slice(0, 10)) {
    if (artifact.expired || !artifact.workflow_run ||
        String(artifact.workflow_run.id) === String(context.runId)) continue;
    const { data: run } = await github.rest.actions.getWorkflowRun({
      ...repo, run_id: artifact.workflow_run.id,
    });
    if (run.workflow_id !== workflow.id || run.status !== 'completed' ||
        run.conclusion !== 'success' ||
        run.repository?.full_name !== `${repo.owner}/${repo.repo}` ||
        run.head_repository?.full_name !== `${repo.owner}/${repo.repo}` ||
        !['pull_request', 'push', 'workflow_dispatch'].includes(run.event) ||
        (!allowMain && run.head_branch === 'main')) continue;
    return run.html_url;
  }
  return null;
}

async function reuse({ github, context, core, allowMain = false }) {
  core.setOutput('passed', 'false');
  try {
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const source = await findPassedTree({ github, context, tree, allowMain });
    if (!source) return false;
    core.info(`Tree ${tree} passed CI: ${source}`);
    core.setOutput('passed', 'true');
    await core.summary.addRaw(`Reused successful CI for tree \`${tree}\`: ${source}`).write();
    return true;
  } catch {
    // A lookup outage must spend CI minutes, never turn an untested tree green.
    core.warning('Could not verify a previous successful CI run; no result reused.');
    return false;
  }
}
module.exports = reuse;
module.exports.findPassedTree = findPassedTree;
