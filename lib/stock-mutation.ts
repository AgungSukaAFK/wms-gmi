// Mutasi qty stok yang aman dari race condition (double-click / request
// bersamaan). Pola read -> update ... WHERE qty = qty_lama (optimistic lock,
// sama seperti Job Costing di services/finance-actions.ts), diulang kalau ada
// proses lain yang mengubah baris yang sama di tengah jalan. Tanpa ini, dua
// request yang membaca qty yang sama akan saling menimpa (satu mutasi hilang).
//
// Dipakai untuk tabel `stock` (lokasi cabang), `customer_stock` (stok
// konsinyasi di customer), dan `vendor_consignment_stock` (barang titipan
// vendor di gudang GMI).

export type StockLocation =
  | { table?: "stock"; partId: number; cabangId: number }
  | { table: "customer_stock"; partId: number; customerId: number }
  | { table: "vendor_consignment_stock"; partId: number; cabangId: number; vendorId: number };

export type StockChangeResult =
  | { ok: true; before: number; after: number }
  | { ok: false; error: string };

const MAX_ATTEMPTS = 6;

function locationFilters(loc: StockLocation): [string, number][] {
  if (loc.table === "customer_stock") return [["customer_id", loc.customerId]];
  if (loc.table === "vendor_consignment_stock") {
    return [
      ["vendor_id", loc.vendorId],
      ["cabang_id", loc.cabangId],
    ];
  }
  return [["cabang_id", loc.cabangId]];
}

function whereLocation(query: any, loc: StockLocation) {
  let q = query.eq("part_id", loc.partId);
  for (const [col, val] of locationFilters(loc)) q = q.eq(col, val);
  return q;
}

/**
 * Tambah/kurangi qty stok sebesar `delta` (boleh negatif). Pengurangan yang
 * membuat stok negatif (atau stok belum ada) ditolak kecuali allowNegative.
 * Baris stok yang belum ada dibuat otomatis untuk penambahan.
 */
export async function changeStockQty(
  supabase: any,
  loc: StockLocation,
  delta: number,
  opts?: { allowNegative?: boolean; label?: string },
): Promise<StockChangeResult> {
  const table = loc.table ?? "stock";
  const label = opts?.label ?? `part ${loc.partId}`;

  if (!delta) {
    const { data } = await whereLocation(supabase.from(table).select("qty"), loc).maybeSingle();
    const q = Number(data?.qty) || 0;
    return { ok: true, before: q, after: q };
  }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: row, error: readErr } = await whereLocation(
      supabase.from(table).select("id, qty"),
      loc,
    ).maybeSingle();
    if (readErr) return { ok: false, error: readErr.message };

    if (!row) {
      if (delta < 0 && !opts?.allowNegative) {
        return { ok: false, error: `Stok ${label} tidak ditemukan / tidak mencukupi (butuh ${-delta}).` };
      }
      const { error: insErr } = await supabase
        .from(table)
        .insert({ part_id: loc.partId, ...Object.fromEntries(locationFilters(loc)), qty: delta });
      if (!insErr) return { ok: true, before: 0, after: delta };
      // Kemungkinan baris baru saja dibuat proses lain (unique violation) ->
      // ulangi sebagai update.
      continue;
    }

    const before = Number(row.qty) || 0;
    const after = before + delta;
    if (after < 0 && !opts?.allowNegative) {
      return {
        ok: false,
        error: `Stok ${label} tidak mencukupi (tersedia ${before}, butuh ${-delta}).`,
      };
    }

    const { data: updated, error: updErr } = await supabase
      .from(table)
      .update({ qty: after, ...(table === "stock" ? { updated_at: new Date().toISOString() } : {}) })
      .eq("id", row.id)
      .eq("qty", row.qty)
      .select("id");
    if (updErr) return { ok: false, error: updErr.message };
    if (updated && updated.length > 0) return { ok: true, before, after };
    // qty berubah sejak dibaca -> baca ulang & coba lagi.
  }

  return {
    ok: false,
    error: `Stok ${label} sedang diubah proses lain secara bersamaan. Silakan coba lagi.`,
  };
}

export type StockChange = {
  loc: StockLocation;
  delta: number;
  allowNegative?: boolean;
  label?: string;
};

/** Satu baris kartu stok. `table` default stock_movements. */
export type StockMovementRow = {
  table?: "stock_movements" | "vendor_consignment_movements";
  part_id: number;
  cabang_id: number;
  vendor_id?: number | null;
  qty_change: number;
  type: string;
  reference_id?: string | null;
  notes?: string | null;
  created_by?: string | null;
};

export type ApplyStockResult =
  | { ok: true; results: { before: number; after: number }[] }
  | { ok: false; error: string };

function toRpcChange(c: StockChange) {
  const loc = c.loc;
  return {
    table: loc.table ?? "stock",
    part_id: loc.partId,
    cabang_id: "cabangId" in loc ? loc.cabangId : null,
    customer_id: loc.table === "customer_stock" ? loc.customerId : null,
    vendor_id: loc.table === "vendor_consignment_stock" ? loc.vendorId : null,
    delta: c.delta,
    allow_negative: !!c.allowNegative,
    label: c.label ?? null,
  };
}

// RPC belum ada di DB (migration belum dijalankan) -> pakai jalur lama.
function isMissingRpc(error: any) {
  return (
    error?.code === "PGRST202" ||
    error?.code === "42883" ||
    (/apply_stock_changes/.test(error?.message || "") &&
      /not find|does not exist/i.test(error?.message || ""))
  );
}

/**
 * Terapkan sekumpulan mutasi stok + kartu stoknya sebagai SATU unit lewat
 * RPC apply_stock_changes: satu roundtrip, satu transaksi DB. Ada yang gagal
 * (mis. stok tidak cukup) -> tidak ada satu pun perubahan yang tersimpan.
 * `results[i]` = qty sebelum/sesudah untuk `changes[i]`.
 */
export async function applyStockChanges(
  supabase: any,
  changes: StockChange[],
  movements: StockMovementRow[] = [],
): Promise<ApplyStockResult> {
  if (changes.length === 0 && movements.length === 0) return { ok: true, results: [] };

  const { data, error } = await supabase.rpc("apply_stock_changes", {
    p_changes: changes.map(toRpcChange),
    p_movements: movements.map((m) => ({ ...m, table: m.table ?? "stock_movements" })),
  });
  if (!error) {
    const rows = (data || []) as { before: number; after: number }[];
    return {
      ok: true,
      results: rows.map((r) => ({ before: Number(r?.before) || 0, after: Number(r?.after) || 0 })),
    };
  }
  if (!isMissingRpc(error)) return { ok: false, error: error.message || String(error) };
  return applyStockChangesSequential(supabase, changes, movements);
}

/** Jalur lama (fallback selama migration RPC belum dijalankan). */
async function applyStockChangesSequential(
  supabase: any,
  changes: StockChange[],
  movements: StockMovementRow[],
): Promise<ApplyStockResult> {
  const results: { before: number; after: number }[] = [];
  const applied: StockChange[] = [];
  for (const c of changes) {
    const res = await changeStockQty(supabase, c.loc, c.delta, {
      allowNegative: c.allowNegative,
      label: c.label,
    });
    if (!res.ok) {
      for (const a of applied.reverse()) {
        await changeStockQty(supabase, a.loc, -a.delta, { allowNegative: true });
      }
      return { ok: false, error: res.error };
    }
    applied.push(c);
    results.push({ before: res.before, after: res.after });
  }

  const byTable = new Map<string, Omit<StockMovementRow, "table">[]>();
  for (const { table = "stock_movements", ...row } of movements) {
    if (!byTable.has(table)) byTable.set(table, []);
    byTable.get(table)!.push(row);
  }
  for (const [table, rows] of byTable) {
    const { error } = await supabase.from(table).insert(rows);
    if (error) return { ok: false, error: `Stok terupdate, tapi gagal simpan riwayat: ${error.message}` };
  }
  return { ok: true, results };
}

/** Jumlahkan qty per part (baris dengan part sama digabung). */
export function sumQtyByPart<T extends { part_id: number }>(
  rows: T[],
  qtyOf: (row: T) => number,
): Map<number, number> {
  const map = new Map<number, number>();
  for (const r of rows) {
    map.set(r.part_id, (map.get(r.part_id) || 0) + (Number(qtyOf(r)) || 0));
  }
  return map;
}
