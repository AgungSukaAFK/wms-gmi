"use server";

// Pembatalan item PO & status progres per barang.
// Aturan lengkap: lib/po-item-status.ts.

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import {
  applyPrCompletionStatus,
  applyPrConversionStatus,
  fetchPoItemPendingReceiveQty,
  fetchPoSourcePrIds,
  syncPoReceiveAndCompletion,
} from "@/lib/procurement-status";
import {
  computeSoItemRemaining,
  fetchPoSoIds,
  fetchSoItemFulfillment,
  refreshSoStatuses,
} from "@/lib/so-reguler";
import { fetchPrItemConvertedQty, isPrItemRejected } from "@/lib/pr-po-coverage";
import {
  PO_ITEM_SELECT,
  buildPoRevisionSnapshot,
  diffPoRevision,
  flattenPoItems,
  nextPoRevisionNo,
} from "@/lib/po-revision";
import {
  PO_CANCELLABLE_STATUSES,
  canManagePoItems,
} from "@/lib/po-item-status";
import { createNotification } from "@/services/notification-actions";

const num = (v: any) => Number(v) || 0;

async function loadActor(supabase: any) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: profile } = await supabase
    .from("profiles")
    .select("id, nama, email, user_roles(roles(name))")
    .eq("id", user.id)
    .single();
  const roleNames: string[] = ((profile as any)?.user_roles || [])
    .map((ur: any) => (Array.isArray(ur.roles) ? ur.roles[0]?.name : ur.roles?.name))
    .filter(Boolean);
  return {
    id: user.id as string,
    nama: (profile?.nama || user.email || "User") as string,
    roleNames,
  };
}

function actorRole(roleNames: string[]) {
  if (roleNames.includes("purchasing")) return "purchasing";
  if (roleNames.includes("moderator")) return "moderator";
  return "approver";
}

/** Aksi moderator juga muncul di panel "Riwayat Moderator Edit". */
async function logModeratorAction(
  supabase: any,
  actor: { id: string; nama: string; roleNames: string[] },
  poId: number,
  summary: string,
  changes: Record<string, any>,
) {
  if (!actor.roleNames.includes("moderator")) return null;
  const { error } = await supabase.from("moderator_edit_logs").insert({
    doc_type: "po",
    doc_id: poId,
    user_id: actor.id,
    user_nama: actor.nama,
    summary,
    changes,
  });
  return error?.message || null;
}

/**
 * Batalkan item PO (PO sudah full approved). Sisa qty yang belum diterima
 * dibatalkan: po_items.qty turun ke qty_received, selisihnya dicatat di
 * qty_cancelled, dan qty itu otomatis kembali ke PR/SO sumber (semua rumus
 * sisa membaca po_items.qty). PO langsung berstatus 'closed'; item lain yang
 * masih aktif tetap bisa diterima lewat RI.
 */
export async function cancelPoItem(poItemId: number, reason: string) {
  const supabase = await createClient();
  const actor = await loadActor(supabase);
  if (!actor) return { error: "Session expired." };

  const note = reason?.trim();
  if (!note) return { error: "Alasan pembatalan wajib diisi." };

  const { data: item } = await supabase
    .from("po_items")
    .select("id, po_id, part_number, part_name, satuan, qty, qty_received, qty_cancelled")
    .eq("id", poItemId)
    .maybeSingle();
  if (!item) return { error: "Item PO tidak ditemukan." };

  const { data: po } = await supabase.from("pos").select("*").eq("id", item.po_id).single();
  if (!po) return { error: "PO tidak ditemukan." };

  if (!canManagePoItems(actor.roleNames, po.approvals, actor.id)) {
    return { error: "Hanya approver PO ini, purchasing, atau moderator yang dapat membatalkan item." };
  }
  if (!(PO_CANCELLABLE_STATUSES as readonly string[]).includes(po.po_status)) {
    return {
      error:
        po.po_status === "open"
          ? "PO belum full approved. Ubah item lewat Edit PO, atau tolak PO-nya."
          : `PO berstatus ${po.po_status}, item tidak bisa dibatalkan.`,
    };
  }
  if (po.po_jenis === "konsinyasi") {
    return { error: "Item PO Rekonsil Konsinyasi tidak bisa dibatalkan." };
  }

  const pending = await fetchPoItemPendingReceiveQty(supabase, [poItemId]);
  if ((pending.get(poItemId) || 0) > 0) {
    return {
      error: `Item ${item.part_number} masih ada di RI yang menunggu approval (${pending.get(poItemId)}). Selesaikan / tolak RI tersebut dulu.`,
    };
  }

  const oldQty = num(item.qty);
  const received = num(item.qty_received);
  const cancelQty = oldQty - received;
  if (cancelQty <= 0) {
    return {
      error: `Item ${item.part_number} sudah diterima penuh / sudah dibatalkan, tidak ada sisa yang bisa dibatalkan.`,
    };
  }

  const { data: beforeRows } = await supabase
    .from("po_items")
    .select(PO_ITEM_SELECT)
    .eq("po_id", po.id);
  const beforeItems = flattenPoItems(beforeRows || []);
  const snapshotBefore = buildPoRevisionSnapshot(po, beforeItems);
  // PR sumber dicatat SEBELUM link PR (PO Non-PR) diubah/dihapus.
  const sourcePrIds = await fetchPoSourcePrIds(supabase, po.id);

  const now = new Date().toISOString();
  // Guard optimistik: qty & qty_received belum berubah sejak dibaca.
  const { data: claimed, error: updErr } = await supabase
    .from("po_items")
    .update({
      qty: received,
      qty_cancelled: num(item.qty_cancelled) + cancelQty,
      cancel_reason: note,
      cancelled_by: actor.id,
      cancelled_by_nama: actor.nama,
      cancelled_at: now,
    })
    .eq("id", poItemId)
    .eq("qty", oldQty)
    .eq("qty_received", received)
    .select("id");
  if (updErr) return { error: updErr.message };
  if (!claimed || claimed.length === 0) {
    return { error: "Item ini baru saja berubah (ada penerimaan / edit lain). Muat ulang halaman." };
  }

  // Link manual PO Non-PR -> PR (qty dalam satuan PR): ikut diperkecil
  // proporsional supaya qty PR yang batal dibebaskan. Batal penuh -> link
  // dihapus (qty_pr wajib > 0).
  const { data: links } = await supabase
    .from("po_item_pr_links")
    .select("id, pr_item_id, qty_pr")
    .eq("po_item_id", poItemId);
  // RLS menolak tanpa error (0 baris) kalau migration policy belum jalan,
  // jadi cek jumlah baris yang benar-benar berubah.
  const linkErrors: string[] = [];
  for (const l of links || []) {
    const scaled = Math.floor(((num(l.qty_pr) * received) / oldQty) * 10000) / 10000;
    const { data: changed, error: linkErr } =
      scaled > 0
        ? await supabase
            .from("po_item_pr_links")
            .update({ qty_pr: scaled })
            .eq("id", l.id)
            .select("id")
        : await supabase.from("po_item_pr_links").delete().eq("id", l.id).select("id");
    if (linkErr || !changed || changed.length === 0) {
      linkErrors.push(linkErr?.message || `link PR #${l.pr_item_id} tidak berubah (izin ditolak)`);
    }
  }
  if (linkErrors.length > 0) console.error("Gagal menyesuaikan po_item_pr_links:", linkErrors);

  const nextRevision = await nextPoRevisionNo(supabase, po);
  const { error: headerErr } = await supabase
    .from("pos")
    .update({ po_status: "closed", po_revision: nextRevision })
    .eq("id", po.id);
  if (headerErr) return { error: headerErr.message };

  // Penerimaan (item batal = qty diterima -> selesai), konversi & completion
  // PR sumber, status SO.
  await syncPoReceiveAndCompletion(supabase, po.id);
  for (const prId of sourcePrIds) {
    await applyPrConversionStatus(supabase, prId);
    await applyPrCompletionStatus(supabase, prId);
  }
  if (po.po_jenis === "so" || po.so_id)
    await refreshSoStatuses(supabase, await fetchPoSoIds(supabase, po.id));

  // Riwayat PO + log status barang.
  const { data: afterRows } = await supabase
    .from("po_items")
    .select(PO_ITEM_SELECT)
    .eq("po_id", po.id);
  const afterItems = flattenPoItems(afterRows || []);
  const snapshotAfter = buildPoRevisionSnapshot(
    { ...po, po_status: "closed", po_revision: nextRevision },
    afterItems,
  );
  const changes = diffPoRevision(snapshotBefore, snapshotAfter);
  const summary = `item ${item.part_number} dibatalkan ${cancelQty} ${item.satuan}; PO menjadi CLOSED`;
  const [{ error: revErr }, { error: logErr }] = await Promise.all([
    supabase.from("po_revisions").insert({
      po_id: po.id,
      revision_no: nextRevision,
      edited_by: actor.id,
      edited_by_nama: actor.nama,
      edited_by_role: actorRole(actor.roleNames),
      reason: note,
      summary,
      changes,
      snapshot_before: snapshotBefore,
      snapshot_after: snapshotAfter,
      revision_kind: "batal_item",
      approval_reset: false,
    }),
    supabase.from("po_item_status_logs").insert({
      po_id: po.id,
      po_item_id: poItemId,
      action: "cancel",
      detail: {
        qty_before: oldQty,
        qty_received: received,
        qty_cancelled: cancelQty,
        links_before: (links || []).map((l: any) => ({
          pr_item_id: l.pr_item_id,
          qty_pr: num(l.qty_pr),
        })),
      },
      note,
      changed_by: actor.id,
      changed_by_nama: actor.nama,
    }),
  ]);
  const modLogErr = await logModeratorAction(supabase, actor, po.id, `Moderator membatalkan ${summary}. Alasan: ${note}`, {
    action: "po_item_cancel",
    po_item_id: poItemId,
    part_number: item.part_number,
    qty_before: oldQty,
    qty_received: received,
    qty_cancelled: cancelQty,
  });
  const historyErrors = [revErr?.message, logErr?.message, modLogErr].filter(Boolean);
  if (historyErrors.length > 0) console.error("Gagal mencatat riwayat batal item PO:", historyErrors);

  // Kabari PIC + approver lain.
  const recipients = new Set<string>();
  if (po.po_pic_id) recipients.add(po.po_pic_id);
  for (const a of po.approvals || []) {
    const uid = a?.userid || a?.user_id;
    if (uid) recipients.add(uid);
  }
  recipients.delete(actor.id);
  for (const uid of recipients) {
    createNotification({
      userId: uid,
      type: "general",
      title: "Item PO dibatalkan — PO Closed",
      message: `${actor.nama} membatalkan ${cancelQty} ${item.satuan} ${item.part_number} di PO ${po.po_kode}: ${note}. PO menjadi CLOSED; item lain yang aktif tetap bisa diterima.`,
      documentType: "PO",
      documentId: po.id,
      documentUrl: `/po/${po.id}`,
      metadata: { document_number: po.po_kode, revision_no: nextRevision },
    }).catch(console.error);
  }

  revalidatePath("/po");
  revalidatePath(`/po/${po.id}`);
  revalidatePath("/pr");
  revalidatePath("/receive");
  if (po.po_jenis === "so" || po.so_id) revalidatePath("/so-reguler/so");
  return {
    success: true,
    cancelledQty: cancelQty,
    warning:
      [
        historyErrors.length > 0
          ? `Riwayat gagal dicatat: ${historyErrors.join("; ")}.`
          : "",
        linkErrors.length > 0
          ? `Link ke PR (PO Non-PR) gagal disesuaikan: ${linkErrors.join("; ")}. Hubungi moderator.`
          : "",
      ]
        .filter(Boolean)
        .join(" ") || undefined,
  };
}

/**
 * Pulihkan item PO yang sudah dibatalkan: sebagian / seluruh qty_cancelled
 * dikembalikan ke po_items.qty sehingga barang itu bisa diterima lagi lewat
 * RI. Qty dicek ulang terhadap sisa PR / SO sumber (qty yang dibatalkan
 * sempat dikembalikan ke sana dan bisa saja sudah di-PO ulang). Kalau tidak
 * ada lagi item batal, PO kembali 'approved' (lalu 'completed' bila semua
 * sudah diterima).
 */
export async function restorePoItem(poItemId: number, qty: number, reason: string) {
  const supabase = await createClient();
  const actor = await loadActor(supabase);
  if (!actor) return { error: "Session expired." };

  const note = reason?.trim();
  if (!note) return { error: "Alasan pemulihan wajib diisi." };

  const { data: item } = await supabase
    .from("po_items")
    .select(
      "id, po_id, part_number, part_name, satuan, qty, qty_received, qty_cancelled, pr_item_id, so_item_id",
    )
    .eq("id", poItemId)
    .maybeSingle();
  if (!item) return { error: "Item PO tidak ditemukan." };

  const { data: po } = await supabase.from("pos").select("*").eq("id", item.po_id).single();
  if (!po) return { error: "PO tidak ditemukan." };

  if (!canManagePoItems(actor.roleNames, po.approvals, actor.id)) {
    return { error: "Hanya approver PO ini, purchasing, atau moderator yang dapat memulihkan item." };
  }
  if (!(PO_CANCELLABLE_STATUSES as readonly string[]).includes(po.po_status)) {
    return { error: `PO berstatus ${po.po_status}, item tidak bisa dipulihkan.` };
  }

  const oldQty = num(item.qty);
  const oldCancelled = num(item.qty_cancelled);
  const restoreQty = Number(qty);
  if (oldCancelled <= 0) {
    return { error: `Item ${item.part_number} tidak punya qty yang dibatalkan.` };
  }
  if (!Number.isInteger(restoreQty) || restoreQty <= 0 || restoreQty > oldCancelled) {
    return { error: `Qty dipulihkan harus bilangan bulat 1 – ${oldCancelled}.` };
  }

  // Qty batal sudah dikembalikan ke PR / SO sumber -- pastikan belum dipakai
  // PO lain. qty PO ini saat ini sudah ikut terhitung di "sudah di-PO".
  //
  // PR bisa berisi barang yang sama di beberapa baris (PN dobel), sementara
  // satu item PO hanya ter-link ke satu baris PR. Kalau sisa baris PR utama
  // kurang, kelebihannya diambil dari baris kembar (PR & barang sama) yang
  // masih punya sisa, dan dibuat sebagai baris PO baru yang ter-link ke baris
  // itu -- supaya hitungan "sudah di-PO" per baris PR tetap benar.
  let restoreOnItem = restoreQty;
  const splits: { pr_item_id: number; mr_id: number | null; qty: number }[] = [];
  if (item.pr_item_id) {
    const { data: prItem } = await supabase
      .from("pr_items")
      .select("id, pr_id, part_id, part_number, qty, status")
      .eq("id", item.pr_item_id)
      .maybeSingle();
    if (prItem) {
      if (isPrItemRejected(prItem)) {
        return { error: `Item PR sumber ${item.part_number} sudah ditolak, tidak bisa dipulihkan.` };
      }
      const converted = await fetchPrItemConvertedQty(supabase, [prItem.id]);
      const sisa = Math.max(0, num(prItem.qty) - (converted.get(prItem.id) || 0));
      if (restoreQty > sisa) {
        restoreOnItem = sisa;
        let need = restoreQty - sisa;

        const { data: siblingRows } = await supabase
          .from("pr_items")
          .select("id, mr_id, part_id, part_number, qty, status")
          .eq("pr_id", prItem.pr_id)
          .neq("id", prItem.id)
          .order("id");
        const samePart = (r: any) =>
          prItem.part_id && r.part_id
            ? Number(r.part_id) === Number(prItem.part_id)
            : String(r.part_number || "").trim().toUpperCase() ===
              String(prItem.part_number || "").trim().toUpperCase();
        // Baris kembar yang sudah punya item di PO ini dilewati (satu baris
        // PR hanya boleh muncul sekali per PO).
        const { data: usedHere } = await supabase
          .from("po_items")
          .select("pr_item_id")
          .eq("po_id", po.id)
          .not("pr_item_id", "is", null);
        const usedIds = new Set((usedHere || []).map((r: any) => Number(r.pr_item_id)));
        const siblings = (siblingRows || []).filter(
          (r: any) => samePart(r) && !isPrItemRejected(r) && !usedIds.has(Number(r.id)),
        );
        const sibConverted = await fetchPrItemConvertedQty(
          supabase,
          siblings.map((r: any) => r.id),
        );
        let poolSisa = sisa;
        for (const r of siblings) {
          const rSisa = Math.max(0, num(r.qty) - (sibConverted.get(r.id) || 0));
          poolSisa += rSisa;
          if (need <= 0 || rSisa <= 0) continue;
          const take = Math.min(need, rSisa);
          splits.push({ pr_item_id: Number(r.id), mr_id: r.mr_id ?? null, qty: take });
          need -= take;
        }
        if (need > 0) {
          return {
            error: `Sisa PR untuk ${item.part_number} tinggal ${poolSisa}${
              siblings.length > 0 ? " (termasuk baris PR dengan PN yang sama)" : ""
            } — sebagian sudah di-PO ulang di PO lain. Pulihkan maksimal ${poolSisa}.`,
          };
        }
      }
    }
  }
  if (item.so_item_id) {
    const { data: soItem } = await supabase
      .from("so_reguler_items")
      .select("id, qty")
      .eq("id", item.so_item_id)
      .maybeSingle();
    if (soItem) {
      const f = await fetchSoItemFulfillment(supabase, [soItem.id]);
      const { sisaPo } = computeSoItemRemaining(num(soItem.qty), f.get(soItem.id));
      if (restoreQty > sisaPo) {
        return {
          error: `Sisa SO untuk ${item.part_number} tinggal ${sisaPo} (sebagian sudah di-PO ulang / dikirim dari stok). Pulihkan maksimal ${sisaPo}.`,
        };
      }
    }
  }

  const { data: beforeRows } = await supabase
    .from("po_items")
    .select(PO_ITEM_SELECT)
    .eq("po_id", po.id);
  const snapshotBefore = buildPoRevisionSnapshot(po, flattenPoItems(beforeRows || []));

  // Baris asal dibaca SEBELUM diubah: sumber salinan pecahan + rollback.
  const { data: src } = await supabase.from("po_items").select("*").eq("id", poItemId).single();
  if (!src) return { error: "Item PO tidak ditemukan." };

  const newCancelled = oldCancelled - restoreQty;
  const { data: claimed, error: updErr } = await supabase
    .from("po_items")
    .update({
      qty: oldQty + restoreOnItem,
      qty_cancelled: newCancelled,
      ...(newCancelled === 0
        ? { cancel_reason: null, cancelled_by: null, cancelled_by_nama: null, cancelled_at: null }
        : {}),
    })
    .eq("id", poItemId)
    .eq("qty", oldQty)
    .eq("qty_cancelled", oldCancelled)
    .select("id");
  if (updErr) return { error: updErr.message };
  if (!claimed || claimed.length === 0) {
    return { error: "Item ini baru saja berubah (ada penerimaan / edit lain). Muat ulang halaman." };
  }

  // Pecahan untuk baris PR kembar: salinan item asal (harga, vendor, pajak).
  if (splits.length > 0) {
    const { error: insErr } = await supabase.from("po_items").insert(
      splits.map((sp) => ({
        po_id: po.id,
        mr_id: sp.mr_id,
        pr_item_id: sp.pr_item_id,
        part_id: src.part_id,
        part_number: src.part_number,
        part_name: src.part_name,
        satuan: src.satuan,
        qty: sp.qty,
        qty_received: 0,
        harga: src.harga,
        vendor_id: src.vendor_id,
        so_item_id: src.so_item_id ?? null,
        item_ppn_rate: src.item_ppn_rate,
        item_pph_type: src.item_pph_type,
        item_pph_rate: src.item_pph_rate,
        ...(src.ost_pr_ref !== undefined
          ? {
              ost_pr_ref: src.ost_pr_ref,
              ost_proyek_ref: src.ost_proyek_ref,
              ost_keterangan: src.ost_keterangan,
            }
          : {}),
        item_detail_status: src.item_detail_status,
        item_estimasi: src.item_estimasi,
        item_status_note: src.item_status_note,
      })),
    );
    if (insErr) {
      // Kembalikan item asal supaya qty batal tidak hilang.
      await supabase
        .from("po_items")
        .update({
          qty: oldQty,
          qty_cancelled: oldCancelled,
          cancel_reason: src.cancel_reason ?? null,
          cancelled_by: src.cancelled_by ?? null,
          cancelled_by_nama: src.cancelled_by_nama ?? null,
          cancelled_at: src.cancelled_at ?? null,
        })
        .eq("id", poItemId);
      return { error: `Gagal membuat baris PO untuk PR kembar: ${insErr.message}` };
    }
  }

  // PO tetap CLOSED selama masih ada item lain yang dibatalkan.
  const { count: stillCancelled } = await supabase
    .from("po_items")
    .select("id", { count: "exact", head: true })
    .eq("po_id", po.id)
    .gt("qty_cancelled", 0);
  const nextStatus = (stillCancelled || 0) > 0 ? "closed" : "approved";
  const nextRevision = await nextPoRevisionNo(supabase, po);
  const { error: headerErr } = await supabase
    .from("pos")
    .update({ po_status: nextStatus, po_revision: nextRevision })
    .eq("id", po.id);
  if (headerErr) return { error: headerErr.message };

  const sourcePrIds = await fetchPoSourcePrIds(supabase, po.id);
  await syncPoReceiveAndCompletion(supabase, po.id);
  for (const prId of sourcePrIds) {
    await applyPrConversionStatus(supabase, prId);
    await applyPrCompletionStatus(supabase, prId);
  }
  if (po.po_jenis === "so" || po.so_id)
    await refreshSoStatuses(supabase, await fetchPoSoIds(supabase, po.id));

  const { data: afterPo } = await supabase.from("pos").select("*").eq("id", po.id).single();
  const { data: afterRows } = await supabase
    .from("po_items")
    .select(PO_ITEM_SELECT)
    .eq("po_id", po.id);
  const snapshotAfter = buildPoRevisionSnapshot(afterPo || po, flattenPoItems(afterRows || []));
  const changes = diffPoRevision(snapshotBefore, snapshotAfter);
  const finalStatus = afterPo?.po_status || nextStatus;
  const splitQty = splits.reduce((a, sp) => a + sp.qty, 0);
  const summary = `item ${item.part_number} dipulihkan ${restoreQty} ${item.satuan}${
    splitQty > 0
      ? ` (${splitQty} dipindah ke ${splits.length} baris baru untuk baris PR dengan PN yang sama)`
      : ""
  }; PO menjadi ${String(finalStatus).toUpperCase()}`;

  const [{ error: revErr }, { error: logErr }] = await Promise.all([
    supabase.from("po_revisions").insert({
      po_id: po.id,
      revision_no: nextRevision,
      edited_by: actor.id,
      edited_by_nama: actor.nama,
      edited_by_role: actorRole(actor.roleNames),
      reason: note,
      summary,
      changes,
      snapshot_before: snapshotBefore,
      snapshot_after: snapshotAfter,
      revision_kind: "pulih_item",
      approval_reset: false,
    }),
    supabase.from("po_item_status_logs").insert({
      po_id: po.id,
      po_item_id: poItemId,
      action: "restore",
      detail: {
        qty_before: oldQty,
        qty_after: oldQty + restoreOnItem,
        qty_restored: restoreQty,
        qty_cancelled_after: newCancelled,
        split_to_pr_items: splits,
      },
      note,
      changed_by: actor.id,
      changed_by_nama: actor.nama,
    }),
  ]);
  const modLogErr = await logModeratorAction(supabase, actor, po.id, `Moderator memulihkan ${summary}. Alasan: ${note}`, {
    action: "po_item_restore",
    po_item_id: poItemId,
    part_number: item.part_number,
    qty_before: oldQty,
    qty_restored: restoreQty,
  });
  const historyErrors = [revErr?.message, logErr?.message, modLogErr].filter(Boolean);
  if (historyErrors.length > 0) console.error("Gagal mencatat riwayat pulih item PO:", historyErrors);

  const recipients = new Set<string>();
  if (po.po_pic_id) recipients.add(po.po_pic_id);
  for (const a of po.approvals || []) {
    const uid = a?.userid || a?.user_id;
    if (uid) recipients.add(uid);
  }
  recipients.delete(actor.id);
  for (const uid of recipients) {
    createNotification({
      userId: uid,
      type: "general",
      title: "Item PO dipulihkan",
      message: `${actor.nama} memulihkan ${restoreQty} ${item.satuan} ${item.part_number} di PO ${po.po_kode}: ${note}. PO berstatus ${String(finalStatus).toUpperCase()}; item ini bisa diterima lagi lewat RI.`,
      documentType: "PO",
      documentId: po.id,
      documentUrl: `/po/${po.id}`,
      metadata: { document_number: po.po_kode, revision_no: nextRevision },
    }).catch(console.error);
  }

  revalidatePath("/po");
  revalidatePath(`/po/${po.id}`);
  revalidatePath("/pr");
  revalidatePath("/receive");
  if (po.po_jenis === "so" || po.so_id) revalidatePath("/so-reguler/so");

  // PO Non-PR: link manual ke PR tidak dipulihkan otomatis (qty_pr diisi
  // manual dalam satuan PR, dan link hanya bisa dihapus/ditambah moderator).
  const warnings: string[] = [];
  if (po.po_jenis === "non_pr" || po.po_jenis === "campuran") {
    warnings.push(
      "PO Non-PR: periksa lagi link ke PR di panel Non-PR, qty link tidak dipulihkan otomatis.",
    );
  }
  if (historyErrors.length > 0) {
    warnings.push(`Riwayat gagal dicatat: ${historyErrors.join("; ")}`);
  }
  return {
    success: true,
    restoredQty: restoreQty,
    poStatus: finalStatus as string,
    warning: warnings.length > 0 ? warnings.join(" ") : undefined,
  };
}

/** Ubah status progres / estimasi / catatan satu barang PO. */
export async function updatePoItemStatus(
  poItemId: number,
  payload: {
    item_detail_status?: string | null;
    item_estimasi?: string | null;
    item_status_note?: string | null;
  },
) {
  const supabase = await createClient();
  const actor = await loadActor(supabase);
  if (!actor) return { error: "Session expired." };

  const { data: item } = await supabase
    .from("po_items")
    .select("id, po_id, part_number, item_detail_status, item_estimasi, item_status_note")
    .eq("id", poItemId)
    .maybeSingle();
  if (!item) return { error: "Item PO tidak ditemukan." };

  const { data: po } = await supabase
    .from("pos")
    .select("id, po_status, approvals")
    .eq("id", item.po_id)
    .single();
  if (!po) return { error: "PO tidak ditemukan." };
  if (!canManagePoItems(actor.roleNames, po.approvals, actor.id)) {
    return { error: "Hanya approver PO ini, purchasing, atau moderator yang dapat mengubah status barang." };
  }
  if (po.po_status === "rejected") {
    return { error: "PO ditolak, status barang tidak bisa diubah." };
  }

  const clean = (v: string | null | undefined) => {
    const t = (v ?? "").trim();
    return t ? t : null;
  };
  const after = {
    item_detail_status: clean(payload.item_detail_status),
    item_estimasi: clean(payload.item_estimasi),
    item_status_note: clean(payload.item_status_note),
  };
  const before = {
    item_detail_status: item.item_detail_status ?? null,
    item_estimasi: item.item_estimasi ?? null,
    item_status_note: item.item_status_note ?? null,
  };
  if (
    before.item_detail_status === after.item_detail_status &&
    before.item_estimasi === after.item_estimasi &&
    before.item_status_note === after.item_status_note
  ) {
    return { success: true, unchanged: true };
  }

  const { error } = await supabase
    .from("po_items")
    .update({
      ...after,
      item_status_updated_by_nama: actor.nama,
      item_status_updated_at: new Date().toISOString(),
    })
    .eq("id", poItemId);
  if (error) return { error: error.message };

  const { error: logErr } = await supabase.from("po_item_status_logs").insert({
    po_id: po.id,
    po_item_id: poItemId,
    action: "status",
    detail: { before, after },
    changed_by: actor.id,
    changed_by_nama: actor.nama,
  });
  if (logErr) console.error("Gagal mencatat po_item_status_logs:", logErr.message);

  revalidatePath("/po");
  revalidatePath(`/po/${po.id}`);
  return { success: true };
}

export async function getPoItemStatusLogs(poId: number) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("po_item_status_logs")
    .select("id, po_item_id, action, detail, note, changed_by_nama, created_at")
    .eq("po_id", poId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) return { data: [], error: error.message };
  return { data: data || [] };
}
