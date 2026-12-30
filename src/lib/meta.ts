import { ACCOUNT_ID, GRAPH_VERSION } from "@/lib/constants";

type Action = { action_type?: string; value?: string };

type Insight = {
  date_start?: string;
  campaign_id?: string;
  campaign_name?: string;
  objective?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  clicks?: string;
  actions?: Action[];
  conversions?: Action[];
};

export type Metrics = {
  spend: number;
  impressions: number;
  clicks: number;
  linkClicks: number;
  leadForms: number;
  reach: number;
};

function redact(message: string) {
  return message.replace(/access_token=[^&\s"']+/gi, "access_token=redacted");
}

function num(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sumActions(list: Action[] | undefined, predicate: (type: string) => boolean) {
  return (list ?? []).reduce((total, item) => {
    return predicate(item.action_type ?? "") ? total + num(item.value) : total;
  }, 0);
}

function actionValue(row: Insight, predicate: (type: string) => boolean) {
  const fromConversions = sumActions(row.conversions, predicate);
  if (fromConversions) return fromConversions;
  return sumActions(row.actions, predicate);
}

export function metrics(row: Insight): Metrics {
  return {
    spend: Math.round(num(row.spend) * 100) / 100,
    impressions: num(row.impressions),
    clicks: num(row.clicks),
    linkClicks: actionValue(row, (type) => type === "link_click"),
    leadForms: leadFormResults(row),
    reach: num(row.reach),
  };
}

async function graph(path: string, params: Record<string, string>) {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) throw new Error("META_ACCESS_TOKEN is not set");
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`);
  url.searchParams.set("access_token", token);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const rows: Insight[] = [];
  let next: string | null = url.toString();
  while (next) {
    const response = await fetch(next, { cache: "no-store" });
    const body = (await response.json()) as {
      data?: Insight[];
      paging?: { next?: string };
      error?: { message?: string };
      name?: string;
      timezone_name?: string;
      currency?: string;
    };
    if (!response.ok) {
      throw new Error(redact(body.error?.message || "Meta request failed"));
    }
    if (Array.isArray(body.data)) {
      rows.push(...body.data);
      next = body.paging?.next || null;
      if (next) await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    return body;
  }
  return rows;
}

export async function accountInfo() {
  const body = (await graph(`act_${ACCOUNT_ID}`, {
    fields: "name,timezone_name,currency",
  })) as { name?: string; timezone_name?: string; currency?: string };
  return {
    id: ACCOUNT_ID,
    name: body.name || ACCOUNT_ID,
    timezone: body.timezone_name || "America/Los_Angeles",
    currency: body.currency || "USD",
  };
}

function leadFormResults(row: Insight) {
  return actionValue(row, (type) => type === "onsite_conversion.lead_grouped");
}

function demoResults(row: Insight) {
  return actionValue(row, (type) => type.toLowerCase().replace(/[^a-z0-9]/g, "").includes("demobooked"));
}

function leadObjective(objective: string | undefined) {
  return objective === "OUTCOME_LEADS" || objective === "LEAD_GENERATION";
}

async function campaignObjectiveRows(since: string, until: string) {
  return (await graph(`act_${ACCOUNT_ID}/insights`, {
    fields: "campaign_id,campaign_name,objective,spend,impressions,reach,clicks,actions,conversions",
    level: "campaign",
    time_range: JSON.stringify({ since, until }),
    use_unified_attribution_setting: "true",
    limit: "500",
  })) as Insight[];
}

function campaignSpend(rows: Insight[]) {
  return Math.round(rows.reduce((total, row) => total + num(row.spend), 0) * 100) / 100;
}

export async function leadFormWindow(since: string, until: string) {
  const rows = await campaignObjectiveRows(since, until);
  const named = rows.filter((row) => leadObjective(row.objective));
  const chosen = named.length ? named : rows.filter((row) => leadFormResults(row) > 0);
  return {
    spend: campaignSpend(chosen),
    leadForms: chosen.reduce((total, row) => total + leadFormResults(row), 0),
  };
}

export async function demoCampaignWindow(since: string, until: string) {
  const rows = await campaignObjectiveRows(since, until);
  const nonLead = rows.filter((row) => !leadObjective(row.objective));
  const chosen = nonLead.length
    ? nonLead
    : rows.filter((row) => demoResults(row) > 0 && leadFormResults(row) === 0);
  return { spend: campaignSpend(chosen) };
}

function isLeadCampaign(row: Insight) {
  return leadObjective(row.objective) || (leadFormResults(row) > 0 && demoResults(row) === 0);
}

export async function namedCampaignSpend(
  since: string,
  until: string,
  campaignId: string,
  campaignName: string,
) {
  const rows = await campaignObjectiveRows(since, until);
  const byId = rows.filter((row) => row.campaign_id === campaignId);
  const chosen = byId.length
    ? byId
    : rows.filter((row) => (row.campaign_name ?? "").includes(campaignName));
  return { spend: campaignSpend(chosen) };
}

export async function campaignWindow(since: string, until: string) {
  const rows = await campaignObjectiveRows(since, until);
  return rows
    .filter((row) => !isLeadCampaign(row))
    .map((row) => ({
      campaignId: row.campaign_id ?? "",
      campaignName: row.campaign_name ?? "",
      ...metrics(row),
      demos: demoResults(row),
    }))
    .filter((row) => row.campaignId);
}

export async function insights(options: {
  level: "account" | "campaign";
  since: string;
  until: string;
  timeIncrement?: number;
}) {
  const params: Record<string, string> = {
    fields: "campaign_id,campaign_name,spend,impressions,reach,clicks,actions,conversions",
    level: options.level,
    time_range: JSON.stringify({ since: options.since, until: options.until }),
    use_unified_attribution_setting: "true",
    limit: "500",
  };
  if (options.timeIncrement) params.time_increment = String(options.timeIncrement);
  return (await graph(`act_${ACCOUNT_ID}/insights`, params)) as Insight[];
}
