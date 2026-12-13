// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { encodeFormattedValue } from "../utils.js";

export const hubspotField = "Custom.HubspotCompanies";
const companyId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .describe("Verified HubSpot company record ID as a decimal string. Never guess an ID.");
const companies = z.array(z.object({ id: companyId, name: z.string().trim().min(1).describe("Plain HubSpot company name, without the ID.") }).strict()).min(1);
const scalars = [z.string(), z.number().finite(), z.boolean()] as const;
const setCompanies = z.object({ set: companies }).strict().describe("Replace the entire HubSpot selection.");
const editCompanies = z
  .object({ add: companies.optional(), removeIds: z.array(companyId).min(1).optional() })
  .strict()
  .describe("Change only these HubSpot companies, preserving other IDs.");

export const initialFieldValue = z.union([...scalars, setCompanies]);
export const updateFieldValue = z.union([...scalars, setCompanies, editCompanies]);
export interface FieldUpdate {
  op: string;
  path: string;
  value?: z.infer<typeof updateFieldValue>;
  format?: "Html" | "Markdown";
}
export interface CompanySnapshot {
  id: number;
  rev: number;
  fields: Record<string, unknown>;
}

export function isCompanyField(path: string) {
  return path.toLowerCase() === `/fields/${hubspotField}`.toLowerCase();
}

// Split after a record ID only. A stored label may contain an entity such as "&amp; ".
function existingCompanies(raw: unknown) {
  const entries = new Map<string, string>();
  if (raw == null || raw === "") return entries;
  if (typeof raw !== "string") throw new Error("Unexpected HubSpot field type.");
  for (const entry of raw.split(/(?<=\[\d+\]);\s*/)) {
    const match = /^(.+) \[([1-9]\d*)\]$/.exec(entry);
    if (!match || !match[1].trim() || /\[\d+\]|;/.test(match[1].replace(/&(?:amp|lt|gt|quot|#\d+|#x[\da-f]+);/gi, "")) || entries.has(match[2])) {
      throw new Error("Cannot safely parse Custom.HubspotCompanies. Inspect the existing selection in DevOps before replacing it.");
    }
    entries.set(match[2], entry);
  }
  return entries;
}

function companySelection(edit: z.infer<typeof setCompanies> | z.infer<typeof editCompanies>, raw: unknown) {
  const replace = "set" in edit;
  const entries = existingCompanies(replace ? undefined : raw);
  const additions = replace ? edit.set : (edit.add ?? []);
  const removals = new Set(replace ? [] : edit.removeIds);
  if (!additions.length && !removals.size) throw new Error("Provide add, removeIds or set for HubSpot companies.");
  for (const id of removals) entries.delete(id);
  const seen = new Set<string>();
  for (const { id, name } of additions) {
    if (seen.has(id) || removals.has(id)) throw new Error("Specify each HubSpot company ID only once.");
    seen.add(id);
    if (/;|\[\d+\]|[\r\n]/.test(name)) throw new Error("Use a plain company name without a separator or bracketed ID.");
    const label = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    if (!entries.has(id)) entries.set(id, `${label} [${id}]`);
  }
  return [...entries.values()].join("; ");
}

interface Patch {
  op: string;
  path: string;
  value?: string | number | boolean;
}

export function fieldPatches(updates: FieldUpdate[], snapshot?: CompanySnapshot): Patch[] {
  const patches: Patch[] = [];
  const formats: Patch[] = [];
  let hasCompanies = false;
  for (const { op, path, value, format } of updates) {
    const remove = op.toLowerCase() === "remove";
    if (isCompanyField(path)) {
      if (hasCompanies) throw new Error("Combine HubSpot company changes in one update per work item.");
      hasCompanies = true;
      const fieldPath = `/fields/${hubspotField}`;
      if (!snapshot && (typeof value !== "object" || !("set" in value))) throw new Error("Provide a complete HubSpot selection on creation.");
      if (remove && value !== undefined) throw new Error("Omit value to clear all companies. To unlink specific IDs use add with { removeIds }.");
      if (!remove && typeof value !== "object") throw new Error("Use { add, removeIds } or { set } with verified HubSpot company IDs and names.");
      const selection = typeof value === "object" ? companySelection(value, snapshot?.fields[hubspotField]) : "";
      if (snapshot) {
        if (selection === (snapshot.fields[hubspotField] ?? "")) continue;
        patches.unshift({ op: "test", path: "/rev", value: snapshot.rev });
      }
      patches.push(selection ? { op: "add", path: fieldPath, value: selection } : { op: "remove", path: fieldPath });
    } else if (remove) {
      patches.push({ op, path });
    } else {
      if (value === undefined || typeof value === "object") throw new Error(`Supply a string, number or boolean for ${path}.`);
      patches.push({ op, path, value: typeof value === "string" ? encodeFormattedValue(value, format) : value });
      if (format === "Markdown" && typeof value === "string" && value.length > 50) {
        formats.push({ op: op === op.toLowerCase() ? "add" : "Add", path: path.replace(/^\/fields\//, "/multilineFieldsFormat/"), value: "Markdown" });
      }
    }
  }
  return patches.concat(formats);
}
