// SO Reguler: Sales Order reguler ke customer, tanpa approval. Pemenuhan per
// item dinamis & partial per qty -- sebagian langsung DO Reguler dari stok,
// sebagian PO dulu (po_jenis 'so') lalu RI ke gudang penerima PO tsb
// (pos.cabang_id), baru di-DO. SO sendiri tidak punya lokasi sejak revisi
// 2026-10-16 (so_reguler.cabang_id hanya terisi di SO lama).
// Lihat supabase/migrations/20261014100000_so_reguler.sql.

// Role yang boleh MEMBUAT SO Reguler (keputusan user 2026-10-14).
export const SO_CREATE_ROLES = ["marketing", "admin", "moderator"];

type RoleLike = { name?: string | null } | string;

export function canCreateSO(roles: RoleLike[] | null | undefined): boolean {
  if (!roles) return false;
  return roles.some((r) => {
    const name = typeof r === "string" ? r : r?.name;
    return name != null && SO_CREATE_ROLES.includes(name);
  });
}

// Role yang boleh MENGEDIT SO Reguler (keputusan user 2026-10-20). Admin
// sengaja tidak termasuk. Dicek juga di fungsi DB update_so_reguler.
export const SO_EDIT_ROLES = ["marketing", "moderator"];

export function canEditSO(roles: RoleLike[] | null | undefined): boolean {
  if (!roles) return false;
  return roles.some((r) => {
    const name = typeof r === "string" ? r : r?.name;
    return name != null && SO_EDIT_ROLES.includes(name);
  });
}

// Kategori SO (keputusan user 2026-10-19). SO lama (s.d. 2026-10-16) bisa
// berisi kategori gaya MR ('New Item', dst.) atau NULL -- cukup ditampilkan.
export const SO_KATEGORI_OPTIONS = [
  "Kontrak",
  "Repeat Order",
  "Quotation",
  "Instalasi",
];

export type SoStatus = "open" | "partial" | "completed" | "cancelled";

export const SO_STATUS_LABEL: Record<SoStatus, string> = {
  open: "Open",
  partial: "Partial",
  completed: "Selesai",
  cancelled: "Dibatalkan",
};

export type SoItemFulfillment = {
  // PO yang belum rejected
  qtyPo: number;
  // Sudah diterima lewat RI dari PO tsb (po_items.qty_received)
  qtyPoReceived: number;
  // DO Reguler yang belum dibatalkan
  qtyDo: number;
  // Bagian qtyDo yang memakai barang hasil PO (do_reguler_items.qty_from_po)
  qtyDoFromPo: number;
  // Per gudang (cabang_id): barang PO yang diterima di gudang itu & bagian DO
  // dari gudang itu yang memakai barang PO. Dipakai poPoolAvailableAt.
  poReceivedByCabang: Map<number, number>;
  doFromPoByCabang: Map<number, number>;
  pos: { id: number; po_kode: string; qty: number; po_status: string }[];
  dos: { id: number; do_kode: string; qty: number; status: string }[];
};

function addTo(map: Map<number, number>, key: unknown, qty: number) {
  if (key == null || !qty) return;
  const k = Number(key);
  map.set(k, (map.get(k) || 0) + qty);
}

function rel(row: any, key: string) {
  const v = row?.[key];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Satu-satunya definisi "sudah di-PO" / "sudah di-DO" untuk item SO. Dihitung
 * dari dokumen turunan (bukan counter) supaya otomatis benar saat PO ditolak/
 * dihapus atau DO dibatalkan/dihapus.
 */
export async function fetchSoItemFulfillment(
  supabase: any,
  soItemIds: number[],
  // Abaikan satu PO (Edit/Revisi PO: qty PO yang sedang diedit jangan
  // mengurangi sisa SO-nya sendiri).
  opts?: { excludePoId?: number },
): Promise<Map<number, SoItemFulfillment>> {
  const map = new Map<number, SoItemFulfillment>();
  for (const id of soItemIds) {
    map.set(id, {
      qtyPo: 0,
      qtyPoReceived: 0,
      qtyDo: 0,
      qtyDoFromPo: 0,
      poReceivedByCabang: new Map(),
      doFromPoByCabang: new Map(),
      pos: [],
      dos: [],
    });
  }
  if (soItemIds.length === 0) return map;

  const [{ data: poRows }, { data: doRows }] = await Promise.all([
    supabase
      .from("po_items")
      .select("so_item_id, qty, qty_received, pos!inner(id, po_kode, po_status, cabang_id)")
      .in("so_item_id", soItemIds),
    supabase
      .from("do_reguler_items")
      .select("so_item_id, qty, qty_from_po, do_reguler!inner(id, do_kode, status, dari_cabang_id)")
      .in("so_item_id", soItemIds),
  ]);

  for (const row of poRows ?? []) {
    const po = rel(row, "pos");
    const entry = map.get(row.so_item_id);
    if (!po || !entry || po.po_status === "rejected") continue;
    if (opts?.excludePoId && po.id === opts.excludePoId) continue;
    entry.qtyPo += Number(row.qty) || 0;
    entry.qtyPoReceived += Number(row.qty_received) || 0;
    addTo(entry.poReceivedByCabang, po.cabang_id, Number(row.qty_received) || 0);
    entry.pos.push({
      id: po.id,
      po_kode: po.po_kode,
      qty: Number(row.qty) || 0,
      po_status: po.po_status,
    });
  }
  for (const row of doRows ?? []) {
    const d = rel(row, "do_reguler");
    const entry = map.get(row.so_item_id);
    if (!d || !entry || d.status === "cancelled") continue;
    entry.qtyDo += Number(row.qty) || 0;
    entry.qtyDoFromPo += Number(row.qty_from_po) || 0;
    addTo(entry.doFromPoByCabang, d.dari_cabang_id, Number(row.qty_from_po) || 0);
    entry.dos.push({
      id: d.id,
      do_kode: d.do_kode,
      qty: Number(row.qty) || 0,
      status: d.status,
    });
  }
  return map;
}

/**
 * Sisa qty per item SO.
 *
 * - sisaDo: qty yang belum dikirim ke customer.
 * - sisaPo: qty yang belum "tertutup" -- belum dipesan lewat PO dan belum
 *   dikirim dari stok biasa. Unit DO yang memakai barang hasil PO
 *   (qty_from_po) tidak mengurangi jatah PO lagi. Contoh qty 5: PO 3
 *   (diterima 3) lalu DO 3 -> sisaPo 2 (bukan 0), karena 3 unit DO itu adalah
 *   barang PO.
 * - poPoolAvailable: barang hasil PO yang sudah diterima tapi belum dipakai
 *   DO -- dipakai createDoReguler untuk mengisi qty_from_po DO baru.
 */
export function computeSoItemRemaining(
  qty: number,
  f:
    | Pick<SoItemFulfillment, "qtyPo" | "qtyPoReceived" | "qtyDo" | "qtyDoFromPo">
    | undefined,
) {
  const qtyPo = f?.qtyPo ?? 0;
  const qtyDo = f?.qtyDo ?? 0;
  const qtyPoReceived = Math.min(f?.qtyPoReceived ?? 0, qtyPo);
  const qtyDoFromPo = Math.min(f?.qtyDoFromPo ?? 0, qtyDo);
  const doFromStock = qtyDo - qtyDoFromPo;
  const sisaDo = Math.max(0, qty - qtyDo);
  return {
    sisaDo,
    sisaPo: Math.max(0, Math.min(sisaDo, qty - qtyPo - doFromStock)),
    poPoolAvailable: Math.max(0, qtyPoReceived - qtyDoFromPo),
  };
}

/**
 * Qty minimum item SO saat Edit SO: qty yang sudah "terpakai" = qty PO
 * (non-rejected) + qty DO dari stok biasa. Di bawah ini sisaPo/sisaDo jadi
 * negatif (PO/DO melebihi SO). Mirror rumus di fungsi DB update_so_reguler.
 */
export function soItemMinQty(
  f: Pick<SoItemFulfillment, "qtyPo" | "qtyDo" | "qtyDoFromPo"> | undefined,
) {
  const qtyPo = f?.qtyPo ?? 0;
  const qtyDo = f?.qtyDo ?? 0;
  return qtyPo + qtyDo - Math.min(f?.qtyDoFromPo ?? 0, qtyDo);
}

/**
 * Barang hasil PO dari SO yang sudah diterima di gudang `cabangId` dan belum
 * dipakai DO dari gudang itu. Barang PO hanya ada di gudang penerima PO-nya,
 * jadi DO dari gudang lain tidak memakai pool ini. Dibatasi juga oleh pool
 * total (computeSoItemRemaining.poPoolAvailable).
 */
export function poPoolAvailableAt(
  f: SoItemFulfillment | undefined,
  cabangId: number,
  totalPool: number,
) {
  if (!f) return 0;
  const received = f.poReceivedByCabang.get(Number(cabangId)) || 0;
  const used = f.doFromPoByCabang.get(Number(cabangId)) || 0;
  return Math.max(0, Math.min(totalPool, received - used));
}

/**
 * DO Reguler yang masih dalam proses pengiriman (belum diterima customer,
 * belum dibatalkan) untuk item-item SO -- unik per DO.
 */
export function pendingSoDos(
  fulfillments: (Pick<SoItemFulfillment, "dos"> | undefined)[],
): { id: number; do_kode: string; status: string }[] {
  const map = new Map<number, { id: number; do_kode: string; status: string }>();
  for (const f of fulfillments) {
    for (const d of f?.dos || []) {
      if (d.status !== "completed" && d.status !== "cancelled") {
        map.set(d.id, { id: d.id, do_kode: d.do_kode, status: d.status });
      }
    }
  }
  return Array.from(map.values());
}

/**
 * SO "completed" hanya kalau seluruh qty sudah di-DO DAN semua DO-nya sudah
 * selesai (barang diterima customer). Selama masih ada DO dalam proses, SO
 * tetap "partial" (lihat pendingSoDos untuk info nomor DO-nya).
 */
export function computeSoStatus(
  items: { qty: number; qtyDo: number; qtyPo: number }[],
  opts?: { hasPendingDo?: boolean },
): Exclude<SoStatus, "cancelled"> {
  if (
    items.length > 0 &&
    items.every((i) => i.qtyDo >= i.qty) &&
    !opts?.hasPendingDo
  ) {
    return "completed";
  }
  if (items.some((i) => i.qtyDo > 0 || i.qtyPo > 0)) return "partial";
  return "open";
}

/**
 * Hitung ulang & simpan so_reguler.so_status. Dipanggil setelah aksi yang
 * mengubah pemenuhan SO (buat/batal/hapus DO, update tracking DO,
 * buat/tolak/hapus PO). SO yang sudah dibatalkan tidak disentuh.
 */
export async function refreshSoStatus(supabase: any, soId: number | null | undefined) {
  if (!soId) return;
  const { data: so } = await supabase
    .from("so_reguler")
    .select("id, so_status, so_reguler_items(id, qty)")
    .eq("id", soId)
    .maybeSingle();
  if (!so || so.so_status === "cancelled") return;
  const items: { id: number; qty: number }[] = so.so_reguler_items || [];
  const f = await fetchSoItemFulfillment(
    supabase,
    items.map((i) => i.id),
  );
  const next = computeSoStatus(
    items.map((i) => ({
      qty: i.qty,
      qtyDo: f.get(i.id)?.qtyDo ?? 0,
      qtyPo: f.get(i.id)?.qtyPo ?? 0,
    })),
    { hasPendingDo: pendingSoDos(items.map((i) => f.get(i.id))).length > 0 },
  );
  if (next !== so.so_status) {
    await supabase.from("so_reguler").update({ so_status: next }).eq("id", soId);
  }
}

// ============================================================
// PO dari SO: 1 PO bisa merujuk BANYAK SO (sejak 2026-11-18).
// Sumber kebenaran = po_items.so_item_id -> so_reguler_items.so_id.
// pos.so_id tetap diisi "SO utama" (SO pertama) demi backward-compat
// (CHECK pos_so_requires_so_check + code lama yang membaca kolom ini).
// ============================================================

/**
 * Semua SO yang dirujuk sebuah PO: SO utama (pos.so_id) + SO dari tiap item.
 * Panggil SEBELUM PO/item dihapus kalau hasilnya dipakai untuk refresh status.
 */
export async function fetchPoSoIds(supabase: any, poId: number): Promise<number[]> {
  const [{ data: po }, { data: rows }] = await Promise.all([
    supabase.from("pos").select("so_id").eq("id", poId).maybeSingle(),
    supabase
      .from("po_items")
      .select("so_item_id, so_reguler_items(so_id)")
      .eq("po_id", poId)
      .not("so_item_id", "is", null),
  ]);
  const ids = new Set<number>();
  if (po?.so_id) ids.add(Number(po.so_id));
  for (const r of rows ?? []) {
    const si = rel(r, "so_reguler_items");
    if (si?.so_id) ids.add(Number(si.so_id));
  }
  return Array.from(ids);
}

/** refreshSoStatus untuk banyak SO sekaligus (unik, berurutan). */
export async function refreshSoStatuses(
  supabase: any,
  soIds: (number | null | undefined)[],
) {
  // Paralel (maks 6 sekaligus): tiap SO hanya meng-update barisnya sendiri.
  const queue = Array.from(new Set(soIds.filter((id): id is number => Boolean(id))));
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) await refreshSoStatus(supabase, id);
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
}

/**
 * Embed PostgREST untuk menampilkan semua SO sebuah PO. Pakai bersama
 * poSoRefs(): `pos.select("..., so_reguler(id, so_kode), " + PO_SO_REFS_EMBED)`.
 */
export const PO_SO_REFS_EMBED =
  "so_refs:po_items(so_reguler_items(so_reguler(id, so_kode)))";

/** Daftar SO unik sebuah PO (SO utama dulu), dari hasil PO_SO_REFS_EMBED. */
export function poSoRefs(po: any): { id: number; so_kode: string }[] {
  const map = new Map<number, { id: number; so_kode: string }>();
  const add = (s: any) => {
    const so = Array.isArray(s) ? s[0] : s;
    if (so?.id && !map.has(Number(so.id))) {
      map.set(Number(so.id), { id: Number(so.id), so_kode: so.so_kode });
    }
  };
  add(po?.so_reguler);
  for (const it of po?.so_refs ?? []) add(rel(rel(it, "so_reguler_items"), "so_reguler"));
  return Array.from(map.values());
}
