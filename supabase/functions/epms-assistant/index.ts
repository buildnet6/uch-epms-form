// EPMS admin assistant: the admin types or dictates what she wants (with signatures, sample forms or job
// descriptions attached), the AI reads and edits the staff record through the tools below, and the build
// starts straight away. Only the admin passcode opens it. The AI runs on Google's free Gemini tier with Claude
// as a backup (engines.ts); keys and the GitHub token live in this project's secrets (GEMINI_API_KEY,
// ANTHROPIC_API_KEY, GH_DISPATCH_TOKEN) and never reach the browser. The heavy work (filling a year, copying
// officials, analytics) is done here in code, so the AI only decides and writes; that keeps it quick and free.
// Staff phone numbers, emails and IPPIS numbers are hidden from the AI ("[on file]").
//
// One "chat" call = one AI turn, streamed back to the browser. If Claude asks for tools, the browser sends
// them to "tools", gets the results, and calls "chat" again, so no single request runs long.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { chat, pingGemini, pingClaude, CLAUDE_MODELS } from "./engines.ts";
import { autofill } from "../epms-form/autofill.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const GH_TOKEN = Deno.env.get("GH_DISPATCH_TOKEN") ?? "";
const REPO = "buildnet6/uch-epms-form";
const ENGINES = ["auto", "gemini", ...CLAUDE_MODELS];
const SIG_FIELD: Record<string, string> = { appraisee: "signature", supervisor: "supervisor_signature", cso: "cso_signature" };
const ROOTS = new Set(["employee", "supervisor", "countersigning_officer", "kras", "monthly", "quarterly", "extras", "contract", "own_contract",
  "year", "drop_closed_sheets", "blank_empty_periods", "output_words", "objectives_from_contract", "sig_removed"]);
const PEOPLE = ["employee", "supervisor", "countersigning_officer"], PRIVATE = ["phone", "email", "ippis"], MASK = "[on file]";
const COPYABLE = ["supervisor", "countersigning_officer", "supervisor_signature", "cso_signature", "kras", "monthly", "quarterly", "extras", "contract", "own_contract"];
// tools that change something: they run only after the admin has approved the written plan
const WRITE_TOOLS = new Set(["update_record", "set_signature", "create_record", "set_payment", "build_now", "delete_record", "fill_workbook", "copy_from_record"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("EPMS_ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const clip = (v: unknown, n = 200) => (typeof v === "string" ? v.trim().slice(0, n) : null);

// ---------- admin passcode (same hash and lockout as the dashboard) ----------
const unb64 = (x: string) => Uint8Array.from(atob(x), (c) => c.charCodeAt(0));
async function pbkdf2(pass: string, salt: Uint8Array, iter: number) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: iter }, key, 256));
}
function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
const clientIp = (req: Request) =>
  (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "?").split(",")[0].trim().slice(0, 64);
async function adminOk(key: unknown, ip: string): Promise<true | false | "locked"> {
  const since = new Date(Date.now() - 15 * 60_000).toISOString();
  const { count } = await db.from("epms_admin_failures").select("id", { count: "exact", head: true }).eq("ip", ip).gte("at", since);
  if ((count ?? 0) >= 8) return "locked";
  const { data } = await db.from("epms_admin").select("pass_hash").eq("id", 1).maybeSingle();
  let ok = false;
  if (data?.pass_hash && typeof key === "string" && key.length >= 6 && key.length <= 200) {
    const [, it, salt, hash] = String(data.pass_hash).split("$");
    ok = sameBytes(await pbkdf2(key, unb64(salt), Number(it)), unb64(hash));
  }
  if (!ok) { await db.from("epms_admin_failures").insert({ ip }); return false; }
  return true;
}

// ---------- helpers ----------
const T = (s: unknown) => (s ? new Date(String(s)).getTime() : 0);
function formComplete(data: any) {
  const months = Array.isArray(data?.monthly) ? data.monthly.slice(0, 12) : [];
  if (months.length < 12) return false;
  return months.every((m: any) => {
    const rows = (Array.isArray(m?.rows) ? m.rows : []).filter((r: any) => r && String(r.kra ?? "").trim());
    return rows.length > 0 && rows.every((r: any) => String(r.output ?? "").trim() !== "");
  });
}
function withoutSignatures(data: any) {
  const d = structuredClone(data ?? {});
  for (const f of Object.values(SIG_FIELD)) {
    const s = d[f];
    d[f] = s && typeof s === "object" && s.png ? { present: true, approved: !!s.approved } : null;
  }
  return d;
}
// staff contact details never go to the AI; whatever it writes back as "[on file]" keeps the stored value
function masked(data: any) {
  const d = withoutSignatures(data);
  for (const p of PEOPLE) for (const f of PRIVATE) if (d[p] && typeof d[p] === "object" && String(d[p][f] ?? "").trim()) d[p][f] = MASK;
  return d;
}
function unmask(before: any, after: any) {
  for (const p of PEOPLE) for (const f of PRIVATE) {
    if (after?.[p] && typeof after[p] === "object" && String(after[p][f] ?? "").includes(MASK)) after[p][f] = before?.[p]?.[f] ?? "";
  }
}
const yearOf = (d: any) => (Number.isInteger(Number(d?.year)) && Number(d.year) >= 2020 && Number(d.year) <= 2100 ? Number(d.year) : null);
function setPath(obj: any, path: string, value: unknown, del: boolean) {
  const parts = path.split(".").filter(Boolean);
  if (!parts.length || !ROOTS.has(parts[0])) throw new Error(`path must start with one of ${[...ROOTS].join(", ")}`);
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i], nextIsIndex = /^\d+$/.test(parts[i + 1]);
    const k: string | number = Array.isArray(cur) ? Number(p) : p;
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== "object") cur[k] = nextIsIndex ? [] : {};
    cur = cur[k];
  }
  const last = parts[parts.length - 1];
  const k: string | number = Array.isArray(cur) ? Number(last) : last;
  if (del) { if (Array.isArray(cur)) cur.splice(Number(k), 1); else delete cur[k]; }
  else cur[k] = value;
}
function tidy(data: any) {
  // keep the shape the builder expects: 12 months, at most 10 tasks a month, outputs as text
  if (data.monthly !== undefined) {
    if (!Array.isArray(data.monthly)) throw new Error("monthly must be a list of 12 months");
    while (data.monthly.length < 12) data.monthly.push({ rows: [] });
    data.monthly = data.monthly.slice(0, 12).map((m: any, i: number) => {
      const rows = (Array.isArray(m?.rows) ? m.rows : []).slice(0, 10).map((r: any) => ({
        ...r, code: String(r?.code ?? ""), kra: String(r?.kra ?? ""),
        output: r?.output === null || r?.output === undefined ? "" : String(r.output), issues: String(r?.issues ?? ""),
      }));
      return { ...(m ?? {}), month: MONTHS[i], rows };
    });
  }
  if (data.quarterly !== undefined && !Array.isArray(data.quarterly)) throw new Error("quarterly must be a list of 4");
  return data;
}
function summaryCols(data: any) {
  const e = data?.employee ?? {};
  return { surname: clip(e.surname), first_name: clip(e.first_name), ippis: clip(e.ippis, 40), phone: clip(e.phone, 40),
           email: clip(e.email), unit: clip(e.unit) };
}
async function logEvent(id: string, detail: string) {
  await db.from("epms_events").insert({ submission_id: id, kind: "admin", detail: `Assistant: ${detail}`.slice(0, 500) });
}
export async function dispatchBuild(): Promise<boolean> {
  if (!GH_TOKEN) return false;
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/build-workbooks.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
               "User-Agent": "epms-assistant" },
    body: JSON.stringify({ ref: "main" }),
  });
  return r.status === 204;
}
// the hospital contract task list, published with this repository (kept in memory after the first use)
const CATALOG_URL = "https://raw.githubusercontent.com/buildnet6/uch-epms-form/main/supabase/functions/epms-assistant/catalog.json";
let CATALOG: any[] | null = null;
async function catalog(): Promise<any[]> {
  if (!CATALOG) { const r = await fetch(CATALOG_URL); if (!r.ok) throw new Error("task list unavailable"); CATALOG = await r.json(); }
  return CATALOG!;
}
// remove a record completely: its built files, activity and the row itself (a small copy without signatures is kept)
export async function deleteRecord(id: string, reason: string) {
  const r = await getRow(id); if (!r) return { error: "not found" };
  const name = [r.first_name, r.surname].filter(Boolean).join(" ");
  await db.from("epms_deleted").upsert({ id, name, ippis: r.ippis, reason: reason.slice(0, 300),
    snapshot: { ...r, data: withoutSignatures(r.data) } });
  const { data: files } = await db.storage.from("epms-workbooks").list(id, { limit: 100 });
  if (files?.length) await db.storage.from("epms-workbooks").remove(files.map((f: any) => `${id}/${f.name}`));
  const { error } = await db.from("epms_submissions").delete().eq("id", id);
  if (error) return { error: "could not delete" };
  return { ok: true, deleted: name, files_removed: files?.length ?? 0 };
}
async function getRow(id: string) {
  const { data } = await db.from("epms_submissions").select("*").eq("id", id).maybeSingle();
  return data;
}

// every record, light (for lists and totals)
async function allRows(includeArchived: boolean) {
  const { data } = await db.from("epms_submissions")
    .select("id, created_at, surname, first_name, ippis, unit, year, payment_status, complimentary, amount_paid, archived, is_test, built_at, build_failed_at, build_error, build_requested_at, data_updated_at, build_report, monthly:data->monthly, dyear:data->year")
    .limit(5000);
  return (data ?? []).filter((r: any) => !r.is_test && (includeArchived || !r.archived)).map((r: any) => {
    const complete = formComplete({ monthly: r.monthly });
    const last = Math.max(T(r.data_updated_at), T(r.build_requested_at));
    const state = r.build_failed_at && T(r.build_failed_at) >= last ? "failed" : r.built_at && T(r.built_at) >= last ? "ready"
      : (r.payment_status === "paid" || r.complimentary) && complete ? "waiting" : "not_built";
    const { monthly: _m, ...rest } = r;
    return { ...rest, complete, state, y: yearOf({ year: r.dyear }) ?? r.year ?? null };
  });
}

// ---------- tools the AI can use ----------
const TOOLS = [
  { name: "propose_plan", description: "Before ANY change (update_record, fill_workbook, copy_from_record, set_signature, create_record, set_payment, build_now, delete_record), show the admin the plan and stop. She answers with Yes or with corrections. Read-only tools need no plan.",
    input_schema: { type: "object", properties: {
      record_id: { type: "string", description: "the record the plan is about, if one" },
      record_name: { type: "string" },
      asked: { type: "string", description: "what the admin asked, in your own plain words" },
      documents: { type: "array", items: { type: "string" }, description: "each file she gave, and what you take it to be (e.g. 'signature 1 - supervisor, Offor Gladys')" },
      actions: { type: "array", items: { type: "string" }, description: "each change you will make, specific (tasks, months, fields, signatures, payment, build, delete)" },
      notes: { type: "string", description: "anything missing or worth checking first (optional)" } },
      required: ["asked", "documents", "actions"] } },
  { name: "find_records", description: "Find staff records by name, IPPIS, phone or unit. Returns up to 10 matches with id and status.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "get_record", description: "Read one staff record in full (signature images are shown only as present/absent), with payment and build status.",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "contract_catalog", description: "The hospital performance contract task list (code, KRA text, objective, weight, target, KPI, unit, bands). Optional search filters by code or words.",
    input_schema: { type: "object", properties: { search: { type: "string" } } } },
  { name: "update_record", description: "Change parts of a record. Each change sets (or deletes) a dotted path such as 'employee.designation', 'monthly.3', 'monthly.3.rows', 'quarterly', 'extras', 'kras', 'own_contract'. Keep each call to at most three months of monthly data. Always give a one-line summary for the activity log.",
    input_schema: { type: "object", properties: {
      id: { type: "string" },
      changes: { type: "array", items: { type: "object", properties: {
        path: { type: "string" }, value: {}, delete: { type: "boolean" } }, required: ["path"] } },
      summary: { type: "string" } }, required: ["id", "changes", "summary"] } },
  { name: "set_signature", description: "Put an uploaded, cleaned signature on the record for the appraisee, the supervisor or the counter-signing officer.",
    input_schema: { type: "object", properties: { id: { type: "string" }, role: { type: "string", enum: ["appraisee", "supervisor", "cso"] },
      file_id: { type: "string" } }, required: ["id", "role", "file_id"] } },
  { name: "create_record", description: "Create a new staff record (when someone is not in the system yet). Returns the new id.",
    input_schema: { type: "object", properties: { employee: { type: "object" }, supervisor: { type: "object" },
      countersigning_officer: { type: "object" }, year: { type: "integer", description: "workbook year, e.g. 2026 (default 2025)" },
      note: { type: "string" } }, required: ["employee"] } },
  { name: "fill_workbook", description: "Heavy lifting in one call: complete her monthly entries from her chosen tasks (kras). full_year=true puts every chosen task (up to 10) in every month from start_month to December, every result at or above target (her own figures are kept; any below target are lifted and reported), issues for each row, and the empty year-end answers. Months before start_month stay blank and print blank. Also sets the workbook year. full_year=false only fills what is empty, 2-3 tasks a month. Comments she or the admin wrote are kept; the builder writes sensible comments for any left empty.",
    input_schema: { type: "object", properties: { id: { type: "string" }, full_year: { type: "boolean" },
      start_month: { type: "integer", description: "1-12, the first month she worked; default 1" },
      year: { type: "integer", description: "workbook year, e.g. 2026; default keeps the record's year" },
      drop_closed_sheets: { type: "boolean", description: "true leaves out the two CLOSED contract sheets" },
      competency_deduct: { type: "array", items: { type: "integer" }, description: "optional, 4 numbers 0-3, marks off competencies per quarter to keep quarter scores rising (e.g. [3,1,0,0])" },
      summary: { type: "string" } }, required: ["id", "full_year"] } },
  { name: "copy_from_record", description: "Copy parts of another staff record onto this one, server-side (signatures never pass through you). Parts: supervisor, countersigning_officer, supervisor_signature, cso_signature, kras, monthly, quarterly, extras, contract, own_contract. Typical: copy a colleague's supervisor and counter-signer with their signatures.",
    input_schema: { type: "object", properties: { id: { type: "string", description: "the record to change" }, from_id: { type: "string", description: "the record to copy from" },
      parts: { type: "array", items: { type: "string", enum: COPYABLE } }, summary: { type: "string" } }, required: ["id", "from_id", "parts"] } },
  { name: "list_records", description: "List staff records with filters, for questions across the system (who is unpaid, who is paid but not built, failed builds, a unit, a year). Up to 100 rows, no contact details.",
    input_schema: { type: "object", properties: { search: { type: "string", description: "name, unit or IPPIS words" }, unit: { type: "string" }, year: { type: "integer" },
      payment: { type: "string", enum: ["paid", "unpaid", "complimentary", "any"] },
      build: { type: "string", enum: ["ready", "waiting", "failed", "not_built", "any"] }, include_archived: { type: "boolean" }, limit: { type: "integer" } } } },
  { name: "overview", description: "Totals for the whole system: records, paid, unpaid, complimentary, money received, built, waiting, failed builds (with names), forms incomplete, by year and by unit, new in the last 7 days.",
    input_schema: { type: "object", properties: {} } },
  { name: "show_files", description: "Show her built files (workbook, printed PDF, summary) as download links on the admin's screen. You will not see the links; tell her they are on screen.",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "set_payment", description: "Only when the admin says so: mark the record paid (manual confirmation) or complimentary.",
    input_schema: { type: "object", properties: { id: { type: "string" }, status: { type: "string", enum: ["paid", "complimentary"] },
      amount: { type: "number" }, note: { type: "string" } }, required: ["id", "status"] } },
  { name: "build_now", description: "Start building her workbook, printed PDF and summary immediately (ready in about two minutes).",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "delete_record", description: "Delete a staff record completely (its form, built files and activity). Only for duplicates or records the admin explicitly asks to remove, and only after she has approved a plan naming it.",
    input_schema: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id", "reason"] } },
  { name: "build_status", description: "Whether her files are up to date, being built, or blocked (and why), with the last quarterly scores and flags.",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
];

async function runTool(name: string, input: any, approved: boolean): Promise<unknown> {
  const id = typeof input?.id === "string" && UUID.test(input.id) ? input.id : null;
  if (WRITE_TOOLS.has(name) && !approved)
    return { error: "Not approved yet. Call propose_plan (what she asked, the documents she gave, each change you will make), then stop and wait for her answer. Make no changes before she says yes." };
  switch (name) {
    case "propose_plan":
      return { shown: true, note: "The plan is on her screen. Stop now and wait for her answer." };
    case "delete_record": {
      if (!id) return { error: "bad id" };
      return await deleteRecord(id, String(input?.reason ?? "deleted by the assistant"));
    }
    case "find_records": {
      const q = String(input?.query ?? "").trim().replace(/[%,()]/g, " ").slice(0, 60);
      if (!q) return { error: "empty query" };
      const like = `%${q}%`;
      const { data } = await db.from("epms_submissions")
        .select("id, surname, first_name, ippis, unit, payment_status, complimentary, archived, is_test, built_at, build_report, data")
        .or(`surname.ilike.${like},first_name.ilike.${like},ippis.ilike.${like},unit.ilike.${like},phone.ilike.${like}`).limit(10);
      return (data ?? []).map((r: any) => ({ id: r.id, name: [r.first_name, r.surname].filter(Boolean).join(" "),
        designation: r.data?.employee?.designation ?? "", unit: r.unit, ippis: r.ippis ? MASK : "", year: yearOf(r.data), paid: r.payment_status === "paid",
        complimentary: r.complimentary, archived: r.archived, test: r.is_test, built: !!r.built_at,
        quarters: r.build_report?.quarters ?? null, tasks: (r.data?.kras ?? []).length }));
    }
    case "get_record": {
      if (!id) return { error: "bad id" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      return { id, payment_status: r.payment_status, complimentary: r.complimentary, admin_note: r.admin_note,
               form_complete: formComplete(r.data), last_build: { built_at: r.built_at, quarters: r.build_report?.quarters ?? null,
               flags: r.build_report?.flags ?? [], met: r.build_report?.results_met ?? null, total: r.build_report?.results_total ?? null },
               data: masked(r.data) };
    }
    case "contract_catalog": {
      const s = String(input?.search ?? "").toLowerCase().trim();
      const rows = await catalog();
      if (!s) return rows;
      const words = s.split(/\s+/);
      return rows.filter((x) => words.some((w) => `${x.code} ${x.kra} ${x.objective}`.toLowerCase().includes(w)));
    }
    case "update_record": {
      if (!id) return { error: "bad id" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      const data = structuredClone(r.data ?? {});
      const changes = Array.isArray(input?.changes) ? input.changes : [];
      if (!changes.length) return { error: "no changes" };
      try {
        for (const c of changes) setPath(data, String(c?.path ?? ""), c?.value, !!c?.delete);
        tidy(data);
        unmask(r.data, data);
        if (data.year !== undefined && data.year !== null) {
          const y = yearOf(data); if (!y) throw new Error("year must be a year such as 2026"); data.year = y;
        }
      } catch (e) { return { error: String((e as Error).message) }; }
      const cols: Record<string, unknown> = { data, ...summaryCols(data) };
      if (yearOf(data)) cols.year = yearOf(data);
      const { error } = await db.from("epms_submissions").update(cols).eq("id", id);
      if (error) return { error: "could not save" };
      await logEvent(id, String(input?.summary ?? "record updated"));
      return { ok: true, changed: changes.map((c: any) => c.path), form_complete: formComplete(data) };
    }
    case "set_signature": {
      if (!id) return { error: "bad id" };
      const field = SIG_FIELD[String(input?.role)]; if (!field) return { error: "role must be appraisee, supervisor or cso" };
      const { data: f } = await db.from("epms_assistant_files").select("kind, content").eq("id", String(input?.file_id ?? "")).maybeSingle();
      if (!f || f.kind !== "signature" || !String(f.content).startsWith("data:image/png;base64,")) return { error: "no such signature file" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      const data = structuredClone(r.data ?? {});
      data[field] = { png: f.content, approved: true, consent: true };
      const { error } = await db.from("epms_submissions").update({ data }).eq("id", id);
      if (error) return { error: "could not save" };
      await logEvent(id, `${input.role} signature added`);
      return { ok: true };
    }
    case "create_record": {
      const P = (o: any) => ({ surname: clip(o?.surname) ?? "", first_name: clip(o?.first_name) ?? "", other_name: clip(o?.other_name) ?? "",
        designation: clip(o?.designation) ?? "", ippis: clip(o?.ippis, 40) ?? "", email: clip(o?.email) ?? "", phone: clip(o?.phone, 40) ?? "" });
      const emp = { ...P(input?.employee), department: clip(input?.employee?.department) || "Clinical Nursing", unit: clip(input?.employee?.unit) ?? "" };
      if (!emp.surname || !emp.first_name) return { error: "surname and first name are required" };
      const year = yearOf({ year: input?.year }) ?? 2025;
      const data = { form: "UCH-EPMS-DETAILS", version: 1, year, source: "admin", employee: emp,
        supervisor: P(input?.supervisor), countersigning_officer: P(input?.countersigning_officer), kras: [],
        monthly: MONTHS.map((m) => ({ month: m, rows: [] })),
        extras: { outstanding_performance: "", areas_of_improvement: "", training_needs: "", future_goals: "", other_feedback: "" } };
      const { data: row, error } = await db.from("epms_submissions").insert({ ...summaryCols(data), year, data, source: "admin",
        admin_note: clip(input?.note, 2000) || "Created by the assistant." }).select("id").single();
      if (error) return { error: "could not create" };
      await logEvent(row.id, `record created for ${emp.first_name} ${emp.surname}`);
      return { ok: true, id: row.id };
    }
    case "set_payment": {
      if (!id) return { error: "bad id" };
      const up = input?.status === "complimentary" ? { complimentary: true }
        : { payment_status: "paid", payment_method: "manual", amount_paid: Number(input?.amount) > 0 ? Number(input.amount) : 3500,
            currency: "NGN", paid_at: new Date().toISOString(), payment_note: clip(input?.note, 300) || "Payment confirmed by admin." };
      const { error } = await db.from("epms_submissions").update(up).eq("id", id);
      if (error) return { error: "could not save" };
      await logEvent(id, input?.status === "complimentary" ? "made complimentary" : "marked paid");
      return { ok: true };
    }
    case "build_now": {
      if (!id) return { error: "bad id" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      if (!(r.payment_status === "paid" || r.complimentary)) return { error: "not paid or complimentary yet, so the builder will skip her" };
      if (!formComplete(r.data)) return { error: "form not complete: every month needs at least one task with a result" };
      await db.from("epms_submissions").update({ build_requested_at: new Date().toISOString(), build_failed_at: null, build_error: null }).eq("id", id);
      const started = await dispatchBuild();
      return { ok: true, started_immediately: started, note: started ? "ready in about two minutes" : "queued for the next scheduled build" };
    }
    case "fill_workbook": {
      if (!id) return { error: "bad id" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      const opts = { full_year: input?.full_year !== false, start_month: Number(input?.start_month) || 1, year: yearOf({ year: input?.year }) ?? yearOf(r.data) ?? 2025 };
      const { data: filled, report } = autofill(r.data ?? {}, opts);
      if (report.note && !(filled.monthly ?? []).some((m: any) => (m.rows ?? []).length)) return { error: report.note };
      if (typeof input?.drop_closed_sheets === "boolean") filled.drop_closed_sheets = input.drop_closed_sheets;
      filled.year = opts.year;
      const cd = Array.isArray(input?.competency_deduct) ? input.competency_deduct.slice(0, 4).map((x: any) => Math.max(0, Math.min(3, Math.round(Number(x) || 0)))) : null;
      if (cd) {
        const q = Array.isArray(filled.quarterly) ? filled.quarterly : [];
        filled.quarterly = [0, 1, 2, 3].map((i) => ({ ...(q[i] ?? {}), competency_deduct: cd[i] ?? 0 }));
      }
      const stamp = { at: new Date().toISOString(), by: "admin", note: String(input?.summary ?? "filled by the assistant").slice(0, 200),
        months_filled: report.months_filled, rows_added: report.rows_added, results_filled: report.results_filled };
      filled.autofill = { ...stamp, runs: [...(Array.isArray(r.data?.autofill?.runs) ? r.data.autofill.runs.slice(-9) : []), stamp] };
      const { error } = await db.from("epms_submissions").update({ data: filled, year: opts.year, ...summaryCols(filled) }).eq("id", id);
      if (error) return { error: "could not save" };
      await logEvent(id, `${opts.full_year ? "full year" : "gaps"} filled for ${opts.year}` + (opts.start_month > 1 ? ` from ${MONTHS[opts.start_month - 1]}` : ""));
      return { ok: true, year: opts.year, tasks_per_month: (filled.monthly ?? []).map((m: any) => (m.rows ?? []).length),
        rows_added: report.rows_added, results_filled: report.results_filled, results_raised: report.results_raised ?? [],
        extras_filled: report.extras_filled, tasks_not_used: report.tasks_not_used, still_missing: report.missing_priority,
        note: report.note ?? null, form_complete: formComplete(filled) };
    }
    case "copy_from_record": {
      if (!id) return { error: "bad id" };
      const from = typeof input?.from_id === "string" && UUID.test(input.from_id) ? input.from_id : null;
      if (!from || from === id) return { error: "bad from_id" };
      const parts = (Array.isArray(input?.parts) ? input.parts : []).filter((x: any) => COPYABLE.includes(x));
      if (!parts.length) return { error: `parts must be some of ${COPYABLE.join(", ")}` };
      const [r, src] = [await getRow(id), await getRow(from)];
      if (!r || !src) return { error: "not found" };
      const data = structuredClone(r.data ?? {});
      const copied: string[] = [], absent: string[] = [];
      for (const k of parts) {
        const v = src.data?.[k];
        if (v === undefined || v === null || (k.endsWith("signature") && !v?.png)) { absent.push(k); continue; }
        data[k] = structuredClone(v); copied.push(k);
      }
      if (!copied.length) return { error: `nothing to copy: the other record has no ${absent.join(", ")}` };
      const { error } = await db.from("epms_submissions").update({ data, ...summaryCols(data) }).eq("id", id);
      if (error) return { error: "could not save" };
      const srcName = [src.first_name, src.surname].filter(Boolean).join(" ");
      await logEvent(id, `copied ${copied.join(", ")} from ${srcName}'s record`);
      return { ok: true, copied, not_on_other_record: absent, from: srcName };
    }
    case "list_records": {
      const rows = await allRows(!!input?.include_archived);
      const s = String(input?.search ?? "").toLowerCase().trim(), unit = String(input?.unit ?? "").toLowerCase().trim();
      const y = yearOf({ year: input?.year }), pay = String(input?.payment ?? "any"), bld = String(input?.build ?? "any");
      const out = rows.filter((r) => (!s || `${r.first_name} ${r.surname} ${r.unit} ${r.ippis}`.toLowerCase().includes(s))
        && (!unit || String(r.unit ?? "").toLowerCase().includes(unit)) && (!y || r.y === y)
        && (pay === "any" || (pay === "paid" ? r.payment_status === "paid" : pay === "complimentary" ? !!r.complimentary : r.payment_status !== "paid" && !r.complimentary))
        && (bld === "any" || r.state === bld));
      const lim = Math.min(100, Math.max(1, Number(input?.limit) || 50));
      return { count: out.length, shown: Math.min(lim, out.length), records: out.slice(0, lim).map((r) => ({ id: r.id, name: [r.first_name, r.surname].filter(Boolean).join(" "),
        unit: r.unit, year: r.y, paid: r.payment_status === "paid", complimentary: !!r.complimentary, build: r.state, form_complete: r.complete,
        quarters: r.build_report?.quarters ?? null, updated: r.data_updated_at })) };
    }
    case "overview": {
      const rows = await allRows(false);
      const tally = (f: (r: any) => string) => rows.reduce((m: Record<string, number>, r) => { const k = f(r) || "(none)"; m[k] = (m[k] ?? 0) + 1; return m; }, {});
      const paid = rows.filter((r) => r.payment_status === "paid");
      const week = Date.now() - 7 * 86400_000;
      return { records: rows.length, paid: paid.length, complimentary: rows.filter((r) => r.complimentary).length,
        unpaid: rows.filter((r) => r.payment_status !== "paid" && !r.complimentary).length,
        money_received_ngn: paid.reduce((t, r) => t + (Number(r.amount_paid) || 0), 0),
        builds: tally((r) => r.state), failed: rows.filter((r) => r.state === "failed").map((r) => ({ id: r.id, name: `${r.first_name ?? ""} ${r.surname ?? ""}`.trim(), error: r.build_error })),
        paid_but_form_incomplete: rows.filter((r) => (r.payment_status === "paid" || r.complimentary) && !r.complete).map((r) => `${r.first_name ?? ""} ${r.surname ?? ""}`.trim()),
        by_year: tally((r) => String(r.y ?? "")), by_unit: Object.fromEntries(Object.entries(tally((r) => r.unit)).sort((a, b) => b[1] - a[1]).slice(0, 20)),
        new_last_7_days: rows.filter((r) => T(r.created_at) >= week).length };
    }
    case "show_files": {
      if (!id) return { error: "bad id" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      return { ok: true, shown_on_screen: true, built_at: r.built_at, files: (Array.isArray(r.build_files) ? r.build_files : []).length,
        note: r.built_at ? "Her links are on the admin's screen now." : "Nothing built yet; links will appear on screen when the build finishes." };
    }
    case "build_status": {
      if (!id) return { error: "bad id" };
      const r = await getRow(id); if (!r) return { error: "not found" };
      const last = Math.max(T(r.data_updated_at), T(r.build_requested_at));
      const state = !(r.payment_status === "paid" || r.complimentary) ? "blocked: not paid"
        : !formComplete(r.data) ? "blocked: form incomplete"
        : r.build_failed_at && T(r.build_failed_at) >= last ? `failed: ${r.build_error ?? ""}`
        : r.built_at && T(r.built_at) >= last ? "ready" : "building";
      return { state, built_at: r.built_at, quarters: r.build_report?.quarters ?? null, flags: r.build_report?.flags ?? [],
               met: r.build_report?.results_met ?? null, total: r.build_report?.results_total ?? null };
    }
  }
  return { error: `unknown tool ${name}` };
}

// ---------- routes ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const raw = await req.text();
  if (raw.length > 30_000_000) return json({ error: "too_large" }, 413);
  let body: any;
  try { body = JSON.parse(raw); } catch { return json({ error: "bad_json" }, 400); }
  const auth = await adminOk(body?.key, clientIp(req));
  if (auth === "locked") return json({ error: "locked" }, 429);
  if (!auth) return json({ error: "wrong_passcode" }, 401);

  if (body.action === "ping") {
    // check every key really works (never returns the keys themselves)
    const [g, c] = await Promise.all([pingGemini(), pingClaude()]);
    let fast_build = false, build_error = "";
    if (GH_TOKEN) {
      try {
        const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/build-workbooks.yml`, {
          headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "epms-assistant" } });
        fast_build = r.ok; if (!r.ok) build_error = r.status === 401 ? "the GitHub token was rejected" : r.status === 404 ? "the GitHub token can't see the uch-epms-form repository" : `GitHub answered ${r.status}`;
      } catch { build_error = "GitHub could not be reached"; }
    } else build_error = "GH_DISPATCH_TOKEN is not set";
    return json({ ok: true, ai: g.ok || c.ok, gemini: g.ok, gemini_error: g.error, gemini_model: g.model, claude: c.ok, claude_error: c.error,
                  ai_error: g.ok || c.ok ? "" : `${g.error}; ${c.error}`, fast_build, build_error, models: ENGINES });
  }

  if (body.action === "upload") {
    // a cleaned signature (PNG data URL) or a converted document kept for the tools to use
    const kind = body.kind === "signature" ? "signature" : "document";
    const content = String(body.content ?? "");
    if (kind === "signature" && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(content)) return json({ error: "bad_png" }, 400);
    if (content.length > 4_000_000) return json({ error: "too_large" }, 413);
    const { data, error } = await db.from("epms_assistant_files").insert({ kind, name: clip(body.name, 200) ?? "", content }).select("id").single();
    if (error) return json({ error: "db" }, 500);
    return json({ ok: true, id: data.id });
  }

  if (body.action === "tools") {
    const calls = Array.isArray(body.calls) ? body.calls.slice(0, 20) : [];
    const results = [];
    for (const c of calls) {
      let out: unknown;
      try { out = await runTool(String(c?.name), c?.input ?? {}, body.approved === true); } catch (e) { out = { error: String((e as Error).message ?? e) }; }
      results.push({ type: "tool_result", tool_use_id: String(c?.id ?? ""), content: JSON.stringify(out).slice(0, 180_000) });
    }
    return json({ results });
  }

  if (body.action === "log") {
    // keep the conversation, in order, so the admin can see later what was asked and done for each person
    const conv = String(body.conversation_id ?? "");
    if (!UUID.test(conv)) return json({ error: "bad_conversation" }, 400);
    const rows = (Array.isArray(body.entries) ? body.entries.slice(0, 50) : []).map((e: any) => ({
      conversation_id: conv,
      submission_id: typeof e?.submission_id === "string" && UUID.test(e.submission_id) ? e.submission_id : null,
      role: ["admin", "assistant", "plan", "step", "note"].includes(e?.role) ? e.role : "note",
      content: String(e?.content ?? "").slice(0, 20_000),
      meta: e?.meta && typeof e.meta === "object" ? e.meta : {},
    }));
    if (!rows.length) return json({ ok: true });
    const { error } = await db.from("epms_assistant_messages").insert(rows);
    if (error) return json({ error: "db" }, 500);
    return json({ ok: true });
  }

  if (body.action === "history") {
    // one person's conversations (oldest first), or one conversation, or the latest conversations overall
    const sel = "id, created_at, conversation_id, submission_id, role, content, meta";
    if (typeof body.conversation_id === "string" && UUID.test(body.conversation_id)) {
      const { data } = await db.from("epms_assistant_messages").select(sel).eq("conversation_id", body.conversation_id).order("id").limit(1000);
      return json({ entries: data ?? [] });
    }
    if (typeof body.submission_id === "string" && UUID.test(body.submission_id)) {
      const { data: c } = await db.from("epms_assistant_messages").select("conversation_id").eq("submission_id", body.submission_id).limit(2000);
      const convs = [...new Set((c ?? []).map((x: any) => x.conversation_id))];
      if (!convs.length) return json({ entries: [] });
      const { data } = await db.from("epms_assistant_messages").select(sel).in("conversation_id", convs).order("id").limit(3000);
      return json({ entries: data ?? [] });
    }
    const { data } = await db.from("epms_assistant_messages").select("conversation_id, submission_id, created_at, content")
      .eq("role", "admin").order("id", { ascending: false }).limit(300);
    const seen = new Map<string, any>();
    for (const r of data ?? []) if (!seen.has(r.conversation_id)) seen.set(r.conversation_id, r);
    return json({ conversations: [...seen.values()].slice(0, 40) });
  }

  if (body.action === "delete") {
    // the dashboard's delete button: the admin must type the person's surname to confirm
    const id = String(body.id ?? "");
    if (!UUID.test(id)) return json({ error: "bad_id" }, 400);
    const r = await getRow(id); if (!r) return json({ error: "not_found" }, 404);
    const typed = String(body.confirm ?? "").trim().toLowerCase();
    const want = String(r.surname ?? "").trim().toLowerCase();
    if (!want || typed !== want) return json({ error: "confirm_mismatch" }, 400);
    const out = await deleteRecord(id, clip(body.reason, 300) || "deleted from the dashboard");
    return json(out, (out as any).ok ? 200 : 500);
  }

  if (body.action === "chat") {
    const choice = ENGINES.includes(body.model) ? body.model : "auto";
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) return json({ error: "no_messages" }, 400);
    let focus = "";
    if (typeof body.focus_id === "string" && UUID.test(body.focus_id)) {
      const { data: f } = await db.from("epms_submissions").select("first_name, surname, unit").eq("id", body.focus_id).maybeSingle();
      if (f) focus = `The admin has this record open: ${[f.first_name, f.surname].filter(Boolean).join(" ")}${f.unit ? ` (${f.unit})` : ""}, id ${body.focus_id}. Unless told otherwise, the instruction is about her.`;
    }
    const system = [{ text: SYSTEM_PROMPT }];
    if (focus) system.push({ text: focus });
    system.push({ text: body.approved === true
      ? "The admin has just approved your last plan. Carry out exactly that plan now, then report briefly. If something new or different turns up, stop and propose a fresh plan."
      : "No plan is approved for this message yet. Read what you need, then call propose_plan for any change and stop." });
    system.push({ text: `Today is ${new Date().toISOString().slice(0, 10)}.` });
    try {
      const stream = await chat(choice, system, messages, TOOLS);
      return new Response(stream, { headers: { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    } catch (e: any) {
      return json({ error: "ai_error", status: e?.status ?? 502, message: String(e?.message ?? "AI error").slice(0, 400) }, 502);
    }
  }
  return json({ error: "unknown_action" }, 400);
});
