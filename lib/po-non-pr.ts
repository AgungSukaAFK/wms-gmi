// PO Non-PR: PO yang item-nya dipilih bebas dari master barang (bukan
// ditarik dari PR WMS) -- dipakai kalau PN/satuan pembelian beda dengan PN
// di PR (mis. PR "Pack of 100m Roll", beli "1m Roll" x100, lalu dikonversi
// lewat Job Costing). Lihat supabase/migrations/20261006100000_po_non_pr_and_jc_link.sql.

// "so": PO dari SO Reguler (lihat lib/so-reguler.ts).
// "campuran": item dari lebih dari satu sumber (PR + Non-PR + SO) dalam satu
// PO (2026-12-10, migration 20261210100000_po_jenis_campuran.sql).
export type PoJenis = "reguler" | "non_pr" | "so" | "campuran";

export const PO_JENIS_LABEL: Record<PoJenis, string> = {
  reguler: "Reguler",
  non_pr: "Non-PR",
  so: "Dari SO",
  campuran: "Campuran",
};

// Sumber satu item PO. Sumber kebenaran = kolom item, bukan pos.po_jenis.
export type PoItemSource = "pr" | "so" | "non_pr";

export const PO_ITEM_SOURCE_LABEL: Record<PoItemSource, string> = {
  pr: "PR",
  so: "SO",
  non_pr: "Non-PR",
};

type ItemSourceFields = {
  pr_item_id?: number | null;
  so_item_id?: number | null;
};

export function poItemSource(item: ItemSourceFields): PoItemSource {
  if (item.so_item_id) return "so";
  if (item.pr_item_id) return "pr";
  return "non_pr";
}

/**
 * po_jenis diturunkan dari item: satu sumber -> jenis lama (reguler / so /
 * non_pr, semua alur lama tetap sama), lebih dari satu -> 'campuran'.
 */
export function derivePoJenis(items: ItemSourceFields[]): PoJenis {
  const sources = new Set(items.map(poItemSource));
  if (sources.size > 1) return "campuran";
  const only = sources.values().next().value as PoItemSource | undefined;
  if (only === "so") return "so";
  if (only === "non_pr") return "non_pr";
  return "reguler";
}

export function isSoPo(po: { po_jenis?: string | null } | null | undefined) {
  return po?.po_jenis === "so";
}

export function isNonPrPo(po: { po_jenis?: string | null } | null | undefined) {
  return po?.po_jenis === "non_pr";
}

export function isCampuranPo(po: { po_jenis?: string | null } | null | undefined) {
  return po?.po_jenis === "campuran";
}

/** PO yang (mungkin) berisi item Non-PR: Non-PR murni atau campuran. */
export function poHasNonPrItems(po: { po_jenis?: string | null } | null | undefined) {
  return po?.po_jenis === "non_pr" || po?.po_jenis === "campuran";
}

/**
 * Item Non-PR "sungguhan" (bahan Job Costing, gudang dikunci GMI-JAKARTA,
 * bisa Hubungkan ke PR): item tanpa PR & SO di PO Non-PR / campuran. Item
 * PO Outstanding (jenis reguler) yang belum terhubung PR bukan Non-PR.
 */
export function isNonPrPoItem(
  po: { po_jenis?: string | null } | null | undefined,
  item: ItemSourceFields,
) {
  return poHasNonPrItems(po) && poItemSource(item) === "non_pr";
}

/**
 * Kunci gudang penerima RI per item: item SO -> gudang penerima PO
 * (pos.cabang_id), item Non-PR -> GMI-JAKARTA, lainnya bebas.
 */
export function poItemReceiveLock(
  po: { po_jenis?: string | null } | null | undefined,
  item: ItemSourceFields,
): "so" | "non_pr" | null {
  if (item.so_item_id || po?.po_jenis === "so") return "so";
  if (isNonPrPoItem(po, item)) return "non_pr";
  return null;
}

// Gudang penerima RI untuk PO Non-PR (dikunci, keputusan user 2026-10-06:
// "untuk saat ini gunakan gudang GMI Jakarta"). Dicari lewat kode ATAU nama
// karena isi tabel cabang production berbeda dari seed migration repo.
export const NON_PR_RECEIVE_CABANG = {
  kode: "JKT",
  nama: "GMI-JAKARTA",
} as const;

export async function resolveNonPrReceiveCabang(
  supabase: any,
): Promise<{ id: number; nama_cabang: string } | null> {
  const { data } = await supabase
    .from("cabang")
    .select("id, nama_cabang, kode_cabang")
    .or(
      `kode_cabang.eq.${NON_PR_RECEIVE_CABANG.kode},nama_cabang.ilike.${NON_PR_RECEIVE_CABANG.nama}`,
    )
    .order("id")
    .limit(1);
  const row = (data || [])[0];
  return row ? { id: Number(row.id), nama_cabang: row.nama_cabang } : null;
}

export const NON_PR_RECEIVE_CABANG_MISSING_MESSAGE = `Gudang ${NON_PR_RECEIVE_CABANG.nama} (kode ${NON_PR_RECEIVE_CABANG.kode}) tidak ditemukan di master cabang -- dibutuhkan sebagai gudang penerima PO Non-PR.`;

// Pemakaian item PO Non-PR sebagai bahan Job Costing
// (job_costing_items.po_item_id), Job Costing rejected tidak dihitung.
export type PoItemJcUsage = {
  qtyUsed: number;
  jobs: { id: number; job_kode: string; status: string }[];
};

export async function fetchPoItemJcUsage(
  supabase: any,
  poItemIds: number[],
): Promise<Map<number, PoItemJcUsage>> {
  const map = new Map<number, PoItemJcUsage>();
  if (poItemIds.length === 0) return map;
  const { data } = await supabase
    .from("job_costing_items")
    .select("po_item_id, qty, job_costing!inner(id, job_kode, status)")
    .in("po_item_id", poItemIds);
  for (const row of data || []) {
    const job = Array.isArray(row.job_costing) ? row.job_costing[0] : row.job_costing;
    if (!job || job.status === "rejected") continue;
    const entry = map.get(row.po_item_id) || { qtyUsed: 0, jobs: [] };
    entry.qtyUsed += Number(row.qty) || 0;
    if (!entry.jobs.some((j) => j.id === job.id)) {
      entry.jobs.push({ id: job.id, job_kode: job.job_kode, status: job.status });
    }
    map.set(row.po_item_id, entry);
  }
  return map;
}

export type JcProgressStatus = "belum_terima" | "belum_jc" | "partial" | "selesai";

// Status Job Costing satu item PO Non-PR. Patokannya qty yang SUDAH diterima
// (RI completed), karena cuma barang yang sudah ada di gudang yang bisa
// di-Job Costing.
export function jcProgressStatus(qtyReceived: number, qtyUsed: number): JcProgressStatus {
  if (qtyReceived <= 0) return "belum_terima";
  if (qtyUsed <= 0) return "belum_jc";
  if (qtyUsed < qtyReceived) return "partial";
  return "selesai";
}

export const JC_PROGRESS_LABEL: Record<JcProgressStatus, string> = {
  belum_terima: "Belum Diterima",
  belum_jc: "Belum JC",
  partial: "Partial",
  selesai: "Selesai",
};
