import { definePlugin, runWorker, type PluginContext, type PluginEvent } from "@paperclipai/plugin-sdk";
import { recordOnce, SecretCache } from "@ryanjdillon/paperclip-shared";
import { parseConfig, type MatrixConfig } from "./config.js";
import { HermesClient, type Fetch } from "./hermes.js";
import { RECONCILE_JOB, reconcileCompany } from "./reconcile.js";
import { handleCommentEvent, handleIssueEvent, handleRunFinished, type RelayDeps } from "./relay.js";
import { COMPANIES_KEY, sinceKey } from "./state.js";
import { answerFor, handleOwnerChatWebhook } from "./webhook.js";

let ctx: PluginContext | undefined;

/** Inbound and outbound signing secrets, kept for a short time (host limit of 30 resolves a minute). */
export const secrets = new SecretCache();

/** Route outbound calls through the host, so they are traced and capability-checked. */
function hostFetch(context: PluginContext): Fetch {
  return (url, init) => context.http.fetch(url, init);
}

/** The outbound deps of one company. */
export function relayDepsFor(context: PluginContext, fetch: Fetch, companyId: string, config: MatrixConfig, now: number): RelayDeps {
  const ref = config.outboundSecret;
  const key = `${companyId}:outbound:${ref.secretId}:${ref.version ?? "latest"}`;
  // Webhooks, events and jobs run outside a company invocation, so each
  // secret lookup names its company.
  const secret = () => secrets.get(key, () => context.secrets.resolve(ref, { companyId, configPath: "outboundSecret" }));
  return { ctx: context, companyId, config, hermes: new HermesClient(fetch, config.hermesUrl, secret), now };
}

/** Run one event handler for a configured company; a failure is logged, never thrown. */
export async function onCompanyEvent<T>(
  context: PluginContext,
  event: PluginEvent,
  fetch: Fetch,
  handle: (deps: RelayDeps, event: PluginEvent) => Promise<T>,
): Promise<T | undefined> {
  try {
    const parsed = parseConfig(await context.config.get(event.companyId));
    if ("problems" in parsed) return undefined;
    const outcome = await handle(relayDepsFor(context, fetch, event.companyId, parsed.config, Date.now()), event);
    context.logger.debug("Handled a Paperclip event for the owner chat", { eventType: event.eventType, entityId: event.entityId, outcome });
    return outcome;
  } catch (error) {
    // Events arrive at most once; the reconcile job sends what is missing.
    context.logger.error("Failed to handle a Paperclip event for the owner chat", { eventType: event.eventType, error: String(error) });
    return undefined;
  }
}

/** Reconcile every configured company; one company's failure does not stop the others. */
export async function runReconcile(context: PluginContext, now: number, fetch: Fetch): Promise<void> {
  const companies = ((await context.state.get(COMPANIES_KEY)) as string[] | null) ?? [];
  for (const companyId of companies) {
    try {
      const parsed = parseConfig(await context.config.get(companyId));
      if ("problems" in parsed) continue;
      const report = await reconcileCompany(relayDepsFor(context, fetch, companyId, parsed.config, now));
      context.logger.info("Reconciled the owner chat", { companyId, ...report });
    } catch (error) {
      context.logger.error("Owner-chat reconcile failed for a company", { companyId, error: String(error) });
    }
  }
}

const plugin = definePlugin({
  async setup(context) {
    ctx = context;
    const fetch = hostFetch(context);
    context.jobs.register(RECONCILE_JOB, async () => {
      await runReconcile(context, Date.now(), fetch);
    });
    context.events.on("issue.comment.created", (event) => onCompanyEvent(context, event, fetch, handleCommentEvent).then(() => undefined));
    context.events.on("agent.run.finished", (event) => onCompanyEvent(context, event, fetch, handleRunFinished).then(() => undefined));
    for (const eventType of ["issue.created", "issue.updated"] as const) {
      context.events.on(eventType, (event) => onCompanyEvent(context, event, fetch, handleIssueEvent).then(() => undefined));
    }
  },

  async onConfigChanged(newConfig, change) {
    if (!ctx || !change?.companyId) return;
    // A changed config may point a secret at another ref.
    secrets.clear(`${change.companyId}:`);
    const parsed = parseConfig(newConfig);
    if (!("config" in parsed)) return;
    const companies = ((await ctx.state.get(COMPANIES_KEY)) as string[] | null) ?? [];
    if (!companies.includes(change.companyId)) await ctx.state.set(COMPANIES_KEY, [...companies, change.companyId]);
    // The reconcile job sends nothing from before the first valid config.
    await recordOnce(ctx.state, sinceKey(change.companyId), new Date().toISOString());
  },

  async onValidateConfig(config) {
    const parsed = parseConfig(config);
    return "problems" in parsed ? { ok: false, errors: parsed.problems } : { ok: true };
  },

  async onWebhook(input) {
    if (!ctx) return;
    const context = ctx;
    const fetch = hostFetch(context);
    const outcome = await handleOwnerChatWebhook(context, input, {
      secrets,
      relayDeps: async (companyId, config, now) => relayDepsFor(context, fetch, companyId, config, now),
    });
    // A refused delivery throws, so the host answers 502 with the reason (contract v1.1).
    answerFor(outcome);
  },

  async onHealth() {
    return { status: "ok", message: "Plugin worker is running" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
