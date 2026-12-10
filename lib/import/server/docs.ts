// Helper bersama importer dokumen transaksi (SO, DO, IK, SPB, MR, PR, PO, ...).

import { applyStockChanges } from "@/lib/stock-mutation";
import type { ImportRow, ImportRowResult } from "../types";
import { type BarangMatch, codeVariants, fail, fetchIn, keyOf, ok, str } from "./common";
import { formatRowList } from "../explain";

/** Error 1 baris yang lebih kaya dari sekadar teks. */
export type RowIssue = Pick<ImportRowResult, "kind" | "details" | "hint"> & { message: string };

/** Tambah masalah ke baris (baris boleh punya >1 masalah; digabung). */
export function addIssue(errors: Map<number, string | RowIssue>, row: number, issue: RowIssue) {
  const prev = errors.get(row);
  if (!prev) return void errors.set(row, issue);
  const p: RowIssue = typeof prev === "string" ? { message: prev } : prev;
  errors.set(row, {
    message: `${p.message} · ${issue.message}`,
    kind: p.kind || issue.kind,
    details: [...(p.details || []), ...(issue.details || [])],
    hint: [p.hint, issue.hint].filter(Boolean).join(" ") || undefined,
  });
}

/** Baris yang benar tapi ikut ditahan karena baris lain di dokumen yang sama error. */
export function cascadeFail(row: number, code: string, errRows: string): ImportRowResult {
  return {
    row,
    status: "error",
    kind: "cascade",
    ref: code,
    message: `Ikut ditahan: baris ${errRows} di dokumen ${code} error (1 dokumen disimpan utuh atau tidak sama sekali)`,
  };
}

export type CustomerRow = { id: number; customer_no: string; customer_name: string; customer_type: string; is_active: boolean };

export async function loadCustomers(supabase: any, nos: (string | null)[]) {
  const rows = await fetchIn<CustomerRow>(codeVariants(nos), (p) =>
    supabase.from("customers").select("id, customer_no, customer_name, customer_type, is_active").in("customer_no", p).order("id"),
  );
  return new Map(rows.map((c) => [keyOf(c.customer_no), c]));
}

/** Kode dokumen yang sudah ada di tabel (kunci keyOf). */
export async function existingCodes(supabase: any, table: string, column: string, codes: (string | null)[]) {
  const rows = await fetchIn<any>(codeVariants(codes), (p) => supabase.from(table).select(`id, ${column}`).in(column, p).order("id"));
  return new Map(rows.map((r) => [keyOf(r[column]), r]));
}

export type DocItem = {
  row: number;
  part_id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  qty: number;
  /** Kolom tambahan per baris (remarks, PN customer, dst). */
  extra: Record<string, unknown>;
};

/**
 * Baris barang 1 dokumen -> item ber-part_id. Part tidak ada di master =
 * error baris; part "mirip" dipakai dengan peringatan. mergeDuplicates:
 * part sama digabung (qty dijumlah) -- untuk dokumen yang tidak boleh punya
 * barang dobel.
 */
export function resolveDocItems(
  list: ImportRow[],
  barang: Map<string, BarangMatch>,
  opts: { mergeDuplicates?: boolean; extra?: (r: ImportRow) => Record<string, unknown> } = {},
) {
  const errors = new Map<number, string>();
  const warnings = new Map<number, string[]>();
  const items: DocItem[] = [];
  const byPart = new Map<number, DocItem>();
  for (const r of list) {
    const pn = str(r.values.part_number)!;
    const m = barang.get(pn);
    if (!m) {
      errors.set(r.row, `Part ${pn} tidak ada di master Barang (tambahkan lewat import Barang dulu)`);
      continue;
    }
    if (m.match === "mirip") warnings.set(r.row, [...(warnings.get(r.row) || []), `Part “${pn}” dicocokkan ke “${m.part_number}”`]);
    const qty = Number(r.values.qty);
    const extra = opts.extra ? opts.extra(r) : {};
    const prev = byPart.get(m.id);
    if (opts.mergeDuplicates && prev) {
      prev.qty += qty;
      warnings.set(r.row, [...(warnings.get(r.row) || []), `Part dobel dalam 1 dokumen → digabung ke baris ${prev.row} (qty jadi ${prev.qty})`]);
      continue;
    }
    const item: DocItem = { row: r.row, part_id: m.id, part_number: m.part_number, part_name: m.part_name, satuan: m.part_satuan || "PCS", qty, extra };
    items.push(item);
    if (!prev) byPart.set(m.id, item);
  }
  return { items, errors, warnings };
}

/** Hasil per baris untuk 1 dokumen: error dulu, sisanya status yang sama. */
export function docResults(
  list: ImportRow[],
  code: string,
  status: ImportRowResult["status"],
  message: string,
  errors: Map<number, string | RowIssue> = new Map(),
  warnings: Map<number, string[]> = new Map(),
): ImportRowResult[] {
  const hasErr = errors.size > 0 || status === "error";
  const errRows = formatRowList(Array.from(errors.keys()));
  return list.map((r) => {
    if (errors.has(r.row)) {
      const e = errors.get(r.row)!;
      return typeof e === "string" ? fail(r.row, e, code) : { ...fail(r.row, e.message, code), kind: e.kind, details: e.details, hint: e.hint, warnings: warnings.get(r.row) };
    }
    // status "error" + message kosong = dipanggil cuma untuk error per baris.
    if (hasErr && (status !== "error" || !message)) return cascadeFail(r.row, code, errRows);
    if (status === "error") return fail(r.row, message, code);
    return ok(r.row, status, message, code, warnings.get(r.row));
  });
}

export async function stockLevels(supabase: any, cabangId: number, partIds: number[]) {
  const rows = await fetchIn<any>(partIds, (p) => supabase.from("stock").select("part_id, qty").eq("cabang_id", cabangId).in("part_id", p).order("id"));
  return new Map(rows.map((r) => [r.part_id as number, Number(r.qty) || 0]));
}

/** Cache stok per gudang + part; ambil dari DB hanya part yang belum dimuat. */
export class StockCache {
  private map = new Map<string, number>();
  constructor(private supabase: any) {}
  async ensure(cabangId: number, partIds: number[]) {
    const missing = Array.from(new Set(partIds)).filter((p) => !this.map.has(`${cabangId}|${p}`));
    if (!missing.length) return;
    const found = await stockLevels(this.supabase, cabangId, missing);
    for (const p of missing) this.map.set(`${cabangId}|${p}`, found.get(p) ?? 0);
  }
  get(cabangId: number, partId: number) {
    return this.map.get(`${cabangId}|${partId}`) ?? 0;
  }
}

export function sumByPart(items: { part_id: number; qty: number }[]) {
  const m = new Map<number, number>();
  for (const i of items) m.set(i.part_id, (m.get(i.part_id) || 0) + i.qty);
  return m;
}

/**
 * Potong stok gudang per part (atomik, boleh minus) + 1 stock_movement per
 * item. Dipakai mode Riwayat (mode Normal memakai fungsi create aplikasi).
 */
export type CutStockParams = {
  cabangId: number;
  items: { part_id: number; part_number: string; part_name: string; qty: number }[];
  type: string;
  reference: string;
  note: (i: { part_number: string; part_name: string; qty: number }) => string;
  userId: string;
};

/**
 * cutStock untuk banyak dokumen sekaligus (satu RPC). Hasil: error per
 * dokumen (null = sukses), sesuai urutan `list`. Kalau RPC gabungan gagal,
 * diulang per dokumen supaya error tertuju ke dokumen yang benar.
 */
export async function cutStockBatch(supabase: any, list: CutStockParams[]): Promise<(string | null)[]> {
  if (list.length === 0) return [];
  const res = await applyStockChanges(
    supabase,
    list.flatMap((params) =>
      Array.from(sumByPart(params.items)).map(([partId, qty]) => ({
        loc: { partId, cabangId: params.cabangId },
        delta: -qty,
        allowNegative: true,
        label: params.items.find((i) => i.part_id === partId)?.part_number,
      })),
    ),
    list.flatMap((params) =>
      params.items.map((i) => ({
        part_id: i.part_id,
        cabang_id: params.cabangId,
        qty_change: -i.qty,
        type: params.type,
        reference_id: params.reference,
        created_by: params.userId,
        notes: params.note(i),
      })),
    ),
  );
  if (res.ok) return list.map(() => null);
  const out: (string | null)[] = [];
  for (const params of list) out.push(await cutStock(supabase, params));
  return out;
}

export type DocInsert<P> = {
  plan: P;
  /** Nilai kolom kode unik di header (dipakai memetakan id hasil insert). */
  code: string;
  header: Record<string, unknown>;
  /** Baris item TANPA kolom FK ke header (diisi otomatis). */
  items: Record<string, unknown>[];
};

export type DocInsertResult<P> = { plan: P; id: number | null; error: string | null };

/**
 * Insert banyak dokumen (header + item) dengan 2 query: semua header
 * sekaligus, lalu semua item sekaligus. Kalau batch gagal (mis. satu dokumen
 * melanggar constraint), header yang sudah masuk dihapus lalu diulang per
 * dokumen -- 1 dokumen tetap disimpan utuh atau tidak sama sekali, dan error
 * tertuju ke dokumen yang salah.
 */
export async function insertDocsBatch<P>(
  supabase: any,
  cfg: { headerTable: string; codeColumn: string; itemTable: string; fk: string },
  docs: DocInsert<P>[],
): Promise<DocInsertResult<P>[]> {
  if (docs.length === 0) return [];
  const { headerTable, codeColumn, itemTable, fk } = cfg;

  const { data: inserted, error } = await supabase
    .from(headerTable)
    .insert(docs.map((d) => d.header))
    .select(`id, ${codeColumn}`);
  if (!error && inserted && inserted.length === docs.length) {
    const idByCode = new Map<string, number>(inserted.map((r: any) => [String(r[codeColumn]), r.id]));
    if (docs.every((d) => idByCode.has(d.code))) {
      const allItems = docs.flatMap((d) => d.items.map((it) => ({ ...it, [fk]: idByCode.get(d.code) })));
      const { error: itemErr } = allItems.length
        ? await supabase.from(itemTable).insert(allItems)
        : { error: null };
      if (!itemErr) return docs.map((d) => ({ plan: d.plan, id: idByCode.get(d.code)!, error: null }));
    }
    await supabase.from(headerTable).delete().in("id", inserted.map((r: any) => r.id));
  }

  // Fallback per dokumen.
  const out: DocInsertResult<P>[] = [];
  for (const d of docs) {
    const { data: head, error: headErr } = await supabase
      .from(headerTable)
      .insert(d.header)
      .select("id")
      .single();
    if (headErr || !head) {
      out.push({ plan: d.plan, id: null, error: headErr?.message || "Gagal membuat dokumen" });
      continue;
    }
    const { error: itemErr } = d.items.length
      ? await supabase.from(itemTable).insert(d.items.map((it) => ({ ...it, [fk]: head.id })))
      : { error: null };
    if (itemErr) {
      await supabase.from(headerTable).delete().eq("id", head.id);
      out.push({ plan: d.plan, id: null, error: itemErr.message });
      continue;
    }
    out.push({ plan: d.plan, id: head.id, error: null });
  }
  return out;
}

export async function cutStock(supabase: any, params: CutStockParams) {
  const res = await applyStockChanges(
    supabase,
    Array.from(sumByPart(params.items)).map(([partId, qty]) => ({
      loc: { partId, cabangId: params.cabangId },
      delta: -qty,
      allowNegative: true,
      label: params.items.find((i) => i.part_id === partId)?.part_number,
    })),
    params.items.map((i) => ({
      part_id: i.part_id,
      cabang_id: params.cabangId,
      qty_change: -i.qty,
      type: params.type,
      reference_id: params.reference,
      created_by: params.userId,
      notes: params.note(i),
    })),
  );
  return res.ok ? null : res.error || "Gagal memotong stok";
}
