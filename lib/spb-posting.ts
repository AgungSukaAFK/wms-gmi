// Posting stok & status SPB (Stock Out). SENGAJA bukan modul "use server":
// fungsi di sini memposting stok, jadi tidak boleh bisa dipanggil langsung
// dari browser sebagai server action. Pemanggil (services/spb-actions.ts,
// services/moderator-edit-actions.ts) yang memegang validasi izin & claim.

import { changeStockQty } from "@/lib/stock-mutation";
import { findSpbRekonsil } from "@/lib/vendor-consignment";

function rel(row: any, key: string) {
  const v = row?.[key];
  return Array.isArray(v) ? v[0] : v;
}

// Sumber barang ditentukan PER ITEM SPB (spb_details.dtl_spb_is_consignment):
// item konsinyasi mengeluarkan barang titipan vendor dtl_spb_vendor_id --
// stoknya vendor_consignment_stock + kartu stok vendor_consignment_movements,
// bukan stock + stock_movements. Kolom kedua tabel kartu stok sama (plus
// vendor_id), jadi alur posting di bawah cukup memilih "ledger"-nya per item.
// 1 SPB boleh campur item Stok GMI & Konsinyasi (bahkan beda vendor).
type SpbLedger = { vendorId: number | null };

/** Ledger sebuah baris spb_details. */
function detailLedger(row: any): SpbLedger {
  return { vendorId: row?.dtl_spb_is_consignment && row?.dtl_spb_vendor_id ? Number(row.dtl_spb_vendor_id) : null };
}

/** Kunci unik ledger + part, dipakai untuk menjumlah & cek idempotensi. */
function ledgerKey(vendorId: number | null | undefined, partId: number) {
  return `${vendorId ?? 0}:${partId}`;
}

function ledgerMovesTable(ledger: SpbLedger) {
  return ledger.vendorId ? "vendor_consignment_movements" : "stock_movements";
}

function ledgerMove(ledger: SpbLedger, row: Record<string, any>) {
  return ledger.vendorId ? { ...row, vendor_id: ledger.vendorId } : row;
}

function ledgerChange(
  supabase: any,
  ledger: SpbLedger,
  partId: number,
  cabangId: number,
  delta: number,
  opts?: { allowNegative?: boolean; label?: string },
) {
  return ledger.vendorId
    ? changeStockQty(
        supabase,
        { table: "vendor_consignment_stock", partId, cabangId, vendorId: ledger.vendorId },
        delta,
        opts,
      )
    : changeStockQty(supabase, { partId, cabangId }, delta, opts);
}

/**
 * Movement SPB dari KEDUA kartu stok (stok GMI + konsinyasi) untuk satu
 * reference_id. Tiap baris diberi `key` = ledgerKey(vendor, part).
 */
async function fetchSpbMoves(
  supabase: any,
  referenceId: string,
  types: string[],
  cabangId?: number,
): Promise<{ key: string; part_id: number; vendor_id: number | null; qty_change: number }[]> {
  let regQ = supabase
    .from("stock_movements")
    .select("part_id, qty_change")
    .eq("reference_id", referenceId)
    .in("type", types);
  let vcQ = supabase
    .from("vendor_consignment_movements")
    .select("part_id, vendor_id, qty_change")
    .eq("reference_id", referenceId)
    .in("type", types);
  if (cabangId) {
    regQ = regQ.eq("cabang_id", cabangId);
    vcQ = vcQ.eq("cabang_id", cabangId);
  }
  const [{ data: reg }, { data: vc }] = await Promise.all([regQ, vcQ]);
  return [
    ...(reg || []).map((m: any) => ({
      key: ledgerKey(null, m.part_id),
      part_id: m.part_id,
      vendor_id: null,
      qty_change: Number(m.qty_change) || 0,
    })),
    ...(vc || []).map((m: any) => ({
      key: ledgerKey(m.vendor_id, m.part_id),
      part_id: m.part_id,
      vendor_id: m.vendor_id,
      qty_change: Number(m.qty_change) || 0,
    })),
  ];
}

/**
 * Qty yang sudah diretur per spb_detail = total retur yang approval-nya
 * completed (dihitung ulang, bukan increment -- aman dipanggil berulang).
 */
export async function recomputeSpbReturnedQty(supabase: any, spbId: number) {
  const { data: details } = await supabase
    .from("spb_details")
    .select("id, dtl_spb_qty_returned")
    .eq("spb_id", spbId);
  const ids = (details || []).map((d: any) => d.id);
  if (ids.length === 0) return;
  const { data: rows } = await supabase
    .from("return_spb_details")
    .select("spb_dtl_id, dtl_rtn_qty_return, return_spb!inner(approval_status)")
    .in("spb_dtl_id", ids)
    .eq("return_spb.approval_status", "completed");
  const returned = new Map<number, number>();
  for (const r of rows || []) {
    returned.set(r.spb_dtl_id, (returned.get(r.spb_dtl_id) || 0) + (Number(r.dtl_rtn_qty_return) || 0));
  }
  for (const d of details || []) {
    const next = returned.get(d.id) || 0;
    if (next !== (Number(d.dtl_spb_qty_returned) || 0)) {
      await supabase.from("spb_details").update({ dtl_spb_qty_returned: next }).eq("id", d.id);
    }
  }
}

/**
 * Status progres SPB, dihitung dari dokumen turunan (tidak pernah mundur
 * karena urutan pembuatan dokumen):
 *   CANCELLED (tetap) > Returned (semua qty sudah diretur) >
 *   DONE QUOT (ada invoice completed) > DO_ATTACH > PO_ATTACH > DONE QUOT.
 * Retur parsial TIDAK lagi menimpa status progres (info retur ada di dokumen
 * Return SPB-nya).
 */
export async function refreshSpbStatus(supabase: any, spbId: number | null | undefined) {
  if (!spbId) return;
  const { data: spb } = await supabase
    .from("spb")
    .select("id, spb_status, spb_details(dtl_spb_qty, dtl_spb_qty_returned)")
    .eq("id", spbId)
    .maybeSingle();
  if (!spb || spb.spb_status === "CANCELLED") return;

  const details = spb.spb_details || [];
  const allReturned =
    details.length > 0 &&
    details.every((d: any) => (Number(d.dtl_spb_qty_returned) || 0) >= (Number(d.dtl_spb_qty) || 0));

  let next = "DONE QUOT";
  if (allReturned) {
    next = "Returned";
  } else {
    const { data: pos } = await supabase
      .from("spb_po")
      .select("id, spb_do(id, spb_invoice(approval_status))")
      .eq("spb_id", spbId);
    const doRows = (pos || []).flatMap((p: any) => p.spb_do || []);
    const hasInvoice = doRows.some((d: any) =>
      (d.spb_invoice || []).some((i: any) => i.approval_status === "completed"),
    );
    if (hasInvoice) next = "DONE QUOT";
    else if (doRows.length > 0) next = "DO_ATTACH";
    else if ((pos || []).length > 0) next = "PO_ATTACH";
  }

  if (next !== spb.spb_status) {
    await supabase.from("spb").update({ spb_status: next }).eq("id", spbId);
  }
}

/** spb_id induk dari sebuah spb_do / spb_invoice. */
export async function resolveSpbIdFromInvoice(supabase: any, spbInvoiceId: number) {
  const { data } = await supabase
    .from("spb_invoice")
    .select("spb_do:spb_do_id(spb_po:spb_po_id(spb_id))")
    .eq("id", spbInvoiceId)
    .maybeSingle();
  return rel(rel(data, "spb_do"), "spb_po")?.spb_id ?? null;
}

/**
 * Stock out SPB: kurangi stok cabang SPB per (sumber, part) -- baris dengan
 * sumber & part sama dijumlah. Item Stok GMI memotong stock, item konsinyasi
 * memotong vendor_consignment_stock vendornya. Idempotent per (sumber, part)
 * lewat movement SPB_OUT di kartu stok masing-masing.
 */
export async function postSpbStockOut(supabase: any, spbId: number, actorId: string) {
  const { data: spbHeader, error: spbErr } = await supabase
    .from("spb")
    .select("id, spb_no, cabang_id")
    .eq("id", spbId)
    .single();
  if (spbErr || !spbHeader) return { error: spbErr?.message || "SPB tidak ditemukan." };

  const { data: detailRows, error: detailErr } = await supabase
    .from("spb_details")
    .select("part_id, dtl_spb_part_number, dtl_spb_qty, dtl_spb_is_consignment, dtl_spb_vendor_id")
    .eq("spb_id", spbId);
  if (detailErr) return { error: detailErr.message };
  if (!detailRows?.length) return { error: "Detail SPB tidak ditemukan." };

  const byKey = new Map<string, { ledger: SpbLedger; partId: number; qty: number; pn: string }>();
  for (const row of detailRows) {
    if (!row.part_id || !row.dtl_spb_qty || row.dtl_spb_qty <= 0) {
      return { error: "Qty item SPB tidak valid." };
    }
    const ledger = detailLedger(row);
    const key = ledgerKey(ledger.vendorId, row.part_id);
    const cur = byKey.get(key) || { ledger, partId: row.part_id, qty: 0, pn: row.dtl_spb_part_number };
    cur.qty += Number(row.dtl_spb_qty);
    byKey.set(key, cur);
  }

  const posted = await fetchSpbMoves(supabase, spbHeader.spb_no, ["SPB_OUT"]);
  const postedKeys = new Set(posted.map((m) => m.key));

  const applied: { ledger: SpbLedger; partId: number; qty: number }[] = [];
  for (const [key, { ledger, partId, qty, pn }] of byKey) {
    if (postedKeys.has(key)) continue;
    const res = await ledgerChange(supabase, ledger, partId, spbHeader.cabang_id, -qty, { label: pn });
    if (!res.ok) {
      for (const a of applied) {
        await ledgerChange(supabase, a.ledger, a.partId, spbHeader.cabang_id, a.qty, {
          allowNegative: true,
        });
        let del = supabase
          .from(ledgerMovesTable(a.ledger))
          .delete()
          .eq("type", "SPB_OUT")
          .eq("reference_id", spbHeader.spb_no)
          .eq("part_id", a.partId);
        if (a.ledger.vendorId) del = del.eq("vendor_id", a.ledger.vendorId);
        await del;
      }
      return {
        error: `Stok ${ledger.vendorId ? "konsinyasi " : ""}part ${pn} tidak mencukupi. ${res.error}`,
      };
    }
    applied.push({ ledger, partId, qty });
    await supabase.from(ledgerMovesTable(ledger)).insert(
      ledgerMove(ledger, {
        part_id: partId,
        cabang_id: spbHeader.cabang_id,
        qty_change: -qty,
        type: "SPB_OUT",
        reference_id: spbHeader.spb_no,
        notes: `Stock out dari SPB ${spbHeader.spb_no}${ledger.vendorId ? " (konsinyasi)" : ""}`,
        created_by: actorId,
      }),
    );
  }
  return { success: true };
}

/**
 * Kembalikan stok SPB yang belum diretur (dipakai cancel/hapus SPB). Qty
 * yang sudah balik lewat Return SPB tidak dikembalikan lagi. Per part
 * dibatasi stok yang benar-benar dipotong SPB ini (net movement SPB_OUT /
 * SPB_CANCEL / SPB_ROLLBACK) -- SPB hasil import riwayat Excel yang tidak
 * memotong stok tidak menambah stok saat dibatalkan.
 */
export async function returnSpbOutstandingStock(
  supabase: any,
  params: { spbId: number; spbNo: string; cabangId: number; actorId: string; type: string; note: string },
) {
  await recomputeSpbReturnedQty(supabase, params.spbId);
  const { data: items } = await supabase
    .from("spb_details")
    .select("part_id, dtl_spb_part_number, dtl_spb_qty, dtl_spb_qty_returned, dtl_spb_is_consignment, dtl_spb_vendor_id")
    .eq("spb_id", params.spbId);
  const moves = await fetchSpbMoves(
    supabase,
    params.spbNo,
    ["SPB_OUT", "SPB_CANCEL", "SPB_ROLLBACK"],
    params.cabangId,
  );
  const cut = new Map<string, number>();
  for (const m of moves) {
    cut.set(m.key, (cut.get(m.key) || 0) - m.qty_change);
  }

  const byKey = new Map<
    string,
    { ledger: SpbLedger; partId: number; outstanding: number; returned: number; pn: string }
  >();
  for (const item of items || []) {
    if (!item.part_id) continue;
    const ledger = detailLedger(item);
    const key = ledgerKey(ledger.vendorId, item.part_id);
    const cur = byKey.get(key) || {
      ledger,
      partId: item.part_id,
      outstanding: 0,
      returned: 0,
      pn: item.dtl_spb_part_number,
    };
    const returned = Number(item.dtl_spb_qty_returned) || 0;
    cur.outstanding += Math.max(0, (Number(item.dtl_spb_qty) || 0) - returned);
    cur.returned += returned;
    byKey.set(key, cur);
  }

  for (const [key, { ledger, partId, outstanding, returned, pn }] of byKey) {
    const qty = Math.min(outstanding, Math.max(0, (cut.get(key) || 0) - returned));
    if (qty <= 0) continue;
    await ledgerChange(supabase, ledger, partId, params.cabangId, qty, {
      allowNegative: true,
      label: pn,
    });
    await supabase.from(ledgerMovesTable(ledger)).insert(
      ledgerMove(ledger, {
        part_id: partId,
        cabang_id: params.cabangId,
        qty_change: qty,
        type: params.type,
        reference_id: params.spbNo,
        notes: params.note,
        created_by: params.actorId,
      }),
    );
  }
}

/**
 * Posting Return SPB yang approval-nya sudah completed: stok kembali ke
 * cabang SPB (idempotent per part lewat stock_movements SPB_RETURN), qty
 * returned & status SPB dihitung ulang.
 */
export async function postReturnSpb(supabase: any, returnId: number, actorId: string) {
  const { data: header, error: headerErr } = await supabase
    .from("return_spb")
    .select(
      "id, rtn_kode, spb_id, approval_status, details:return_spb_details(spb_dtl_id, part_id, dtl_rtn_qty_return)",
    )
    .eq("id", returnId)
    .single();
  if (headerErr || !header) return { error: headerErr?.message || "Return SPB tidak ditemukan." };
  if (header.approval_status !== "completed") {
    return { error: "Return SPB belum completed, tidak bisa diposting." };
  }

  const { data: spbHeader, error: spbErr } = await supabase
    .from("spb")
    .select("id, cabang_id, spb_status")
    .eq("id", header.spb_id)
    .single();
  if (spbErr || !spbHeader) return { error: spbErr?.message || "SPB tidak ditemukan." };
  if (spbHeader.spb_status === "CANCELLED") {
    return { error: "SPB sudah dibatalkan (stok sudah dikembalikan), retur tidak bisa diposting." };
  }

  const detailRows = (header.details || []) as {
    spb_dtl_id: number;
    part_id: number;
    dtl_rtn_qty_return: number;
  }[];
  if (!detailRows.length) return { error: "Detail return SPB tidak ditemukan." };

  // Validasi ulang terhadap sisa qty SPB (retur completed lain + yang ini).
  const dtlIds = Array.from(new Set(detailRows.map((d) => d.spb_dtl_id)));
  const { data: spbDetails } = await supabase
    .from("spb_details")
    .select("id, part_id, dtl_spb_part_number, dtl_spb_qty, dtl_spb_is_consignment, dtl_spb_vendor_id")
    .in("id", dtlIds)
    .eq("spb_id", header.spb_id);
  const spbDetailById = new Map((spbDetails || []).map((d: any) => [d.id, d]));
  const { data: otherCompleted } = await supabase
    .from("return_spb_details")
    .select("spb_dtl_id, dtl_rtn_qty_return, rtn_id, return_spb!inner(approval_status)")
    .in("spb_dtl_id", dtlIds)
    .eq("return_spb.approval_status", "completed")
    .neq("rtn_id", returnId);
  const otherReturned = new Map<number, number>();
  for (const r of otherCompleted || []) {
    otherReturned.set(r.spb_dtl_id, (otherReturned.get(r.spb_dtl_id) || 0) + Number(r.dtl_rtn_qty_return || 0));
  }
  const thisByDtl = new Map<number, number>();
  for (const r of detailRows) {
    thisByDtl.set(r.spb_dtl_id, (thisByDtl.get(r.spb_dtl_id) || 0) + Number(r.dtl_rtn_qty_return || 0));
  }
  for (const [dtlId, qty] of thisByDtl) {
    const d: any = spbDetailById.get(dtlId);
    if (!d) return { error: `Detail SPB ${dtlId} bukan bagian dari SPB ini.` };
    const sisa = (Number(d.dtl_spb_qty) || 0) - (otherReturned.get(dtlId) || 0);
    if (qty > sisa) {
      return { error: `Qty retur ${d.dtl_spb_part_number} (${qty}) melebihi sisa yang belum diretur (${Math.max(0, sisa)}).` };
    }
  }

  // SPB konsinyasi yang sudah direkonsil sudah jadi dasar PO ke vendor.
  const rekonsilKode = await findSpbRekonsil(supabase, header.spb_id, dtlIds);
  if (rekonsilKode) {
    return { error: `Item SPB ini sudah masuk Rekonsil Konsinyasi ${rekonsilKode}, tidak bisa diretur.` };
  }

  // Stok kembali per (sumber, part) -- part & sumber diambil dari detail
  // SPB, bukan payload: item konsinyasi balik ke stok titipan vendornya.
  const byKey = new Map<string, { ledger: SpbLedger; partId: number; qty: number }>();
  for (const r of detailRows) {
    const d: any = spbDetailById.get(r.spb_dtl_id);
    const qty = Number(r.dtl_rtn_qty_return) || 0;
    if (!d?.part_id || qty <= 0) continue;
    const ledger = detailLedger(d);
    const key = ledgerKey(ledger.vendorId, d.part_id);
    const cur = byKey.get(key) || { ledger, partId: d.part_id, qty: 0 };
    cur.qty += qty;
    byKey.set(key, cur);
  }
  const posted = await fetchSpbMoves(supabase, header.rtn_kode, ["SPB_RETURN"]);
  const postedKeys = new Set(posted.map((m) => m.key));
  for (const [key, { ledger, partId, qty }] of byKey) {
    if (postedKeys.has(key)) continue;
    await ledgerChange(supabase, ledger, partId, spbHeader.cabang_id, qty, { label: String(partId) });
    await supabase.from(ledgerMovesTable(ledger)).insert(
      ledgerMove(ledger, {
        part_id: partId,
        cabang_id: spbHeader.cabang_id,
        qty_change: qty,
        type: "SPB_RETURN",
        reference_id: header.rtn_kode,
        notes: `Stock return from SPB${ledger.vendorId ? " (konsinyasi)" : ""}`,
        created_by: actorId,
      }),
    );
  }

  await recomputeSpbReturnedQty(supabase, header.spb_id);
  const { data: allDetails } = await supabase
    .from("spb_details")
    .select("dtl_spb_qty, dtl_spb_qty_returned")
    .eq("spb_id", header.spb_id);
  const allReturned = (allDetails || []).every(
    (d: any) => (d.dtl_spb_qty_returned || 0) >= (d.dtl_spb_qty || 0),
  );
  await supabase
    .from("return_spb")
    .update({ rtn_status: allReturned ? "Returned" : "Partial" })
    .eq("id", returnId);
  await refreshSpbStatus(supabase, header.spb_id);

  return { success: true };
}
