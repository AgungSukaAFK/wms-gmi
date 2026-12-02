"use server";

import { createClient } from "@/lib/supabase/server";
import { evaluateMrFreeze, evaluateMrItemFreeze } from "./freeze-actions";
import { revalidatePath } from "next/cache";
import { toCompletedIfLegacy } from "@/lib/document-status";
import type { KoliRow } from "@/lib/shipment";
import { changeStockQty, sumQtyByPart } from "@/lib/stock-mutation";
import { recomputeMrItemsFulfillment } from "@/lib/mr-fulfillment";

const DELIVERY_ACTIVE_STATUSES = [
  "open",
  "approved",
  "completed",
  "done",
  "closed",
] as const;

function isMissingMrItemColumnError(error: unknown): boolean {
  const err = error as { message?: string; details?: string; hint?: string };
  const text = `${err?.message || ""} ${err?.details || ""} ${err?.hint || ""}`
    .toLowerCase()
    .trim();
  return text.includes("mr_item_id") && text.includes("does not exist");
}

/**
 * Daftar mr_id unik yang jadi sumber suatu delivery, dilihat dari
 * delivery_items.mr_item_id (bukan cuma deliveries.mr_id, yang cuma nyimpan
 * MR pertama sebagai referensi utama). Dipakai buat guard freeze yang harus
 * ikut MR mana pun yang jadi sumber, bukan cuma MR pertama.
 */
async function getDeliverySourceMrIds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  deliveryId: number,
): Promise<number[]> {
  const { data } = await supabase
    .from("delivery_items")
    .select("mr_items(mr_id)")
    .eq("dlv_id", deliveryId);
  return Array.from(
    new Set(
      (data || [])
        .map((row: any) =>
          Array.isArray(row.mr_items) ? row.mr_items[0]?.mr_id : row.mr_items?.mr_id,
        )
        .filter((id: unknown): id is number => typeof id === "number"),
    ),
  );
}

/**
 * Scheduled MR: freeze dievaluasi per-item, bukan per dokumen. Dipakai oleh
 * createDelivery yang sudah punya `mrItemById` di tangan (belum ada
 * deliveryId karena delivery belum dibuat).
 */
async function guardScheduledMrItemFreeze(
  supabase: Awaited<ReturnType<typeof createClient>>,
  mrItemById: Map<number, { mr_id: number | null; part_number: string }>,
): Promise<string | null> {
  if (mrItemById.size === 0) return null;
  const mrIds = Array.from(
    new Set(
      Array.from(mrItemById.values())
        .map((i) => i.mr_id)
        .filter((id): id is number => typeof id === "number"),
    ),
  );
  const { data: mrRows } = await supabase
    .from("mrs")
    .select("id")
    .in("id", mrIds)
    .eq("mr_type", "scheduled");
  const scheduledIds = new Set((mrRows || []).map((r: any) => r.id));
  if (scheduledIds.size === 0) return null;

  for (const [itemId, info] of mrItemById.entries()) {
    if (!info.mr_id || !scheduledIds.has(info.mr_id)) continue;
    if (await evaluateMrItemFreeze(itemId)) {
      return `Item ${info.part_number} sedang di-FREEZE (lewat due date item tanpa delivery). Hubungi moderator untuk unfreeze/reset.`;
    }
  }
  return null;
}

/**
 * Varian di atas untuk aksi yang sudah punya deliveryId (tracking/finalize/
 * edit) — resolve item mr_item_id-nya dari delivery_items dulu.
 */
async function guardDeliveryItemFreeze(
  supabase: Awaited<ReturnType<typeof createClient>>,
  deliveryId: number,
): Promise<string | null> {
  const { data } = await supabase
    .from("delivery_items")
    .select("mr_items(id, part_number, mr_id, mrs(mr_type))")
    .eq("dlv_id", deliveryId);

  for (const row of data || []) {
    const mrItem: any = Array.isArray((row as any).mr_items)
      ? (row as any).mr_items[0]
      : (row as any).mr_items;
    if (!mrItem) continue;
    const mrsRow = Array.isArray(mrItem.mrs) ? mrItem.mrs[0] : mrItem.mrs;
    if (mrsRow?.mr_type !== "scheduled") continue;
    if (await evaluateMrItemFreeze(mrItem.id)) {
      return `Item ${mrItem.part_number} sedang di-FREEZE (lewat due date item tanpa delivery). Hubungi moderator untuk unfreeze/reset.`;
    }
  }
  return null;
}

/**
 * Sisa alokasi share stock (mr_sharestock_allocations.qty dikurangi qty yang
 * sudah "aktif" ter-delivery — lihat DELIVERY_ACTIVE_STATUSES), per pasangan
 * (mr_item_id, source_cabang_id).
 *
 * - sourceCabangId diisi  -> scope ke satu cabang sumber (dipakai createDelivery
 *   dan getShareStockRemaining, yang memang hanya peduli satu dari_cabang_id).
 * - sourceCabangId kosong -> hitung untuk SEMUA cabang sumber yang punya
 *   alokasi ke item-item ini (dipakai bypassShareStockCompletion).
 *
 * Nilai balik BELUM di-clamp ke >=0 -- caller yang memutuskan.
 */
async function computeShareStockRemaining(
  supabase: Awaited<ReturnType<typeof createClient>>,
  mrItemIds: number[],
  sourceCabangId?: number,
): Promise<{
  remaining: Map<number, Map<number, number>>;
  error?: string;
  missingMrItemColumn?: boolean;
}> {
  const remaining = new Map<number, Map<number, number>>();
  if (mrItemIds.length === 0) return { remaining };

  let allocQuery = supabase
    .from("mr_sharestock_allocations")
    .select("mr_item_id, source_cabang_id, qty")
    .in("mr_item_id", mrItemIds);
  if (sourceCabangId) {
    allocQuery = allocQuery.eq("source_cabang_id", sourceCabangId);
  }
  const { data: allocations, error: allocationError } = await allocQuery;
  if (allocationError) return { remaining, error: allocationError.message };

  for (const a of allocations || []) {
    if (!remaining.has(a.mr_item_id)) remaining.set(a.mr_item_id, new Map());
    const m = remaining.get(a.mr_item_id)!;
    m.set(a.source_cabang_id, (m.get(a.source_cabang_id) || 0) + a.qty);
  }

  let dlvQuery = supabase
    .from("delivery_items")
    .select(
      "mr_item_id, qty_on_delivery, deliveries!inner(dari_cabang_id, status)",
    )
    .in("mr_item_id", mrItemIds)
    .in("deliveries.status", [...DELIVERY_ACTIVE_STATUSES]);
  if (sourceCabangId) {
    dlvQuery = dlvQuery.eq("deliveries.dari_cabang_id", sourceCabangId);
  }
  const { data: deliveredItems, error: deliveredError } = await dlvQuery;
  if (deliveredError) {
    if (isMissingMrItemColumnError(deliveredError)) {
      return { remaining, missingMrItemColumn: true };
    }
    return { remaining, error: deliveredError.message };
  }

  for (const d of deliveredItems || []) {
    if (!d.mr_item_id) continue;
    const src = (d.deliveries as any)?.dari_cabang_id;
    if (!src) continue;
    if (!remaining.has(d.mr_item_id)) remaining.set(d.mr_item_id, new Map());
    const m = remaining.get(d.mr_item_id)!;
    m.set(src, (m.get(src) || 0) - d.qty_on_delivery);
  }

  // Qty yang sudah dipindah lewat Bypass juga mengurangi sisa alokasi.
  let bypassQuery = supabase
    .from("mr_sharestock_bypasses")
    .select("mr_item_id, source_cabang_id, qty")
    .in("mr_item_id", mrItemIds);
  if (sourceCabangId) {
    bypassQuery = bypassQuery.eq("source_cabang_id", sourceCabangId);
  }
  const { data: bypassRows, error: bypassError } = await bypassQuery;
  if (!bypassError) {
    for (const b of bypassRows || []) {
      if (!remaining.has(b.mr_item_id)) remaining.set(b.mr_item_id, new Map());
      const m = remaining.get(b.mr_item_id)!;
      m.set(b.source_cabang_id, (m.get(b.source_cabang_id) || 0) - b.qty);
    }
  }

  return { remaining };
}

/**
 * Sisa alokasi share stock (belum terkirim lewat delivery aktif) untuk
 * sekumpulan mr_item dari SATU cabang sumber. Dipakai form create-delivery
 * untuk cap qty input & tampilan "sisa" sebelum submit.
 */
export async function getShareStockRemaining(
  mrItemIds: number[],
  sourceCabangId: number,
): Promise<{ data: Record<number, number> } | { error: string }> {
  const supabase = await createClient();
  const ids = Array.from(
    new Set(
      (mrItemIds || []).filter((id): id is number => typeof id === "number"),
    ),
  );
  if (ids.length === 0 || !sourceCabangId) return { data: {} };

  const result = await computeShareStockRemaining(
    supabase,
    ids,
    sourceCabangId,
  );
  if (result.error) return { error: result.error };

  const data: Record<number, number> = {};
  for (const id of ids) {
    data[id] = Math.max(0, result.remaining.get(id)?.get(sourceCabangId) ?? 0);
  }
  return { data };
}

/**
 * INVENTORY & STOCK SERVICES
 */
export async function getStockByCabang(cabang_id: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("stock")
    .select("*, barang(part_number, part_name, part_satuan)")
    .eq("cabang_id", cabang_id);

  if (error) {
    console.error("Error fetching stock:", error);
    return [];
  }
  return data;
}

type DeliveryMrItemInfo = {
  id: number;
  part_number: string;
  qty_request: number;
  mr_id: number | null;
};

/**
 * Resolve mr_item_id → { qty_request, mr_id } untuk item-item delivery, dan
 * derive daftar mr_id unik (sourceMrIds) dari situ. Dipakai sebelum guard
 * freeze (createDelivery, moderatorEditDelivery) dan sebagai basis validasi
 * qty_request di _validateAndApplyDeliveryItems.
 */
async function _resolveDeliveryItemsMrInfo(
  supabase: Awaited<ReturnType<typeof createClient>>,
  items: { mr_item_id?: number }[],
): Promise<{
  error?: string;
  mrItemById: Map<number, DeliveryMrItemInfo>;
  sourceMrIds: number[];
}> {
  const requestedMrItemIds = Array.from(
    new Set(
      items
        .map((item) => item.mr_item_id)
        .filter((itemId): itemId is number => typeof itemId === "number"),
    ),
  );

  const mrItemById = new Map<number, DeliveryMrItemInfo>();
  if (requestedMrItemIds.length > 0) {
    const { data: mrItemRows, error: mrItemError } = await supabase
      .from("mr_items")
      .select("id, part_number, qty_request, mr_id")
      .in("id", requestedMrItemIds);
    if (mrItemError) return { error: mrItemError.message, mrItemById, sourceMrIds: [] };
    for (const row of mrItemRows || []) mrItemById.set(row.id, row);
  }

  const sourceMrIds = Array.from(
    new Set(
      requestedMrItemIds
        .map((id) => mrItemById.get(id)?.mr_id)
        .filter((id): id is number => typeof id === "number"),
    ),
  );

  return { mrItemById, sourceMrIds };
}

/**
 * Validasi (stok sumber, sisa alokasi share-stock, cap qty_request) LALU
 * apply (insert delivery_items, potong stock sumber + stock_movements, insert
 * planning_supplies) untuk sekumpulan item delivery. Diekstrak verbatim dari
 * createDelivery supaya moderatorEditDelivery bisa reuse logika yang SAMA
 * PERSIS saat menerapkan ulang item baru setelah reversal — bukan menulis
 * ulang aritmatika stok/alokasi dari nol.
 */
async function _validateAndApplyDeliveryItems(
  supabase: Awaited<ReturnType<typeof createClient>>,
  params: {
    dariCabangId: number;
    keCabangId: number;
    items: {
      mr_item_id?: number;
      part_id: number;
      part_number: string;
      part_name: string;
      satuan: string;
      qty_on_delivery: number;
    }[];
    mrItemById: Map<number, DeliveryMrItemInfo>;
    userId?: string;
    // Fallback mr_id untuk baris planning_supplies dari item TANPA mr_item_id
    // (dipertahankan buat backward-compat createDelivery yang masih terima
    // `mr_id` di top-level payload; moderatorEditDelivery tidak memakainya).
    fallbackMrId?: number;
    // Dipanggil SETELAH semua validasi di bawah lolos, SEBELUM item/stok/
    // planning-supply dimutasi — createDelivery insert header delivery-nya di
    // titik ini (supaya kalau validasi gagal, header TIDAK ikut dibuat).
    // moderatorEditDelivery yang delivery-nya sudah ada tinggal return
    // id/kode yang sudah ada tanpa insert apa-apa.
    getDelivery: () => Promise<{ error: string } | { dlvId: number; dlvKode: string }>;
  },
): Promise<{ error: string } | { success: true; dlvId: number; dlvKode: string }> {
  const { dariCabangId, keCabangId, items, mrItemById, userId, fallbackMrId, getDelivery } =
    params;

  let hasMrItemColumn = true;
  let mrItemIds = Array.from(
    new Set(
      items
        .map((item) => item.mr_item_id)
        .filter((itemId): itemId is number => typeof itemId === "number"),
    ),
  );

  const allocationByItemId = new Map<number, number>();
  if (mrItemIds.length > 0) {
    const remainResult = await computeShareStockRemaining(supabase, mrItemIds, dariCabangId);
    if (remainResult.error) return { error: remainResult.error };

    if (remainResult.missingMrItemColumn) {
      hasMrItemColumn = false;
      mrItemIds = [];
    } else {
      for (const id of mrItemIds) {
        allocationByItemId.set(id, remainResult.remaining.get(id)?.get(dariCabangId) ?? 0);
      }
    }
  }

  const sourceStockList = await Promise.all(
    items.map(async (item) => {
      const { data: sourceStock, error } = await supabase
        .from("stock")
        .select("id, qty")
        .eq("part_id", item.part_id)
        .eq("cabang_id", dariCabangId)
        .maybeSingle();

      return { item, sourceStock, error };
    }),
  );

  // Total kebutuhan per part (PN yang sama bisa muncul di beberapa baris,
  // mis. dari beberapa MR) -- stok dicek terhadap totalnya, bukan per baris.
  if (items.some((i) => !(i.qty_on_delivery > 0) || !Number.isInteger(Number(i.qty_on_delivery)))) {
    return { error: "Qty delivery harus bilangan bulat lebih dari 0." };
  }
  const neededByPart = sumQtyByPart(items, (i) => i.qty_on_delivery);

  for (const stockInfo of sourceStockList) {
    if (stockInfo.error) {
      return { error: stockInfo.error.message };
    }

    if (!stockInfo.sourceStock) {
      return {
        error: `Stok sumber untuk ${stockInfo.item.part_name} tidak ditemukan`,
      };
    }

    const neededTotal = neededByPart.get(stockInfo.item.part_id) || 0;
    if (stockInfo.sourceStock.qty < neededTotal) {
      return {
        error: `Stok ${stockInfo.item.part_name} di cabang asal tidak mencukupi (tersedia ${stockInfo.sourceStock.qty}, dibutuhkan ${neededTotal})`,
      };
    }

    if (typeof stockInfo.item.mr_item_id === "number") {
      const remainingAllocation = allocationByItemId.get(stockInfo.item.mr_item_id) || 0;
      const requestedForItem = items
        .filter((i) => i.mr_item_id === stockInfo.item.mr_item_id)
        .reduce((sum, i) => sum + i.qty_on_delivery, 0);
      if (requestedForItem > remainingAllocation) {
        return {
          error:
            remainingAllocation <= 0
              ? `Alokasi share stock untuk ${stockInfo.item.part_name} sudah habis di cabang asal. Silakan pilih item lain atau ubah cabang asal.`
              : `Qty delivery ${stockInfo.item.part_name} melebihi sisa alokasi share stock (sisa: ${remainingAllocation}, diminta: ${requestedForItem})`,
        };
      }
    }
  }

  // Defense-in-depth #2 (independen dari validasi qty_request di approveMR/
  // moderatorEditMR): total qty yang sudah "aktif" ter-delivery untuk suatu
  // mr_item, LINTAS SEMUA cabang sumber (bukan cuma dari_cabang_id delivery
  // ini) + qty yang mau dikirim sekarang, tidak boleh melebihi qty_request
  // MR-nya. Jaring pengaman terhadap data lama/jalur lain yang mungkin belum
  // tunduk pada validasi qty_request di alur alokasi.
  if (mrItemIds.length > 0) {
    const { data: activeAcrossAll, error: activeError } = await supabase
      .from("delivery_items")
      .select("mr_item_id, qty_on_delivery, deliveries!inner(status)")
      .in("mr_item_id", mrItemIds)
      .in("deliveries.status", [...DELIVERY_ACTIVE_STATUSES]);
    if (activeError) return { error: activeError.message };

    const activeTotalByItem = new Map<number, number>();
    for (const row of activeAcrossAll || []) {
      if (!row.mr_item_id) continue;
      activeTotalByItem.set(
        row.mr_item_id,
        (activeTotalByItem.get(row.mr_item_id) || 0) + row.qty_on_delivery,
      );
    }
    const { data: bypassAll, error: bypassAllErr } = await supabase
      .from("mr_sharestock_bypasses")
      .select("mr_item_id, qty")
      .in("mr_item_id", mrItemIds);
    if (!bypassAllErr) {
      for (const row of bypassAll || []) {
        activeTotalByItem.set(
          row.mr_item_id,
          (activeTotalByItem.get(row.mr_item_id) || 0) + row.qty,
        );
      }
    }

    const requestedNowByItem = new Map<number, number>();
    for (const item of items) {
      if (typeof item.mr_item_id !== "number") continue;
      requestedNowByItem.set(
        item.mr_item_id,
        (requestedNowByItem.get(item.mr_item_id) || 0) + item.qty_on_delivery,
      );
    }

    for (const [itemId, requestedNow] of requestedNowByItem) {
      const mrItemRow = mrItemById.get(itemId);
      if (!mrItemRow) continue;
      const alreadyActive = activeTotalByItem.get(itemId) || 0;
      if (alreadyActive + requestedNow > mrItemRow.qty_request) {
        return {
          error: `Qty share stock ${mrItemRow.part_number} melebihi qty yang diminta MR (qty request: ${mrItemRow.qty_request}, sudah ter-delivery aktif: ${alreadyActive}, diminta sekarang: ${requestedNow}).`,
        };
      }
    }
  }

  // Semua valid -> baru buat/ambil delivery header.
  const dlvResult = await getDelivery();
  if ("error" in dlvResult) return { error: dlvResult.error };
  const { dlvId, dlvKode } = dlvResult;

  // 1. Insert Delivery Items
  const itemsToInsert = items.map((item) => {
    const baseItem = {
      dlv_id: dlvId,
      part_id: item.part_id,
      part_number: item.part_number,
      part_name: item.part_name,
      satuan: item.satuan,
      qty_on_delivery: item.qty_on_delivery,
      // Barang baru keluar/dalam pengiriman — belum diterima. qty_delivered
      // diisi penuh saat finalizeDelivery (barang diterima di tujuan).
      qty_delivered: 0,
      qty_pending: item.qty_on_delivery,
    };

    if (!hasMrItemColumn) {
      return baseItem;
    }

    return {
      ...baseItem,
      mr_item_id: item.mr_item_id,
    };
  });

  const { error: itemsError } = await supabase.from("delivery_items").insert(itemsToInsert);

  if (itemsError) {
    if (isMissingMrItemColumnError(itemsError)) {
      hasMrItemColumn = false;
      const simpleItems = items.map((item) => ({
        dlv_id: dlvId,
        part_id: item.part_id,
        part_number: item.part_number,
        part_name: item.part_name,
        satuan: item.satuan,
        qty_on_delivery: item.qty_on_delivery,
        qty_delivered: 0,
        qty_pending: item.qty_on_delivery,
      }));
      const { error: retryError } = await supabase.from("delivery_items").insert(simpleItems);
      if (retryError) return { error: retryError.message };
    } else {
      return { error: itemsError.message };
    }
  }

  // 2. Subtract Stock from Source (goods are now in transit; destination gets
  // stock on finalizeDelivery). Atomik per part; kalau ada yang gagal (stok
  // keburu dipakai proses lain), yang sudah terpotong dikembalikan.
  const deducted: { part_id: number; qty: number }[] = [];
  for (const [partId, qty] of neededByPart) {
    const sample = items.find((i) => i.part_id === partId)!;
    const res = await changeStockQty(
      supabase,
      { partId, cabangId: dariCabangId },
      -qty,
      { label: sample.part_number },
    );
    if (!res.ok) {
      for (const d of deducted) {
        await changeStockQty(supabase, { partId: d.part_id, cabangId: dariCabangId }, d.qty, {
          allowNegative: true,
        });
      }
      await supabase.from("delivery_items").delete().eq("dlv_id", dlvId);
      return { error: res.error };
    }
    deducted.push({ part_id: partId, qty });
  }
  for (const item of items) {
    await supabase.from("stock_movements").insert({
      part_id: item.part_id,
      cabang_id: dariCabangId,
      qty_change: -item.qty_on_delivery,
      type: "SS",
      reference_id: dlvKode,
      created_by: userId,
      notes: `Delivery ${dlvKode}: ${item.part_number} ${item.part_name} keluar dari cabang ${dariCabangId} (dalam pengiriman)`,
    });
  }

  // 3. Catat Barang dalam Pengiriman (barang akan masuk ke cabang tujuan).
  //    Saldo "in_transit" sampai barang diterima (finalizeDelivery) atau
  //    dibatalkan (cancelDelivery).
  {
    // Ambil deadline per mr_item dari alokasi share stock (kalau ada).
    const planningMrItemIds = Array.from(
      new Set(
        items
          .map((item) => item.mr_item_id)
          .filter((id): id is number => typeof id === "number"),
      ),
    );
    const deadlineByItemId = new Map<number, string | null>();
    if (planningMrItemIds.length > 0) {
      const { data: deadlineRows } = await supabase
        .from("mr_sharestock_allocations")
        .select("mr_item_id, deadline")
        .in("mr_item_id", planningMrItemIds);
      for (const row of deadlineRows || []) {
        if (row.deadline && !deadlineByItemId.get(row.mr_item_id)) {
          deadlineByItemId.set(row.mr_item_id, row.deadline);
        }
      }
    }

    const planningRows = items.map((item) => ({
      // mr_id per-baris ikut MR asal item itu sendiri (bukan header
      // delivery), karena satu delivery bisa berisi item dari beberapa MR.
      mr_id:
        typeof item.mr_item_id === "number"
          ? (mrItemById.get(item.mr_item_id)?.mr_id ?? null)
          : (fallbackMrId ?? null),
      mr_item_id: typeof item.mr_item_id === "number" ? item.mr_item_id : null,
      dlv_id: dlvId,
      part_id: item.part_id,
      part_number: item.part_number,
      part_name: item.part_name,
      satuan: item.satuan,
      source_cabang_id: dariCabangId,
      dest_cabang_id: keCabangId,
      qty: item.qty_on_delivery,
      deadline:
        typeof item.mr_item_id === "number"
          ? (deadlineByItemId.get(item.mr_item_id) ?? null)
          : null,
      status: "in_transit",
      created_by: userId || null,
    }));

    // Tabel planning_supplies bisa belum ada di DB lama → jangan gagalkan delivery.
    const { error: planningError } = await supabase
      .from("planning_supplies")
      .insert(planningRows);
    if (planningError) {
      console.error("Gagal mencatat barang dalam pengiriman:", planningError.message);
    }
  }

  return { success: true, dlvId, dlvKode };
}

/**
 * Kembalikan qty ke stok cabang sumber (kebalikan dari _validateAndApplyDeliveryItems
 * langkah 2) + catat stock_movements. Diekstrak verbatim dari cancelDelivery
 * supaya moderatorEditDelivery/deleteDelivery bisa reuse reversal yang SAMA
 * PERSIS, bukan menulis ulang.
 */
async function _returnDeliveryStockToSource(
  supabase: Awaited<ReturnType<typeof createClient>>,
  params: {
    dariCabangId: number;
    dlvKode: string;
    items: {
      part_id: number;
      part_number: string;
      part_name: string;
      qty_on_delivery: number;
    }[];
    userId?: string;
    buildNote: (item: {
      part_id: number;
      part_number: string;
      part_name: string;
      qty_on_delivery: number;
    }) => string;
  },
) {
  const { dariCabangId, dlvKode, items, userId, buildNote } = params;
  for (const item of items) {
    await changeStockQty(
      supabase,
      { partId: item.part_id, cabangId: dariCabangId },
      item.qty_on_delivery,
      { allowNegative: true, label: item.part_number },
    );
    await supabase.from("stock_movements").insert({
      part_id: item.part_id,
      cabang_id: dariCabangId,
      qty_change: item.qty_on_delivery,
      type: "SS",
      reference_id: dlvKode,
      created_by: userId,
      notes: buildNote(item),
    });
  }
}

/**
 * DELIVERY SERVICES
 */
export async function createDelivery(data: {
  dlv_kode?: string;
  mr_id?: number;
  dari_cabang_id: number;
  ke_cabang_id: number;
  ekspedisi: string; // courier name for ekspedisi type
  shipment_type?: string; // 'handcarry_internal' | 'handcarry_eksternal' | 'ekspedisi'
  sender_name?: string; // handcarry_internal: free text carrier name
  eksternal_provider?: string; // handcarry_eksternal: Gojek | Grab | Maxim | Lalamove
  eksternal_id?: string; // handcarry_eksternal: order/booking ID
  estimasi_hari?: number; // estimasi lama pengiriman dalam hari
  jumlah_koli: number;
  koli_detail?: KoliRow[];
  layanan_kurir?: string; // ekspedisi: jenis layanan, input manual
  rate_per_kg?: number; // ekspedisi: rate per kg (Rp), input manual
  pic?: string;
  uid_pic?: string;
  uid_receiver?: string;
  signature_sender_id?: string;
  no_resi?: string;
  items: {
    mr_item_id?: number;
    part_id: number;
    part_number: string;
    part_name: string;
    satuan: string;
    qty_on_delivery: number;
  }[];
}) {
  const supabase = await createClient();

  if (data.items.length === 0) {
    return { error: "Item delivery tidak boleh kosong" };
  }

  if (data.dari_cabang_id === data.ke_cabang_id) {
    return { error: "Cabang asal dan tujuan tidak boleh sama" };
  }

  const mrInfo = await _resolveDeliveryItemsMrInfo(supabase, data.items);
  if (mrInfo.error) return { error: mrInfo.error };
  const { mrItemById, sourceMrIds } = mrInfo;

  // Guard freeze: MR yang ter-freeze (salah satu, kalau lebih dari 1 MR
  // sumber) tidak boleh membuat delivery baru.
  for (const mrId of sourceMrIds) {
    if (await evaluateMrFreeze(mrId)) {
      return {
        error:
          "Salah satu MR sumber sedang di-FREEZE (lewat deadline share stock). Hubungi moderator untuk unfreeze/reset.",
      };
    }
  }
  const itemFreezeError = await guardScheduledMrItemFreeze(supabase, mrItemById);
  if (itemFreezeError) return { error: itemFreezeError };

  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Bekukan gambar/nama tanda tangan pengirim ke kolom deliveries sendiri,
  // supaya kalau signature ini nanti dihapus, bukti serah-terima yang sudah
  // selesai tidak ikut kehilangan gambar tanda tangannya.
  let senderSignatureSnapshot: {
    image_url: string;
    printed_name: string;
    label: string;
  } | null = null;
  if (data.signature_sender_id) {
    const { data: sig } = await supabase
      .from("user_signatures")
      .select("image_url, printed_name, label")
      .eq("id", data.signature_sender_id)
      .single();
    senderSignatureSnapshot = sig || null;
  }

  const deliveryCode = data.dlv_kode?.trim();
  if (!deliveryCode) {
    return { error: "Kode Delivery wajib diisi manual." };
  }

  const { data: existingDelivery } = await supabase
    .from("deliveries")
    .select("id")
    .eq("dlv_kode", deliveryCode)
    .maybeSingle();

  if (existingDelivery) {
    return { error: "Kode Delivery sudah digunakan. Gunakan kode lain." };
  }

  let createdDlvId: number | null = null;
  const applyResult = await _validateAndApplyDeliveryItems(supabase, {
    dariCabangId: data.dari_cabang_id,
    keCabangId: data.ke_cabang_id,
    items: data.items,
    mrItemById,
    userId: user?.id,
    fallbackMrId: data.mr_id,
    getDelivery: async () => {
      // Insert Delivery Header — cuma dipanggil setelah semua validasi item
      // di atas lolos, supaya kalau ada yang gagal, header TIDAK ikut dibuat.
      const { data: dlv, error: dlvError } = await supabase
        .from("deliveries")
        .insert([
          {
            dlv_kode: deliveryCode,
            shipment_type: data.shipment_type || "ekspedisi_laut",
            sender_name: data.sender_name || null,
            eksternal_provider: data.eksternal_provider || null,
            eksternal_id: data.eksternal_id || null,
            estimasi_hari: data.estimasi_hari ?? 1,
            tracking_status: "created",
            // mr_id diisi MR pertama sebagai referensi utama (backward-compat
            // display) — sumber kebenaran tetap delivery_items.mr_item_id.
            mr_id: sourceMrIds[0] ?? data.mr_id ?? null,
            dari_cabang_id: data.dari_cabang_id,
            ke_cabang_id: data.ke_cabang_id,
            ekspedisi: data.ekspedisi,
            jumlah_koli: data.jumlah_koli,
            koli_detail: data.koli_detail ?? [],
            layanan_kurir: data.layanan_kurir || null,
            rate_per_kg: data.rate_per_kg || null,
            pic: data.pic || "",
            uid_pic: data.uid_pic || null,
            uid_sender: user?.id || null,
            uid_receiver: data.uid_receiver || null,
            signature_sender_id: data.signature_sender_id || null,
            signed_by_sender_at: data.signature_sender_id
              ? new Date().toISOString()
              : null,
            signature_sender_image_url:
              senderSignatureSnapshot?.image_url || null,
            signature_sender_printed_name:
              senderSignatureSnapshot?.printed_name || null,
            signature_sender_label: senderSignatureSnapshot?.label || null,
            no_resi: data.no_resi?.trim() || null,
            status: "open",
          },
        ])
        .select()
        .single();
      if (dlvError) return { error: dlvError.message };
      createdDlvId = dlv.id;
      return { dlvId: dlv.id, dlvKode: dlv.dlv_kode };
    },
  });
  if ("error" in applyResult) {
    // Potong stok gagal setelah header dibuat -> jangan tinggalkan header
    // delivery tanpa item.
    if (createdDlvId) await supabase.from("deliveries").delete().eq("id", createdDlvId);
    return { error: applyResult.error };
  }

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  revalidatePath("/mr");
  revalidatePath("/stock");
  revalidatePath("/planning-supply");
  return { success: true, dlv_kode: applyResult.dlvKode };
}

const DELIVERY_TRACKING_ORDER = [
  "created",
  "packing",
  "ready_pickup",
  "in_transit",
  "delivered",
];

/**
 * Cek delivery masih boleh diubah tracking-nya: belum dibatalkan, belum
 * diterima (TTD penerima / completed), dan user = moderator/admin atau pihak
 * terkait (staff gudang asal/tujuan, pengirim, penerima, PIC).
 */
async function _guardDeliveryTrackingEditable(
  supabase: Awaited<ReturnType<typeof createClient>>,
  deliveryId: number,
  userId: string,
  { requireModerator }: { requireModerator: boolean },
): Promise<string | null> {
  const [{ data: delivery }, { data: profile }] = await Promise.all([
    supabase
      .from("deliveries")
      .select(
        "status, tracking_status, signature_receiver_id, dari_cabang_id, ke_cabang_id, uid_sender, uid_receiver, uid_pic",
      )
      .eq("id", deliveryId)
      .single(),
    supabase
      .from("profiles")
      .select("cabang_id, user_roles(roles(name))")
      .eq("id", userId)
      .single(),
  ]);
  if (!delivery) return "Delivery tidak ditemukan";
  if (delivery.status === "cancelled") return "Delivery sudah dibatalkan.";
  if (
    delivery.status === "completed" ||
    delivery.tracking_status === "completed" ||
    delivery.signature_receiver_id
  )
    return "Delivery sudah selesai diterima — status pengiriman tidak bisa diubah lagi.";

  const roleNames = ((profile as any)?.user_roles || [])
    .map((row: any) => row?.roles?.name)
    .filter((role: string | undefined): role is string => Boolean(role));
  const isModeratorOrAdmin = roleNames.some(
    (role: string) => role === "moderator" || role === "admin",
  );
  if (requireModerator) {
    return isModeratorOrAdmin
      ? null
      : "Hanya moderator/admin yang dapat override status dan catatan tracking.";
  }
  const cabangId = profile?.cabang_id ?? null;
  const isInvolved =
    (cabangId !== null &&
      (cabangId === delivery.dari_cabang_id ||
        cabangId === delivery.ke_cabang_id)) ||
    [delivery.uid_sender, delivery.uid_receiver, delivery.uid_pic].includes(
      userId,
    );
  if (!isModeratorOrAdmin && !isInvolved)
    return "Hanya staff gudang asal/tujuan, pengirim, penerima, PIC, atau moderator yang dapat mengubah status pengiriman.";
  return null;
}

export async function updateDeliveryTracking(
  deliveryId: number,
  trackingStatus: string,
) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired" };

  if (!DELIVERY_TRACKING_ORDER.includes(trackingStatus)) {
    return { error: "Status tracking tidak valid" };
  }

  const guardError = await _guardDeliveryTrackingEditable(
    supabase,
    deliveryId,
    user.id,
    { requireModerator: false },
  );
  if (guardError) return { error: guardError };

  // Guard freeze: kunci progres tracking bila salah satu MR sumber ter-freeze.
  const sourceMrIdsForTracking = await getDeliverySourceMrIds(
    supabase,
    deliveryId,
  );
  for (const mrId of sourceMrIdsForTracking) {
    if (await evaluateMrFreeze(mrId)) {
      return {
        error:
          "Salah satu MR sumber sedang di-FREEZE. Update tracking ditahan sampai moderator unfreeze/reset.",
      };
    }
  }
  const trackingItemFreezeError = await guardDeliveryItemFreeze(supabase, deliveryId);
  if (trackingItemFreezeError) return { error: trackingItemFreezeError };

  // Kondisional: jangan menimpa delivery yang keburu difinalisasi/dibatalkan
  // di antara guard di atas dan update ini.
  const { data: updated, error } = await supabase
    .from("deliveries")
    .update({
      tracking_status: trackingStatus,
      updated_at: new Date().toISOString(),
    })
    .eq("id", deliveryId)
    .is("signature_receiver_id", null)
    .not("status", "in", "(cancelled,completed)")
    .select("id");

  if (error) return { error: error.message };
  if (!updated || updated.length === 0)
    return { error: "Delivery sudah selesai atau dibatalkan. Muat ulang halaman." };

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  return { success: true };
}

export async function updateDeliveryTrackingModerator(
  deliveryId: number,
  trackingStatus: string,
  trackingNote: string,
) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Session expired" };
  }

  if (!DELIVERY_TRACKING_ORDER.includes(trackingStatus)) {
    return { error: "Status tracking tidak valid" };
  }

  const guardError = await _guardDeliveryTrackingEditable(
    supabase,
    deliveryId,
    user.id,
    { requireModerator: true },
  );
  if (guardError) return { error: guardError };

  const safeTrackingNote = trackingNote?.trim() || null;
  if (safeTrackingNote && safeTrackingNote.length > 1000) {
    return { error: "Catatan tracking maksimal 1000 karakter." };
  }

  // Guard freeze: walau moderator, alur ditahan sampai semua MR sumber di-unfreeze/reset.
  const sourceMrIdsForModTracking = await getDeliverySourceMrIds(
    supabase,
    deliveryId,
  );
  for (const mrId of sourceMrIdsForModTracking) {
    if (await evaluateMrFreeze(mrId)) {
      return {
        error:
          "Salah satu MR sumber sedang di-FREEZE. Unfreeze/reset MR dulu sebelum mengubah tracking.",
      };
    }
  }
  const modTrackingItemFreezeError = await guardDeliveryItemFreeze(
    supabase,
    deliveryId,
  );
  if (modTrackingItemFreezeError) return { error: modTrackingItemFreezeError };

  const { data: updated, error: updateError } = await supabase
    .from("deliveries")
    .update({
      tracking_status: trackingStatus,
      tracking_note: safeTrackingNote,
      tracking_note_updated_by: user.id,
      tracking_note_updated_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", deliveryId)
    .is("signature_receiver_id", null)
    .not("status", "in", "(cancelled,completed)")
    .select("id");

  if (updateError) {
    return { error: updateError.message };
  }
  if (!updated || updated.length === 0)
    return { error: "Delivery sudah selesai atau dibatalkan. Muat ulang halaman." };

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  return { success: true };
}

/**
 * FINALIZE DELIVERY
 * Called by admin from destination warehouse when tracking_status = 'delivered'.
 * Adds stock to destination, records receiver signature, updates ss_status.
 */
export async function finalizeDelivery(
  deliveryId: number,
  signatureId: string,
) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired" };

  // Validate: user must be from destination warehouse
  const { data: profile } = await supabase
    .from("profiles")
    .select("cabang_id")
    .eq("id", user.id)
    .single();
  if (!profile) return { error: "Profil tidak ditemukan" };

  // Get delivery
  const { data: delivery, error: dlvError } = await supabase
    .from("deliveries")
    .select(
      "id, dlv_kode, ke_cabang_id, dari_cabang_id, tracking_status, signature_receiver_id, status",
    )
    .eq("id", deliveryId)
    .single();
  if (dlvError || !delivery) return { error: "Delivery tidak ditemukan" };

  // Guard freeze: MR ter-freeze (salah satu MR sumber) mengunci seluruh alur
  // termasuk penerimaan.
  const sourceMrIdsForFinalize = await getDeliverySourceMrIds(
    supabase,
    deliveryId,
  );
  for (const mrId of sourceMrIdsForFinalize) {
    if (await evaluateMrFreeze(mrId)) {
      return {
        error:
          "Salah satu MR sumber sedang di-FREEZE. Penerimaan barang ditahan sampai moderator unfreeze/reset.",
      };
    }
  }
  const finalizeItemFreezeError = await guardDeliveryItemFreeze(
    supabase,
    deliveryId,
  );
  if (finalizeItemFreezeError) return { error: finalizeItemFreezeError };

  if (delivery.signature_receiver_id) {
    if (
      delivery.status === "completed" &&
      delivery.tracking_status === "completed"
    ) {
      return {
        success: true,
        alreadyFinalized: true,
      };
    }

    const { error: syncCompletedError } = await supabase
      .from("deliveries")
      .update({
        status: "completed",
        tracking_status: "completed",
        updated_at: new Date().toISOString(),
      })
      .eq("id", deliveryId);

    if (syncCompletedError) {
      return { error: syncCompletedError.message };
    }

    revalidatePath("/deliveries");
    revalidatePath("/share-stock");
    revalidatePath("/mr");
    revalidatePath("/stock");
    return {
      success: true,
      alreadyFinalized: true,
    };
  }

  // TTD penerima sudah boleh sejak tahap 4 (Dalam Pengiriman).
  if (!["in_transit", "delivered"].includes(delivery.tracking_status))
    return {
      error:
        "Delivery belum mencapai status 'Dalam Pengiriman'. Update tracking terlebih dahulu.",
    };
  if (profile.cabang_id !== delivery.ke_cabang_id)
    return {
      error:
        "Hanya admin dari gudang penerima yang dapat menyelesaikan delivery ini",
    };

  // Validate signature belongs to user
  const { data: sig } = await supabase
    .from("user_signatures")
    .select("id, image_url, printed_name, label")
    .eq("id", signatureId)
    .eq("user_id", user.id)
    .eq("is_hidden", false)
    .single();
  if (!sig) return { error: "Tanda tangan tidak valid" };

  // Get delivery items
  const { data: dlvItems } = await supabase
    .from("delivery_items")
    .select("id, part_id, part_number, part_name, qty_on_delivery, mr_item_id")
    .eq("dlv_id", deliveryId);
  if (!dlvItems || dlvItems.length === 0)
    return { error: "Tidak ada item delivery" };

  // Claim dulu (kondisional: belum ada tanda tangan penerima) SEBELUM stok
  // ditambah, supaya dua klik / dua request bersamaan tidak menambah stok
  // tujuan dua kali.
  const { data: claimed, error: finalizeUpdateError } = await supabase
    .from("deliveries")
    .update({
      signature_receiver_id: signatureId,
      signed_by_receiver_at: new Date().toISOString(),
      signature_receiver_image_url: sig.image_url,
      signature_receiver_printed_name: sig.printed_name,
      signature_receiver_label: sig.label,
      uid_receiver: user.id,
      status: "completed",
      tracking_status: "completed",
      updated_at: new Date().toISOString(),
    })
    .eq("id", deliveryId)
    .is("signature_receiver_id", null)
    .neq("status", "cancelled")
    .select("id");

  if (finalizeUpdateError) {
    return { error: finalizeUpdateError.message };
  }
  if (!claimed || claimed.length === 0) {
    return { success: true, alreadyFinalized: true };
  }

  // Add stock to destination for each item
  for (const item of dlvItems) {
    await changeStockQty(
      supabase,
      { partId: item.part_id, cabangId: delivery.ke_cabang_id },
      item.qty_on_delivery,
      { label: item.part_number },
    );

    await supabase.from("stock_movements").insert({
      part_id: item.part_id,
      cabang_id: delivery.ke_cabang_id,
      qty_change: item.qty_on_delivery,
      type: "SS",
      reference_id: delivery.dlv_kode,
      created_by: user.id,
      notes: `Delivery ${delivery.dlv_kode}: ${item.part_number} ${item.part_name} diterima di cabang ${delivery.ke_cabang_id}`,
    });

    // Tandai item benar-benar diterima (sebelumnya 0 / pending saat dibuat).
    await supabase
      .from("delivery_items")
      .update({ qty_delivered: item.qty_on_delivery, qty_pending: 0 })
      .eq("id", item.id);
  }

  // Sync share stock statuses
  const mrItemIds = Array.from(
    new Set(
      dlvItems
        .map((i) => i.mr_item_id)
        .filter((id): id is number => typeof id === "number"),
    ),
  );
  if (mrItemIds.length > 0) {
    await syncShareStockStatuses(mrItemIds);
    // Share stock yang diterima = pemenuhan MR (qty_received / mr_status).
    await recomputeMrItemsFulfillment(supabase, mrItemIds);
  }

  // Tutup saldo barang dalam pengiriman: barang sudah diterima di cabang tujuan.
  const { error: planningReceivedError } = await supabase
    .from("planning_supplies")
    .update({ status: "received" })
    .eq("dlv_id", deliveryId)
    .eq("status", "in_transit");
  if (planningReceivedError) {
    console.error(
      "Gagal update barang dalam pengiriman jadi received:",
      planningReceivedError.message,
    );
  }

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  revalidatePath("/mr");
  revalidatePath("/stock");
  revalidatePath("/planning-supply");
  return { success: true };
}

/**
 * BATALKAN DELIVERY (share stock) — moderator/admin.
 *
 * Dipakai bila pengiriman batal (tidak diapprove / kendala lain) SEBELUM barang
 * diterima. Qty dikembalikan ke stok cabang sumber, saldo barang dalam pengiriman
 * di-void (status 'cancelled') dengan keterangan, dan delivery jadi 'cancelled'.
 * Delivery yang sudah selesai (barang diterima) tidak bisa dibatalkan lewat sini.
 */
export async function cancelDelivery(deliveryId: number, reason: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired" };

  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  const roleNames = (roleRows || [])
    .map((row: any) => row?.roles?.name)
    .filter((role: string | undefined): role is string => Boolean(role));
  const isModeratorOrAdmin = roleNames.some(
    (role) => role === "moderator" || role === "admin",
  );
  if (!isModeratorOrAdmin) {
    return {
      error: "Hanya moderator atau admin yang dapat membatalkan delivery.",
    };
  }

  const trimmedReason = reason?.trim();
  if (!trimmedReason) {
    return { error: "Alasan pembatalan wajib diisi." };
  }

  const { data: delivery } = await supabase
    .from("deliveries")
    .select("id, dlv_kode, dari_cabang_id, status, tracking_status")
    .eq("id", deliveryId)
    .single();
  if (!delivery) return { error: "Delivery tidak ditemukan" };
  if (delivery.status === "cancelled") {
    return { error: "Delivery ini sudah dibatalkan." };
  }
  if (
    delivery.status === "completed" ||
    delivery.tracking_status === "completed"
  ) {
    return {
      error:
        "Delivery sudah selesai (barang diterima) dan tidak bisa dibatalkan dari sini.",
    };
  }

  const { data: dlvItems } = await supabase
    .from("delivery_items")
    .select("part_id, part_number, part_name, qty_on_delivery, mr_item_id")
    .eq("dlv_id", deliveryId);

  // Claim pembatalan dulu (kondisional) supaya dua request bersamaan tidak
  // mengembalikan stok dua kali, dan tidak bentrok dengan finalize.
  const { data: claimedCancel, error: updateError } = await supabase
    .from("deliveries")
    .update({
      status: "cancelled",
      cancel_reason: trimmedReason,
      cancelled_by: user.id,
      cancelled_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", deliveryId)
    .neq("status", "cancelled")
    .neq("status", "completed")
    .is("signature_receiver_id", null)
    .select("id");
  if (updateError) return { error: updateError.message };
  if (!claimedCancel || claimedCancel.length === 0) {
    return { error: "Delivery sudah dibatalkan atau sudah diterima." };
  }

  // Kembalikan qty ke stok cabang sumber (saat createDelivery stok sumber dipotong).
  await _returnDeliveryStockToSource(supabase, {
    dariCabangId: delivery.dari_cabang_id,
    dlvKode: delivery.dlv_kode,
    items: dlvItems || [],
    userId: user.id,
    buildNote: (item) =>
      `Pembatalan Delivery ${delivery.dlv_kode}: ${item.part_number} ${item.part_name} dikembalikan ke cabang ${delivery.dari_cabang_id}. Alasan: ${trimmedReason}`,
  });

  // Void saldo barang dalam pengiriman dengan keterangan.
  const { error: planningCancelError } = await supabase
    .from("planning_supplies")
    .update({ status: "cancelled", note: trimmedReason })
    .eq("dlv_id", deliveryId)
    .eq("status", "in_transit");
  if (planningCancelError) {
    console.error(
      "Gagal membatalkan barang dalam pengiriman:",
      planningCancelError.message,
    );
  }

  // Recompute status share stock item terkait (alokasi kembali tersedia).
  const mrItemIds = Array.from(
    new Set(
      (dlvItems || [])
        .map((i) => i.mr_item_id)
        .filter((id): id is number => typeof id === "number"),
    ),
  );
  if (mrItemIds.length > 0) {
    await syncShareStockStatuses(mrItemIds);
  }

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  revalidatePath("/mr");
  revalidatePath("/stock");
  revalidatePath("/planning-supply");
  return { success: true };
}

export type ModeratorEditDeliveryPayload = {
  reason: string;
  header?: {
    dlv_kode?: string;
    ekspedisi?: string;
    shipment_type?: string;
    sender_name?: string | null;
    eksternal_provider?: string | null;
    eksternal_id?: string | null;
    no_resi?: string | null;
    estimasi_hari?: number;
    jumlah_koli?: number;
    koli_detail?: KoliRow[];
    layanan_kurir?: string | null;
    rate_per_kg?: number | null;
    uid_pic?: string | null;
    uid_receiver?: string | null;
  };
  // undefined = item tidak disentuh (edit logistik-only, skip jalur
  // reverse/reapply stok sama sekali).
  items?: {
    mr_item_id?: number;
    part_id: number;
    part_number: string;
    part_name: string;
    satuan: string;
    qty_on_delivery: number;
  }[];
};

/**
 * MODERATOR EDIT DELIVERY
 * Override item/qty dan/atau info logistik delivery yang sudah ada, di luar
 * cancel/finalize normal. Item lama di-reverse (qty balik ke stok cabang
 * asal) lalu item baru divalidasi & diterapkan dari kondisi bersih — reuse
 * _returnDeliveryStockToSource (sama seperti cancelDelivery) dan
 * _validateAndApplyDeliveryItems (sama seperti createDelivery), BUKAN
 * aritmatika delta baru. Cabang asal/tujuan TIDAK bisa diubah lewat sini —
 * kalau salah cabang, itu kasus cancel + buat ulang, bukan edit. Dikunci
 * setelah delivery completed atau cancelled (persis batasan cancelDelivery).
 */
export async function moderatorEditDelivery(
  deliveryId: number,
  payload: ModeratorEditDeliveryPayload,
) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired" };

  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  const roleNames = (roleRows || [])
    .map((row: any) => row?.roles?.name)
    .filter((role: string | undefined): role is string => Boolean(role));
  const isModeratorOrAdmin = roleNames.some(
    (role) => role === "moderator" || role === "admin",
  );
  if (!isModeratorOrAdmin) {
    return { error: "Hanya moderator atau admin yang dapat mengedit delivery." };
  }

  const reason = payload.reason?.trim();
  if (!reason) {
    return { error: "Alasan perubahan wajib diisi." };
  }

  if (!payload.header && !payload.items) {
    return { error: "Tidak ada perubahan untuk disimpan." };
  }

  const { data: delivery, error: dlvFetchError } = await supabase
    .from("deliveries")
    .select(
      "id, dlv_kode, dari_cabang_id, ke_cabang_id, status, tracking_status",
    )
    .eq("id", deliveryId)
    .single();
  if (dlvFetchError || !delivery) return { error: "Delivery tidak ditemukan" };

  if (
    delivery.status === "completed" ||
    delivery.status === "cancelled" ||
    delivery.tracking_status === "completed"
  ) {
    return {
      error: "Delivery yang sudah selesai atau dibatalkan tidak bisa diedit dari sini.",
    };
  }

  // Validasi nomor delivery baru (kalau diubah) di awal, sebelum ada mutasi
  // apapun — dicek terhadap SEMUA delivery lain (persis pola createDelivery),
  // kecuali dirinya sendiri.
  let newDlvKode: string | undefined;
  if (payload.header?.dlv_kode !== undefined) {
    newDlvKode = payload.header.dlv_kode.trim();
    if (!newDlvKode) {
      return { error: "Nomor Delivery tidak boleh kosong." };
    }
    if (newDlvKode !== delivery.dlv_kode) {
      const { data: dupDelivery } = await supabase
        .from("deliveries")
        .select("id")
        .eq("dlv_kode", newDlvKode)
        .neq("id", deliveryId)
        .maybeSingle();
      if (dupDelivery) {
        return { error: "Nomor Delivery sudah dipakai delivery lain. Gunakan nomor lain." };
      }
    }
  }

  // Guard freeze: MR sumber SEBELUM edit (item lama) — kalau salah satu MR
  // sedang freeze, jangan biarkan delivery-nya diapa-apain lagi.
  const currentSourceMrIds = await getDeliverySourceMrIds(supabase, deliveryId);
  for (const mrId of currentSourceMrIds) {
    if (await evaluateMrFreeze(mrId)) {
      return {
        error:
          "Salah satu MR sumber sedang di-FREEZE. Edit delivery ditahan sampai moderator unfreeze/reset.",
      };
    }
  }
  const editItemFreezeError = await guardDeliveryItemFreeze(supabase, deliveryId);
  if (editItemFreezeError) return { error: editItemFreezeError };

  let itemsBefore: {
    part_id: number;
    part_number: string;
    part_name: string;
    satuan: string;
    qty_on_delivery: number;
    mr_item_id: number | null;
  }[] = [];
  let itemsAfterCount: number | null = null;

  if (payload.items) {
    if (payload.items.length === 0) {
      return { error: "Item delivery tidak boleh kosong." };
    }

    const newMrInfo = await _resolveDeliveryItemsMrInfo(supabase, payload.items);
    if (newMrInfo.error) return { error: newMrInfo.error };

    // Guard freeze tambahan: MR sumber dari item set BARU.
    for (const mrId of newMrInfo.sourceMrIds) {
      if (await evaluateMrFreeze(mrId)) {
        return {
          error:
            "Salah satu MR sumber (item baru) sedang di-FREEZE. Edit item ditahan sampai moderator unfreeze/reset.",
        };
      }
    }
    const newItemFreezeError = await guardScheduledMrItemFreeze(
      supabase,
      newMrInfo.mrItemById,
    );
    if (newItemFreezeError) return { error: newItemFreezeError };

    const { data: oldItems } = await supabase
      .from("delivery_items")
      .select("part_id, part_number, part_name, satuan, qty_on_delivery, mr_item_id")
      .eq("dlv_id", deliveryId);
    itemsBefore = oldItems || [];

    // Reverse: kembalikan qty item LAMA ke stok cabang asal (persis logika
    // cancelDelivery, cuma beda teks notes).
    await _returnDeliveryStockToSource(supabase, {
      dariCabangId: delivery.dari_cabang_id,
      dlvKode: delivery.dlv_kode,
      items: itemsBefore,
      userId: user.id,
      buildNote: (item) =>
        `Edit Delivery ${delivery.dlv_kode}: ${item.part_number} ${item.part_name} dikembalikan sementara untuk divalidasi ulang. Alasan: ${reason}`,
    });

    // Hapus item & planning_supplies lama supaya item baru divalidasi dari
    // kondisi bersih (tidak dobel-hitung terhadap delivery ini sendiri).
    await supabase.from("delivery_items").delete().eq("dlv_id", deliveryId);
    await supabase.from("planning_supplies").delete().eq("dlv_id", deliveryId);

    const applyResult = await _validateAndApplyDeliveryItems(supabase, {
      dariCabangId: delivery.dari_cabang_id,
      keCabangId: delivery.ke_cabang_id,
      items: payload.items,
      mrItemById: newMrInfo.mrItemById,
      userId: user.id,
      getDelivery: async () => ({ dlvId: delivery.id, dlvKode: delivery.dlv_kode }),
    });
    if ("error" in applyResult) {
      // Item baru gagal -> terapkan ulang item LAMA supaya delivery & stok
      // kembali persis seperti sebelum edit (tidak ada delivery tanpa item).
      const oldMrInfo = await _resolveDeliveryItemsMrInfo(
        supabase,
        itemsBefore.map((i) => ({ ...i, mr_item_id: i.mr_item_id ?? undefined })),
      );
      const restore = await _validateAndApplyDeliveryItems(supabase, {
        dariCabangId: delivery.dari_cabang_id,
        keCabangId: delivery.ke_cabang_id,
        items: itemsBefore.map((i) => ({ ...i, mr_item_id: i.mr_item_id ?? undefined })),
        mrItemById: oldMrInfo.mrItemById,
        userId: user.id,
        getDelivery: async () => ({ dlvId: delivery.id, dlvKode: delivery.dlv_kode }),
      });
      if ("error" in restore) {
        return {
          error: `${applyResult.error} -- dan item lama GAGAL dipulihkan (${restore.error}). Cek delivery ${delivery.dlv_kode} secara manual.`,
        };
      }
      return { error: applyResult.error };
    }

    itemsAfterCount = payload.items.length;

    const { error: mrIdUpdateError } = await supabase
      .from("deliveries")
      .update({ mr_id: newMrInfo.sourceMrIds[0] ?? null })
      .eq("id", deliveryId);
    if (mrIdUpdateError) return { error: mrIdUpdateError.message };

    const unionMrItemIds = Array.from(
      new Set([
        ...itemsBefore
          .map((i) => i.mr_item_id)
          .filter((id): id is number => typeof id === "number"),
        ...payload.items
          .map((i) => i.mr_item_id)
          .filter((id): id is number => typeof id === "number"),
      ]),
    );
    if (unionMrItemIds.length > 0) {
      await syncShareStockStatuses(unionMrItemIds);
    }
  }

  if (payload.header) {
    const h = payload.header;
    const headerPatch: Record<string, string | number | null | KoliRow[]> = {
      updated_at: new Date().toISOString(),
    };
    if (newDlvKode !== undefined) headerPatch.dlv_kode = newDlvKode;
    if (h.ekspedisi !== undefined) headerPatch.ekspedisi = h.ekspedisi;
    if (h.shipment_type !== undefined) headerPatch.shipment_type = h.shipment_type;
    if (h.sender_name !== undefined) headerPatch.sender_name = h.sender_name || null;
    if (h.eksternal_provider !== undefined)
      headerPatch.eksternal_provider = h.eksternal_provider || null;
    if (h.eksternal_id !== undefined) headerPatch.eksternal_id = h.eksternal_id || null;
    if (h.no_resi !== undefined) headerPatch.no_resi = h.no_resi?.trim() || null;
    if (typeof h.estimasi_hari === "number") headerPatch.estimasi_hari = h.estimasi_hari;
    if (typeof h.jumlah_koli === "number") headerPatch.jumlah_koli = h.jumlah_koli;
    if (h.koli_detail !== undefined) headerPatch.koli_detail = h.koli_detail;
    if (h.layanan_kurir !== undefined)
      headerPatch.layanan_kurir = h.layanan_kurir?.trim() || null;
    if (h.rate_per_kg !== undefined) headerPatch.rate_per_kg = h.rate_per_kg || null;
    if (h.uid_pic !== undefined) {
      headerPatch.uid_pic = h.uid_pic || null;
      // Kolom `pic` (nama) yang tampil di list harus ikut diganti.
      if (h.uid_pic) {
        const { data: picProfile } = await supabase
          .from("profiles")
          .select("nama")
          .eq("id", h.uid_pic)
          .single();
        if (picProfile?.nama) headerPatch.pic = picProfile.nama;
      }
    }
    if (h.uid_receiver !== undefined) headerPatch.uid_receiver = h.uid_receiver || null;

    const { error: headerError } = await supabase
      .from("deliveries")
      .update(headerPatch)
      .eq("id", deliveryId);
    if (headerError) {
      // Jaring pengaman terhadap race condition (dua rename bentrok di waktu
      // yang sama) — constraint UNIQUE di DB (deliveries.dlv_kode) yang
      // akhirnya menolak, bukan pre-check di atas.
      if (headerError.message.toLowerCase().includes("dlv_kode")) {
        return { error: "Nomor Delivery sudah dipakai delivery lain. Gunakan nomor lain." };
      }
      return { error: headerError.message };
    }
  }

  // Audit log.
  const { data: myProfile } = await supabase
    .from("profiles")
    .select("nama")
    .eq("id", user.id)
    .single();

  const summaryParts: string[] = [];
  if (newDlvKode !== undefined && newDlvKode !== delivery.dlv_kode) {
    summaryParts.push(`nomor: ${delivery.dlv_kode} → ${newDlvKode}`);
  }
  if (payload.items)
    summaryParts.push(`item diubah (${itemsBefore.length} → ${itemsAfterCount} baris)`);
  if (payload.header) {
    const otherHeaderChanged = Object.keys(payload.header).some(
      (k) => k !== "dlv_kode",
    );
    if (otherHeaderChanged) summaryParts.push("info logistik diubah");
  }

  await supabase.from("moderator_edit_logs").insert({
    doc_type: "delivery",
    // dlv_kode boleh berubah di tengah proses ini — pakai kode LAMA sebagai
    // penanda dokumen di summary supaya konsisten dengan riwayat sebelumnya,
    // tapi nomor barunya tetap tercatat jelas di summaryParts & changes.header.
    doc_id: deliveryId,
    user_id: user.id,
    user_nama: myProfile?.nama || user.email,
    summary: `Edit Delivery ${delivery.dlv_kode}: ${summaryParts.join(", ")}. Alasan: ${reason}`,
    changes: {
      reason,
      dlv_kode_before: delivery.dlv_kode,
      dlv_kode_after: newDlvKode ?? undefined,
      header: payload.header ?? null,
      items_before: payload.items ? itemsBefore : undefined,
      items_after: payload.items ?? undefined,
    },
  });

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  revalidatePath("/mr");
  revalidatePath("/stock");
  revalidatePath("/planning-supply");
  revalidatePath("/pr");
  return { success: true };
}

export type BulkDeliveryResult = {
  id: number;
  dlv_kode: string;
  ok: boolean;
  // Field yang benar-benar diubah, atau alasan gagal/dilewati.
  message: string;
};

/**
 * EDIT MASSAL DELIVERY (moderator, dari list Delivery).
 *
 * Hanya field yang TIDAK menyentuh stok / alokasi share stock / dokumen lain:
 *  - PIC (uid_pic + nama `pic` yang tampil di list). Delivery cancelled dilewati.
 *  - Penerima (uid_receiver). Delivery completed/cancelled/sudah TTD dilewati.
 *  - Status pengiriman (tracking_status): maju/mundur ke tahap mana saja
 *    (created..delivered), sama dengan override moderator per dokumen
 *    (updateDeliveryTrackingModerator). "completed" TIDAK bisa diset karena
 *    hanya lewat finalizeDelivery (stok masuk gudang tujuan + pemenuhan MR +
 *    ss_status). Catatan tracking opsional: diisi = menimpa, kosong = catatan
 *    lama tetap.
 * Item/qty & info logistik TIDAK ada di sini (itu mengubah stok/alokasi) --
 * pakai Edit Delivery per dokumen.
 *
 * Guard sama dengan edit per dokumen: MR sumber / item scheduled yang
 * ter-FREEZE menahan perubahan. Update dikunci kondisional supaya tidak
 * menimpa delivery yang baru saja difinalisasi/dibatalkan request lain.
 * Setiap delivery yang berubah dicatat di moderator_edit_logs.
 */
export async function bulkUpdateDeliveries(
  dlvIds: number[],
  payload: {
    uid_pic?: string | null;
    uid_receiver?: string | null;
    tracking_status?: string;
    tracking_note?: string;
    reason?: string;
  },
): Promise<{ error: string } | { success: true; results: BulkDeliveryResult[] }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired." };

  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  const isModerator = (roleRows || []).some((r: any) => r?.roles?.name === "moderator");
  if (!isModerator) return { error: "Hanya moderator yang dapat mengedit Delivery secara massal." };

  const ids = Array.from(new Set((dlvIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  if (ids.length === 0) return { error: "Pilih minimal satu Delivery." };
  if (ids.length > 200) return { error: "Maksimal 200 Delivery per edit massal." };

  const setPic = payload.uid_pic !== undefined;
  const setReceiver = payload.uid_receiver !== undefined;
  const setTracking = payload.tracking_status !== undefined;
  if (!setPic && !setReceiver && !setTracking)
    return { error: "Pilih PIC, Penerima, dan/atau Status Pengiriman yang ingin diubah." };
  if (setPic && !payload.uid_pic) return { error: "Pilih PIC." };
  if (setReceiver && !payload.uid_receiver) return { error: "Pilih penerima." };
  if (setTracking && !DELIVERY_TRACKING_ORDER.includes(payload.tracking_status as string))
    return { error: "Status pengiriman tidak valid (Selesai Final hanya lewat konfirmasi terima)." };
  const trackingNote = setTracking ? payload.tracking_note?.trim() || null : null;
  if (trackingNote && trackingNote.length > 1000)
    return { error: "Catatan tracking maksimal 1000 karakter." };

  // Validasi user tujuan: harus ada & aktif.
  const targetUids = Array.from(
    new Set(
      [setPic ? payload.uid_pic : null, setReceiver ? payload.uid_receiver : null].filter(
        Boolean,
      ) as string[],
    ),
  );
  const { data: targetProfiles } =
    targetUids.length > 0
      ? await supabase.from("profiles").select("id, nama, is_active").in("id", targetUids)
      : { data: [] as any[] };
  const profileById = new Map((targetProfiles || []).map((p: any) => [p.id, p]));
  for (const uid of targetUids) {
    const p = profileById.get(uid);
    if (!p) return { error: "User yang dipilih tidak ditemukan." };
    if (p.is_active === false) return { error: `User ${p.nama} sudah tidak aktif.` };
  }
  const picName = setPic ? (profileById.get(payload.uid_pic as string)?.nama ?? null) : null;

  const { data: rows, error: fetchErr } = await supabase
    .from("deliveries")
    .select(
      "id, dlv_kode, status, pic, uid_pic, uid_receiver, tracking_status, tracking_note, signature_receiver_id",
    )
    .in("id", ids);
  if (fetchErr) return { error: fetchErr.message };

  const { data: myProfile } = await supabase
    .from("profiles")
    .select("nama")
    .eq("id", user.id)
    .single();
  const reason = payload.reason?.trim() || "";

  const byId = new Map((rows || []).map((r: any) => [r.id, r]));
  const results: BulkDeliveryResult[] = [];
  const logs: any[] = [];
  const mrFreezeCache = new Map<number, boolean>();

  for (const id of ids) {
    const dlv = byId.get(id);
    if (!dlv) {
      results.push({ id, dlv_kode: `#${id}`, ok: false, message: "Delivery tidak ditemukan." });
      continue;
    }
    const received =
      dlv.status === "completed" ||
      dlv.tracking_status === "completed" ||
      !!dlv.signature_receiver_id;
    if (dlv.status === "cancelled") {
      results.push({
        id,
        dlv_kode: dlv.dlv_kode,
        ok: false,
        message: "Delivery sudah dibatalkan — dilewati.",
      });
      continue;
    }

    const patch: Record<string, any> = {};
    const notes: string[] = [];
    if (setPic && (dlv.uid_pic ?? null) !== payload.uid_pic) {
      patch.uid_pic = payload.uid_pic;
      patch.pic = picName;
    }
    if (setReceiver && (dlv.uid_receiver ?? null) !== payload.uid_receiver) {
      if (received) notes.push("Penerima dilewati: barang sudah diterima");
      else patch.uid_receiver = payload.uid_receiver;
    }
    let trackingChanged = false;
    if (setTracking) {
      if (received) {
        notes.push("Status pengiriman dilewati: barang sudah diterima");
      } else {
        if ((dlv.tracking_status ?? null) !== payload.tracking_status) {
          patch.tracking_status = payload.tracking_status;
          trackingChanged = true;
        }
        if (trackingNote && trackingNote !== (dlv.tracking_note ?? "").trim()) {
          patch.tracking_note = trackingNote;
          patch.tracking_note_updated_by = user.id;
          patch.tracking_note_updated_at = new Date().toISOString();
          trackingChanged = true;
        }
      }
    }

    if (Object.keys(patch).length === 0) {
      results.push({
        id,
        dlv_kode: dlv.dlv_kode,
        ok: notes.length === 0,
        message: notes.length > 0 ? notes.join("; ") : "Tidak ada perubahan (sudah sama)",
      });
      continue;
    }

    // Guard freeze (sama dengan edit & tracking per dokumen): MR sumber atau
    // item scheduled yang ter-freeze menahan perubahan delivery-nya.
    let freezeError: string | null = null;
    const mrIds = await getDeliverySourceMrIds(supabase, id);
    for (const mrId of mrIds) {
      let frozen = mrFreezeCache.get(mrId);
      if (frozen === undefined) {
        frozen = await evaluateMrFreeze(mrId);
        mrFreezeCache.set(mrId, frozen);
      }
      if (frozen) {
        freezeError = "Salah satu MR sumber sedang di-FREEZE. Unfreeze/reset MR dulu.";
        break;
      }
    }
    if (!freezeError) freezeError = await guardDeliveryItemFreeze(supabase, id);
    if (freezeError) {
      results.push({ id, dlv_kode: dlv.dlv_kode, ok: false, message: freezeError });
      continue;
    }

    // Claim kondisional: jangan menimpa delivery yang baru saja difinalisasi
    // (stok tujuan sudah bertambah) atau dibatalkan oleh request lain.
    let updQuery = supabase
      .from("deliveries")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .neq("status", "cancelled");
    if ("uid_receiver" in patch || trackingChanged)
      updQuery = updQuery.is("signature_receiver_id", null).neq("status", "completed");
    const { data: updated, error: updErr } = await updQuery.select("id");
    if (updErr) {
      results.push({ id, dlv_kode: dlv.dlv_kode, ok: false, message: updErr.message });
      continue;
    }
    if (!updated || updated.length === 0) {
      results.push({
        id,
        dlv_kode: dlv.dlv_kode,
        ok: false,
        message: "Baru saja diselesaikan/dibatalkan oleh request lain. Muat ulang lalu coba lagi.",
      });
      continue;
    }

    const changed = [
      "uid_pic" in patch ? "PIC" : null,
      "uid_receiver" in patch ? "penerima" : null,
      "tracking_status" in patch ? "status pengiriman" : null,
      "tracking_note" in patch ? "catatan tracking" : null,
    ].filter(Boolean) as string[];
    results.push({
      id,
      dlv_kode: dlv.dlv_kode,
      ok: true,
      message: [`${changed.join(" & ")} diubah`, ...notes].join("; "),
    });
    const before = Object.fromEntries(Object.keys(patch).map((k) => [k, dlv[k] ?? null]));
    logs.push({
      doc_type: "delivery",
      doc_id: id,
      user_id: user.id,
      user_nama: myProfile?.nama || user.email,
      summary:
        `Edit massal Delivery ${dlv.dlv_kode}: ${changed.join("/")}` +
        ("tracking_status" in patch
          ? ` (pengiriman: ${dlv.tracking_status ?? "-"} → ${patch.tracking_status})`
          : "") +
        (reason ? `. Alasan: ${reason}` : ""),
      changes: { reason: reason || null, bulk: true, before, after: patch },
    });
  }

  if (logs.length > 0) {
    const { error: logErr } = await supabase.from("moderator_edit_logs").insert(logs);
    if (logErr) console.error("bulkUpdateDeliveries log:", logErr.message);
  }

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  return { success: true, results };
}

/**
 * HAPUS DELIVERY (hard delete) — moderator/admin.
 *
 * Kalau delivery belum di-cancel, qty di-reverse dulu ke stok cabang sumber
 * (reuse _returnDeliveryStockToSource, sama seperti cancelDelivery) sebelum
 * record-nya dihapus permanen. Kalau sudah cancelled, stok udah balik dari
 * proses cancel — langsung dihapus tanpa reverse dobel. delivery_items dan
 * planning_supplies ikut terhapus otomatis (ON DELETE CASCADE). Dikunci
 * untuk delivery yang sudah completed (barang sudah diterima).
 */
export async function deleteDelivery(deliveryId: number, reason: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired" };

  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  const roleNames = (roleRows || [])
    .map((row: any) => row?.roles?.name)
    .filter((role: string | undefined): role is string => Boolean(role));
  const isModeratorOrAdmin = roleNames.some(
    (role) => role === "moderator" || role === "admin",
  );
  if (!isModeratorOrAdmin) {
    return { error: "Hanya moderator atau admin yang dapat menghapus delivery." };
  }

  const trimmedReason = reason?.trim();
  if (!trimmedReason) {
    return { error: "Alasan penghapusan wajib diisi." };
  }

  const { data: delivery } = await supabase
    .from("deliveries")
    .select("id, dlv_kode, dari_cabang_id, status, tracking_status")
    .eq("id", deliveryId)
    .single();
  if (!delivery) return { error: "Delivery tidak ditemukan" };

  if (delivery.status === "completed" || delivery.tracking_status === "completed") {
    return {
      error: "Delivery sudah selesai (barang diterima) dan tidak bisa dihapus.",
    };
  }

  const { data: dlvItems } = await supabase
    .from("delivery_items")
    .select("part_id, part_number, part_name, qty_on_delivery, mr_item_id")
    .eq("dlv_id", deliveryId);

  if (delivery.status !== "cancelled") {
    // Claim (jadikan cancelled secara kondisional) sebelum stok dikembalikan,
    // supaya request ganda / finalize bersamaan tidak membuat stok dobel.
    const { data: claimedDel, error: claimErr } = await supabase
      .from("deliveries")
      .update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", deliveryId)
      .neq("status", "cancelled")
      .neq("status", "completed")
      .is("signature_receiver_id", null)
      .select("id");
    if (claimErr) return { error: claimErr.message };
    if (!claimedDel || claimedDel.length === 0) {
      return { error: "Delivery baru saja berubah status (dibatalkan/diterima). Muat ulang halaman." };
    }
    await _returnDeliveryStockToSource(supabase, {
      dariCabangId: delivery.dari_cabang_id,
      dlvKode: delivery.dlv_kode,
      items: dlvItems || [],
      userId: user.id,
      buildNote: (item) =>
        `Hapus Delivery ${delivery.dlv_kode}: ${item.part_number} ${item.part_name} dikembalikan ke cabang ${delivery.dari_cabang_id}. Alasan: ${trimmedReason}`,
    });

    const mrItemIds = Array.from(
      new Set(
        (dlvItems || [])
          .map((i) => i.mr_item_id)
          .filter((id): id is number => typeof id === "number"),
      ),
    );
    if (mrItemIds.length > 0) {
      await syncShareStockStatuses(mrItemIds);
    }
  }

  // Catat audit log SEBELUM delete — datanya mau hilang begitu delivery dihapus.
  const { data: myProfile } = await supabase
    .from("profiles")
    .select("nama")
    .eq("id", user.id)
    .single();

  await supabase.from("moderator_edit_logs").insert({
    doc_type: "delivery",
    doc_id: deliveryId,
    user_id: user.id,
    user_nama: myProfile?.nama || user.email,
    summary: `Hapus Delivery ${delivery.dlv_kode} (${(dlvItems || []).length} item). Alasan: ${trimmedReason}`,
    changes: {
      reason: trimmedReason,
      items: dlvItems || [],
      was_already_cancelled: delivery.status === "cancelled",
    },
  });

  const { error: deleteError } = await supabase
    .from("deliveries")
    .delete()
    .eq("id", deliveryId);
  if (deleteError) return { error: deleteError.message };

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  revalidatePath("/mr");
  revalidatePath("/stock");
  revalidatePath("/planning-supply");
  return { success: true };
}

/**
 * BYPASS SHARE STOCK COMPLETION
 * Admin shortcut: directly moves stock from source cabangs to destination
 * without going through the delivery tracking flow.
 */
export async function bypassShareStockCompletion(mrItemId: number) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired" };

  const { data: bypassRoleRows } = await supabase
    .from("user_roles")
    .select("roles(name)")
    .eq("user_id", user.id);
  if (
    !(bypassRoleRows || []).some((r: any) =>
      ["moderator", "admin"].includes(r?.roles?.name),
    )
  ) {
    return { error: "Hanya moderator/admin yang dapat melakukan bypass share stock." };
  }

  // Get mr_item with mr.cabang_id (destination)
  const { data: mrItem } = await supabase
    .from("mr_items")
    .select(
      "id, part_id, part_number, part_name, qty_sharestock_total, ss_status, mrs(id, cabang_id, mr_kode, mr_type)",
    )
    .eq("id", mrItemId)
    .single();
  if (!mrItem) return { error: "Item tidak ditemukan" };
  if (mrItem.ss_status === "closed")
    return { error: "Item share stock ini sudah selesai" };

  const destCabangId = (mrItem.mrs as any)?.cabang_id;
  if (!destCabangId) return { error: "Cabang tujuan tidak ditemukan" };

  // Guard freeze: bypass termasuk alur MR yang ikut terkunci saat freeze.
  // Scheduled MR: freeze dievaluasi per-item, bukan lewat evaluateMrFreeze.
  const bypassMrId = (mrItem.mrs as any)?.id;
  const bypassMrType = (mrItem.mrs as any)?.mr_type;
  if (bypassMrType === "scheduled") {
    if (await evaluateMrItemFreeze(mrItemId)) {
      return {
        error:
          "Item ini sedang di-FREEZE. Hubungi moderator untuk unfreeze/reset sebelum bypass.",
      };
    }
  } else if (bypassMrId && (await evaluateMrFreeze(bypassMrId))) {
    return {
      error:
        "MR ini sedang di-FREEZE. Hubungi moderator untuk unfreeze/reset sebelum bypass.",
    };
  }

  // Get allocations (source cabangs)
  const { data: allocations } = await supabase
    .from("mr_sharestock_allocations")
    .select("source_cabang_id, qty")
    .eq("mr_item_id", mrItemId);
  if (!allocations || allocations.length === 0)
    return { error: "Tidak ada alokasi share stock untuk item ini" };

  // Sisa per source_cabang yang belum terkirim lewat delivery aktif -- formula
  // sama persis dengan yang dipakai createDelivery, supaya Bypass tidak
  // memindahkan qty yang sudah dipindah delivery normal (double-count).
  const remainResult = await computeShareStockRemaining(supabase, [mrItemId]);
  if (remainResult.error) return { error: remainResult.error };

  // Alokasi dijumlah per gudang sumber (satu sumber bisa punya >1 baris).
  const allocBySource = new Map<number, number>();
  for (const alloc of allocations) {
    allocBySource.set(
      alloc.source_cabang_id,
      (allocBySource.get(alloc.source_cabang_id) || 0) + Number(alloc.qty || 0),
    );
  }
  const remainingBySource = new Map<number, number>();
  let anyRemaining = false;
  for (const [srcId, allocQty] of allocBySource) {
    const raw = remainResult.missingMrItemColumn
      ? allocQty
      : (remainResult.remaining.get(mrItemId)?.get(srcId) ?? allocQty);
    const remainingQty = Math.max(0, Math.min(raw, allocQty));
    remainingBySource.set(srcId, remainingQty);
    if (remainingQty > 0) anyRemaining = true;
  }
  const sourceEntries = Array.from(allocBySource.entries()).map(
    ([source_cabang_id, qty]) => ({ source_cabang_id, qty }),
  );
  if (!anyRemaining) {
    return {
      error:
        "Semua alokasi share stock item ini sudah terkirim penuh lewat delivery normal. Tidak ada sisa untuk di-bypass.",
    };
  }

  const bypassRef = `BYPASS-${(mrItem.mrs as any)?.mr_kode || mrItemId}`;

  // Validasi SEMUA sumber dulu: kalau ada satu gudang sumber yang stoknya
  // kurang, bypass ditolak seluruhnya (tidak ada qty yang hilang diam-diam).
  const shortages: string[] = [];
  for (const alloc of sourceEntries) {
    const remainingQty = remainingBySource.get(alloc.source_cabang_id) || 0;
    if (remainingQty <= 0) continue;
    const { data: srcStock } = await supabase
      .from("stock")
      .select("qty, cabang(nama_cabang)")
      .eq("part_id", mrItem.part_id)
      .eq("cabang_id", alloc.source_cabang_id)
      .maybeSingle();
    const avail = srcStock?.qty ?? 0;
    if (avail < remainingQty) {
      const nama =
        (Array.isArray((srcStock as any)?.cabang)
          ? (srcStock as any).cabang[0]?.nama_cabang
          : (srcStock as any)?.cabang?.nama_cabang) || `cabang ${alloc.source_cabang_id}`;
      shortages.push(`${nama}: stok ${avail}, perlu ${remainingQty}`);
    }
  }
  if (shortages.length > 0) {
    return {
      error:
        `Bypass ditolak, stok gudang sumber ${mrItem.part_number} tidak mencukupi:\n` +
        shortages.join("\n"),
    };
  }

  // Claim: tutup item secara kondisional dulu supaya dua bypass bersamaan
  // tidak sama-sama memindahkan stok.
  const { data: claimed, error: claimErr } = await supabase
    .from("mr_items")
    .update({ ss_status: "closed", updated_at: new Date().toISOString() })
    .eq("id", mrItemId)
    .neq("ss_status", "closed")
    .select("id");
  if (claimErr) return { error: claimErr.message };
  if (!claimed || claimed.length === 0) {
    return { error: "Item share stock ini sudah selesai / sedang di-bypass." };
  }

  const startedAt = new Date().toISOString();
  const applied: { source_cabang_id: number; qty: number }[] = [];
  const rollback = async (message: string) => {
    for (const a of applied) {
      await changeStockQty(supabase, { partId: mrItem.part_id, cabangId: a.source_cabang_id }, a.qty, { allowNegative: true });
      await changeStockQty(supabase, { partId: mrItem.part_id, cabangId: destCabangId }, -a.qty, { allowNegative: true });
    }
    await supabase.from("mr_sharestock_bypasses").delete().eq("mr_item_id", mrItemId).eq("reference_id", bypassRef).gte("created_at", startedAt);
    await syncShareStockStatuses([mrItemId]);
    return { error: message };
  };

  // Move stock from each source to destination (hanya sisa yang belum
  // terkirim lewat delivery normal / bypass sebelumnya)
  for (const alloc of sourceEntries) {
    const remainingQty = remainingBySource.get(alloc.source_cabang_id) || 0;
    if (remainingQty <= 0) continue;

    const out = await changeStockQty(
      supabase,
      { partId: mrItem.part_id, cabangId: alloc.source_cabang_id },
      -remainingQty,
      { label: mrItem.part_number },
    );
    if (!out.ok) return rollback(out.error);
    const inn = await changeStockQty(
      supabase,
      { partId: mrItem.part_id, cabangId: destCabangId },
      remainingQty,
      { label: mrItem.part_number },
    );
    if (!inn.ok) {
      await changeStockQty(supabase, { partId: mrItem.part_id, cabangId: alloc.source_cabang_id }, remainingQty, { allowNegative: true });
      return rollback(inn.error);
    }
    applied.push({ source_cabang_id: alloc.source_cabang_id, qty: remainingQty });

    // Jejak bypass: dihitung sebagai alokasi terkirim & pemenuhan MR.
    const { error: recErr } = await supabase.from("mr_sharestock_bypasses").insert({
      mr_item_id: mrItemId,
      source_cabang_id: alloc.source_cabang_id,
      qty: remainingQty,
      reference_id: bypassRef,
      created_by: user.id,
    });
    if (recErr) return rollback(`Gagal mencatat bypass: ${recErr.message}`);

    await supabase.from("stock_movements").insert([
      {
        part_id: mrItem.part_id,
        cabang_id: alloc.source_cabang_id,
        qty_change: -remainingQty,
        type: "SS",
        reference_id: bypassRef,
        created_by: user.id,
        notes: `Bypass SS: ${mrItem.part_number} keluar dari cabang ${alloc.source_cabang_id} (sisa ${remainingQty} dari alokasi ${alloc.qty})`,
      },
      {
        part_id: mrItem.part_id,
        cabang_id: destCabangId,
        qty_change: remainingQty,
        type: "SS",
        reference_id: bypassRef,
        created_by: user.id,
        notes: `Bypass SS: ${mrItem.part_number} masuk ke cabang ${destCabangId} (sisa ${remainingQty} dari alokasi ${alloc.qty})`,
      },
    ]);
  }

  // Qty bypass = pemenuhan MR.
  await recomputeMrItemsFulfillment(supabase, [mrItemId]);

  revalidatePath("/share-stock");
  revalidatePath("/mr");
  revalidatePath("/stock");
  return { success: true };
}

export async function updateDeliveryDocument(
  deliveryId: number,
  updates: {
    status?: "open" | "approved" | "done" | "closed" | "completed";
    no_resi?: string | null;
    ekspedisi?: string;
    jumlah_koli?: number;
  },
) {
  const supabase = await createClient();

  const payload: Record<string, string | number | null> = {
    updated_at: new Date().toISOString(),
  };

  if (updates.status) {
    // Status dokumen manual hanya boleh open <-> approved, oleh moderator/
    // admin. "completed" WAJIB lewat finalizeDelivery (stok tujuan masuk &
    // pemenuhan MR dihitung), dan delivery yang sudah completed/cancelled
    // tidak boleh dibuka lagi (bisa di-cancel lalu stoknya balik dobel).
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return { error: "Session expired" };
    const { data: roleRows } = await supabase
      .from("user_roles")
      .select("roles(name)")
      .eq("user_id", user.id);
    const isModeratorOrAdmin = (roleRows || []).some((r: any) =>
      ["moderator", "admin"].includes(r?.roles?.name),
    );
    if (!isModeratorOrAdmin) {
      return { error: "Hanya moderator/admin yang dapat mengubah status dokumen delivery." };
    }
    const nextStatus = toCompletedIfLegacy(updates.status);
    if (!["open", "approved"].includes(nextStatus)) {
      return {
        error: "Status completed hanya lewat konfirmasi penerimaan (finalize) oleh gudang tujuan.",
      };
    }
    const { data: current } = await supabase
      .from("deliveries")
      .select("status, signature_receiver_id")
      .eq("id", deliveryId)
      .maybeSingle();
    if (!current) return { error: "Delivery tidak ditemukan" };
    if (
      current.signature_receiver_id ||
      !["open", "approved"].includes(current.status)
    ) {
      return { error: "Delivery yang sudah selesai/dibatalkan tidak bisa diubah statusnya." };
    }
    payload.status = nextStatus;
  }

  if (updates.no_resi !== undefined) {
    payload.no_resi = updates.no_resi?.trim() || null;
  }

  if (updates.ekspedisi !== undefined) {
    payload.ekspedisi = updates.ekspedisi.trim();
  }

  if (typeof updates.jumlah_koli === "number") {
    payload.jumlah_koli = updates.jumlah_koli;
  }

  const { error } = await supabase
    .from("deliveries")
    .update(payload)
    .eq("id", deliveryId);

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/deliveries");
  revalidatePath("/share-stock");
  revalidatePath("/mr");
  return { success: true };
}

export async function updateDeliveryReceiverSignature(
  deliveryId: number,
  signatureId: string,
) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Session expired" };
  }

  const { data: delivery, error: deliveryError } = await supabase
    .from("deliveries")
    .select("id, uid_receiver, status, signature_receiver_id")
    .eq("id", deliveryId)
    .single();

  if (deliveryError || !delivery) {
    return { error: "Delivery tidak ditemukan" };
  }

  if (!delivery.uid_receiver) {
    return { error: "Delivery ini belum memiliki user penerima" };
  }

  if (delivery.uid_receiver !== user.id) {
    return {
      error: "Hanya user penerima yang dapat menandatangani delivery ini",
    };
  }

  if (delivery.signature_receiver_id) {
    return { error: "Tanda tangan penerima sudah tersimpan" };
  }

  if (!["completed", "done", "closed"].includes(delivery.status)) {
    return {
      error: "Penerima hanya dapat sign setelah delivery berstatus completed",
    };
  }

  const { data: signature, error: signatureError } = await supabase
    .from("user_signatures")
    .select("id, image_url, printed_name, label")
    .eq("id", signatureId)
    .eq("user_id", user.id)
    .eq("is_hidden", false)
    .single();

  if (signatureError || !signature) {
    return { error: "Tanda tangan tidak valid untuk user ini" };
  }

  const { error: updateError } = await supabase
    .from("deliveries")
    .update({
      signature_receiver_id: signatureId,
      signed_by_receiver_at: new Date().toISOString(),
      signature_receiver_image_url: signature.image_url,
      signature_receiver_printed_name: signature.printed_name,
      signature_receiver_label: signature.label,
      updated_at: new Date().toISOString(),
    })
    .eq("id", deliveryId);

  if (updateError) {
    return { error: updateError.message };
  }

  revalidatePath("/deliveries");
  revalidatePath("/mr");
  revalidatePath("/share-stock");
  return { success: true };
}

export async function syncShareStockStatuses(mrItemIds: number[]) {
  const supabase = await createClient();
  const ids = Array.from(new Set((mrItemIds || []).filter(Boolean)));
  if (ids.length === 0) return;

  const { data: mrItems } = await supabase
    .from("mr_items")
    .select("id, qty_sharestock_total")
    .in("id", ids);

  if (!mrItems || mrItems.length === 0) {
    return;
  }

  // Hanya delivery yang sudah di-FINALIZE (penerima sudah tanda tangan),
  // difilter langsung per item -- bukan ambil semua delivery finalized
  // (terpotong batas 1000 baris PostgREST begitu datanya banyak).
  const { data: deliveredItems } = await supabase
    .from("delivery_items")
    .select("mr_item_id, qty_on_delivery, deliveries!inner(signature_receiver_id, status)")
    .in("mr_item_id", ids)
    .not("deliveries.signature_receiver_id", "is", null)
    .neq("deliveries.status", "cancelled");

  const deliveredMap = new Map<number, number>();
  for (const deliveredItem of deliveredItems || []) {
    if (!deliveredItem.mr_item_id) continue;
    deliveredMap.set(
      deliveredItem.mr_item_id,
      (deliveredMap.get(deliveredItem.mr_item_id) || 0) + deliveredItem.qty_on_delivery,
    );
  }
  // Qty bypass ikut dihitung terkirim.
  const { data: bypassRows, error: bypassErr } = await supabase
    .from("mr_sharestock_bypasses")
    .select("mr_item_id, qty")
    .in("mr_item_id", ids);
  if (!bypassErr) {
    for (const b of bypassRows || []) {
      deliveredMap.set(b.mr_item_id, (deliveredMap.get(b.mr_item_id) || 0) + b.qty);
    }
  }

  await Promise.all(
    mrItems.map(async (mrItem) => {
      const deliveredQty = deliveredMap.get(mrItem.id) || 0;
      let nextStatus: "open" | "approved" | "closed" = "open";

      if (deliveredQty > 0) {
        nextStatus =
          deliveredQty >= mrItem.qty_sharestock_total ? "closed" : "approved";
      }

      await supabase
        .from("mr_items")
        .update({
          ss_status: nextStatus,
          updated_at: new Date().toISOString(),
        })
        .eq("id", mrItem.id);
    }),
  );
}
