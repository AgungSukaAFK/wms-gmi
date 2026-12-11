// Posting penerimaan barang (RI). Lihat applyReceiveCompletion di bawah.

import { applyStockChanges } from "@/lib/stock-mutation";
import {
  recomputeMrItemsFulfillment,
  resolveReceiveItemsMrLineage,
} from "@/lib/mr-fulfillment";
import { syncPoReceiveAndCompletion } from "@/lib/procurement-status";

/**
 * PRIVATE HELPER: tambah stok gudang penerima untuk semua item RI sekaligus
 * (gudang eksplisit per item, BUKAN otomatis cabang MR -- lihat catatan di
 * applyReceiveCompletion). Lookup nama gudang / barang / aktor dibatch, stok
 * dimutasi dalam satu RPC, lalu kartu stok (berisi qty sebelum -> sesudah)
 * diinsert sekaligus.
 */
async function addReceiveStock(
  supabase: any,
  items: { cabangId: number; partId: number; partNumber: string | null; qty: number }[],
  referenceKode: string,
) {
  if (items.length === 0) return { success: true };

  const cabangIds = Array.from(new Set(items.map((i) => i.cabangId)));
  const partNumbers = Array.from(
    new Set(items.map((i) => i.partNumber).filter((pn): pn is string => !!pn)),
  );

  const [cabangRes, byPnRes, userRes] = await Promise.all([
    supabase.from("cabang").select("id, nama_cabang").in("id", cabangIds),
    partNumbers.length
      ? supabase.from("barang").select("id, part_number").in("part_number", partNumbers)
      : Promise.resolve({ data: [] }),
    supabase.auth.getUser(),
  ]);
  const cabangName = new Map<number, string>(
    (cabangRes.data || []).map((c: any) => [c.id, c.nama_cabang]),
  );

  // Part kanonik lewat part_number -- hanya kalau PN-nya menunjuk tepat satu
  // barang (sama seperti .maybeSingle() sebelumnya).
  const idsByPn = new Map<string, number[]>();
  for (const b of byPnRes.data || []) {
    idsByPn.set(b.part_number, [...(idsByPn.get(b.part_number) || []), b.id]);
  }
  const canonical = items.map((i) => {
    const ids = i.partNumber ? idsByPn.get(i.partNumber) : undefined;
    return ids && ids.length === 1 ? ids[0] : i.partId;
  });

  const user = userRes.data?.user;
  const [partRes, profileRes] = await Promise.all([
    supabase
      .from("barang")
      .select("id, part_number, part_name, part_satuan")
      .in("id", Array.from(new Set(canonical))),
    user?.id
      ? supabase.from("profiles").select("nama").eq("id", user.id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const partInfo = new Map<number, any>((partRes.data || []).map((b: any) => [b.id, b]));
  const actorLabel = user?.id ? profileRes.data?.nama || user.email || user.id : "System";

  const change = await applyStockChanges(
    supabase,
    items.map((item, idx) => ({
      loc: { partId: canonical[idx], cabangId: item.cabangId },
      delta: item.qty,
      label: partInfo.get(canonical[idx])?.part_number || item.partNumber || String(canonical[idx]),
    })),
  );
  if (!change.ok) {
    return { error: `Gagal update stok: ${change.error}` };
  }

  const rows = items.map((item, idx) => {
    const info = partInfo.get(canonical[idx]);
    const { before, after } = change.results[idx];
    const satuan = info?.part_satuan || "";
    return {
      part_id: canonical[idx],
      cabang_id: item.cabangId,
      qty_change: item.qty,
      type: "RI",
      reference_id: referenceKode,
      created_by: user?.id,
      notes: [
        "STOK DITAMBAH via RI",
        "Status: pending -> received",
        `Part: ${info?.part_number || item.partNumber || "N/A"} - ${info?.part_name || "Unknown Part"}`,
        `Gudang Penerima: ${cabangName.get(item.cabangId) || "Unknown Site"}`,
        `Qty: ${before} ${satuan} -> ${after} ${satuan}`,
        `Ref: ${referenceKode}`,
        `By: ${actorLabel}`,
      ].join(" | "),
    };
  });
  const { error: movementError } = await supabase.from("stock_movements").insert(rows);
  if (movementError) {
    return {
      error: `Stok terupdate, tapi gagal simpan riwayat: ${movementError.message}`,
    };
  }

  return { success: true };
}

/**
 * Posting RI yang sudah completed: po_items.qty_received, stok gudang
 * penerima, status PO/PR, dan kredit MR untuk barang yang mendarat langsung di
 * gudang MR. SENGAJA bukan server action ("use server") -- kalau di-export dari
 * modul server action, fungsi ini bisa dipanggil langsung dari browser dan
 * memposting stok berulang kali. Pemanggil wajib sudah "claim" RI-nya
 * (ri_status open -> completed secara kondisional).
 */
export async function applyReceiveCompletion(supabase: any, receiveId: number) {
  const { data: ri } = await supabase
    .from("receives")
    .select("id, ri_kode")
    .eq("id", receiveId)
    .single();

  if (!ri) {
    return { error: "Receive tidak ditemukan" };
  }

  const { data: receiveItems } = await supabase
    .from("receive_items")
    .select("id, po_id, mr_id, part_id, part_number, qty, po_item_id, cabang_penerima_id")
    .eq("ri_id", receiveId);

  if (!receiveItems || receiveItems.length === 0) {
    return { error: "Receive items tidak ditemukan" };
  }

  // Validasi ulang sebelum posting: PO bisa saja direvisi turun sejak RI ini
  // dibuat -- qty diterima tidak boleh melebihi qty PO.
  const perPoItem = new Map<number, number>();
  for (const item of receiveItems) {
    if (!item.po_item_id) continue;
    perPoItem.set(item.po_item_id, (perPoItem.get(item.po_item_id) || 0) + Number(item.qty));
  }
  if (perPoItem.size > 0) {
    const { data: poItemRows } = await supabase
      .from("po_items")
      .select("id, part_number, qty, qty_received")
      .in("id", Array.from(perPoItem.keys()));
    for (const pi of poItemRows || []) {
      const sisa = (Number(pi.qty) || 0) - (Number(pi.qty_received) || 0);
      const qty = perPoItem.get(pi.id) || 0;
      if (qty > sisa) {
        return {
          error: `Qty terima ${pi.part_number} (${qty}) melebihi sisa PO yang belum diterima (${Math.max(0, sisa)}). Kemungkinan PO sudah direvisi -- tolak RI ini lalu buat ulang.`,
        };
      }
    }
  }

  // Per-item: update po_items.qty_received + stock di gudang penerima.
  // Distribusi ke MR: lewat Item Transfer (finalizeItemTransfer), KECUALI
  // barang yang diterima langsung di gudang MR-nya sendiri -- itu dikredit ke
  // MR di sini lewat recomputeMrItemsFulfillment (lib/mr-fulfillment.ts).
  for (const item of receiveItems) {
    if (item.po_item_id) {
      // Increment dengan optimistic lock (aman dari posting bersamaan).
      let applied = false;
      for (let attempt = 0; attempt < 6 && !applied; attempt++) {
        const { data: poItem } = await supabase
          .from("po_items")
          .select("qty_received")
          .eq("id", item.po_item_id)
          .single();
        if (!poItem) break;
        const { data: upd } = await supabase
          .from("po_items")
          .update({ qty_received: (poItem.qty_received || 0) + item.qty })
          .eq("id", item.po_item_id)
          .eq("qty_received", poItem.qty_received)
          .select("id");
        applied = !!upd && upd.length > 0;
      }
      if (!applied) {
        return { error: `Gagal mencatat qty diterima untuk ${item.part_number}. Silakan coba lagi.` };
      }
    }

  }

  // RI lama (pra-revisi) tanpa gudang penerima dilewati -- stoknya sudah
  // terlanjur diposting lewat alur lama saat pertama kali completed.
  const stockRes = await addReceiveStock(
    supabase,
    receiveItems
      .filter((item: any) => item.cabang_penerima_id)
      .map((item: any) => ({
        cabangId: item.cabang_penerima_id,
        partId: item.part_id,
        partNumber: item.part_number,
        qty: item.qty,
      })),
    ri.ri_kode,
  );
  if ((stockRes as any)?.error) return { error: (stockRes as any).error };

  // po_receive_status + po_status (completed) + completion PR sumber.
  // Berurutan: dua PO di RI ini bisa berbagi PR yang sama, dan completion PR
  // harus dihitung setelah status PO yang terakhir ter-update.
  const poIds = new Set<number>(receiveItems.map((i: any) => i.po_id).filter(Boolean));
  for (const poId of poIds) await syncPoReceiveAndCompletion(supabase, poId);

  // RI yang mendarat langsung di gudang MR: kredit pemenuhan MR.
  const lineage = await resolveReceiveItemsMrLineage(
    supabase,
    receiveItems.map((i: any) => i.id),
  );
  // mr_item_id sengaja null di lineage (supaya IT tidak mengkredit lagi);
  // ambil dari po_item -> pr_item, sekaligus untuk semua item.
  const creditedPoItemIds = Array.from(
    new Set(
      receiveItems
        .filter((item: any) => lineage.get(item.id)?.credited_on_receive && item.po_item_id)
        .map((item: any) => item.po_item_id as number),
    ),
  );
  const creditedMrItemIds: number[] = [];
  if (creditedPoItemIds.length > 0) {
    const { data: pis } = await supabase
      .from("po_items")
      .select("id, pr_items(mr_item_id)")
      .in("id", creditedPoItemIds);
    const mrItemByPoItem = new Map<number, number>();
    for (const pi of pis || []) {
      const pr = Array.isArray((pi as any)?.pr_items) ? (pi as any).pr_items[0] : (pi as any)?.pr_items;
      if (pr?.mr_item_id) mrItemByPoItem.set(pi.id, pr.mr_item_id);
    }
    for (const item of receiveItems) {
      if (!lineage.get(item.id)?.credited_on_receive) continue;
      const mrItemId = mrItemByPoItem.get(item.po_item_id);
      if (mrItemId) creditedMrItemIds.push(mrItemId);
    }
  }
  if (creditedMrItemIds.length > 0) {
    await recomputeMrItemsFulfillment(supabase, creditedMrItemIds);
  }

  return { success: true };
}

