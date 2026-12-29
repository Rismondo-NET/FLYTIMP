import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
const WORKFLOW = '.github/workflows/ci.yml';
// An older pass says nothing about tests that depend on the date.
const MAX_AGE = 24 * 60 * 60 * 1000;

/** The name of the job that records which source tree passed the complete suite. */
export const proofName = (number, tree) => `PR ${number} passed tree ${tree}`;

/**
 * Finds the pull request run that already tested the tree now on main. Returns its id, or null
 * when anything is missing, unfinished, failed, ambiguous or older than a day, so that main runs the whole suite.
 * @param {{ event: string, ref: string, sha: string, tree: string, repositoryId: string }} source
 * @param {(path: string) => Promise<any>} read GET a path below the repository's API address
 * @param {number} [now]
 * @returns {Promise<number | null>}
 */
export async function findTestedRun(
  { event, ref, sha, tree, repositoryId },
  read,
  now = Date.now(),
) {
  if (event !== 'push' || ref !== 'refs/heads/main') return null;
  if (!SHA.test(sha) || !SHA.test(tree) || !/^[1-9]\d*$/.test(repositoryId)) return null;

  // The merge itself is the evidence, not a branch name or a commit message.
  const pulls = await read(`commits/${sha}/pulls`);
  if (pulls.length !== 1) return null;
  const [pull] = pulls;
  if (
    !pull.merged_at ||
    pull.merge_commit_sha !== sha ||
    pull.base.ref !== 'main' ||
    String(pull.base.repo.id) !== repositoryId ||
    String(pull.head.repo?.id) !== repositoryId ||
    !SHA.test(pull.head.sha)
  )
    return null;

  // Not filtered by success: a newer failed or unfinished run must win over an older pass.
  const list = await read(
    `actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pull.head.sha}&per_page=1`,
  );
  const run = list.workflow_runs[0];
  // A fork can change its workflow and choose any job name, so the run must come from a
  // branch of this repository. GitHub leaves its own association empty for public
  // repositories. When it names a pull request, it must be exactly this one.
  const links = run?.pull_requests;
  const link = links?.[0];
  if (
    !run ||
    String(run.repository?.id) !== repositoryId ||
    !Array.isArray(links) ||
    links.length > 1 ||
    (link &&
      (link.number !== pull.number ||
        link.base?.ref !== 'main' ||
        String(link.base?.repo?.id) !== repositoryId ||
        link.head?.sha !== pull.head.sha ||
        String(link.head?.repo?.id) !== repositoryId)) ||
    !pull.head.ref ||
    run.head_branch !== pull.head.ref ||
    run.path !== WORKFLOW ||
    run.event !== 'pull_request' ||
    run.head_sha !== pull.head.sha ||
    String(run.head_repository?.id) !== repositoryId ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    !(now - Date.parse(run.run_started_at) <= MAX_AGE)
  )
    return null;

  const { total_count: total, jobs } = await read(
    `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (total !== jobs.length) return null;
  const proof = jobs.filter((job) => job.name === proofName(pull.number, tree));
  return proof.length === 1 && proof[0].conclusion === 'success' ? run.id : null;
}

async function main() {
  const env = process.env;
  const read = async (path) => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw Error(`GitHub answered ${response.status}`);
    return response.json();
  };
  let id = null;
  try {
    id = await findTestedRun(
      {
        event: env.GITHUB_EVENT_NAME,
        ref: env.GITHUB_REF,
        sha: env.GITHUB_SHA,
        tree: env.TREE,
        repositoryId: env.GITHUB_REPOSITORY_ID,
      },
      read,
    );
  } catch {
    // Response bodies and headers stay out of the log. A failed lookup only costs a full run.
    console.log('::warning::Cannot confirm the pull request result. Running the complete suite.');
  }
  if (id) {
    const url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${id}`;
    appendFileSync(env.GITHUB_OUTPUT, `run_id=${id}\n`);
    appendFileSync(env.GITHUB_STEP_SUMMARY, `Tree ${env.TREE} already passed in ${url}.\n`);
  }
  console.log(id ? `Already tested by run ${id}.` : 'No matching pull request run.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
