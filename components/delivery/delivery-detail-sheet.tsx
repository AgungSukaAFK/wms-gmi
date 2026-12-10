"use client";

import React, { useEffect, useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { createClient } from "@/lib/supabase/client";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import {
  Loader2,
  FileText,
  User,
  Building2,
  Calendar,
  Package,
  CheckCircle2,
  Clock,
  X,
  RefreshCw,
  FileBox,
  AlertTriangle,
  Pencil,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  updateDeliveryDocument,
  finalizeDelivery,
  cancelDelivery,
} from "@/services/inventory-actions";
import { toast } from "@/lib/toast";
import { cn, formatDate, formatDateTime } from "@/lib/utils";
import { MRSignatureDialog } from "@/components/mr/mr-signature-dialog";
import { CascadeDeleteDialog } from "@/components/moderator/cascade-delete-dialog";
import { EditDeliveryDialog } from "@/components/delivery/edit-delivery-dialog";
import { DeliveryTrackingControl } from "@/components/delivery/delivery-tracking-control";
import { KoliDetailView } from "@/components/shipment/koli-detail-view";
import { Textarea } from "@/components/ui/textarea";
import { normalizeDocumentStatus } from "@/lib/document-status";
import { ModeratorEditLogPanel } from "@/components/moderator/moderator-edit-log-panel";
import { StatusBadge } from "@/components/status-badge";
import { getSessionUser } from "@/lib/supabase/session-user";

interface DeliveryDetailSheetProps {
  deliveryId: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdate?: () => void;
}

export function DeliveryDetailSheet({
  deliveryId,
  open,
  onOpenChange,
  onUpdate,
}: DeliveryDetailSheetProps) {
  const supabase = createClient();
  const [delivery, setDelivery] = useState<any>(null);
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string>("");
  const [receiverSignOpen, setReceiverSignOpen] = useState(false);
  const [currentUserCabangId, setCurrentUserCabangId] = useState<number | null>(
    null,
  );
  const [currentUserRoleNames, setCurrentUserRoleNames] = useState<string[]>(
    [],
  );
  const [finalizing, setFinalizing] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [editDeliveryOpen, setEditDeliveryOpen] = useState(false);
  const [modLogRefreshKey, setModLogRefreshKey] = useState(0);

  useEffect(() => {
    if (open && deliveryId) {
      fetchDetails();
    }
  }, [open, deliveryId]);

  useEffect(() => {
    const fetchCurrentUser = async () => {
      const {
        data: { user },
      } = await getSessionUser(supabase);
      setCurrentUserId(user?.id || "");
      if (user) {
        const { data: profile } = await supabase
          .from("profiles")
          .select("cabang_id, user_roles(roles(name))")
          .eq("id", user.id)
          .single();
        setCurrentUserCabangId(profile?.cabang_id ?? null);
        const roleNames = (profile?.user_roles || [])
          .map((row: any) => row?.roles?.name)
          .filter((name: string | undefined): name is string => Boolean(name));
        setCurrentUserRoleNames(roleNames);
      }
    };
    fetchCurrentUser();
  }, []);

  const fetchDetails = async () => {
    setLoading(true);
    try {
      const { data: dlvData } = await supabase
        .from("deliveries")
        .select(
          `*, 
          cabang_dari:cabang!deliveries_dari_cabang_id_fkey(nama_cabang), 
          cabang_ke:cabang!deliveries_ke_cabang_id_fkey(nama_cabang),
          sender:profiles!deliveries_uid_sender_fkey(id, nama),
          receiver:profiles!deliveries_uid_receiver_fkey(id, nama),
          pic:profiles!deliveries_uid_pic_fkey(id, nama),
          signature_sender:user_signatures!deliveries_signature_sender_id_fkey(id, image_url, label, printed_name),
          signature_receiver:user_signatures!deliveries_signature_receiver_id_fkey(id, image_url, label, printed_name)`,
        )
        .eq("id", deliveryId)
        .single();
      setDelivery(dlvData);

      const { data: itemsData } = await supabase
        .from("delivery_items")
        .select(
          "*, barang(part_number, part_name, part_satuan), mr_items(qty_sharestock_total, mr_id, mrs(mr_kode))",
        )
        .eq("dlv_id", deliveryId)
        .order("created_at");
      setItems(itemsData || []);
    } catch (err) {
      console.error("Fetch Details Error:", err);
    } finally {
      setLoading(false);
    }
  };

  const handleStatusChange = async (newStatus: string) => {
    if (!delivery) return;
    setUpdating(true);
    try {
      const result = await updateDeliveryDocument(delivery.id, {
        status: newStatus as any,
      });
      if (result.success) {
        toast.success(`Status delivery berhasil diubah menjadi ${newStatus}`);
        fetchDetails();
        if (onUpdate) onUpdate();
      } else {
        toast.error(result.error || "Gagal mengubah status");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setUpdating(false);
    }
  };

  const handleFinalizeWithSignature = async (signature: {
    id: string;
    image_url: string;
    label: string;
  }) => {
    if (!delivery) return;
    setFinalizing(true);
    const result = await finalizeDelivery(delivery.id, signature.id);
    if (result.success) {
      toast.success(
        "Delivery diselesaikan. Stok telah ditambahkan ke gudang penerima.",
      );
      setReceiverSignOpen(false);
      fetchDetails();
      if (onUpdate) onUpdate();
    } else {
      toast.error(result.error || "Gagal menyelesaikan delivery");
    }
    setFinalizing(false);
  };

  const canFinalize =
    Boolean(delivery) &&
    !delivery?.signature_receiver_id &&
    ["in_transit", "delivered"].includes(delivery?.tracking_status) &&
    currentUserCabangId !== null &&
    currentUserCabangId === delivery?.ke_cabang_id;

  const canReceiverSign =
    Boolean(delivery) &&
    !delivery?.signature_receiver_id &&
    Boolean(currentUserId) &&
    delivery?.uid_receiver === currentUserId &&
    ["done", "closed"].includes(delivery?.status);

  const isModeratorOrAdmin = currentUserRoleNames.some(
    (role) => role === "moderator" || role === "admin",
  );

  // Delivery yang belum diterima (barang masih in-transit / belum sampai) bisa
  // dibatalkan. Qty dikembalikan ke stok sumber & saldo barang dalam pengiriman di-void.
  const canCancelDelivery =
    Boolean(delivery) &&
    isModeratorOrAdmin &&
    delivery?.status !== "cancelled" &&
    delivery?.status !== "completed" &&
    delivery?.tracking_status !== "completed";

  // Edit item/qty/logistik cuma masuk akal selama delivery masih aktif —
  // sekali completed (diterima) atau cancelled (mati), diedit dari sini
  // diblok (persis batasan cancelDelivery).
  const canEditDelivery =
    Boolean(delivery) &&
    isModeratorOrAdmin &&
    delivery?.status !== "cancelled" &&
    delivery?.status !== "completed" &&
    delivery?.tracking_status !== "completed";

  // Hapus permanen boleh dipakai untuk delivery aktif (otomatis reverse stok
  // dulu) ATAU yang sudah cancelled (stok udah balik, tinggal purge) — tapi
  // tetap dikunci begitu completed (barang sudah diterima).
  const canDeleteDelivery =
    Boolean(delivery) &&
    isModeratorOrAdmin &&
    delivery?.status !== "completed" &&
    delivery?.tracking_status !== "completed";

  const handleCancelDelivery = async () => {
    if (!delivery) return;
    if (!cancelReason.trim()) {
      toast.error("Alasan pembatalan wajib diisi.");
      return;
    }
    setCancelling(true);
    const result = await cancelDelivery(delivery.id, cancelReason.trim());
    setCancelling(false);
    if (result?.success) {
      toast.success("Delivery dibatalkan. Qty dikembalikan ke cabang sumber.");
      setCancelReason("");
      fetchDetails();
      onUpdate?.();
    } else {
      toast.error(result?.error || "Gagal membatalkan delivery");
    }
  };

  // Tracking terkunci begitu delivery dibatalkan atau sudah diterima (TTD
  // penerima) — sama dengan guard di updateDeliveryTracking.
  const trackingOpen =
    Boolean(delivery) &&
    delivery?.status !== "cancelled" &&
    delivery?.status !== "completed" &&
    delivery?.tracking_status !== "completed" &&
    !delivery?.signature_receiver_id;
  // Pihak terkait delivery boleh pilih tahap pengiriman (maju/mundur).
  const isInvolvedInDelivery =
    (currentUserCabangId !== null &&
      (currentUserCabangId === delivery?.dari_cabang_id ||
        currentUserCabangId === delivery?.ke_cabang_id)) ||
    (Boolean(currentUserId) &&
      [delivery?.uid_sender, delivery?.uid_receiver, delivery?.uid_pic].includes(
        currentUserId,
      ));
  const canTrack = trackingOpen && isInvolvedInDelivery;
  const canOverrideTracking = trackingOpen && isModeratorOrAdmin;

  const handleTrackingSaved = async () => {
    await fetchDetails();
    onUpdate?.();
  };

  // Kode MR unik yang tergabung di delivery ini — satu delivery bisa berisi
  // item dari lebih dari 1 MR.
  const linkedMrCodes = Array.from(
    new Set(
      items
        .map((item: any) => item.mr_items?.mrs?.mr_kode)
        .filter((code: unknown): code is string => Boolean(code)),
    ),
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-md p-0 flex flex-col gap-0 border-l border-border overflow-hidden text-foreground shadow-2xl">
        {loading && !delivery ? (
          <div className="flex-1 flex items-center justify-center bg-card">
            <div className="flex flex-col items-center gap-4">
              <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
              <span className="text-xs font-bold text-muted-foreground/80 uppercase tracking-widest">
                Memuat Data Delivery...
              </span>
            </div>
          </div>
        ) : (
          <>
            <SheetHeader className="p-6 bg-muted/50 border-b border-border/60 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-muted-foreground/80">
                  <FileBox className="h-4 w-4" />
                  <span className="text-[10px] font-bold uppercase tracking-widest">
                    Delivery Overview
                  </span>
                </div>
                {delivery && <StatusBadge status={delivery.status} tone="solid" />}
              </div>
              <div>
                <SheetTitle className="text-xl font-bold text-foreground tracking-tight uppercase leading-none">
                  {delivery?.dlv_kode}
                </SheetTitle>
                <div className="flex flex-col gap-1.5 mt-3">
                  <div className="flex items-center gap-2 text-xs font-bold text-foreground/80">
                    <User className="h-3.5 w-3.5 text-muted-foreground/80" />{" "}
                    {delivery?.pic?.nama || delivery?.pic || "—"}
                  </div>
                  <div className="flex items-center gap-2 text-[10px] font-bold text-blue-600 uppercase tracking-tight">
                    <Building2 className="h-3.5 w-3.5 text-blue-500/50" />{" "}
                    {delivery?.cabang_dari?.nama_cabang} →{" "}
                    {delivery?.cabang_ke?.nama_cabang}
                  </div>
                  {delivery?.no_resi && (
                    <div className="flex items-center gap-2 text-[10px] font-bold text-foreground/70 uppercase tracking-tight mt-1">
                      <FileText className="h-3.5 w-3.5 text-muted-foreground/80" /> Resi:{" "}
                      {delivery.no_resi}
                    </div>
                  )}
                  {linkedMrCodes.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap mt-1">
                      <FileText className="h-3.5 w-3.5 text-muted-foreground/80 shrink-0" />
                      {linkedMrCodes.map((code) => (
                        <Badge
                          key={code}
                          variant="outline"
                          className="text-[9px] font-bold uppercase border-border text-foreground/70"
                        >
                          {code}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </SheetHeader>

            <div className="flex-1 overflow-y-auto p-6 space-y-8 bg-card transition-all">
              {/* Main Info */}
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-1 bg-blue-600 rounded-full" />
                  <h3 className="text-[11px] font-bold text-foreground uppercase tracking-tight">
                    Informasi Pengiriman
                  </h3>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="bg-muted/50 p-3 rounded-lg">
                    <p className="text-[9px] font-bold text-muted-foreground/80 uppercase mb-1">
                      Via Pengiriman
                    </p>
                    <p className="font-bold text-foreground">
                      {delivery?.ekspedisi || "—"}
                    </p>
                    {delivery?.sender_name && (
                      <p className="text-[9px] text-muted-foreground font-medium mt-0.5">
                        {delivery.sender_name}
                      </p>
                    )}
                    {delivery?.eksternal_id && (
                      <p className="text-[9px] text-muted-foreground font-medium mt-0.5 font-mono">
                        ID: {delivery.eksternal_id}
                      </p>
                    )}
                    {delivery?.no_resi && (
                      <p className="text-[9px] text-muted-foreground font-medium mt-0.5 font-mono">
                        Resi: {delivery.no_resi}
                      </p>
                    )}
                  </div>
                  <div className="bg-muted/50 p-3 rounded-lg">
                    <p className="text-[9px] font-bold text-muted-foreground/80 uppercase mb-1">
                      Jumlah Koli
                    </p>
                    <p className="font-bold text-foreground">
                      {delivery?.jumlah_koli}
                    </p>
                  </div>
                  <div className="bg-muted/50 p-3 rounded-lg">
                    <p className="text-[9px] font-bold text-muted-foreground/80 uppercase mb-1">
                      Tanggal
                    </p>
                    <p className="font-bold text-foreground">
                      {formatDate(delivery?.created_at)}
                    </p>
                  </div>
                  <div className="bg-muted/50 p-3 rounded-lg">
                    <p className="text-[9px] font-bold text-muted-foreground/80 uppercase mb-1">
                      Total Item
                    </p>
                    <p className="font-bold text-foreground">{items.length}</p>
                  </div>
                </div>
                <KoliDetailView
                  className="mt-3"
                  koliDetail={delivery?.koli_detail}
                  layananKurir={delivery?.layanan_kurir}
                  ratePerKg={delivery?.rate_per_kg}
                  shipmentType={delivery?.shipment_type}
                />
              </div>

              {/* Status pengiriman (dropdown, sama seperti Item Transfer) */}
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-1 bg-orange-500 rounded-full" />
                  <h3 className="text-[11px] font-bold text-foreground uppercase tracking-tight">
                    Status Pengiriman
                  </h3>
                </div>
                <div className="p-4 bg-orange-50/50 border border-orange-100 rounded-xl space-y-3 dark:bg-orange-900/30 dark:border-orange-800">
                  {delivery && (
                    <DeliveryTrackingControl
                      deliveryId={delivery.id}
                      trackingStatus={delivery.tracking_status}
                      trackingNote={delivery.tracking_note}
                      canTrack={canTrack}
                      canOverride={canOverrideTracking}
                      onSaved={handleTrackingSaved}
                    />
                  )}

                  {delivery?.status === "cancelled" && (
                    <p className="text-[10px] font-medium text-destructive bg-card border border-destructive/30 rounded-lg p-2.5">
                      Delivery ini sudah dibatalkan — status pengiriman tidak
                      bisa diubah lagi.
                    </p>
                  )}

                  {delivery?.tracking_note && (
                    <div className="rounded-lg border border-orange-200 bg-card p-3">
                      <p className="text-[9px] font-bold text-orange-700 uppercase mb-1">
                        Catatan Tracking
                      </p>
                      <p className="text-[11px] font-medium text-foreground/80 whitespace-pre-wrap">
                        {delivery.tracking_note}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* Aksi Moderator/Admin */}
              {isModeratorOrAdmin &&
                (canEditDelivery || canCancelDelivery || canDeleteDelivery) && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <div className="h-4 w-1 bg-indigo-500 rounded-full" />
                    <h3 className="text-[11px] font-bold text-foreground uppercase tracking-tight">
                      Moderator/Admin
                    </h3>
                  </div>

                  {(canEditDelivery || canDeleteDelivery) && (
                    <div className="flex gap-2">
                      {canEditDelivery && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="flex-1 gap-2 text-xs font-bold border-indigo-200 text-indigo-700 hover:bg-indigo-50"
                          onClick={() => setEditDeliveryOpen(true)}
                        >
                          <Pencil className="h-3.5 w-3.5" /> Edit Delivery
                        </Button>
                      )}
                    </div>
                  )}

                  {canCancelDelivery && (
                    <div className="p-4 bg-red-50/50 border border-red-100 rounded-xl space-y-3 dark:bg-red-900/30 dark:border-red-800">
                      <div className="flex items-center gap-2">
                        <AlertTriangle className="h-3.5 w-3.5 text-red-600" />
                        <h4 className="text-[11px] font-bold text-red-700 uppercase tracking-tight">
                          Batalkan Delivery
                        </h4>
                      </div>
                      <p className="text-[10px] font-medium text-red-600/80">
                        Qty dikembalikan ke stok cabang sumber & saldo planning
                        supply dibatalkan. Hanya untuk delivery yang belum
                        diterima.
                      </p>
                      <Textarea
                        value={cancelReason}
                        onChange={(event) => setCancelReason(event.target.value)}
                        placeholder="Alasan pembatalan (wajib)"
                        className="min-h-16 bg-card border-red-200 text-xs"
                        disabled={cancelling}
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        className="w-full gap-2 text-xs font-bold border-red-200 text-red-700 hover:bg-red-50"
                        onClick={handleCancelDelivery}
                        disabled={cancelling}
                      >
                        {cancelling ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <AlertTriangle className="h-3.5 w-3.5" />
                        )}
                        Batalkan & Kembalikan Stok
                      </Button>
                    </div>
                  )}

                  {canDeleteDelivery && delivery && (
                    <div className="p-4 bg-red-50/50 border border-red-200 rounded-xl space-y-3 dark:bg-red-900/30 dark:border-red-800">
                      <div className="flex items-center gap-2">
                        <Trash2 className="h-3.5 w-3.5 text-red-700" />
                        <h4 className="text-[11px] font-bold text-red-800 uppercase tracking-tight">
                          Hapus Delivery Permanen
                        </h4>
                      </div>
                      <p className="text-[10px] font-medium text-red-700/80">
                        Record delivery ini akan dihapus total dari database
                        (tidak bisa dikembalikan). Kalau belum dibatalkan, qty
                        otomatis dikembalikan ke stok cabang sumber dulu
                        sebelum dihapus.
                      </p>
                      <CascadeDeleteDialog
                        docType="delivery"
                        docId={delivery.id}
                        docLabel={delivery.dlv_kode}
                        triggerLabel="Hapus Permanen"
                        triggerClassName="w-full gap-2 text-xs font-bold"
                        onDeleted={() => {
                          onOpenChange(false);
                          onUpdate?.();
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Status Management */}
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-1 bg-foreground rounded-full" />
                  <h3 className="text-[11px] font-bold text-foreground uppercase tracking-tight">
                    Status Dokumen
                  </h3>
                </div>
                <div className="p-4 bg-blue-50/50 border border-blue-100 rounded-xl space-y-3 shadow-inner dark:bg-blue-900/30 dark:border-blue-800">
                  <Select
                    value={normalizeDocumentStatus(delivery?.status)}
                    onValueChange={handleStatusChange}
                    disabled={
                      updating ||
                      !isModeratorOrAdmin ||
                      !["open", "approved"].includes(delivery?.status)
                    }
                  >
                    <SelectTrigger className="h-10 bg-card border-blue-200 font-bold text-xs uppercase text-foreground/80 rounded-lg">
                      {updating ? (
                        <div className="flex items-center gap-2">
                          <Loader2 className="h-3 w-3 animate-spin" /> Sedang
                          Mengupdate...
                        </div>
                      ) : (
                        <SelectValue placeholder="Pilih Status..." />
                      )}
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem
                        value="open"
                        className="text-xs font-bold uppercase text-blue-600"
                      >
                        Open
                      </SelectItem>
                      <SelectItem
                        value="approved"
                        className="text-xs font-bold uppercase text-green-600"
                      >
                        Approved
                      </SelectItem>
                      {/* Completed hanya lewat finalize penerimaan. */}
                      <SelectItem
                        value="completed"
                        disabled
                        className="text-xs font-bold uppercase text-foreground"
                      >
                        Completed
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* Signatures Section */}
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-1 bg-purple-600 rounded-full" />
                  <h3 className="text-[11px] font-bold text-foreground uppercase tracking-tight">
                    Tanda Tangan
                  </h3>
                </div>

                {/* Sender Signature */}
                <div className="bg-purple-50/50 border border-purple-100 rounded-xl p-4 space-y-3 dark:bg-purple-900/30 dark:border-purple-800">
                  <div>
                    <p className="text-[9px] font-bold text-muted-foreground/80 uppercase mb-2">
                      Pengirim
                    </p>
                    <p className="text-xs font-bold text-foreground/80">
                      {delivery?.sender?.nama || "N/A"}
                    </p>
                    {delivery?.signed_by_sender_at && (
                      <p className="text-[8px] text-muted-foreground font-medium mt-1">
                        Ditandatangani:{" "}
                        {formatDateTime(delivery.signed_by_sender_at)}
                      </p>
                    )}
                  </div>
                  {(delivery?.signature_sender_image_url ||
                    delivery?.signature_sender?.image_url) && (
                    <img
                      src={
                        delivery.signature_sender_image_url ||
                        delivery.signature_sender.image_url
                      }
                      alt="Sender Signature"
                      className="h-16 object-contain border border-purple-200 rounded-lg p-2 bg-card"
                    />
                  )}
                </div>

                {/* Receiver Signature */}
                <div className="bg-green-50/50 border border-green-100 rounded-xl p-4 space-y-3 dark:bg-green-900/30 dark:border-green-800">
                  <div>
                    <p className="text-[9px] font-bold text-muted-foreground/80 uppercase mb-2">
                      Penerima
                    </p>
                    <p className="text-xs font-bold text-foreground/80">
                      {delivery?.receiver?.nama || "Belum ditentukan"}
                    </p>
                    {delivery?.signed_by_receiver_at ? (
                      <p className="text-[8px] text-muted-foreground font-medium mt-1">
                        Ditandatangani:{" "}
                        {formatDateTime(delivery.signed_by_receiver_at)}
                      </p>
                    ) : (
                      <p className="text-[8px] text-orange-600 font-bold mt-1">
                        Belum ditandatangani
                      </p>
                    )}
                  </div>
                  {!delivery?.signature_receiver_id && (
                    <div className="space-y-2">
                      {canFinalize ? (
                        <div className="space-y-3">
                          <p className="text-[9px] font-semibold text-green-700 bg-green-50 border border-green-200 rounded-lg p-2.5 dark:bg-green-900/30 dark:text-green-300 dark:border-green-800">
                            Anda adalah admin gudang penerima. Konfirmasi tanda
                            tangan melalui Signature Manager untuk menyelesaikan
                            delivery dan menambahkan stok.
                          </p>
                          <Button
                            className="w-full h-9 gap-2 text-xs font-bold bg-green-600 hover:bg-green-700 text-white"
                            disabled={finalizing}
                            onClick={() => setReceiverSignOpen(true)}
                          >
                            {finalizing ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="h-3.5 w-3.5" />
                            )}
                            Tanda Tangani & Selesaikan
                          </Button>
                        </div>
                      ) : (
                        <p className="text-[8px] text-muted-foreground font-medium">
                          {!["in_transit", "delivered"].includes(
                            delivery?.tracking_status,
                          )
                            ? "Update tracking hingga 'Dalam Pengiriman' untuk finalisasi."
                            : "Hanya admin gudang penerima yang dapat menyelesaikan delivery ini."}
                        </p>
                      )}
                    </div>
                  )}
                  {(delivery?.signature_receiver_image_url ||
                    delivery?.signature_receiver?.image_url) && (
                    <img
                      src={
                        delivery.signature_receiver_image_url ||
                        delivery.signature_receiver.image_url
                      }
                      alt="Receiver Signature"
                      className="h-16 object-contain border border-green-200 rounded-lg p-2 bg-card"
                    />
                  )}
                </div>
              </div>

              {/* Delivery Items */}
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-1 bg-muted-foreground rounded-full" />
                  <h3 className="text-[11px] font-bold text-foreground uppercase">
                    Item Pengiriman
                  </h3>
                </div>
                <div className="border border-border/60 rounded-xl overflow-hidden shadow-sm">
                  <Table className="table-fixed w-full">
                    <TableHeader className="bg-muted/30">
                      <TableRow className="h-10 hover:bg-transparent border-b border-border/60">
                        <TableHead className="text-[9px] font-bold uppercase text-muted-foreground/80 pl-4 w-30">
                          Part Info
                        </TableHead>
                        <TableHead className="text-[9px] font-bold uppercase text-muted-foreground/80">
                          Nama Barang
                        </TableHead>
                        <TableHead className="text-[9px] font-bold uppercase text-muted-foreground/80 text-center pr-4 w-20">
                          Qty
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {items.map((item) => (
                        <TableRow
                          key={item.id}
                          className="hover:bg-blue-50/30 border-b border-border/60 transition-colors"
                        >
                          <TableCell className="pl-4 py-3 align-top">
                            <div className="flex flex-col">
                              <span className="text-sm font-black font-mono text-foreground uppercase tracking-wide leading-none">
                                {item.barang.part_number}
                              </span>
                              <span className="text-[11px] font-bold text-foreground mt-1">
                                {item.satuan}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="py-3 align-top">
                            <span className="block whitespace-normal text-[10px] font-medium text-muted-foreground/80 uppercase leading-tight">
                              {item.barang.part_name}
                            </span>
                          </TableCell>
                          <TableCell className="text-center pr-4 py-3 align-top">
                            <div className="flex flex-col items-center">
                              <span className="text-[10px] font-black text-blue-600">
                                {item.qty_on_delivery}
                              </span>
                              {item.qty_delivered > 0 ? (
                                <span className="text-[8px] text-green-600 font-bold uppercase">
                                  diterima
                                </span>
                              ) : (
                                <span className="text-[8px] text-blue-500 font-bold uppercase">
                                  dalam pengiriman
                                </span>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>

              <ModeratorEditLogPanel
                docType="delivery"
                docId={delivery?.id}
                refreshKey={modLogRefreshKey}
              />
            </div>

            <div className="p-6 border-t border-border/60 bg-muted/30 flex gap-3 shadow-[0_-4px_10px_rgba(0,0,0,0.02)]">
              <Button
                variant="outline"
                className="flex-1 h-11 border-border text-foreground/70 font-bold text-xs uppercase rounded-xl hover:bg-card transition-all gap-2"
                onClick={() => onOpenChange(false)}
              >
                <X className="h-3.5 w-3.5" /> Tutup Panel
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-11 w-11 border border-border text-muted-foreground/80 hover:text-blue-600 rounded-xl hover:bg-card transition-all shadow-sm"
                onClick={fetchDetails}
              >
                <RefreshCw
                  className={cn("h-4 w-4", loading && "animate-spin")}
                />
              </Button>
            </div>
          </>
        )}
      </SheetContent>

      <MRSignatureDialog
        open={receiverSignOpen}
        onOpenChange={setReceiverSignOpen}
        onConfirm={handleFinalizeWithSignature}
      />

      {delivery && (
        <EditDeliveryDialog
          deliveryId={delivery.id}
          open={editDeliveryOpen}
          onOpenChange={setEditDeliveryOpen}
          onUpdated={() => {
            fetchDetails();
            setModLogRefreshKey((k) => k + 1);
            onUpdate?.();
          }}
        />
      )}
    </Sheet>
  );
}
