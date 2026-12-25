#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import type { EnterpriseSheetExport, SheetCell } from "../src/enterprise";

const SHEETS_API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const GOOGLE_SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

export interface SheetTabWrite {
  title: string;
  values: SheetCell[][];
}

export interface SheetSyncPlan {
  spreadsheet_id: string;
  generated_at: string;
  desired_tabs: string[];
  tabs_to_create: string[];
  value_updates: SheetTabWrite[];
  total_rows: number;
}

export interface SheetSyncOptions {
  apiUrl: string;
  snxwToken?: string;
  spreadsheetId: string;
  create?: boolean;
  googleAccessToken?: string;
  serviceAccountJson?: string;
  serviceAccountFile?: string;
  exportPayload?: EnterpriseSheetExport;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
}

export function sanitizeSheetTitle(raw: string): string {
  const cleaned = raw
    .replace(/[\[\]*?:\/\\]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  const sliced = cleaned.slice(0, 100);
  return sliced || "Sheet";
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeString(value: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function pemToPkcs8Bytes(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function createServiceAccountJwt(
  key: ServiceAccountKey,
  nowEpochSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const tokenUri = GOOGLE_TOKEN_URI;
  const header = base64UrlEncodeString(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claimSet = base64UrlEncodeString(
    JSON.stringify({
      iss: key.client_email,
      scope: GOOGLE_SHEETS_SCOPE,
      aud: tokenUri,
      exp: nowEpochSec + 3600,
      iat: nowEpochSec,
    }),
  );
  const signingInput = `${header}.${claimSet}`;
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Bytes(key.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
}

export async function mintServiceAccountAccessToken(
  key: ServiceAccountKey,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string> {
  const assertion = await createServiceAccountJwt(key);
  const tokenUri = GOOGLE_TOKEN_URI;
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const res = await fetchImpl(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`Google OAuth token exchange failed (${res.status})`);
  }
  const parsed = (await res.json()) as { access_token?: string };
  if (!parsed.access_token) {
    throw new Error("Google OAuth response did not include access_token");
  }
  return parsed.access_token;
}

export function buildSheetSyncPlan(
  spreadsheetId: string,
  exportData: EnterpriseSheetExport,
  existingTabTitles: string[] = [],
): SheetSyncPlan {
  const existingSet = new Set(existingTabTitles.map((title) => title.toLowerCase()));
  const seenTitles = new Set<string>();
  const uniqueTitle = (raw: string): string => {
    const base = sanitizeSheetTitle(raw);
    let candidate = base;
    let suffix = 2;
    while (seenTitles.has(candidate.toLowerCase())) {
      candidate = sanitizeSheetTitle(`${base.slice(0, 95)}-${suffix}`);
      suffix += 1;
    }
    seenTitles.add(candidate.toLowerCase());
    return candidate;
  };

  const masterTitle = uniqueTitle(exportData.master_tab.name || "Master Overview");
  const masterValues: SheetCell[][] = [
    exportData.master_tab.headers,
    ...exportData.master_tab.rows,
  ];

  const updates: SheetTabWrite[] = [
    {
      title: masterTitle,
      values: masterValues,
    },
  ];

  for (const companyTab of exportData.company_tabs) {
    const title = uniqueTitle(companyTab.tab_name || companyTab.slug);
    updates.push({
      title,
      values: companyTab.rows,
    });
  }

  const desiredTabs = updates.map((u) => u.title);
  const tabsToCreate = desiredTabs.filter((title) => !existingSet.has(title.toLowerCase()));
  const totalRows = updates.reduce((sum, u) => sum + u.values.length, 0);

  return {
    spreadsheet_id: spreadsheetId,
    generated_at: exportData.generated_at,
    desired_tabs: desiredTabs,
    tabs_to_create: tabsToCreate,
    value_updates: updates,
    total_rows: totalRows,
  };
}

async function resolveGoogleAccessToken(
  options: SheetSyncOptions,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (options.googleAccessToken?.trim()) {
    return options.googleAccessToken.trim();
  }
  let rawJson = options.serviceAccountJson?.trim();
  if (!rawJson && options.serviceAccountFile?.trim()) {
    rawJson = readFileSync(options.serviceAccountFile.trim(), "utf8");
  }
  if (!rawJson) {
    throw new Error(
      "Missing Google credentials: set GOOGLE_SHEETS_ACCESS_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON, or GOOGLE_SERVICE_ACCOUNT_FILE",
    );
  }
  let parsed: ServiceAccountKey;
  try {
    parsed = JSON.parse(rawJson) as ServiceAccountKey;
  } catch {
    throw new Error("Invalid service account JSON");
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error("Service account JSON must contain client_email and private_key");
  }
  return mintServiceAccountAccessToken(parsed, fetchImpl);
}

export async function syncToGoogleSheet(options: SheetSyncOptions): Promise<{
  dry_run: boolean;
  spreadsheet_id: string;
  tabs_synced: number;
  tabs_created: number;
  total_rows: number;
  plan: SheetSyncPlan;
}> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const dryRun = Boolean(options.dryRun);
  let spreadsheetId = options.spreadsheetId.trim();
  if (options.create && spreadsheetId) throw new Error("Use --create without GOOGLE_SHEETS_SPREADSHEET_ID");
  if (!dryRun && !spreadsheetId && !options.create) throw new Error("Set GOOGLE_SHEETS_SPREADSHEET_ID or use --create");
  if (!dryRun && options.create && !options.googleAccessToken?.trim()) {
    throw new Error("Use the workbook owner's GOOGLE_SHEETS_ACCESS_TOKEN for --create");
  }
  const apiUrl = options.apiUrl.replace(/\/+$/, "");

  let exportData = options.exportPayload;
  if (!exportData) {
    if (!options.snxwToken) {
      throw new Error("SNXWBOARD_TOKEN is required to fetch /v1/enterprise/sheet-export");
    }
    const exportRes = await fetchImpl(`${apiUrl}/v1/enterprise/sheet-export`, {
      headers: {
        authorization: `Bearer ${options.snxwToken}`,
        accept: "application/json",
      },
    });
    if (!exportRes.ok) {
      throw new Error(
        `Failed to fetch /v1/enterprise/sheet-export (${exportRes.status})`,
      );
    }
    exportData = (await exportRes.json()) as EnterpriseSheetExport;
  }

  const initial = buildSheetSyncPlan(spreadsheetId, exportData);
  if (!exportData.company_tabs.length || exportData.master_tab.rows.length !== exportData.company_tabs.length ||
      !exportData.master_tab.headers.length ||
      initial.value_updates.some((tab) => !tab.values.length)) {
    throw new Error("Refusing to mirror an empty export");
  }
  if (dryRun) {
    return {
      dry_run: true, spreadsheet_id: spreadsheetId, tabs_synced: 0, tabs_created: 0,
      total_rows: initial.total_rows, plan: initial,
    };
  }

  const accessToken = await resolveGoogleAccessToken(options, fetchImpl);
  const request = async (path: string, data?: unknown) => {
    const res = await fetchImpl(SHEETS_API_BASE + path, {
      method: data ? "POST" : "GET",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!res.ok) throw new Error(`Google Sheets request failed (${res.status})`);
    return res;
  };

  type Tab = { sheetId: number; title: string; gridProperties?: { rowCount: number; columnCount: number } };
  const metadataResponse = options.create
    ? await request("", {
        properties: { title: "SnxwBoard Enterprise" },
        sheets: initial.desired_tabs.map((title) => ({ properties: { title } })),
      })
    : await request(`/${encodeURIComponent(spreadsheetId)}?fields=sheets(properties(sheetId,title,gridProperties))`);
  const meta = await metadataResponse.json() as {
    spreadsheetId?: string;
    sheets: Array<{ properties: Tab }>;
  };
  if (options.create) {
    if (!meta.spreadsheetId) throw new Error("Missing new spreadsheet ID");
    spreadsheetId = meta.spreadsheetId;
    console.info(`GOOGLE_SHEETS_SPREADSHEET_ID=${spreadsheetId}`);
  }

  const tabs = meta.sheets.map((sheet) => sheet.properties);
  const plan = buildSheetSyncPlan(spreadsheetId, exportData, tabs.map((tab) => tab.title));
  const ids = new Set(tabs.map((tab) => tab.sheetId));
  const requests: unknown[] = [];
  let nextId = 1;
  for (const [index, update] of plan.value_updates.entries()) {
    const existing = tabs.find((tab) => tab.title.toLowerCase() === update.title.toLowerCase());
    while (ids.has(nextId)) nextId++;
    const sheetId = existing?.sheetId ?? nextId++;
    const gridProperties = {
      rowCount: Math.max(existing?.gridProperties?.rowCount ?? 1, update.values.length),
      columnCount: update.values.reduce((n, row) => Math.max(n, row.length), existing?.gridProperties?.columnCount ?? 1),
      frozenRowCount: 1,
      frozenColumnCount: index === 0 ? 2 : 1,
    };
    if (!existing) {
      requests.push({ addSheet: { properties: { sheetId, title: update.title, gridProperties } } });
    } else {
      requests.push({ updateSheetProperties: {
        properties: { sheetId, gridProperties },
        fields: "gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount,gridProperties.frozenColumnCount",
      } });
    }
    const rows = update.values.map((row) => ({
      values: row.map((value) => ({
        userEnteredValue: typeof value === "number" ? { numberValue: value }
          : typeof value === "boolean" ? { boolValue: value } : { stringValue: value },
      })),
    }));
    requests.push({ updateCells: { range: { sheetId }, rows, fields: "userEnteredValue" } });
  }
  await request(`/${encodeURIComponent(spreadsheetId)}:batchUpdate`, { requests });
  return {
    dry_run: false,
    spreadsheet_id: spreadsheetId,
    tabs_synced: plan.desired_tabs.length,
    tabs_created: options.create ? plan.desired_tabs.length : plan.tabs_to_create.length,
    total_rows: plan.total_rows,
    plan,
  };
}

export function parseCliArgs(argv: string[]) {
  let create = false;
  let dryRun = false;
  let exportFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--create") create = true;
    else if (arg === "--export-file" && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      exportFile = argv[i + 1];
      i += 1;
    } else throw new Error("Invalid Sheets option");
  }
  return { dryRun, create, exportFile };
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith("sync_to_gsheet.ts");

if (isDirectRun) {
  const cli = parseCliArgs(process.argv.slice(2));
  const exportPayload = cli.exportFile
    ? (JSON.parse(readFileSync(cli.exportFile, "utf8")) as EnterpriseSheetExport)
    : undefined;

  const result = await syncToGoogleSheet({
    apiUrl: process.env.SNXWBOARD_API_URL || "https://api.snxwboard.app",
    snxwToken: process.env.SNXWBOARD_TOKEN,
    spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || "",
    googleAccessToken: process.env.GOOGLE_SHEETS_ACCESS_TOKEN,
    serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
    serviceAccountFile: process.env.GOOGLE_SERVICE_ACCOUNT_FILE,
    exportPayload,
    create: cli.create,
    dryRun: cli.dryRun,
  });

  console.log(
    JSON.stringify(
      {
        dry_run: result.dry_run,
        tabs_synced: result.tabs_synced,
        tabs_created: result.tabs_created,
        total_rows: result.total_rows,
        tabs: cli.dryRun ? result.plan.desired_tabs : undefined,
      },
      null,
      2,
    ),
  );
}
