"use client";

// Edit massal PIC, Penerima & Status Pengiriman Delivery dari list (moderator).
// Hanya field yang tidak menyentuh stok/alokasi share stock: item/qty & info
// logistik tetap lewat Edit Delivery per dokumen. "Selesai Final" tidak bisa
// dipilih -- hanya lewat Konfirmasi Terima (stok masuk gudang tujuan + MR
// terpenuhi). Delivery selesai/dibatalkan dilewati oleh server; tiap delivery
// yang berubah tercatat di riwayat moderator.

import React, { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DELIVERY_TRACKING_LABEL,
  DELIVERY_TRACKING_ORDER,
} from "@/components/delivery/delivery-tracking-control";
import {
  UserPicker,
  type UserOption,
} from "@/components/item-transfer/bulk-edit-item-transfer-dialog";
import { CheckCircle2, Info, Loader2, Pencil, XCircle } from "lucide-react";
import { toast } from "@/lib/toast";
import {
  bulkUpdateDeliveries,
  type BulkDeliveryResult,
} from "@/services/inventory-actions";

export type BulkEditDeliveryRow = {
  id: number;
  dlv_kode: string;
  status: string;
  tracking_status: string | null;
  signature_receiver_id: string | null;
};

interface BulkEditDeliveryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: BulkEditDeliveryRow[];
  onFinished: () => void;
}

const isReceived = (r: BulkEditDeliveryRow) =>
  r.status === "completed" || r.tracking_status === "completed" || !!r.signature_receiver_id;

export function BulkEditDeliveryDialog({
  open,
  onOpenChange,
  rows,
  onFinished,
}: BulkEditDeliveryDialogProps) {
  const [users, setUsers] = useState<UserOption[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(true);
  const [editPic, setEditPic] = useState(false);
  const [editReceiver, setEditReceiver] = useState(false);
  const [picUid, setPicUid] = useState("");
  const [receiverUid, setReceiverUid] = useState("");
  const [editTracking, setEditTracking] = useState(false);
  const [trackingStatus, setTrackingStatus] = useState("");
  const [trackingNote, setTrackingNote] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  // State tidak di-reset di sini: parent me-mount dialog ini hanya saat dibuka.
  const [results, setResults] = useState<Record<number, BulkDeliveryResult>>({});

  useEffect(() => {
    createClient()
      .from("profiles")
      .select("id, nama")
      .eq("is_active", true)
      .order("nama")
      .then(({ data }) => {
        setUsers((data || []) as UserOption[]);
        setLoadingUsers(false);
      });
  }, []);

  const cancelledCount = rows.filter((r) => r.status === "cancelled").length;
  const receivedCount = rows.filter((r) => r.status !== "cancelled" && isReceived(r)).length;
  const done = Object.keys(results).length > 0;
  const canSave =
    !saving &&
    (editPic || editReceiver || editTracking) &&
    (!editPic || !!picUid) &&
    (!editReceiver || !!receiverUid) &&
    (!editTracking || !!trackingStatus) &&
    trackingNote.trim().length <= 1000;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const res = await bulkUpdateDeliveries(
        rows.map((r) => r.id),
        {
          ...(editPic ? { uid_pic: picUid } : {}),
          ...(editReceiver ? { uid_receiver: receiverUid } : {}),
          ...(editTracking
            ? { tracking_status: trackingStatus, tracking_note: trackingNote.trim() || undefined }
            : {}),
          reason: reason.trim() || undefined,
        },
      );
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      setResults(Object.fromEntries(res.results.map((r) => [r.id, r])));
      const failed = res.results.filter((r) => !r.ok).length;
      if (failed === 0) {
        toast.success(`${res.results.length} Delivery berhasil diperbarui.`);
        onOpenChange(false);
      } else {
        toast.warning(
          `${res.results.length - failed} diperbarui, ${failed} dilewati/gagal. Lihat keterangan di daftar.`,
        );
      }
      onFinished();
    } catch (err: any) {
      toast.error(err?.message || "Terjadi kesalahan sistem");
    } finally {
      setSaving(false);
    }
  };

  const rowHint = (r: BulkEditDeliveryRow) =>
    r.status === "cancelled"
      ? "Dibatalkan — tidak bisa diubah"
      : isReceived(r)
        ? "Selesai — penerima & status pengiriman terkunci"
        : "Bisa diubah";

  return (
    <Dialog open={open} onOpenChange={(o) => !saving && onOpenChange(o)}>
      <DialogContent className="sm:max-w-2xl p-0 rounded-xl border-border shadow-2xl overflow-hidden">
        <DialogHeader className="p-5 bg-primary/5 border-b border-primary/20">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-primary rounded-xl flex items-center justify-center shadow-sm shrink-0">
              <Pencil className="h-5 w-5 text-primary-foreground" />
            </div>
            <div>
              <DialogTitle className="text-lg font-bold tracking-tight">
                Edit {rows.length} Delivery
              </DialogTitle>
              <DialogDescription className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider mt-0.5">
                Ubah PIC, Penerima & Status Pengiriman sekaligus
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="p-5 space-y-4 max-h-[65vh] overflow-y-auto bg-background">
          <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-[11px] font-medium text-foreground">
            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span>
              Centang field yang ingin diubah; yang tidak dicentang tetap seperti semula. Edit
              massal tidak mengubah stok, item, maupun qty — untuk itu pakai Edit Delivery per
              dokumen. Delivery yang MR sumbernya sedang FREEZE akan dilewati. Setiap perubahan
              tercatat di riwayat moderator.
              {cancelledCount > 0 && ` ${cancelledCount} delivery dibatalkan akan dilewati.`}
              {receivedCount > 0 &&
                ` Penerima & status pengiriman ${receivedCount} delivery yang sudah selesai tidak akan diubah.`}
            </span>
          </div>

          {!done && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-widest cursor-pointer">
                  <Checkbox
                    checked={editPic}
                    onCheckedChange={(v) => setEditPic(v === true)}
                    disabled={saving}
                  />
                  Ubah PIC
                </label>
                <UserPicker
                  users={users}
                  value={picUid}
                  onChange={setPicUid}
                  disabled={!editPic || saving || loadingUsers}
                  placeholder={loadingUsers ? "Memuat user..." : "Pilih PIC..."}
                />
              </div>
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-widest cursor-pointer">
                  <Checkbox
                    checked={editReceiver}
                    onCheckedChange={(v) => setEditReceiver(v === true)}
                    disabled={saving}
                  />
                  Ubah Penerima
                </label>
                <UserPicker
                  users={users}
                  value={receiverUid}
                  onChange={setReceiverUid}
                  disabled={!editReceiver || saving || loadingUsers}
                  placeholder={loadingUsers ? "Memuat user..." : "Pilih penerima..."}
                />
              </div>
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-widest cursor-pointer">
                  <Checkbox
                    checked={editTracking}
                    onCheckedChange={(v) => setEditTracking(v === true)}
                    disabled={saving}
                  />
                  Ubah Status Pengiriman
                </label>
                {editTracking && (
                  <div className="space-y-2 rounded-lg border border-border p-3">
                    <p className="text-[10px] text-muted-foreground leading-relaxed">
                      Boleh maju atau mundur ke tahap mana saja. Tidak mengubah stok. Hanya berlaku
                      untuk delivery yang belum dikonfirmasi terima. <b>Selesai Final</b> tidak bisa
                      dipilih: hanya lewat Konfirmasi Terima (TTD penerima) supaya stok masuk gudang
                      tujuan & MR terpenuhi. Konfirmasi terima hanya bisa dilakukan saat status
                      Dalam Pengiriman / Barang Diterima.
                    </p>
                    <Select value={trackingStatus} onValueChange={setTrackingStatus} disabled={saving}>
                      <SelectTrigger className="h-9 w-full text-xs font-bold">
                        <SelectValue placeholder="Pilih status pengiriman..." />
                      </SelectTrigger>
                      <SelectContent>
                        {DELIVERY_TRACKING_ORDER.map((s, i) => (
                          <SelectItem key={s} value={s} className="text-xs font-bold">
                            {i + 1}. {DELIVERY_TRACKING_LABEL[s]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Textarea
                      value={trackingNote}
                      onChange={(e) => setTrackingNote(e.target.value)}
                      placeholder="Catatan tracking (opsional). Diisi = menimpa catatan semua delivery terpilih; kosong = catatan lama tetap."
                      className="min-h-14 text-xs"
                      maxLength={1000}
                      disabled={saving}
                    />
                  </div>
                )}
              </div>
              <div className="space-y-1.5">
                <Label className="text-[10px] font-bold uppercase tracking-widest">
                  Alasan (opsional)
                </Label>
                <Textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Contoh: pergantian PIC gudang..."
                  className="min-h-16 text-xs"
                  disabled={saving}
                />
              </div>
            </div>
          )}

          <div className="border border-border rounded-lg divide-y divide-border">
            {rows.map((r) => {
              const result = results[r.id];
              return (
                <div key={r.id} className="flex items-center gap-2 px-3 py-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-bold uppercase truncate">{r.dlv_kode}</p>
                    <p
                      className={
                        result && !result.ok
                          ? "text-[10px] text-destructive"
                          : "text-[10px] text-muted-foreground"
                      }
                    >
                      {result ? result.message : rowHint(r)}
                    </p>
                  </div>
                  {result?.ok && <CheckCircle2 className="h-4 w-4 text-success shrink-0" />}
                  {result && !result.ok && <XCircle className="h-4 w-4 text-destructive shrink-0" />}
                </div>
              );
            })}
          </div>
        </div>

        <DialogFooter className="p-5 bg-muted/30 border-t border-border gap-2 sm:flex-row">
          <Button
            variant="ghost"
            className="flex-1 h-10 font-semibold text-sm"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            {done ? "Tutup" : "Batal"}
          </Button>
          {!done && (
            <Button
              className="flex-1 h-10 font-bold text-sm gap-2"
              onClick={handleSave}
              disabled={!canSave}
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Menyimpan...
                </>
              ) : (
                `Simpan ${rows.length} Delivery`
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
