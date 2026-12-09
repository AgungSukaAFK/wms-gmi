"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { fetchPrItemConvertedQty, isPrItemRejected } from "@/lib/pr-po-coverage";
import {
  applyPrCompletionStatus,
  applyPrConversionStatus,
  fetchPoItemPendingReceiveQty,
  syncPoReceiveAndCompletion,
} from "@/lib/procurement-status";
import {
  computeSoItemRemaining,
  fetchPoSoIds,
  fetchSoItemFulfillment,
  refreshSoStatuses,
} from "@/lib/so-reguler";
import { normalizePoCurrency } from "@/lib/po-currency";
import { PO_APPROVER_EDITABLE_STATUSES, isPoApprover } from "@/lib/po-item-status";
import { normalizeItemTax, normalizePoTaxMode } from "@/lib/po-tax";
import { derivePoJenis, poItemSource } from "@/lib/po-non-pr";
import {
  PO_ITEM_SELECT,
  type PoRevisionChanges,
  buildPoRevisionSnapshot,
  canRevisePO,
  diffPoRevision,
  flattenPoItems,
  nextPoRevisionNo,
  summarizePoRevision,
} from "@/lib/po-revision";
import {
  createNotification,
  notifyApprovers,
} from "@/services/notification-actions";

export type PoRevisionItemInput = {
  // id po_items untuk item lama; null = item baru.
  po_item_id: number | null;
  part_id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  qty: number;
  harga: number;
  vendor_id: number | null;
  mr_id: number | null;
  pr_item_id: number | null;
  pr_id: number | null;
  so_item_id?: number | null;
  // Tarif pajak item (dipakai kalau po_tax_mode = 'item').
  item_ppn_rate?: number;
  item_pph_type?: string | null;
  item_pph_rate?: number;
};

export type PoRevisionPayload = {
  reason: string;
  po_kode: string;
  po_tanggal: string;
  po_estimasi?: string | null;
  po_payment_term?: string | null;
  po_keterangan?: string | null;
  po_currency?: "IDR" | "USD" | "AUD";
  po_tax_mode?: "document" | "item";
  po_harga_termasuk_pajak?: boolean;
  po_ppn_mode?: "percent" | "amount";
  po_ppn_rate?: number;
  po_ppn_amount?: number;
  po_diskon_mode?: "percent" | "amount";
  po_diskon_value?: number;
  po_ongkir?: number;
  po_pph_type?: string | null;
  po_pph_mode?: "percent" | "amount";
  po_pph_rate?: number;
  po_pph_amount?: number;
  po_pr_referensi?: string | null;
  approvals: any[];
  items: PoRevisionItemInput[];
  // "revisi" (default) = purchasing/moderator, approval diulang dari awal.
  // "approver" = approver PO mengedit sebelum ada RI, approval TIDAK diulang.
  // "moderator" = moderator mengedit isi PO lengkap tanpa mengulang approval
  //   (boleh juga PO CLOSED).
  mode?: "revisi" | "approver" | "moderator";
  // Gudang penerima / lokasi PO (pos.cabang_id). Diisi kalau PO belum punya
  // (mis. item SO baru ditambahkan), atau diganti oleh moderator.
  cabang_id?: number | null;
  // Moderator sudah melihat & menyetujui daftar peringatan override.
  acknowledge_warnings?: boolean;
};

export type PoRevisionResult =
  | { error: string; success?: undefined; needsConfirmation?: undefined }
  | { needsConfirmation: true; warnings: string[]; error?: undefined; success?: undefined }
  | {
      success: true;
      revision: number;
      warning?: string;
      overrideWarnings?: string[];
      error?: undefined;
      needsConfirmation?: undefined;
    };

// Field header yang mengandung harga/pajak -- dikunci untuk edit approver
// yang tidak punya akses harga (nilai diambil dari DB, bukan payload).
const PRICE_HEADER_KEYS = [
  "po_currency",
  "po_tax_mode",
  "po_harga_termasuk_pajak",
  "po_ppn_mode",
  "po_ppn_rate",
  "po_ppn_amount",
  "po_diskon_mode",
  "po_diskon_value",
  "po_ongkir",
  "po_pph_type",
  "po_pph_mode",
  "po_pph_rate",
  "po_pph_amount",
] as const;

function itemTaxColumns(i: PoRevisionItemInput) {
  const t = normalizeItemTax({
    ppnRate: i.item_ppn_rate,
    pphType: i.item_pph_type,
    pphRate: i.item_pph_rate,
  });
  return { item_ppn_rate: t.ppnRate, item_pph_type: t.pphType, item_pph_rate: t.pphRate };
}

/**
 * Edit / Revisi PO oleh purchasing, moderator, atau approver. Semua input PO
 * boleh diubah (header, harga/pajak, vendor, item, tambah item dari PR / SO /
 * master barang -- satu PO boleh campur sumber, jenis PO diturunkan ulang dari
 * item). Mode revisi: alur approval diulang dari awal. Revisi dicatat lengkap
 * di po_revisions.
 *
 * Batasan bisnis (sisa PR/SO, item sudah diterima, item batal, PO closed /
 * rejected / konsinyasi, harga 0, gudang, dst.) berlaku untuk purchasing &
 * approver. Untuk MODERATOR semua batasan itu menjadi peringatan: server
 * mengembalikan { needsConfirmation, warnings } sampai moderator mengirim
 * ulang dengan acknowledge_warnings = true.
 */
export async function revisePurchaseOrder(
  poId: number,
  payload: PoRevisionPayload,
): Promise<PoRevisionResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Session expired." };

  const { data: myProfile } = await supabase
    .from("profiles")
    .select("id, nama, email, user_roles(roles(name))")
    .eq("id", user.id)
    .single();
  const roleNames: string[] = ((myProfile as any)?.user_roles || [])
    .map((ur: any) => (Array.isArray(ur.roles) ? ur.roles[0]?.name : ur.roles?.name))
    .filter(Boolean);
  const isApproverMode = payload.mode === "approver";
  const isModeratorMode = payload.mode === "moderator";
  // Approval tidak diulang: edit approver & edit moderator.
  const keepApproval = isApproverMode || isModeratorMode;
  const hasPriceAccess = canRevisePO(roleNames);
  const isModerator = roleNames.includes("moderator");
  if (isModeratorMode && !isModerator) {
    return { error: "Hanya moderator yang dapat mengedit PO tanpa mengulang approval." };
  }
  if (!isApproverMode && !hasPriceAccess) {
    return { error: "Hanya purchasing atau moderator yang dapat mengedit PO." };
  }
  const editorRole = isApproverMode
    ? "approver"
    : isModeratorMode
      ? "moderator"
      : roleNames.includes("purchasing")
        ? "purchasing"
        : "moderator";

  // Override moderator (2026-12-10): moderator yang mengedit PO (pertahankan
  // approval ATAU approval diulang) tidak dibatasi aturan bisnis -- setiap
  // batasan dicatat sebagai peringatan, ditampilkan ke moderator untuk
  // dikonfirmasi (acknowledge_warnings), lalu dicatat di riwayat. Yang tetap
  // ditolak hanya hal yang merusak integritas data (kode PO dobel, item bukan
  // milik PO ini, qty pecahan / <= 0, item PR+SO sekaligus).
  const override = isModerator && !isApproverMode;
  const warnings: string[] = [];
  // true = tolak (return error); false = dicatat sebagai peringatan.
  const blocks = (msg: string) => {
    if (!override) return true;
    if (!warnings.includes(msg)) warnings.push(msg);
    return false;
  };

  const reason = payload.reason?.trim();
  if (!reason) return { error: "Alasan revisi wajib diisi." };

  const { data: po } = await supabase.from("pos").select("*").eq("id", poId).single();
  if (!po) return { error: "PO tidak ditemukan." };
  // PO CLOSED hanya bisa diedit moderator tanpa mengulang approval: revisi
  // biasa mengembalikan PO ke open, padahal qty item batal sudah dilepas.
  if (po.po_status === "closed" && !isModeratorMode) {
    if (
      blocks(
        "PO sudah CLOSED (ada item yang dibatalkan). Revisi dengan approval diulang mengembalikan PO ke status open; item yang dibatalkan tetap batal.",
      )
    ) {
      return {
        error:
          "PO sudah CLOSED (ada item yang dibatalkan). Hanya moderator yang bisa mengeditnya, dengan opsi approval tidak diulang.",
      };
    }
  }
  if (isModeratorMode && po.po_status === "rejected") {
    if (
      blocks(
        "PO berstatus REJECTED dan approval tidak diulang: isi PO diubah tetapi status tetap rejected (qty PR/SO tidak terpakai).",
      )
    ) {
      return {
        error:
          "PO rejected tidak bisa diedit tanpa approval ulang. Gunakan revisi biasa (approval diulang) atau Moderator Edit untuk mengubah status approval.",
      };
    }
  }
  if (isApproverMode) {
    const access = await checkApproverEditAccess(supabase, po, user.id);
    if (access) return { error: access };
  }
  // Approver tanpa akses harga: harga, pajak, diskon & ongkir dikunci ke
  // nilai di DB (payload diabaikan) dan item baru tidak bisa ditambah.
  const priceLocked = isApproverMode && !hasPriceAccess;
  // PO rejected sudah membebaskan qty PR/SO-nya (bisa sudah di-PO ulang di PO
  // lain), jadi saat dihidupkan lagi lewat revisi, SELURUH qty item wajib
  // lolos cek sisa PR/SO -- tidak ada pengecualian "qty tidak dinaikkan".
  const wasRejected = po.po_status === "rejected";

  const poKode = payload.po_kode?.trim();
  if (!poKode) return { error: "Kode PO wajib diisi." };
  if (poKode !== po.po_kode) {
    const { data: dup } = await supabase
      .from("pos")
      .select("id")
      .eq("po_kode", poKode)
      .neq("id", poId)
      .maybeSingle();
    if (dup) return { error: "Kode PO sudah digunakan. Gunakan kode lain." };
  }
  if (!payload.po_tanggal) return { error: "Tanggal PO wajib diisi." };

  const items = payload.items || [];
  if (items.length === 0) return { error: "PO harus punya minimal 1 item." };

  const poJenisBefore: string = po.po_jenis || "reguler";
  // PO Rekonsil Konsinyasi: item & qty terkunci ke hasil rekonsil (FIFO PR).
  if (poJenisBefore === "konsinyasi") {
    if (
      blocks(
        "PO Rekonsil Konsinyasi diubah manual: item & qty tidak lagi sama dengan hasil Rekonsil (FIFO PR Konsinyasi).",
      )
    ) {
      return {
        error:
          "PO Rekonsil Konsinyasi tidak bisa direvisi. Hapus PO-nya (moderator) lalu buat ulang dari Rekonsil.",
      };
    }
  }

  const { data: currentRows } = await supabase
    .from("po_items")
    .select(PO_ITEM_SELECT)
    .eq("po_id", poId);
  const currentItems = flattenPoItems(currentRows || []);
  const currentById = new Map(currentItems.map((i: any) => [i.id, i]));

  for (const i of items) {
    if (i.po_item_id && !currentById.has(i.po_item_id)) {
      return { error: `Item ${i.part_number} bukan bagian dari PO ini.` };
    }
  }

  // Item yang sudah dibatalkan terkunci: qty-nya = qty diterima dan sisa
  // batalnya sudah dikembalikan ke PR/SO. Nilainya selalu diambil dari DB
  // (payload diabaikan, mis. vendor tunggal yang diterapkan ke semua item),
  // dan kalau tidak terkirim dari form (qty 0) tetap dipertahankan.
  // Override moderator: item batal boleh diubah (peringatan).
  const lockedIds = new Set<number>(
    currentItems.filter((i: any) => num(i.qty_cancelled) > 0).map((i: any) => i.id),
  );
  for (const id of lockedIds) {
    const cur: any = currentById.get(id);
    const idx = items.findIndex((i) => i.po_item_id === id);
    if (override) {
      const sent = idx >= 0 ? items[idx] : null;
      if (
        sent &&
        (num(sent.qty) !== num(cur.qty) ||
          num(sent.harga) !== num(cur.harga) ||
          (sent.vendor_id ?? null) !== (cur.vendor_id ?? null))
      ) {
        warnings.push(
          `Item ${cur.part_number} sudah dibatalkan ${num(cur.qty_cancelled)} ${cur.satuan || ""} — nilainya tetap diubah (qty batal tidak berubah; gunakan "Pulihkan" di detail PO untuk memulihkan qty batal).`,
        );
      }
      continue;
    }
    const locked: PoRevisionItemInput = {
      po_item_id: id,
      part_id: cur.part_id,
      part_number: cur.part_number,
      part_name: cur.part_name,
      satuan: cur.satuan,
      qty: num(cur.qty),
      harga: num(cur.harga),
      vendor_id: cur.vendor_id ?? null,
      mr_id: cur.mr_id ?? null,
      pr_item_id: cur.pr_item_id ?? null,
      pr_id: cur.pr_id ?? null,
      so_item_id: cur.so_item_id ?? null,
      item_ppn_rate: num(cur.item_ppn_rate),
      item_pph_type: cur.item_pph_type || null,
      item_pph_rate: num(cur.item_pph_rate),
    };
    if (idx >= 0) items[idx] = locked;
    else items.push(locked);
  }
  if (!override && items.every((i) => i.po_item_id && lockedIds.has(i.po_item_id))) {
    return { error: "PO harus punya minimal 1 item aktif." };
  }

  if (priceLocked) {
    if (items.some((i) => !i.po_item_id)) {
      return {
        error:
          "Approver tanpa akses harga tidak bisa menambah item baru (harga wajib diisi). Minta purchasing untuk menambah item.",
      };
    }
    for (const i of items) {
      const cur: any = currentById.get(i.po_item_id as number);
      if (!cur) continue;
      i.harga = num(cur.harga);
      i.item_ppn_rate = num(cur.item_ppn_rate);
      i.item_pph_type = cur.item_pph_type || null;
      i.item_pph_rate = num(cur.item_pph_rate);
    }
    for (const k of PRICE_HEADER_KEYS) (payload as any)[k] = po[k];
  }

  // Item batal (qty boleh 0 = sudah tidak ada sisa) dikecualikan dari cek > 0.
  if (
    items.some(
      (i) =>
        !Number.isInteger(Number(i.qty)) ||
        Number(i.qty) < 0 ||
        (Number(i.qty) === 0 && !(i.po_item_id && lockedIds.has(i.po_item_id))),
    )
  ) {
    return { error: "Qty item harus bilangan bulat lebih dari 0." };
  }

  // PO Outstanding (import ERP) boleh punya harga 0 apa adanya dari ERP.
  const hargaOk = (h: number) => (po.po_is_outstanding ? h >= 0 : h > 0);
  const activeItems = items.filter((i) => !(i.po_item_id && lockedIds.has(i.po_item_id)));
  const noVendor = activeItems.filter((i) => !i.vendor_id);
  const noHarga = activeItems.filter((i) => !hargaOk(i.harga));
  if (noVendor.length > 0 || noHarga.length > 0) {
    if (!override) {
      return {
        error: `Vendor, qty, dan harga wajib diisi untuk semua item: ${[...noVendor, ...noHarga]
          .map((i) => i.part_number)
          .filter((v, idx, arr) => arr.indexOf(v) === idx)
          .join(", ")}`,
      };
    }
    if (noVendor.length > 0)
      warnings.push(`Item tanpa vendor: ${noVendor.map((i) => i.part_number).join(", ")}.`);
    if (noHarga.length > 0)
      warnings.push(`Item dengan harga 0: ${noHarga.map((i) => i.part_number).join(", ")}.`);
  }

  const keptIds = new Set(items.map((i) => i.po_item_id).filter(Boolean) as number[]);
  const removed = currentItems.filter((i: any) => !keptIds.has(i.id));
  const newItems = items.filter((i) => !i.po_item_id);

  // Sumber item baru (2026-12-10: satu PO boleh campur PR, Non-PR, SO).
  // Item lama: link (PR/SO/barang) diambil dari DB, yang bisa diubah cuma
  // qty, harga, vendor, pajak.
  for (const i of newItems) {
    if (i.so_item_id && (i.pr_item_id || i.mr_id || i.pr_id)) {
      return { error: `Item ${i.part_number} tidak boleh berasal dari PR dan SO sekaligus.` };
    }
    if (!i.part_id) return { error: "Barang wajib dipilih untuk semua item." };
    if (poItemSource(i) === "non_pr" && (i.mr_id || i.pr_id)) {
      return {
        error: `Item Non-PR ${i.part_number} tidak boleh membawa referensi PR. Gunakan fitur Hubungkan ke PR di detail PO.`,
      };
    }
  }

  // Qty yang masih di RI menunggu approval (belum masuk qty_received).
  const pendingRi = await fetchPoItemPendingReceiveQty(
    supabase,
    currentItems.map((i: any) => i.id),
  );

  // Guard item yang dihapus: tidak boleh sudah diterima / dipakai dokumen lain.
  // Override moderator: item yang sudah ada barang diterima / RI menunggu
  // approval / Job Costing TIDAK dihapus (stok & RI tetap konsisten), tapi
  // sisa qty-nya dibatalkan -- qty = diterima + RI pending, selisih ke
  // qty_cancelled (sama seperti fitur Batal Item).
  const softCancels: { item: any; keepQty: number; cancelQty: number }[] = [];
  let hardRemoved: any[] = removed;
  if (removed.length > 0) {
    const removedIds = removed.map((i: any) => i.id);
    const [{ data: riRefs }, { data: jcRefs }, { data: linkRefs }] = await Promise.all([
      supabase.from("receive_items").select("po_item_id").in("po_item_id", removedIds),
      supabase.from("job_costing_items").select("po_item_id").in("po_item_id", removedIds),
      supabase.from("po_item_pr_links").select("po_item_id").in("po_item_id", removedIds),
    ]);
    const refSet = (rows: any[] | null) =>
      new Set<number>((rows || []).map((r: any) => Number(r.po_item_id)));
    const riSet = refSet(riRefs);
    const jcSet = refSet(jcRefs);
    const linkSet = refSet(linkRefs);
    if (!override) {
      const received = removed.find((i: any) => num(i.qty_received) > 0);
      if (received) {
        return {
          error: `Item ${received.part_number} sudah ada barang diterima (${received.qty_received}), tidak bisa dihapus.`,
        };
      }
      const blocker = (set: Set<number>, what: string) => {
        const item = removed.find((i: any) => set.has(i.id));
        return item ? `Item ${item.part_number} sudah dipakai ${what}, tidak bisa dihapus.` : null;
      };
      const msg =
        blocker(riSet, "dokumen Receive Item") ||
        blocker(jcSet, "Job Costing") ||
        blocker(linkSet, "link PR (Hubungkan ke PR) — hapus link-nya dulu");
      if (msg) return { error: msg };
    } else {
      hardRemoved = [];
      for (const it of removed) {
        const keepQty = num(it.qty_received) + (pendingRi.get(it.id) || 0);
        if (keepQty > 0 || jcSet.has(it.id)) {
          const cancelQty = Math.max(0, num(it.qty) - keepQty);
          softCancels.push({ item: it, keepQty, cancelQty });
          warnings.push(
            `Item ${it.part_number} sudah ada barang diterima / RI (${keepQty} ${it.satuan || ""}) — tidak dihapus; sisa ${cancelQty} dibatalkan (qty jadi ${keepQty}).`,
          );
          if (linkSet.has(it.id))
            warnings.push(
              `Item ${it.part_number} punya link ke PR (Hubungkan ke PR) — qty link tidak disesuaikan otomatis, periksa di detail PO.`,
            );
        } else {
          hardRemoved.push(it);
          if (riSet.has(it.id))
            warnings.push(
              `Item ${it.part_number} dirujuk RI yang ditolak — rujukan item PO di RI tersebut dikosongkan.`,
            );
          if (linkSet.has(it.id))
            warnings.push(`Item ${it.part_number} dihapus beserta link ke PR-nya.`);
        }
      }
    }
  }

  // Guard qty item lama: tidak boleh di bawah qty yang sudah diterima +
  // qty di RI yang masih menunggu approval (kalau tidak, RI itu nanti
  // memposting penerimaan melebihi qty PO).
  for (const i of items) {
    if (!i.po_item_id) continue;
    const cur = currentById.get(i.po_item_id);
    const received = num(cur.qty_received);
    const floor = received + (pendingRi.get(i.po_item_id) || 0);
    if (i.qty < floor) {
      const msg =
        i.qty < received
          ? `Qty ${cur.part_number} (${i.qty}) di bawah qty yang sudah diterima (${received}) — penerimaan tercatat melebihi qty PO.`
          : `Qty ${cur.part_number} (${i.qty}) di bawah qty diterima + RI yang menunggu approval (${floor}) — RI tersebut akan menerima melebihi qty PO.`;
      if (blocks(msg)) {
        return {
          error: `Qty ${cur.part_number} tidak boleh di bawah qty yang sudah diterima + RI yang menunggu approval (${floor}).`,
        };
      }
    }
  }

  // Guard sisa qty PR (tanpa menghitung PO ini sendiri). Item lama yang
  // qty-nya tidak dinaikkan tetap lolos walau datanya legacy melebihi sisa.
  const effPrItemId = (i: PoRevisionItemInput) =>
    i.po_item_id ? currentById.get(i.po_item_id)?.pr_item_id : i.pr_item_id;
  const allPrItemIds = items
    .map(effPrItemId)
    .filter((id): id is number => Boolean(id));
  const prItemIds = Array.from(new Set(allPrItemIds));
  if (prItemIds.length !== allPrItemIds.length) {
    if (blocks("Item PR yang sama muncul lebih dari sekali di PO ini.")) {
      return { error: "Item PR yang sama tidak boleh muncul dua kali di PO." };
    }
  }
  if (prItemIds.length > 0) {
    const [{ data: prItemRows }, converted] = await Promise.all([
      supabase
        .from("pr_items")
        .select("id, pr_id, mr_id, qty, status, prs!inner(pr_kode, pr_status)")
        .in("id", prItemIds),
      fetchPrItemConvertedQty(supabase, prItemIds, { excludePoId: poId }),
    ]);
    const prItemRowById = new Map((prItemRows || []).map((r: any) => [r.id, r]));
    // Dijumlah per item PR (baris ganda hasil override tidak lolos satu-satu).
    const usedInThisPo = new Map<number, number>();
    for (const i of items) {
      const prItemId = effPrItemId(i);
      if (!prItemId) continue;
      const pri: any = prItemRowById.get(prItemId);
      if (!pri) {
        if (!i.po_item_id) return { error: `Item PR ${i.part_number} tidak ditemukan.` };
        continue;
      }
      // Lineage item baru diambil dari DB, bukan payload.
      if (!i.po_item_id) {
        i.pr_id = pri.pr_id;
        i.mr_id = pri.mr_id;
      }
      const prInfo = Array.isArray(pri.prs) ? pri.prs[0] : pri.prs;
      const isNewLink = !i.po_item_id || wasRejected;
      if (isNewLink) {
        if (prInfo?.pr_status !== "approved") {
          const msg = `PR ${prInfo?.pr_kode || ""} untuk item ${i.part_number} tidak berstatus approved (status: ${prInfo?.pr_status}).`;
          if (blocks(msg)) return { error: msg };
        }
        if (isPrItemRejected(pri)) {
          if (blocks(`Item ${i.part_number} ditolak approver PR ${prInfo?.pr_kode || ""}.`)) {
            return { error: `Item ${i.part_number} ditolak approver PR, tidak bisa di-PO.` };
          }
        }
      }
      const used = usedInThisPo.get(prItemId) || 0;
      usedInThisPo.set(prItemId, used + num(i.qty));
      const remaining = Math.max(0, num(pri.qty) - (converted.get(prItemId) || 0) - used);
      const original =
        i.po_item_id && !wasRejected ? num(currentById.get(i.po_item_id).qty) : 0;
      if (i.qty > remaining && i.qty > original) {
        const msg = `Qty ${i.part_number} (${i.qty}) melebihi sisa PR ${prInfo?.pr_kode || ""} yang bisa dikonversi (sisa ${remaining}).`;
        if (blocks(msg)) {
          return {
            error: `Qty ${i.part_number} melebihi sisa yang bisa dikonversi dari PR (sisa ${remaining}).`,
          };
        }
      }
    }
  }

  // Guard sisa qty SO (tanpa menghitung PO ini sendiri). PO boleh merujuk
  // banyak SO (2026-11-18) dan campur dengan item PR / Non-PR (2026-12-10);
  // item lama tetap terikat ke item SO-nya.
  const soIdsBefore = await fetchPoSoIds(supabase, poId);
  let soIdsAfter: number[] = [];
  const effSoItemId = (i: PoRevisionItemInput): number | null => {
    const id = i.po_item_id ? currentById.get(i.po_item_id)?.so_item_id : i.so_item_id;
    return id ? Number(id) : null;
  };
  const soLines = items.filter((i) => effSoItemId(i));
  if (soLines.length > 0) {
    const soItemIds = Array.from(new Set(soLines.map((i) => effSoItemId(i)!)));
    const { data: soItemRows } = await supabase
      .from("so_reguler_items")
      .select("id, qty, part_id, so_id, so_reguler(id, so_kode, so_status)")
      .in("id", soItemIds);
    const soItems = new Map<number, any>(
      (soItemRows || []).map((r: any) => [Number(r.id), r]),
    );
    const soOf = (r: any) => (Array.isArray(r?.so_reguler) ? r.so_reguler[0] : r?.so_reguler);
    for (const i of soLines) {
      const row = soItems.get(effSoItemId(i)!);
      const so = soOf(row);
      if (!row || !so) return { error: `Item SO untuk ${i.part_number} tidak ditemukan.` };
      if (!i.po_item_id) {
        if (so.so_status === "cancelled" || so.so_status === "completed") {
          const what = so.so_status === "cancelled" ? "dibatalkan" : "selesai";
          if (blocks(`SO ${so.so_kode} sudah ${what}, item ${i.part_number} tetap ditambahkan.`)) {
            return {
              error: `SO ${so.so_kode} sudah ${what}, item ${i.part_number} tidak bisa ditambahkan.`,
            };
          }
        }
        if (Number(row.part_id) !== Number(i.part_id)) {
          const msg = `Barang ${i.part_number} tidak sama dengan item SO ${so.so_kode}.`;
          if (blocks(msg)) return { error: msg };
        }
      }
    }
    const fulfillment = await fetchSoItemFulfillment(supabase, soItemIds, {
      excludePoId: poId,
    });
    // Dijumlah per item SO (baris ganda tidak boleh lolos satu per satu).
    const totals = new Map<number, { qty: number; original: number; part: string }>();
    for (const i of soLines) {
      const id = effSoItemId(i)!;
      const t = totals.get(id) || { qty: 0, original: 0, part: i.part_number };
      t.qty += num(i.qty);
      t.original += i.po_item_id && !wasRejected ? num(currentById.get(i.po_item_id).qty) : 0;
      totals.set(id, t);
    }
    for (const [id, t] of totals) {
      const row = soItems.get(id);
      const { sisaPo } = computeSoItemRemaining(num(row.qty), fulfillment.get(id));
      if (t.qty > sisaPo && t.qty > t.original) {
        const msg = `Qty ${t.part} (SO ${soOf(row).so_kode}) melebihi sisa SO yang belum di-PO/DO (sisa ${sisaPo}).`;
        if (blocks(msg)) return { error: msg };
      }
    }
    // SO utama dipertahankan selama masih dipakai item; kalau tidak, SO
    // pertama yang tersisa.
    const used = new Set(Array.from(soItems.values()).map((r: any) => Number(soOf(r).id)));
    soIdsAfter = [
      ...(po.so_id && used.has(Number(po.so_id)) ? [Number(po.so_id)] : []),
      ...soLines.map((i) => Number(soOf(soItems.get(effSoItemId(i)!)).id)),
    ].filter((id, idx, arr) => arr.indexOf(id) === idx);
  }
  // Item SO yang dipertahankan lewat batal sisa (override) tetap mengikat SO.
  for (const c of softCancels) {
    if (!c.item.so_item_id) continue;
    const { data: row } = await supabase
      .from("so_reguler_items")
      .select("so_id")
      .eq("id", c.item.so_item_id)
      .maybeSingle();
    if (row?.so_id && !soIdsAfter.includes(Number(row.so_id))) soIdsAfter.push(Number(row.so_id));
  }

  // Gudang / lokasi PO (pos.cabang_id): RI item SO dikunci ke sini. Diisi
  // kalau belum ada; menggantinya cuma moderator (peringatan).
  let nextCabangId: number | null = po.cabang_id ?? null;
  const wantCabang = payload.cabang_id ? Number(payload.cabang_id) : null;
  if (wantCabang && wantCabang !== Number(po.cabang_id)) {
    if (!po.cabang_id) nextCabangId = wantCabang;
    else if (
      blocks(
        "Gudang / lokasi PO diubah — RI berikutnya untuk item SO dikunci ke gudang baru; RI yang sudah ada tidak ikut pindah.",
      )
    ) {
      return { error: "Gudang penerima / lokasi PO tidak bisa diubah saat edit." };
    } else nextCabangId = wantCabang;
  }
  if (soLines.length > 0 && !nextCabangId) {
    if (blocks("PO berisi item SO tetapi belum punya gudang penerima.")) {
      return { error: "PO berisi item SO wajib punya gudang penerima. Pilih gudang penerima." };
    }
  }

  // Revisi: approval diulang dari awal -- step pertama (editor) approved +
  // TTD, sisanya dipaksa pending supaya payload client tidak bisa melompati
  // approval. Edit approver: approval & status PO tetap seperti di DB.
  let approvals: any[];
  let newStatus: string;
  if (keepApproval) {
    approvals = po.approvals || [];
    newStatus = po.po_status;
  } else {
    approvals = (payload.approvals || []).map((a: any, idx: number) =>
      idx === 0
        ? a
        : { ...a, status: "pending", processed_at: null, signature_url: null, notes: null, snapshot: null },
    );
    const allApproved = approvals.every((a: any) => a.status === "approved");
    newStatus = approvals.length === 0 || allApproved ? "approved" : "open";
  }
  // Sisa item dibatalkan lewat override -> PO closed (sama seperti Batal Item).
  if (softCancels.some((c) => c.cancelQty > 0) && ["approved", "completed"].includes(newStatus)) {
    newStatus = "closed";
  }

  // Semua peringatan override wajib dikonfirmasi moderator dulu.
  if (override && warnings.length > 0 && !payload.acknowledge_warnings) {
    return { needsConfirmation: true, warnings };
  }

  const snapshotBefore = buildPoRevisionSnapshot(po, currentItems);

  // ---- Mutasi ----
  if (hardRemoved.length > 0) {
    const { error } = await supabase
      .from("po_items")
      .delete()
      .in("id", hardRemoved.map((i: any) => i.id))
      .eq("po_id", poId);
    if (error) return { error: `Gagal hapus item: ${error.message}` };
  }
  if (softCancels.length > 0) {
    const now = new Date().toISOString();
    const cancelBy = myProfile?.nama || user.email || "User";
    for (const c of softCancels) {
      if (c.cancelQty <= 0) continue;
      const { error } = await supabase
        .from("po_items")
        .update({
          qty: c.keepQty,
          qty_cancelled: num(c.item.qty_cancelled) + c.cancelQty,
          cancel_reason: `Dihapus moderator saat edit PO: ${reason}`,
          cancelled_by: user.id,
          cancelled_by_nama: cancelBy,
          cancelled_at: now,
        })
        .eq("id", c.item.id)
        .eq("po_id", poId);
      if (error) return { error: `Gagal membatalkan item ${c.item.part_number}: ${error.message}` };
    }
  }
  for (const i of items) {
    if (!i.po_item_id) continue;
    const cur = currentById.get(i.po_item_id);
    const tax = itemTaxColumns(i);
    if (
      num(cur.qty) === i.qty &&
      num(cur.harga) === i.harga &&
      cur.vendor_id === i.vendor_id &&
      num(cur.item_ppn_rate) === tax.item_ppn_rate &&
      (cur.item_pph_type || null) === tax.item_pph_type &&
      num(cur.item_pph_rate) === tax.item_pph_rate
    )
      continue;
    const { error } = await supabase
      .from("po_items")
      .update({ qty: i.qty, harga: i.harga, vendor_id: i.vendor_id, ...tax })
      .eq("id", i.po_item_id)
      .eq("po_id", poId);
    if (error) return { error: `Gagal update item ${i.part_number}: ${error.message}` };
  }
  if (newItems.length > 0) {
    const { error } = await supabase.from("po_items").insert(
      newItems.map((i) => ({
        po_id: poId,
        mr_id: i.mr_id ?? null,
        pr_item_id: i.pr_item_id ?? null,
        so_item_id: i.so_item_id ?? null,
        part_id: i.part_id,
        part_number: i.part_number,
        part_name: i.part_name,
        satuan: i.satuan,
        qty: i.qty,
        harga: i.harga,
        vendor_id: i.vendor_id,
        ...itemTaxColumns(i),
        qty_received: 0,
      })),
    );
    if (error) return { error: `Gagal tambah item: ${error.message}` };
  }

  const { data: afterRows } = await supabase
    .from("po_items")
    .select(PO_ITEM_SELECT)
    .eq("po_id", poId);
  const afterItems = flattenPoItems(afterRows || []);

  const allReceived = afterItems.every((i: any) => num(i.qty_received) >= num(i.qty));
  const someReceived = afterItems.some((i: any) => num(i.qty_received) > 0);
  const receiveStatus = allReceived ? "complete" : someReceived ? "partial" : "pending";

  // Jenis PO diturunkan ulang dari item (PO Outstanding & Konsinyasi tetap).
  const poJenis: string =
    poJenisBefore === "konsinyasi" || po.po_is_outstanding
      ? poJenisBefore
      : derivePoJenis(afterItems);
  const hasNonPrItems = afterItems.some((i: any) => poItemSource(i) === "non_pr");

  // pr_id header = PR pertama (referensi tampilan lama), sama seperti create.
  const firstPrId =
    afterItems.find((i: any) => i.pr_id)?.pr_id ??
    (po.po_is_outstanding || poJenis !== "reguler" ? null : po.pr_id);

  const nextRevision = await nextPoRevisionNo(supabase, po);
  const headerPatch: Record<string, any> = {
    po_kode: poKode,
    po_jenis: poJenis,
    pr_id: firstPrId,
    so_id: soIdsAfter[0] ?? null,
    cabang_id: nextCabangId,
    po_tanggal: payload.po_tanggal,
    po_estimasi: payload.po_estimasi || null,
    po_payment_term: payload.po_payment_term || null,
    po_keterangan: payload.po_keterangan || null,
    po_currency: normalizePoCurrency(payload.po_currency),
    po_tax_mode: normalizePoTaxMode(payload.po_tax_mode),
    po_harga_termasuk_pajak: payload.po_harga_termasuk_pajak ?? false,
    po_ppn_mode: payload.po_ppn_mode ?? "percent",
    po_ppn_rate: payload.po_ppn_rate ?? 0,
    po_ppn_amount: payload.po_ppn_amount ?? 0,
    po_diskon_mode: payload.po_diskon_mode ?? "percent",
    po_diskon_value: payload.po_diskon_value ?? 0,
    po_ongkir: payload.po_ongkir ?? 0,
    po_pph_type: payload.po_pph_type || null,
    po_pph_mode: payload.po_pph_mode ?? "percent",
    po_pph_rate: payload.po_pph_type ? (payload.po_pph_rate ?? 0) : 0,
    po_pph_amount: payload.po_pph_type ? (payload.po_pph_amount ?? 0) : 0,
    po_pr_referensi: po.po_is_outstanding
      ? po.po_pr_referensi
      : hasNonPrItems
        ? payload.po_pr_referensi?.trim() || null
        : null,
    approvals,
    po_status: newStatus,
    po_receive_status: receiveStatus,
    po_revision: nextRevision,
  };
  const { error: headerErr } = await supabase.from("pos").update(headerPatch).eq("id", poId);
  if (headerErr) return { error: headerErr.message };

  // Progres konversi PR (lama & baru) + status SO.
  const involvedPrIds = Array.from(
    new Set(
      [...currentItems, ...afterItems].map((i: any) => i.pr_id).filter(Boolean) as number[],
    ),
  );
  for (const prId of involvedPrIds) {
    await applyPrConversionStatus(supabase, prId);
  }
  // PO tanpa step approval tersisa langsung approved -> bisa langsung
  // completed kalau penerimaannya sudah penuh. PR sumber (yang mungkin
  // completed) dievaluasi ulang: qty PO yang naik / PO yang kembali open
  // berarti PR belum selesai.
  // Edit moderator bisa terjadi di PO completed/closed: qty yang naik
  // mengembalikan completed -> approved (closed tetap closed).
  if (["approved", "completed", "closed"].includes(newStatus))
    await syncPoReceiveAndCompletion(supabase, poId);
  for (const prId of involvedPrIds) {
    await applyPrCompletionStatus(supabase, prId);
  }
  // SO yang dilepas dari PO juga disegarkan (qty-nya bebas lagi).
  const touchedSoIds = Array.from(new Set([...soIdsBefore, ...soIdsAfter]));
  if (touchedSoIds.length > 0) await refreshSoStatuses(supabase, touchedSoIds);

  // Riwayat.
  const snapshotAfter = buildPoRevisionSnapshot({ ...po, ...headerPatch }, afterItems);
  const changes: PoRevisionChanges = diffPoRevision(snapshotBefore, snapshotAfter);
  if (warnings.length > 0) changes.override_warnings = warnings;
  const summary = [
    summarizePoRevision(changes),
    poJenis !== poJenisBefore ? `jenis PO ${poJenisBefore} → ${poJenis}` : null,
    warnings.length > 0 ? `override moderator (${warnings.length} peringatan)` : null,
  ]
    .filter(Boolean)
    .join("; ");
  const editorName = myProfile?.nama || user.email || "User";
  const { error: logErr } = await supabase.from("po_revisions").insert({
    po_id: poId,
    revision_no: nextRevision,
    edited_by: user.id,
    edited_by_nama: editorName,
    edited_by_role: editorRole,
    reason,
    summary,
    changes,
    snapshot_before: snapshotBefore,
    snapshot_after: snapshotAfter,
    revision_kind: isApproverMode
      ? "edit_approver"
      : isModeratorMode
        ? "edit_moderator"
        : "revisi",
    approval_reset: !keepApproval,
  });
  if (logErr) console.error("Gagal mencatat po_revisions:", logErr.message);

  // Edit moderator (atau override moderator) juga muncul di panel "Riwayat
  // Moderator Edit".
  let modLogErr: string | null = null;
  if (isModeratorMode || warnings.length > 0) {
    const { error } = await supabase.from("moderator_edit_logs").insert({
      doc_type: "po",
      doc_id: poId,
      user_id: user.id,
      user_nama: editorName,
      summary: `Moderator edit isi PO (Rev. ${nextRevision}, approval ${keepApproval ? "tidak diulang" : "diulang"}): ${summary}. Alasan: ${reason}`,
      changes: {
        action: keepApproval ? "po_edit_keep_approval" : "po_edit_override",
        revision_no: nextRevision,
        override_warnings: warnings,
      },
    });
    modLogErr = error?.message || null;
    if (modLogErr) console.error("Gagal mencatat moderator_edit_logs:", modLogErr);
  }
  const historyWarning =
    logErr || modLogErr
      ? `PO tersimpan, tetapi riwayat gagal dicatat: ${[logErr?.message, modLogErr].filter(Boolean).join("; ")}`
      : undefined;

  revalidatePath("/po");
  revalidatePath(`/po/${poId}`);
  revalidatePath("/pr");
  revalidatePath("/receive");
  if (touchedSoIds.length > 0) revalidatePath("/so-reguler/so");

  if (keepApproval) {
    // Approval tidak diulang: cukup kabari PIC + approver lain bahwa isi PO
    // berubah (bukan permintaan approval baru).
    const recipients = new Set<string>();
    if (po.po_pic_id) recipients.add(po.po_pic_id);
    for (const a of approvals) {
      const uid = a?.userid || a?.user_id;
      if (uid) recipients.add(uid);
    }
    recipients.delete(user.id);
    for (const uid of recipients) {
      createNotification({
        userId: uid,
        type: "general",
        title: `PO diedit ${isModeratorMode ? "moderator" : "approver"} (Rev. ${nextRevision})`,
        message: `PO ${poKode} diedit oleh ${editorName}: ${reason}. Perubahan: ${summary}. Approval tidak diulang.`,
        documentType: "PO",
        documentId: poId,
        documentUrl: `/po/${poId}`,
        metadata: { document_number: poKode, revision_no: nextRevision },
      }).catch(console.error);
    }
    return { success: true, revision: nextRevision, warning: historyWarning, overrideWarnings: warnings };
  }

  // Notifikasi: approver yang pending + PIC PO (kalau bukan editornya sendiri).
  notifyApprovers(approvals, "PO", poId, poKode, `/po/${poId}`).catch(console.error);
  if (po.po_pic_id && po.po_pic_id !== user.id) {
    createNotification({
      userId: po.po_pic_id,
      type: "general",
      title: `PO direvisi (Rev. ${nextRevision})`,
      message: `PO ${poKode} direvisi oleh ${editorName}: ${reason}. Approval diulang dari awal.`,
      documentType: "PO",
      documentId: poId,
      documentUrl: `/po/${poId}`,
      metadata: { document_number: poKode, revision_no: nextRevision },
    }).catch(console.error);
  }

  return { success: true, revision: nextRevision, warning: historyWarning, overrideWarnings: warnings };
}

export async function getPoRevisions(poId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("po_revisions")
    .select(
      "id, revision_no, edited_by, edited_by_nama, edited_by_role, reason, summary, changes, snapshot_before, revision_kind, approval_reset, created_at",
    )
    .eq("po_id", poId)
    .order("revision_no", { ascending: false });
  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}

function num(v: any) {
  return Number(v) || 0;
}

/**
 * Syarat edit PO oleh approver: user ada di jalur approval (bukan step
 * pertama/pembuat), PO masih open/approved, bukan PO Rekonsil Konsinyasi, dan
 * belum ada Receive Item (RI rejected tidak dihitung). Mengembalikan pesan
 * error atau null kalau boleh.
 */
async function checkApproverEditAccess(
  supabase: any,
  po: any,
  userId: string,
): Promise<string | null> {
  if (!isPoApprover(po.approvals, userId)) {
    return "Anda bukan approver PO ini.";
  }
  if (!(PO_APPROVER_EDITABLE_STATUSES as readonly string[]).includes(po.po_status)) {
    return `PO berstatus ${po.po_status}, tidak bisa diedit approver.`;
  }
  if (po.po_jenis === "konsinyasi") {
    return "PO Rekonsil Konsinyasi tidak bisa diedit.";
  }
  const { count } = await supabase
    .from("receives")
    .select("id", { count: "exact", head: true })
    .eq("po_id", po.id)
    .neq("ri_status", "rejected");
  if (count && count > 0) {
    return "PO sudah memiliki dokumen Receive Item, tidak bisa diedit approver lagi.";
  }
  return null;
}

/**
 * Hak edit PO untuk user yang login -- dipakai halaman detail (tombol Edit)
 * dan form edit (mode revisi vs mode approver).
 */
export async function getPoEditAccess(poId: number): Promise<{
  // "moderator" = hanya edit tanpa approval ulang (PO CLOSED).
  mode: "revisi" | "approver" | "moderator" | null;
  priceLocked: boolean;
  // Moderator boleh memilih "pertahankan approval" (mode "moderator").
  canKeepApproval?: boolean;
  // Moderator: semua batasan jadi peringatan (override), lihat
  // revisePurchaseOrder.
  isModerator?: boolean;
  reason?: string;
}> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { mode: null, priceLocked: true, reason: "Session expired." };

  const [{ data: profile }, { data: po }] = await Promise.all([
    supabase.from("profiles").select("id, user_roles(roles(name))").eq("id", user.id).single(),
    supabase
      .from("pos")
      .select("id, po_status, po_jenis, approvals")
      .eq("id", poId)
      .maybeSingle(),
  ]);
  if (!po) return { mode: null, priceLocked: true, reason: "PO tidak ditemukan." };
  const roleNames: string[] = ((profile as any)?.user_roles || [])
    .map((ur: any) => (Array.isArray(ur.roles) ? ur.roles[0]?.name : ur.roles?.name))
    .filter(Boolean);
  const hasPriceAccess = canRevisePO(roleNames);
  const isModerator = roleNames.includes("moderator");
  // Moderator override: semua PO (termasuk rejected / konsinyasi / closed)
  // bisa diedit, batasannya jadi peringatan.
  const canKeepApproval = isModerator;

  if (po.po_status === "closed") {
    if (isModerator) {
      return { mode: "moderator", priceLocked: false, canKeepApproval: true, isModerator: true };
    }
    return {
      mode: null,
      priceLocked: !hasPriceAccess,
      reason: "PO sudah CLOSED (ada item yang dibatalkan), tidak bisa diedit lagi.",
    };
  }
  if (isPoApprover(po.approvals, user.id) && !isModerator) {
    const blocked = await checkApproverEditAccess(supabase, po, user.id);
    if (!blocked) return { mode: "approver", priceLocked: !hasPriceAccess };
    if (!hasPriceAccess) return { mode: null, priceLocked: true, reason: blocked };
  }
  if (hasPriceAccess) return { mode: "revisi", priceLocked: false, canKeepApproval, isModerator };
  return {
    mode: null,
    priceLocked: true,
    reason: "Hanya approver PO, purchasing, atau moderator yang dapat mengedit PO.",
  };
}
