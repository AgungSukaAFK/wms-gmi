// Konsinyasi vendor: supplier menitipkan barang (AC part) di gudang GMI.
// Stoknya milik vendor, disimpan di vendor_consignment_stock (per vendor +
// gudang + part) dan dicatat di vendor_consignment_movements -- TERPISAH dari
// tabel stock / stock_movements milik GMI.
//
// SENGAJA bukan modul "use server": fungsi di sini memposting stok, jadi
// tidak boleh bisa dipanggil langsung dari browser sebagai server action.
// Pemanggil (services/*-actions.ts) yang memegang validasi izin & claim.

import { applyStockChanges, changeStockQty } from "@/lib/stock-mutation";
import { fetchPrItemConvertedQty, isPrItemRejected } from "@/lib/pr-po-coverage";

export type ConsignmentKey = { vendorId: number; cabangId: number; partId: number };

export type ConsignmentChange = ConsignmentKey & {
  delta: number;
  label?: string;
  notes?: string;
};

const keyOf = (k: ConsignmentKey) => `${k.vendorId}:${k.cabangId}:${k.partId}`;

/** Tambah/kurangi satu baris stok konsinyasi (atomik, optimistic lock). */
export function changeConsignmentStock(
  supabase: any,
  key: ConsignmentKey,
  delta: number,
  opts?: { allowNegative?: boolean; label?: string },
) {
  return changeStockQty(
    supabase,
    {
      table: "vendor_consignment_stock",
      vendorId: key.vendorId,
      cabangId: key.cabangId,
      partId: key.partId,
    },
    delta,
    opts,
  );
}

/**
 * Terapkan sekumpulan perubahan stok konsinyasi sebagai satu unit: delta
 * dijumlah per vendor+gudang+part, pengurangan tidak boleh membuat stok
 * negatif. Stok + kartu stok diposting dalam satu transaksi (RPC
 * apply_stock_changes): gagal -> tidak ada yang berubah.
 * Sukses -> satu baris kartu stok per perubahan.
 */
export async function applyConsignmentChanges(
  supabase: any,
  changes: ConsignmentChange[],
  movement: { type: string; referenceId: string; actorId: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const merged = new Map<string, ConsignmentChange>();
  for (const c of changes) {
    if (!c.delta) continue;
    const cur = merged.get(keyOf(c));
    if (cur) cur.delta += c.delta;
    else merged.set(keyOf(c), { ...c });
  }

  const res = await applyStockChanges(
    supabase,
    Array.from(merged.values())
      .filter((c) => c.delta)
      .map((c) => ({
        loc: {
          table: "vendor_consignment_stock" as const,
          vendorId: c.vendorId,
          cabangId: c.cabangId,
          partId: c.partId,
        },
        delta: c.delta,
        label: c.label,
      })),
    changes
      .filter((c) => c.delta)
      .map((c) => ({
        table: "vendor_consignment_movements" as const,
        vendor_id: c.vendorId,
        cabang_id: c.cabangId,
        part_id: c.partId,
        qty_change: c.delta,
        type: movement.type,
        reference_id: movement.referenceId,
        notes: c.notes ?? null,
        created_by: movement.actorId,
      })),
  );
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/**
 * Saldo bersih kartu stok per vendor+gudang+part untuk satu dokumen
 * (gabungan beberapa type, mis. GR + GR_CANCEL). Dipakai saat membalik
 * dokumen supaya yang dibalik persis yang benar-benar pernah tercatat.
 */
export async function fetchConsignmentNet(
  supabase: any,
  types: string[],
  referenceId: string,
): Promise<Map<string, ConsignmentKey & { qty: number }>> {
  const { data } = await supabase
    .from("vendor_consignment_movements")
    .select("vendor_id, cabang_id, part_id, qty_change")
    .in("type", types)
    .eq("reference_id", referenceId);
  const net = new Map<string, ConsignmentKey & { qty: number }>();
  for (const m of data || []) {
    const key = { vendorId: m.vendor_id, cabangId: m.cabang_id, partId: m.part_id };
    const row = net.get(keyOf(key)) || { ...key, qty: 0 };
    row.qty += Number(m.qty_change) || 0;
    net.set(keyOf(key), row);
  }
  return net;
}

/** Stok konsinyasi tersedia per part untuk satu vendor di satu gudang. */
export async function fetchConsignmentStockMap(
  supabase: any,
  vendorId: number,
  cabangId: number,
  partIds?: number[],
): Promise<Map<number, number>> {
  let q = supabase
    .from("vendor_consignment_stock")
    .select("part_id, qty")
    .eq("vendor_id", vendorId)
    .eq("cabang_id", cabangId);
  if (partIds && partIds.length > 0) q = q.in("part_id", partIds);
  const { data } = await q;
  return new Map((data || []).map((r: any) => [r.part_id, Number(r.qty) || 0]));
}

/** Total qty_terima GR Konsinyasi per item PR (sisa yang belum diterima). */
export async function fetchPrItemGrQty(
  supabase: any,
  prItemIds: number[],
): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  if (prItemIds.length === 0) return map;
  const { data } = await supabase
    .from("vendor_consignment_gr_items")
    .select("pr_item_id, qty_terima")
    .in("pr_item_id", prItemIds);
  for (const r of data || []) {
    map.set(r.pr_item_id, (map.get(r.pr_item_id) || 0) + (Number(r.qty_terima) || 0));
  }
  return map;
}

// ============================================================
// RETUR & KIRIM ULANG GR
//
// Per item GR: qty tidak sesuai = qty_kirim - qty_terima. Penyelesaiannya:
//   kirim ulang  = jumlah qty_kirim item GR lain yang retur_of_item_id = item ini
//   ditutup      = qty_ditutup (vendor tidak kirim ulang)
//   outstanding  = tidak sesuai - kirim ulang - ditutup  (menunggu kirim ulang,
//                  DIKUNCI dari sisa PR)
//   diserahkan   = jumlah qty Surat Retur (serah fisik barang ke supplier).
//                  Alasan "kurang" (barang memang tidak datang) & data lama
//                  tanpa alasan tidak perlu diserahkan.
// ============================================================

export const ALASAN_TIDAK_SESUAI = ["rusak", "salah_part", "kurang", "lainnya"] as const;
export type AlasanTidakSesuai = (typeof ALASAN_TIDAK_SESUAI)[number];

export type ReturLinks = {
  /** item retur -> item GR kirim ulang. */
  childrenByParent: Map<number, { id: number; gr_id: number; gr_kode: string | null; qty_kirim: number; qty_terima: number }[]>;
  /** item retur -> baris Surat Retur. */
  serahByItem: Map<number, { retur_id: number; rt_kode: string | null; rt_tanggal: string | null; qty: number }[]>;
};

export type ReturState = {
  qty_tidak_sesuai: number;
  qty_kirim_ulang: number;
  qty_ditutup: number;
  qty_outstanding: number;
  qty_diserahkan: number;
  qty_perlu_serah: number;
  /** Selesai = tidak ada yang menunggu kirim ulang maupun diserahkan. */
  tuntas: boolean;
};

async function selectInChunks(
  build: (ids: number[]) => any,
  ids: number[],
  size = 150,
): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += size) {
    const { data, error } = await build(ids.slice(i, i + size));
    if (error) throw new Error(error.message);
    out.push(...(data || []));
  }
  return out;
}

/** Kirim ulang & Surat Retur untuk sekumpulan item GR. */
export async function fetchReturLinks(supabase: any, itemIds: number[]): Promise<ReturLinks> {
  const ids = Array.from(new Set(itemIds.filter(Boolean)));
  const links: ReturLinks = { childrenByParent: new Map(), serahByItem: new Map() };
  if (ids.length === 0) return links;
  const [children, serah] = await Promise.all([
    selectInChunks(
      (chunk) =>
        supabase
          .from("vendor_consignment_gr_items")
          .select("id, gr_id, retur_of_item_id, qty_kirim, qty_terima, vendor_consignment_gr(gr_kode)")
          .in("retur_of_item_id", chunk),
      ids,
    ),
    selectInChunks(
      (chunk) =>
        supabase
          .from("vendor_consignment_retur_items")
          .select("gr_item_id, qty, retur_id, vendor_consignment_retur(rt_kode, rt_tanggal)")
          .in("gr_item_id", chunk),
      ids,
    ),
  ]);
  for (const c of children) {
    const gr = Array.isArray(c.vendor_consignment_gr) ? c.vendor_consignment_gr[0] : c.vendor_consignment_gr;
    const list = links.childrenByParent.get(c.retur_of_item_id) || [];
    list.push({
      id: c.id,
      gr_id: c.gr_id,
      gr_kode: gr?.gr_kode ?? null,
      qty_kirim: Number(c.qty_kirim) || 0,
      qty_terima: Number(c.qty_terima) || 0,
    });
    links.childrenByParent.set(c.retur_of_item_id, list);
  }
  for (const s of serah) {
    const rt = Array.isArray(s.vendor_consignment_retur) ? s.vendor_consignment_retur[0] : s.vendor_consignment_retur;
    const list = links.serahByItem.get(s.gr_item_id) || [];
    list.push({
      retur_id: s.retur_id,
      rt_kode: rt?.rt_kode ?? null,
      rt_tanggal: rt?.rt_tanggal ?? null,
      qty: Number(s.qty) || 0,
    });
    links.serahByItem.set(s.gr_item_id, list);
  }
  return links;
}

export function needsPhysicalReturn(alasan: string | null | undefined) {
  return Boolean(alasan) && alasan !== "kurang";
}

export function computeReturState(
  item: { id: number; qty_kirim: number; qty_terima: number; qty_ditutup?: number | null; alasan_tidak_sesuai?: string | null },
  links: ReturLinks,
): ReturState {
  const tidakSesuai = Math.max(0, (Number(item.qty_kirim) || 0) - (Number(item.qty_terima) || 0));
  const kirimUlang = (links.childrenByParent.get(item.id) || []).reduce((a, c) => a + c.qty_kirim, 0);
  const ditutup = Number(item.qty_ditutup) || 0;
  const diserahkan = (links.serahByItem.get(item.id) || []).reduce((a, s) => a + s.qty, 0);
  const outstanding = Math.max(0, tidakSesuai - kirimUlang - ditutup);
  const perluSerah = needsPhysicalReturn(item.alasan_tidak_sesuai) ? Math.max(0, tidakSesuai - diserahkan) : 0;
  return {
    qty_tidak_sesuai: tidakSesuai,
    qty_kirim_ulang: kirimUlang,
    qty_ditutup: ditutup,
    qty_outstanding: outstanding,
    qty_diserahkan: diserahkan,
    qty_perlu_serah: perluSerah,
    tuntas: outstanding === 0 && perluSerah === 0,
  };
}

/**
 * Selaraskan resolution_status item retur (qty tidak sesuai > 0) dengan
 * kondisi terbaru: 'open' selama masih menunggu kirim ulang / diserahkan,
 * 'selesai' kalau sudah tuntas. Komplain catatan saja (qty tidak sesuai 0)
 * tidak disentuh -- tetap ditutup manual.
 */
export async function syncReturStatus(supabase: any, itemIds: number[]) {
  const ids = Array.from(new Set(itemIds.filter(Boolean)));
  if (ids.length === 0) return;
  const rows = await selectInChunks(
    (chunk) =>
      supabase
        .from("vendor_consignment_gr_items")
        .select("id, qty_kirim, qty_terima, qty_ditutup, alasan_tidak_sesuai, resolution_status")
        .in("id", chunk),
    ids,
  );
  const links = await fetchReturLinks(supabase, ids);
  for (const r of rows) {
    if (Number(r.qty_kirim) <= Number(r.qty_terima)) continue;
    const next = computeReturState(r, links).tuntas ? "selesai" : "open";
    if (r.resolution_status !== next) {
      await supabase.from("vendor_consignment_gr_items").update({ resolution_status: next }).eq("id", r.id);
    }
  }
}

/**
 * Ringkasan GR per item PR: qty_gr = total qty sesuai (masuk stok),
 * qty_retur = retur yang masih menunggu kirim ulang (dikunci dari sisa PR).
 * Opsi `override` dipakai untuk simulasi edit GR sebelum disimpan.
 */
export async function fetchPrItemGrSummary(
  supabase: any,
  prItemIds: number[],
  override?: Map<number, { qty_kirim: number; qty_terima: number }>,
): Promise<{
  summary: Map<number, { qty_gr: number; qty_retur: number }>;
  items: any[];
  links: ReturLinks;
}> {
  const ids = Array.from(new Set(prItemIds.filter(Boolean)));
  const summary = new Map<number, { qty_gr: number; qty_retur: number }>();
  if (ids.length === 0) return { summary, items: [], links: { childrenByParent: new Map(), serahByItem: new Map() } };
  const rows = await selectInChunks(
    (chunk) =>
      supabase
        .from("vendor_consignment_gr_items")
        .select(
          "id, gr_id, pr_item_id, part_number, qty_kirim, qty_terima, qty_ditutup, alasan_tidak_sesuai, catatan_komplain, retur_of_item_id, vendor_consignment_gr(gr_kode, gr_tanggal)",
        )
        .in("pr_item_id", chunk),
    ids,
  );
  const items = rows.map((r) => (override?.has(r.id) ? { ...r, ...override.get(r.id) } : r));
  // Kirim ulang selalu item PR yang sama, jadi relasinya cukup dari baris ini.
  const links: ReturLinks = { childrenByParent: new Map(), serahByItem: new Map() };
  for (const r of items) {
    if (!r.retur_of_item_id) continue;
    const gr = Array.isArray(r.vendor_consignment_gr) ? r.vendor_consignment_gr[0] : r.vendor_consignment_gr;
    const list = links.childrenByParent.get(r.retur_of_item_id) || [];
    list.push({
      id: r.id,
      gr_id: r.gr_id,
      gr_kode: gr?.gr_kode ?? null,
      qty_kirim: Number(r.qty_kirim) || 0,
      qty_terima: Number(r.qty_terima) || 0,
    });
    links.childrenByParent.set(r.retur_of_item_id, list);
  }
  for (const r of items) {
    const cur = summary.get(r.pr_item_id) || { qty_gr: 0, qty_retur: 0 };
    cur.qty_gr += Number(r.qty_terima) || 0;
    cur.qty_retur += computeReturState(r, links).qty_outstanding;
    summary.set(r.pr_item_id, cur);
  }
  return { summary, items, links };
}

export type FifoPoLine = {
  pr_item_id: number;
  pr_id: number;
  pr_kode: string;
  pr_tanggal: string;
  part_id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  qty: number;
};

/**
 * Alokasi qty rekonsil ke item PR Konsinyasi vendor yang sama secara FIFO
 * (PR tertua dulu) -- "Purchasing buat PO berdasarkan FIFO PR yang di-share
 * ke supplier". Yang bisa dialokasikan per item PR = qty yang SUDAH diterima
 * lewat GR (maks. qty PR) - yang sudah ter-PO (PO non-rejected): barang yang
 * belum dikirim supplier tidak ikut ditagih. Part yang tidak cukup
 * dilaporkan di `shortages`.
 */
export async function allocateFifoPrItems(
  supabase: any,
  vendorId: number,
  qtyByPart: Map<number, number>,
): Promise<{ lines: FifoPoLine[]; shortages: { part_id: number; kurang: number }[] }> {
  const partIds = Array.from(qtyByPart.keys());
  if (partIds.length === 0) return { lines: [], shortages: [] };

  const { data: prItemRows } = await supabase
    .from("pr_items")
    .select(
      "id, pr_id, part_id, part_number, part_name, satuan, qty, status, prs!inner(pr_kode, pr_tanggal, pr_status, pr_jenis, pr_vendor_id)",
    )
    .in("part_id", partIds)
    .eq("prs.pr_jenis", "konsinyasi")
    .eq("prs.pr_vendor_id", vendorId)
    .eq("prs.pr_status", "approved");
  const candidates = (prItemRows || [])
    .filter((r: any) => !isPrItemRejected(r))
    .map((r: any) => {
      const pr = Array.isArray(r.prs) ? r.prs[0] : r.prs;
      return { ...r, pr_kode: pr?.pr_kode, pr_tanggal: pr?.pr_tanggal };
    })
    .sort(
      (a: any, b: any) =>
        String(a.pr_tanggal).localeCompare(String(b.pr_tanggal)) ||
        a.pr_id - b.pr_id ||
        a.id - b.id,
    );
  const candidateIds = candidates.map((c: any) => c.id);
  const [converted, received] = await Promise.all([
    fetchPrItemConvertedQty(supabase, candidateIds),
    fetchPrItemGrQty(supabase, candidateIds),
  ]);

  const lines: FifoPoLine[] = [];
  const shortages: { part_id: number; kurang: number }[] = [];
  for (const [partId, needed] of qtyByPart) {
    let left = needed;
    for (const c of candidates) {
      if (left <= 0) break;
      if (c.part_id !== partId) continue;
      const diterima = Math.min(Number(c.qty) || 0, received.get(c.id) || 0);
      const sisa = Math.max(0, diterima - (converted.get(c.id) || 0));
      if (sisa <= 0) continue;
      const take = Math.min(sisa, left);
      lines.push({
        pr_item_id: c.id,
        pr_id: c.pr_id,
        pr_kode: c.pr_kode,
        pr_tanggal: c.pr_tanggal,
        part_id: c.part_id,
        part_number: c.part_number,
        part_name: c.part_name,
        satuan: c.satuan,
        qty: take,
      });
      left -= take;
    }
    if (left > 0) shortages.push({ part_id: partId, kurang: left });
  }
  return { lines, shortages };
}

/** Qty bersih per part dari item rekonsil (dasar PO Rekonsil). */
export async function fetchRekonsilQtyByPart(
  supabase: any,
  rekonsilId: number,
): Promise<Map<number, number>> {
  const { data } = await supabase
    .from("vendor_consignment_rekonsil_items")
    .select("part_id, qty")
    .eq("rekonsil_id", rekonsilId);
  const map = new Map<number, number>();
  for (const r of data || []) map.set(r.part_id, (map.get(r.part_id) || 0) + (Number(r.qty) || 0));
  return map;
}

/**
 * Item PO Rekonsil dihitung ulang di server dari rekonsil (bukan dipercaya
 * dari payload): alokasi FIFO ke item PR Konsinyasi, vendor = vendor
 * rekonsil. Payload cuma menyumbang harga & tarif pajak per part.
 */
export async function prepareConsignmentPoItems<
  T extends {
    part_id: number;
    harga: number;
    item_ppn_rate?: number;
    item_pph_type?: string | null;
    item_pph_rate?: number;
  },
>(
  supabase: any,
  rekonsilId: number | null | undefined,
  payloadItems: T[],
): Promise<
  | { error: string }
  | {
      vendorId: number;
      items: (Omit<FifoPoLine, "pr_kode" | "pr_tanggal"> & {
        harga: number;
        vendor_id: number;
        mr_id: null;
        item_ppn_rate?: number;
        item_pph_type?: string | null;
        item_pph_rate?: number;
      })[];
    }
> {
  if (!rekonsilId) return { error: "PO Konsinyasi wajib dibuat dari Rekonsil Site." };
  const { data: rk } = await supabase
    .from("vendor_consignment_rekonsil")
    .select("id, rk_kode, status, po_id, vendor_id")
    .eq("id", rekonsilId)
    .maybeSingle();
  if (!rk) return { error: "Rekonsil tidak ditemukan." };
  if (rk.status !== "final") return { error: `Rekonsil ${rk.rk_kode} belum final (BAST belum ditandatangani).` };
  if (rk.po_id) return { error: `Rekonsil ${rk.rk_kode} sudah punya PO.` };

  const qtyByPart = await fetchRekonsilQtyByPart(supabase, rk.id);
  const { lines, shortages } = await allocateFifoPrItems(supabase, rk.vendor_id, qtyByPart);
  if (shortages.length > 0) {
    return {
      error:
        "Qty rekonsil melebihi qty PR Konsinyasi vendor ini yang sudah diterima (GR) & belum ter-PO, part: " +
        shortages.map((s) => `${s.part_id} (kurang ${s.kurang})`).join(", "),
    };
  }
  const byPart = new Map(payloadItems.map((i) => [i.part_id, i]));
  const items = lines.map((l) => {
    const src = byPart.get(l.part_id);
    return {
      pr_item_id: l.pr_item_id,
      pr_id: l.pr_id,
      part_id: l.part_id,
      part_number: l.part_number,
      part_name: l.part_name,
      satuan: l.satuan,
      qty: l.qty,
      harga: Number(src?.harga) || 0,
      vendor_id: rk.vendor_id,
      mr_id: null,
      item_ppn_rate: src?.item_ppn_rate,
      item_pph_type: src?.item_pph_type,
      item_pph_rate: src?.item_pph_rate,
    };
  });
  return { vendorId: rk.vendor_id, items };
}

/** Kode rekonsil yang sudah memuat baris SPB ini (null kalau belum). */
export async function findSpbRekonsil(
  supabase: any,
  spbId: number,
  detailIds?: number[],
): Promise<string | null> {
  let q = supabase
    .from("vendor_consignment_rekonsil_items")
    .select("vendor_consignment_rekonsil!inner(rk_kode)")
    .eq("spb_id", spbId)
    .limit(1);
  if (detailIds && detailIds.length > 0) q = q.in("spb_detail_id", detailIds);
  const { data, error } = await q;
  // Tabel belum ada (migration belum jalan) -> anggap belum direkonsil.
  if (error || !data || data.length === 0) return null;
  const rk = Array.isArray(data[0].vendor_consignment_rekonsil)
    ? data[0].vendor_consignment_rekonsil[0]
    : data[0].vendor_consignment_rekonsil;
  return rk?.rk_kode ?? "rekonsil";
}
