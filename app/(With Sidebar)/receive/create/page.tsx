"use client";

import React, { useState, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Content } from "@/components/content";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
  ArrowLeft,
  Search,
  PackageCheck,
  Building2,
  Calendar,
  Loader2,
  Check,
  X,
  CheckCircle2,
  User,
  ShoppingCart,
  AlertCircle,
  Package,
  FilePenLine,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/lib/toast";
import {
  createReceive,
  reviseRejectedReceive,
} from "@/services/procurement-actions";
import { useDebounce } from "use-debounce";
import Link from "next/link";
import { DatePickerString } from "@/components/date-picker-string";
import { toYmdLocal } from "@/lib/utils";
import {
  isCampuranPo,
  isNonPrPo,
  isSoPo,
  NON_PR_RECEIVE_CABANG_MISSING_MESSAGE,
  poHasNonPrItems,
  poItemReceiveLock,
  resolveNonPrReceiveCabang,
} from "@/lib/po-non-pr";
import { getSessionUser } from "@/lib/supabase/session-user";

const PO_COLUMNS =
  "id, po_kode, po_tanggal, po_receive_status, po_jenis, po_is_outstanding, cabang_id, cabang(nama_cabang), prs(cabang_id, cabang(nama_cabang))";

const poLokasiLabel = (po: any): string =>
  po.prs?.cabang?.nama_cabang || po.cabang?.nama_cabang || "-";

// Catatan kunci gudang per PO (lihat poItemReceiveLock).
const poLockNote = (po: any): string | null => {
  const gudangPo = po.cabang?.nama_cabang || "-";
  if (isNonPrPo(po))
    return "PO Non-PR: gudang penerima dikunci ke GMI-JAKARTA, konversi ke PN PR lewat Job Costing.";
  if (isSoPo(po))
    return `PO dari SO Reguler: gudang penerima dikunci ke gudang penerima PO (${gudangPo}), lalu kirim ke customer lewat DO Reguler.`;
  if (isCampuranPo(po))
    return `PO campuran: gudang dikunci per item. Item SO ke gudang penerima PO (${gudangPo}), item Non-PR ke GMI-JAKARTA, item PR bebas.`;
  return null;
};

interface ReceiveItem {
  po_id: number;
  po_item_id: number;
  part_id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  qty_po: number;
  qty_received: number;
  qty_sisa: number;
  mr_id: number | null;
  // PO Outstanding: item belum terhubung ke PR = stok gudang saja, tidak
  // memenuhi MR mana pun.
  pr_item_id: number | null;
  vendor_name: string | null;
  qty_receive: number; // how many to receive in this RI
  cabang_penerima_id: number | null; // gudang tujuan fisik barang ini mendarat
  // Gudang dikunci per item: item SO -> gudang penerima PO, item Non-PR ->
  // GMI-JAKARTA (PO campuran bisa berisi keduanya + item PR yang bebas).
  cabang_locked: boolean;
}

export default function CreateReceivePage() {
  const router = useRouter();
  const supabase = createClient();
  // Mode revisi RI ditolak: /receive/create?revisi=<ri_id>. PO & kode RI
  // dikunci, item/qty/gudang/tanggal/keterangan bisa diubah, approval diulang
  // dari awal dengan template RI yang sama (lihat reviseRejectedReceive).
  const searchParams = useSearchParams();
  const revisiId = Number(searchParams.get("revisi")) || null;
  const isRevision = Boolean(revisiId);
  const [revisiRi, setRevisiRi] = useState<any>(null);
  const [revisiError, setRevisiError] = useState<string | null>(null);
  const [revisiNote, setRevisiNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(false);

  // User
  const [userProfile, setUserProfile] = useState<any>(null);

  // PO selection
  const [pos, setPos] = useState<any[]>([]);
  const [poSearch, setPoSearch] = useState("");
  const [debouncedPoSearch] = useDebounce(poSearch, 300);
  const [poPopoverOpen, setPoPopoverOpen] = useState(false);
  // Satu RI bisa menerima barang dari beberapa PO; urutan = urutan dipilih.
  const [selectedPos, setSelectedPos] = useState<any[]>([]);
  // PO yang itemnya sedang dimuat (mencegah klik dobel).
  const [loadingPoIds, setLoadingPoIds] = useState<number[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("");

  // Items
  const [items, setItems] = useState<ReceiveItem[]>([]);
  const [cabangs, setCabangs] = useState<{ id: number; nama_cabang: string }[]>([]);

  // RI Header
  const [riKode, setRiKode] = useState("");
  const [riTanggal, setRiTanggal] = useState(toYmdLocal());
  const [riKeterangan, setRiKeterangan] = useState("");

  useEffect(() => {
    fetchUser();
    fetchCabangs();
  }, []);

  const fetchCabangs = async () => {
    const { data } = await supabase
      .from("cabang")
      .select("id, nama_cabang")
      .order("nama_cabang", { ascending: true });
    setCabangs(data || []);
  };

  useEffect(() => {
    if (isRevision) return;
    fetchApprovedPOs();
  }, [debouncedPoSearch, isRevision]);

  useEffect(() => {
    if (revisiId) loadRevision(revisiId);
  }, [revisiId]);

  const loadRevision = async (riId: number) => {
    setLoading(true);
    setRevisiError(null);
    const { data: ri } = await supabase
      .from("receives")
      .select(
        "id, ri_kode, ri_status, ri_tanggal, ri_keterangan, rejection_reason, ri_revision, approvals, po_id",
      )
      .eq("id", riId)
      .maybeSingle();
    if (!ri) {
      setRevisiError("RI tidak ditemukan.");
      setLoading(false);
      return;
    }
    if (ri.ri_status !== "rejected") {
      setRevisiError(
        `RI ${ri.ri_kode} berstatus ${ri.ri_status}. Hanya RI yang ditolak yang bisa direvisi.`,
      );
      setLoading(false);
      return;
    }
    setRevisiRi(ri);
    setRiKode(ri.ri_kode);
    setRiTanggal(String(ri.ri_tanggal).slice(0, 10));
    setRiKeterangan(ri.ri_keterangan || "");

    const { data: riItems } = await supabase
      .from("receive_items")
      .select("po_id, po_item_id, qty, cabang_penerima_id")
      .eq("ri_id", riId)
      .order("id");
    const poIds = Array.from(
      new Set<number>([ri.po_id, ...(riItems || []).map((i: any) => i.po_id)]),
    );
    const { data: riPos } = await supabase
      .from("pos")
      .select(PO_COLUMNS)
      .in("id", poIds)
      .order("id");
    if (!riPos || riPos.length < poIds.length) {
      setRevisiError("PO asal RI tidak ditemukan.");
      setLoading(false);
      return;
    }
    const prefill = new Map<number, { qty: number; cabang: number | null }>();
    for (const it of riItems || []) {
      const cur = prefill.get(it.po_item_id);
      prefill.set(it.po_item_id, {
        qty: (cur?.qty || 0) + (Number(it.qty) || 0),
        cabang: cur?.cabang ?? it.cabang_penerima_id ?? null,
      });
    }
    const itemsPerPo: ReceiveItem[][] = [];
    for (const po of riPos) {
      const poItems = await fetchReceivableItems(po, prefill);
      if (!poItems) {
        setRevisiError(`Item PO ${(po as any).po_kode} gagal dimuat. Muat ulang halaman.`);
        setLoading(false);
        return;
      }
      itemsPerPo.push(poItems);
    }
    setSelectedPos(riPos);
    setItems(itemsPerPo.flat());
    setLoading(false);
  };

  const fetchUser = async () => {
    const {
      data: { user },
    } = await getSessionUser(supabase);
    if (!user) {
      router.push("/auth/login");
      return;
    }
    const { data: profile } = await supabase
      .from("profiles")
      .select("*, cabang(id, nama_cabang)")
      .eq("id", user.id)
      .single();

    if (profile) {
      setUserProfile(profile);

      const { data: templateData } = await supabase
        .from("approval_templates")
        .select("id, name")
        .eq("type", "Receive Item")
        .or(`cabang_id.eq.${profile.cabang_id},cabang_id.is.null`)
        .order("name", { ascending: true });

      const safeTemplates = templateData || [];
      setTemplates(safeTemplates);
      if (safeTemplates.length > 0) {
        setSelectedTemplateId(String(safeTemplates[0].id));
      }
    }
  };

  const fetchApprovedPOs = async () => {
    setLoading(true);
    let query = supabase
      .from("pos")
      .select(PO_COLUMNS)
      // 'closed' = ada item dibatalkan; item aktif lainnya masih bisa diterima.
      .in("po_status", ["approved", "closed"])
      .neq("po_receive_status", "complete")
      .order("created_at", { ascending: false })
      .limit(50);

    if (debouncedPoSearch) {
      query = query.ilike("po_kode", `%${debouncedPoSearch}%`);
    }

    const { data } = await query;
    setPos(data || []);
    setLoading(false);
  };

  const removePo = (poId: number) => {
    setSelectedPos((prev) => prev.filter((p) => p.id !== poId));
    setItems((prev) => prev.filter((i) => i.po_id !== poId));
  };

  const togglePo = async (po: any) => {
    if (loadingPoIds.includes(po.id)) return;
    if (selectedPos.some((p) => p.id === po.id)) return removePo(po.id);

    setLoadingPoIds((prev) => [...prev, po.id]);
    try {
      const poItems = await fetchReceivableItems(po);
      if (!poItems) return;
      if (poItems.length === 0) {
        toast.warning(
          `Semua item ${po.po_kode} sudah diterima atau masih di RI lain yang menunggu approval.`,
        );
        return;
      }
      setSelectedPos((prev) => [...prev, po]);
      setItems((prev) => [...prev, ...poItems]);
    } finally {
      setLoadingPoIds((prev) => prev.filter((id) => id !== po.id));
    }
  };

  // Item PO yang masih punya sisa untuk diterima; null = gagal (sudah di-toast).
  const fetchReceivableItems = async (
    po: any,
    // Mode revisi: qty & gudang penerima dari RI yang ditolak (po_item_id ->).
    prefill?: Map<number, { qty: number; cabang: number | null }>,
  ): Promise<ReceiveItem[] | null> => {
    // Gudang dikunci per item (lihat poItemReceiveLock):
    // - item Non-PR: wajib mendarat di GMI-JAKARTA, lalu dikonversi lewat
    //   Job Costing -- bukan dibagi ke gudang MR;
    // - item SO: mendarat di gudang penerima PO, dari sana dikirim ke
    //   customer lewat DO Reguler.
    let nonPrCabangId: number | null = null;
    if (poHasNonPrItems(po)) {
      const cabang = await resolveNonPrReceiveCabang(supabase);
      if (cabang) nonPrCabangId = cabang.id;
      else if (isNonPrPo(po)) {
        toast.error(NON_PR_RECEIVE_CABANG_MISSING_MESSAGE);
        return null;
      }
    }

    // Fetch PO items that still have qty to receive
    const { data: poItems, error: poItemsError } = await supabase
      .from("po_items")
      .select(
        "id, part_id, part_number, part_name, satuan, qty, qty_received, mr_id, pr_item_id, so_item_id, vendor_id, vendors(vendor_name)",
      )
      .eq("po_id", po.id)
      .order("id");
    if (poItemsError) {
      toast.error(`Gagal memuat item ${po.po_kode}: ${poItemsError.message}`);
      return null;
    }

    // RI lain untuk PO ini yang masih menunggu approval ikut mengurangi sisa
    // (qty_received baru naik saat RI completed).
    const { data: pendingRows } = await supabase
      .from("receive_items")
      .select("po_item_id, qty, receives!inner(ri_status)")
      .in(
        "po_item_id",
        (poItems || []).map((i: any) => i.id),
      )
      .eq("receives.ri_status", "open");
    const pendingByPoItem = new Map<number, number>();
    for (const r of pendingRows || []) {
      pendingByPoItem.set(
        r.po_item_id,
        (pendingByPoItem.get(r.po_item_id) || 0) + Number(r.qty || 0),
      );
    }

    return (poItems || [])
      .map((item: any) => {
        const sisa = Math.max(
          0,
          item.qty - (item.qty_received ?? 0) - (pendingByPoItem.get(item.id) || 0),
        );
        const pre = prefill?.get(item.id);
        const lock = poItemReceiveLock(po, item);
        const lockedCabangId =
          lock === "so"
            ? po.cabang_id
              ? Number(po.cabang_id)
              : null
            : lock === "non_pr"
              ? nonPrCabangId
              : null;
        return {
        po_id: po.id,
        po_item_id: item.id,
        part_id: item.part_id,
        part_number: item.part_number,
        part_name: item.part_name,
        satuan: item.satuan,
        qty_po: item.qty,
        qty_received: item.qty_received ?? 0,
        qty_sisa: Math.max(
          0,
          item.qty - (item.qty_received ?? 0) - (pendingByPoItem.get(item.id) || 0),
        ),
        mr_id: item.mr_id,
        pr_item_id: item.pr_item_id ?? null,
        vendor_name: item.vendors?.vendor_name ?? null,
        // Default: seluruh sisa. Mode revisi: qty RI yang ditolak (item PO
        // yang tidak ada di RI tsb = 0, bisa ditambahkan).
        qty_receive: prefill ? Math.min(sisa, pre?.qty ?? 0) : sisa,
        // default: cabang PR (PO Outstanding tanpa PR: lokasi PO), bisa
        // diganti per baris (PO Non-PR: dikunci)
        cabang_penerima_id:
          lockedCabangId ??
          pre?.cabang ??
          po.prs?.cabang_id ??
          po.cabang_id ??
          null,
        cabang_locked: lockedCabangId != null,
        };
      })
      .filter((i: ReceiveItem) => i.qty_sisa > 0);
  };

  const updateQty = (poItemId: number, value: number) => {
    setItems((prev) =>
      prev.map((item) =>
        item.po_item_id === poItemId
          ? {
              ...item,
              qty_receive: Math.max(0, Math.min(item.qty_sisa, value)),
            }
          : item,
      ),
    );
  };

  const updateCabangPenerima = (poItemId: number, cabangId: number) => {
    setItems((prev) =>
      prev.map((item) =>
        item.po_item_id === poItemId
          ? { ...item, cabang_penerima_id: cabangId }
          : item,
      ),
    );
  };

  const handleSubmitRevision = async () => {
    if (!revisiRi) return;
    if (!revisiNote.trim()) return toast.error("Catatan revisi wajib diisi");
    const activeItems = items.filter((i) => i.qty_receive > 0);
    if (activeItems.length === 0)
      return toast.error("Tidak ada item yang akan diterima (qty = 0 semua)");
    if (activeItems.some((i) => !i.cabang_penerima_id))
      return toast.error("Gudang penerima wajib dipilih untuk setiap item.");

    setSubmitting(true);
    try {
      const result = await reviseRejectedReceive(revisiRi.id, {
        ri_tanggal: riTanggal,
        ri_keterangan: riKeterangan || null,
        note: revisiNote,
        items: activeItems.map((item) => ({
          part_id: item.part_id,
          part_number: item.part_number,
          part_name: item.part_name,
          satuan: item.satuan,
          qty: item.qty_receive,
          po_id: item.po_id,
          mr_id: item.mr_id,
          po_item_id: item.po_item_id,
          cabang_penerima_id: item.cabang_penerima_id as number,
        })),
      });
      if (result.success) {
        toast.success("Revisi RI disimpan, approval diulang dari awal");
        router.push(`/receive?ri=${revisiRi.id}`);
      } else {
        toast.error(result.error || "Gagal menyimpan revisi");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if (isRevision) return handleSubmitRevision();
    if (!riKode.trim()) return toast.error("Kode RI wajib diisi");
    if (selectedPos.length === 0) return toast.error("Pilih Purchase Order");
    if (!selectedTemplateId)
      return toast.error("Template approval wajib dipilih");
    const activeItems = items.filter((i) => i.qty_receive > 0);
    if (activeItems.length === 0)
      return toast.error("Tidak ada item yang akan diterima (qty = 0 semua)");
    if (activeItems.some((i) => !i.cabang_penerima_id))
      return toast.error("Gudang penerima wajib dipilih untuk setiap item.");

    const kosong = selectedPos.filter(
      (po) => !activeItems.some((i) => i.po_id === po.id),
    );
    if (kosong.length > 0)
      return toast.error(
        `Tidak ada item yang diterima dari ${kosong.map((p) => p.po_kode).join(", ")}. Isi qty-nya atau hapus PO tersebut.`,
      );

    // Header RI (lokasi untuk alur approval) mengikuti PO pertama.
    const firstPo = selectedPos[0];

    setSubmitting(true);
    try {
      const result = await createReceive({
        ri_kode: riKode,
        cabang_id:
          firstPo.prs?.cabang_id ?? firstPo.cabang_id ?? userProfile?.cabang_id,
        ri_pic: userProfile?.nama || "",
        ri_pic_id: userProfile?.id || undefined,
        ri_tanggal: riTanggal,
        ri_keterangan: riKeterangan || undefined,
        approval_template_id: Number(selectedTemplateId),
        items: activeItems.map((item) => ({
          part_id: item.part_id,
          part_number: item.part_number,
          part_name: item.part_name,
          satuan: item.satuan,
          qty: item.qty_receive,
          po_id: item.po_id,
          mr_id: item.mr_id,
          po_item_id: item.po_item_id,
          cabang_penerima_id: item.cabang_penerima_id as number,
        })),
      });

      if (result.success) {
        toast.success("Penerimaan barang berhasil dicatat");
        router.push("/receive");
      } else {
        toast.error(result.error || "Gagal menyimpan penerimaan");
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const totalItemsToReceive = items.filter((i) => i.qty_receive > 0).length;
  const outstandingPoIds = new Set(
    selectedPos.filter((p) => p.po_is_outstanding).map((p) => p.id),
  );
  const outstandingUnlinked = items.filter(
    (i) => outstandingPoIds.has(i.po_id) && !i.pr_item_id,
  );

  return (
    <>
      {/* Header */}
      <Content>
        <div className="flex items-center gap-3">
          <Link href="/receive">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-full"
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div className="h-10 w-10 bg-primary rounded flex items-center justify-center shadow-sm text-primary-foreground">
            <PackageCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">
              {isRevision ? "Revisi Penerimaan Barang" : "Buat Penerimaan Barang"}
            </h1>
            <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
              {isRevision
                ? "Perbaiki RI yang ditolak lalu ajukan ulang approval dari awal"
                : "Receive Item dari Purchase Order yang disetujui"}
            </p>
          </div>
        </div>
      </Content>

      {isRevision && revisiError && (
        <Content>
          <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3">
            <AlertCircle className="h-4 w-4 text-destructive shrink-0 mt-0.5" />
            <p className="text-xs font-semibold text-destructive">{revisiError}</p>
          </div>
        </Content>
      )}

      {isRevision && revisiRi && (
        <Content>
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
              <AlertCircle className="h-4 w-4 text-destructive shrink-0 mt-0.5" />
              <div className="text-xs leading-relaxed">
                <p className="font-bold text-foreground">
                  {revisiRi.ri_kode} ditolak
                  {(() => {
                    const r = (revisiRi.approvals || []).find(
                      (a: any) => a.status === "rejected",
                    );
                    return r?.nama ? ` oleh ${r.nama}` : "";
                  })()}
                </p>
                <p className="text-muted-foreground">
                  Alasan: {revisiRi.rejection_reason || "-"}
                </p>
              </div>
            </div>
            <div className="space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                Catatan Revisi <span className="text-destructive">*</span>
              </Label>
              <Textarea
                value={revisiNote}
                onChange={(e) => setRevisiNote(e.target.value)}
                placeholder="Apa yang diperbaiki? Mis. qty PN XXX dikoreksi dari 10 jadi 8, barang YYY dihapus karena salah kirim."
                className="resize-none min-h-16 font-medium text-sm"
              />
            </div>
          </div>
        </Content>
      )}

      {/* Section 1: Header Info */}
      <Content>
        <div className="space-y-5">
          <div className="flex items-center gap-2">
            <div className="h-4 w-1 bg-primary rounded-full" />
            <h3 className="text-xs font-bold text-foreground uppercase">
              Informasi Penerimaan
            </h3>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {/* Kode RI */}
            <div className="space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                Kode Receive Item <span className="text-destructive">*</span>
              </Label>
              <div className="flex items-center gap-2">
                <PackageCheck className="w-4 h-4 text-muted-foreground shrink-0" />
                <Input
                  value={riKode}
                  onChange={(e) => setRiKode(e.target.value)}
                  placeholder="RI-XXX-0001"
                  className="h-10 font-bold text-sm"
                  disabled={isRevision}
                />
              </div>
            </div>

            {/* PIC */}
            <div className="space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                PIC / Penerima
              </Label>
              <div className="flex items-center gap-2">
                <User className="w-4 h-4 text-muted-foreground shrink-0" />
                <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                  {userProfile?.nama || "-"}
                </div>
              </div>
            </div>

            {/* Tanggal */}
            <div className="space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                Tanggal Penerimaan <span className="text-destructive">*</span>
              </Label>
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-muted-foreground shrink-0" />
                <DatePickerString
                  value={riTanggal}
                  onChange={setRiTanggal}
                  className="h-10 font-bold text-sm"
                />
              </div>
            </div>

            {/* Approval Template */}
            <div className="space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                Template Approval <span className="text-destructive">*</span>
              </Label>
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-muted-foreground shrink-0" />
                {isRevision ? (
                  <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-xs font-semibold text-muted-foreground">
                    Sama seperti RI asal (diulang dari tahap pertama)
                  </div>
                ) : (
                <Select
                  value={selectedTemplateId}
                  onValueChange={setSelectedTemplateId}
                >
                  <SelectTrigger className="h-10 font-bold text-xs">
                    <SelectValue placeholder="Pilih template approval" />
                  </SelectTrigger>
                  <SelectContent>
                    {templates.length === 0 ? (
                      <SelectItem value="__no_template__" disabled>
                        Template Receive Item belum tersedia
                      </SelectItem>
                    ) : (
                      templates.map((template) => (
                        <SelectItem
                          key={template.id}
                          value={String(template.id)}
                        >
                          {template.name}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
                )}
              </div>
            </div>

            {/* PO Selection */}
            <div className="space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                Purchase Order <span className="text-destructive">*</span>
              </Label>
              <div className="flex items-center gap-2">
                <ShoppingCart className="w-4 h-4 text-muted-foreground shrink-0" />
                <Popover open={poPopoverOpen} onOpenChange={setPoPopoverOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className="flex-1 justify-start gap-2 h-10 font-bold text-xs"
                      disabled={isRevision}
                    >
                      <Search className="h-3.5 w-3.5 text-muted-foreground" />
                      {selectedPos.length > 0 ? (
                        <span className="text-foreground">
                          {selectedPos.length} PO dipilih
                        </span>
                      ) : (
                        <span className="text-muted-foreground">
                          Cari Kode PO (bisa lebih dari satu)...
                        </span>
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-96 p-0" align="start">
                    <Command>
                      <CommandInput
                        placeholder="Cari kode PO..."
                        value={poSearch}
                        onValueChange={setPoSearch}
                      />
                      <CommandList>
                        {loading ? (
                          <div className="py-6 flex items-center justify-center">
                            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                          </div>
                        ) : pos.length === 0 ? (
                          <CommandEmpty>
                            Tidak ada PO approved yang belum selesai diterima.
                          </CommandEmpty>
                        ) : (
                          pos.map((po) => (
                            <CommandItem
                              key={po.id}
                              value={po.po_kode}
                              onSelect={() => togglePo(po)}
                              className="gap-3 py-3"
                            >
                              {loadingPoIds.includes(po.id) ? (
                                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
                              ) : selectedPos.some((p) => p.id === po.id) ? (
                                <Check className="h-4 w-4 text-primary shrink-0" />
                              ) : (
                                <ShoppingCart className="h-4 w-4 text-muted-foreground shrink-0" />
                              )}
                              <div className="flex-1 min-w-0">
                                <p className="font-bold text-xs uppercase">
                                  {po.po_kode}
                                </p>
                                <p className="text-[9px] text-muted-foreground font-medium uppercase">
                                  {isNonPrPo(po)
                                    ? "PO Non-PR"
                                    : isCampuranPo(po)
                                    ? `PO Campuran · ${po.cabang?.nama_cabang || "-"}`
                                    : isSoPo(po)
                                      ? `PO dari SO · ${po.cabang?.nama_cabang || "-"}`
                                      : po.prs?.cabang?.nama_cabang ||
                                      po.cabang?.nama_cabang}
                                </p>
                              </div>
                              <Badge
                                variant="outline"
                                className="text-[9px] font-bold shrink-0 capitalize"
                              >
                                {po.po_receive_status}
                              </Badge>
                            </CommandItem>
                          ))
                        )}
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              </div>
              {selectedPos.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pl-6">
                  {selectedPos.map((po) => (
                    <Badge
                      key={po.id}
                      variant="secondary"
                      className="gap-1 text-[10px] font-bold"
                    >
                      {po.po_kode}
                      {!isRevision && (
                        <button
                          type="button"
                          aria-label={`Hapus ${po.po_kode}`}
                          className="rounded-sm text-muted-foreground hover:text-destructive"
                          onClick={() => removePo(po.id)}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </Badge>
                  ))}
                </div>
              )}
            </div>

            {/* Keterangan */}
            <div className="md:col-span-2 space-y-2">
              <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                Keterangan
              </Label>
              <Textarea
                value={riKeterangan}
                onChange={(e) => setRiKeterangan(e.target.value)}
                placeholder="Catatan penerimaan, kondisi barang, dll..."
                className="resize-none min-h-16 font-medium text-sm"
              />
            </div>
          </div>
        </div>
      </Content>

      {/* Section 2: Items */}
      {selectedPos.length > 0 && (
        <Content>
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="h-4 w-1 bg-primary rounded-full" />
                <h3 className="text-xs font-bold text-foreground uppercase">
                  Daftar Item yang Diterima
                </h3>
              </div>
              {items.length > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[10px] font-bold gap-1"
                >
                  <Package className="h-3 w-3" />
                  {totalItemsToReceive} / {items.length} item aktif
                </Badge>
              )}
            </div>

            {items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-10 text-muted-foreground">
                <AlertCircle className="h-8 w-8 opacity-30" />
                <p className="text-xs font-medium">
                  Semua item pada PO yang dipilih sudah diterima penuh.
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 p-3 bg-primary/5 border border-primary/20 rounded-lg">
                  <AlertCircle className="h-4 w-4 text-primary shrink-0" />
                  <p className="text-[10px] font-bold text-primary uppercase">
                    {isRevision
                      ? "Qty terisi dari RI yang ditolak. Ubah qty / gudang, set 0 untuk menghapus item, atau isi qty item lain dari PO di RI ini untuk menambahkannya."
                      : "Set qty menjadi 0 untuk melewati item tersebut."}{" "}
                    Qty tidak boleh melebihi sisa yang belum diterima.
                  </p>
                </div>
                {outstandingUnlinked.length > 0 && (
                    <div className="flex items-start gap-2 p-3 bg-warning/10 border border-warning/40 rounded-lg">
                      <AlertCircle className="h-4 w-4 text-warning shrink-0 mt-0.5" />
                      <p className="text-[10px] font-bold text-warning uppercase leading-relaxed">
                        PO Outstanding: {outstandingUnlinked.length} item belum
                        terhubung ke PR (
                        {outstandingUnlinked.map((i) => i.part_number).join(", ")}
                        ). Item tersebut hanya menambah stok gudang penerima dan
                        tidak memenuhi MR mana pun. Hubungkan dulu di detail PO
                        bila barangnya untuk MR — setelah ada RI, link item
                        dikunci.
                      </p>
                    </div>
                  )}

                <div className="rounded-xl border border-border overflow-hidden">
                  <Table containerClassName="max-h-[55vh] overflow-y-auto">
                    <TableHeader className="bg-muted/50 [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted [&_th]:shadow-[0_2px_4px_-2px_rgba(0,0,0,0.15)]">
                      <TableRow className="h-10 hover:bg-transparent">
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground pl-4">
                          Part No.
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground">
                          Nama Barang
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-center w-20">
                          Qty PO
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-center w-24">
                          Sudah Terima
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground text-center w-20">
                          Sisa
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-32">
                          Qty Diterima
                        </TableHead>
                        <TableHead className="text-[9px] font-black uppercase text-muted-foreground w-44 pr-4">
                          Gudang Penerima
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {selectedPos.map((po) => {
                        const poItems = items.filter((i) => i.po_id === po.id);
                        const lockNote = poLockNote(po);
                        return (
                        <React.Fragment key={po.id}>
                        <TableRow className="border-b border-border/50 bg-muted/40 hover:bg-muted/40">
                          <TableCell colSpan={7} className="px-4 py-2 whitespace-normal">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                              <span className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                                <ShoppingCart className="h-3.5 w-3.5 text-muted-foreground" />
                                {po.po_kode}
                              </span>
                              <span className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                                <Building2 className="h-3 w-3" />
                                Lokasi sumber: {poLokasiLabel(po)}
                              </span>
                              <span className="text-[10px] font-medium text-muted-foreground">
                                {poItems.filter((i) => i.qty_receive > 0).length} /{" "}
                                {poItems.length} item aktif
                              </span>
                            </div>
                            {lockNote && (
                              <p className="mt-1 text-[10px] font-medium text-primary">
                                {lockNote}
                              </p>
                            )}
                          </TableCell>
                        </TableRow>
                        {poItems.map((item) => (
                        <TableRow
                          key={item.po_item_id}
                          className="border-b border-border/50 hover:bg-muted/20"
                        >
                          <TableCell className="pl-4 py-3 align-top">
                            <span className="text-[11px] font-black text-foreground font-mono uppercase">
                              {item.part_number}
                            </span>
                          </TableCell>
                          <TableCell className="py-3 align-top max-w-45">
                            <span className="text-[10px] font-medium text-muted-foreground uppercase leading-snug wrap-break-word whitespace-normal">
                              {item.part_name}
                            </span>
                            {item.vendor_name && (
                              <p className="text-[9px] text-muted-foreground/60 font-medium mt-0.5">
                                {item.vendor_name}
                              </p>
                            )}
                          </TableCell>
                          <TableCell className="text-center py-3">
                            <span className="text-xs font-bold">
                              {item.qty_po}{" "}
                              <span className="text-muted-foreground font-medium text-[10px]">
                                {item.satuan}
                              </span>
                            </span>
                          </TableCell>
                          <TableCell className="text-center py-3">
                            <span
                              className={
                                item.qty_received > 0
                                  ? "text-xs font-bold text-amber-600"
                                  : "text-xs font-bold text-muted-foreground"
                              }
                            >
                              {item.qty_received}
                            </span>
                          </TableCell>
                          <TableCell className="text-center py-3">
                            <span className="text-xs font-bold text-primary">
                              {item.qty_sisa}
                            </span>
                          </TableCell>
                          <TableCell className="py-2 pr-4 align-middle">
                            <div className="flex items-center h-8 rounded-md border border-input bg-background overflow-hidden focus-within:ring-1 focus-within:ring-ring">
                              <input
                                autoComplete="off"
                                data-1p-ignore="true"
                                data-lpignore="true"
                                data-bwignore="true"
                                data-form-type="other"
                                type="text"
                                inputMode="numeric"
                                className="flex-1 h-full px-2 text-xs font-bold bg-transparent outline-none text-center"
                                value={
                                  item.qty_receive === 0 ? "" : item.qty_receive
                                }
                                onChange={(e) => {
                                  const raw = e.target.value.replace(
                                    /[^0-9]/g,
                                    "",
                                  );
                                  updateQty(item.po_item_id, raw ? parseInt(raw, 10) : 0);
                                }}
                                placeholder="0"
                              />
                            </div>
                          </TableCell>
                          <TableCell className="py-2 pr-4 align-middle">
                            <Select
                              value={
                                item.cabang_penerima_id
                                  ? String(item.cabang_penerima_id)
                                  : undefined
                              }
                              onValueChange={(val) =>
                                updateCabangPenerima(item.po_item_id, Number(val))
                              }
                              disabled={item.cabang_locked}
                            >
                              <SelectTrigger className="h-8 text-xs font-bold">
                                <SelectValue placeholder="Pilih gudang..." />
                              </SelectTrigger>
                              <SelectContent>
                                {cabangs.map((c) => (
                                  <SelectItem key={c.id} value={String(c.id)}>
                                    {c.nama_cabang}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </TableCell>
                        </TableRow>
                        ))}
                        </React.Fragment>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>

                <div className="flex justify-end pt-2">
                  <Button
                    className="gap-2 font-bold text-xs uppercase px-6 h-10"
                    onClick={handleSubmit}
                    disabled={
                      submitting ||
                      !riKode.trim() ||
                      totalItemsToReceive === 0 ||
                      (isRevision && (!revisiRi || !revisiNote.trim()))
                    }
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Menyimpan...
                      </>
                    ) : (
                      <>
                        {isRevision ? (
                          <FilePenLine className="h-4 w-4" />
                        ) : (
                          <CheckCircle2 className="h-4 w-4" />
                        )}
                        {isRevision
                          ? "Simpan Revisi & Ajukan Ulang"
                          : "Simpan & Ajukan Approval"}
                      </>
                    )}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Content>
      )}
    </>
  );
}
