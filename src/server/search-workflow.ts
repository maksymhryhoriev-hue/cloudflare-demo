import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import type { WorkflowStepConfig } from "cloudflare:workers";
import { SEARCH_CONCURRENCY } from "./config";
import type { SessionAgent } from "./session-agent";

const STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

/**
 * Only the order of the steps. The work is done by the agent, one method per step. What a step returns stays in the
 * Workflow history, so it is only a number, vacancy IDs or a status. If the search has ended early, the agent does
 * nothing in the steps that are left.
 */
export class SearchWorkflow extends AgentWorkflow<SessionAgent> {
  override async run({ instanceId: searchId }: AgentWorkflowEvent<unknown>, step: AgentWorkflowStep) {
    const batchCount = await step
      .do("load vacancies", STEP, () => this.agent.loadVacancies(searchId))
      .catch(async () => {
        await step.do("stop without vacancies", STEP, () => this.agent.stopWithoutVacancies(searchId));
        return 0;
      });

    // Ollama answers one request at a time, and the others would wait until their steps time out.
    const concurrency = this.env.OLLAMA_MODEL ? 1 : SEARCH_CONCURRENCY;
    await runInParallel([...Array(batchCount).keys()], concurrency, (batchNo) =>
      step
        .do(`rank batch ${batchNo}`, STEP, () => this.agent.rankVacancies(searchId, batchNo))
        // These vacancies stay unranked, and the next search ranks them.
        .catch(() => "failed"),
    );

    const vacancyIds = await step.do("pick vacancies", STEP, () => this.agent.pickVacancies(searchId));

    await runInParallel(vacancyIds, concurrency, (vacancyId) =>
      step
        .do(`evaluate ${vacancyId}`, STEP, () => this.agent.evaluateVacancy(searchId, vacancyId))
        .catch(() => step.do(`fail ${vacancyId}`, STEP, () => this.agent.failVacancy(searchId, vacancyId))),
    );

    // Calls onWorkflowComplete() of the agent.
    await step.reportComplete();
  }
}

async function runInParallel<T>(items: T[], concurrency: number, run: (item: T) => Promise<unknown>): Promise<void> {
  const queue = items.values();
  const worker = async () => {
    for (const item of queue) await run(item);
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}
