"use client";

import React, { useEffect, useState, use } from "react";
import { createClient } from "@/lib/supabase/client";
import { formatDate, formatDateTime } from "@/lib/utils";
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
  Package,
  Clock,
  MapPin,
  Printer,
  ThumbsUp,
  ThumbsDown,
  PlusCircle,
  Trash2,
  AlertTriangle,
  ArrowLeft,
  CircleUser,
  Building,
  Calendar,
  Layers,
  Building2,
  Info,
  Truck,
  ShoppingCart,
  Pencil,
  RotateCcw,
  Save,
  Search,
  Plus,
  ShieldAlert,
  Factory,
  Hash,
} from "lucide-react";
import { useDebounce } from "use-debounce";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/lib/toast";
import {
  approveMR,
  rejectMR,
  editMrByApprover,
} from "@/services/procurement-actions";
import {
  moderatorEditMR,
  ModeratorApprovalStep,
} from "@/services/moderator-edit-actions";
import { MRSignatureDialog } from "@/components/mr/mr-signature-dialog";
import { MrDecisionPreviewDialog } from "@/components/mr/mr-decision-preview-dialog";
import { EditShareStockAllocationDialog } from "@/components/mr/edit-sharestock-allocation-dialog";
import { MrFreezePanel } from "@/components/mr/mr-freeze-panel";
import { EditMrKodeDialog } from "@/components/mr/edit-mr-kode-dialog";
import { ApprovalFlowEditor } from "@/components/moderator/approval-flow-editor";
import { ModeratorEditLogPanel } from "@/components/moderator/moderator-edit-log-panel";
import { CascadeDeleteDialog } from "@/components/moderator/cascade-delete-dialog";
import { evaluateMrFreeze } from "@/services/freeze-actions";
import { businessToday } from "@/lib/business-date";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Content } from "@/components/content";
import { MrLevelBadge } from "@/components/mr/mr-level-badge";
import {
  MrLevelAutoRules,
  DEFAULT_MR_LEVEL_AUTO_RULES,
} from "@/lib/mr-level";
import { StatusBadge } from "@/components/status-badge";
import { orIlikePattern } from "@/lib/supabase/search-filter";
import { getSessionUser } from "@/lib/supabase/session-user";

const STATUS_LABELS: Record<string, string> = { done: "Done", closed: "Closed" };

export default function MRDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: mrId } = use(params);
  const supabase = createClient();
  const router = useRouter();

  const [mr, setMr] = useState<any>(null);
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [isModerator, setIsModerator] = useState(false);
  const [cabangs, setCabangs] = useState<any[]>([]);
  // Stok per PN per cabang: { [part_id]: { [cabang_id]: qty } }
  const [stockByPart, setStockByPart] = useState<
    Record<number, Record<number, number>>
  >({});

  // Fulfillment Data
  const [prRecords, setPrRecords] = useState<any[]>([]);
  const [deliveryRecords, setDeliveryRecords] = useState<any[]>([]);
  const [hasPo, setHasPo] = useState(false);
  const [mrLevelAutoRules, setMrLevelAutoRules] = useState<MrLevelAutoRules>(
    DEFAULT_MR_LEVEL_AUTO_RULES,
  );
  const [deadlineByItem, setDeadlineByItem] = useState<Record<number, string>>(
    {},
  );
  const [sourcesByItem, setSourcesByItem] = useState<
    Record<number, { nama_cabang: string; qty: number }[]>
  >({});

  // Approval states
  const [isRejectDialogOpen, setIsRejectDialogOpen] = useState(false);
  const [rejectionReason, setRejectionReason] = useState("");
  const [isSignatureDialogOpen, setIsSignatureDialogOpen] = useState(false);
  const [isDecisionPreviewOpen, setIsDecisionPreviewOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Fulfillment states (allocation)
  const [allocations, setAllocations] = useState<any[]>([]);

  // Edit-by-approver state
  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  // Header edit fields
  const [editTanggal, setEditTanggal] = useState("");
  // Items edit
  type EditableItem = {
    id?: number;
    part_id?: number;
    part_number: string;
    part_name: string;
    satuan: string;
    qty_request: number;
    item_priority: string;
    remarks?: string;
  };
  const [editItemsList, setEditItemsList] = useState<EditableItem[]>([]);
  const [deletedItemIds, setDeletedItemIds] = useState<number[]>([]);
  // Barang search (for adding new items in edit mode)
  const [barangSearch, setBarangSearch] = useState("");
  const [debouncedBarangSearch] = useDebounce(barangSearch, 300);
  const [barangResults, setBarangResults] = useState<any[]>([]);
  const [barangPopoverOpen, setBarangPopoverOpen] = useState(false);
  const [barangLoading, setBarangLoading] = useState(false);

  // Moderator Edit state — edit bebas (header + items + jalur/status approval)
  // di luar giliran approval normal. Item list & header tanggal pakai state
  // yang sama dengan "Edit Isi MR" approver di atas (editItemsList,
  // deletedItemIds, editTanggal) karena bentuknya identik; hanya cabang, due
  // date, dan jalur approval yang butuh state tambahan di sini.
  const [modEditMode, setModEditMode] = useState(false);
  const [modSaving, setModSaving] = useState(false);
  const [modCabangId, setModCabangId] = useState("");
  const [modDueDate, setModDueDate] = useState("");
  const [modApprovals, setModApprovals] = useState<ModeratorApprovalStep[]>([]);
  const [modRejectionReason, setModRejectionReason] = useState("");
  const [modLogRefreshKey, setModLogRefreshKey] = useState(0);
  const [kodeDialogOpen, setKodeDialogOpen] = useState(false);
  // Edit Alokasi Share Stock — override terpisah dari Moderator Edit di atas
  // (tidak menyentuh mr_status/approval history), khusus untuk MR yang sudah approved.
  const [editShareStockOpen, setEditShareStockOpen] = useState(false);

  useEffect(() => {
    if (mrId) {
      fetchDetails();
      fetchUser();
      fetchCabangs();
    }
  }, [mrId]);

  const fetchUser = async () => {
    const {
      data: { user },
    } = await getSessionUser(supabase);
    setCurrentUser(user);
    if (user) {
      const { data: roleRows } = await supabase
        .from("user_roles")
        .select("roles(name)")
        .eq("user_id", user.id);
      setIsModerator(
        (roleRows || []).some((r: any) => r.roles?.name === "moderator"),
      );
    }
  };

  const fetchCabangs = async () => {
    const { data } = await supabase
      .from("cabang")
      .select("id, nama_cabang")
      .eq("is_active", true)
      .order("nama_cabang");
    setCabangs(data || []);
  };

  const fetchDetails = async () => {
    setLoading(true);
    // Evaluasi freeze (lazy) sebelum memuat data agar status freeze terbaru
    // langsung tercermin di halaman.
    await evaluateMrFreeze(Number(mrId)).catch(() => {});
    // Gelombang 1: semua yang cukup butuh mrId, diambil bersamaan.
    const [{ data: mrData }, { data: itemsData }, { data: prsData }, { data: rulesData }] =
      await Promise.all([
        supabase
          .from("mrs")
          .select(
            "*, cabang(nama_cabang), manual_level_setter:profiles!manual_level_set_by(nama)",
          )
          .eq("id", mrId)
          .single(),
        supabase.from("mr_items").select("*").eq("mr_id", mrId).order("created_at"),
        supabase.from("pr_items").select("*, prs(pr_kode, pr_status)").eq("mr_id", mrId),
        supabase.from("mr_level_auto_rules").select("*").eq("id", 1).single(),
      ]);

    setMr(mrData);
    setItems(itemsData || []);
    setPrRecords(prsData || []);

    // Gelombang 2: yang butuh id PR item / MR item / part dari gelombang 1.
    // Cek PO dari PR-PR di atas (untuk level MR); delivery terkait (filter
    // lewat delivery_items.mr_item_id, bukan deliveries.mr_id yang cuma
    // menyimpan MR pertama, karena satu delivery bisa berisi item beberapa
    // MR); deadline & sumber alokasi share stock; stok per cabang tiap PN
    // (panduan alokasi share stock).
    const prItemIds = (prsData || []).map((p: any) => p.id);
    const itemIds = (itemsData || []).map((i: any) => i.id);
    const partIds = Array.from(
      new Set((itemsData || []).map((i: any) => i.part_id).filter(Boolean)),
    );
    const empty = Promise.resolve({ data: [] as any[], count: 0 });
    const [poRes, { data: deliveriesData }, { data: allocDeadlines }, { data: stockData }] =
      await Promise.all([
        prItemIds.length > 0
          ? supabase
              .from("po_items")
              .select("id", { count: "exact", head: true })
              .in("pr_item_id", prItemIds)
          : empty,
        itemIds.length > 0
          ? supabase
              .from("delivery_items")
              .select("*, deliveries!inner(dlv_kode, status, mr_id)")
              .in("mr_item_id", itemIds)
          : empty,
        itemIds.length > 0
          ? supabase
              .from("mr_sharestock_allocations")
              .select("mr_item_id, deadline, qty, cabang:source_cabang_id(nama_cabang)")
              .in("mr_item_id", itemIds)
          : empty,
        partIds.length > 0
          ? supabase.from("stock").select("part_id, cabang_id, qty").in("part_id", partIds)
          : empty,
      ]);
    setHasPo((poRes.count || 0) > 0);

    if (rulesData) {
      setMrLevelAutoRules({
        pendingConvertStatuses: rulesData.pending_convert_statuses || ["pending"],
        closeStartMinReceivedPct: Number(rulesData.close_start_min_received_pct),
        closeDoneMinReceivedPct: Number(rulesData.close_done_min_received_pct),
      });
    }

    setDeliveryRecords(deliveriesData || []);

    // Deadline supply per item (dari alokasi share stock) untuk ditampilkan di list.
    if (itemsData && itemsData.length > 0) {
      const dlMap: Record<number, string> = {};
      const srcMap: Record<number, { nama_cabang: string; qty: number }[]> =
        {};
      (allocDeadlines || []).forEach((a: any) => {
        if (a.deadline && !dlMap[a.mr_item_id])
          dlMap[a.mr_item_id] = a.deadline;
        if (a.cabang?.nama_cabang) {
          if (!srcMap[a.mr_item_id]) srcMap[a.mr_item_id] = [];
          srcMap[a.mr_item_id].push({
            nama_cabang: a.cabang.nama_cabang,
            qty: a.qty,
          });
        }
      });
      setDeadlineByItem(dlMap);
      setSourcesByItem(srcMap);
    }

    if (itemsData) {
      const initialAllocations = itemsData.map((item: any) => ({
        mr_item_id: item.id,
        part_id: item.part_id,
        part_number: item.part_number,
        part_name: item.part_name,
        qty_request: item.qty_request,
        qty_sharestock_total: item.qty_sharestock_total || 0,
        qty_pr: item.qty_pr || item.qty_request,
        sharestocks: [],
        deadline: "",
        rejected: false,
        reject_reason: "",
      }));
      setAllocations(initialAllocations);

      if (partIds.length > 0) {
        const map: Record<number, Record<number, number>> = {};
        (stockData || []).forEach((s: any) => {
          if (!map[s.part_id]) map[s.part_id] = {};
          map[s.part_id][s.cabang_id] = s.qty;
        });
        setStockByPart(map);
      }
    }

    setLoading(false);
  };

  const getPriorityBadge = (p: string) => {
    switch (p) {
      case "P1":
        return (
          <Badge
            variant="destructive"
            className="font-bold px-2 py-0.5 text-[10px]"
          >
            P1 - EMERGENCY
          </Badge>
        );
      case "P2":
        return (
          <Badge className="bg-warning text-warning-foreground font-bold px-2 py-0.5 text-[10px]">
            P2 - HIGH
          </Badge>
        );
      case "P3":
        return (
          <Badge
            variant="outline"
            className="text-primary border-primary/30 bg-primary/10 font-bold px-2 py-0.5 text-[10px]"
          >
            P3 - NORMAL
          </Badge>
        );
      case "P4":
        return (
          <Badge
            variant="secondary"
            className="text-muted-foreground font-bold px-2 py-0.5 text-[10px]"
          >
            P4 - LOW
          </Badge>
        );
      default:
        return null;
    }
  };

  const nextApprover =
    mr?.mr_status === "open"
      ? mr?.approvals?.find((a: any) => a.status === "pending")
      : null;
  const isPendingApprover =
    currentUser &&
    nextApprover &&
    (nextApprover.user_id === currentUser.id ||
      nextApprover.userid === currentUser.id);
  const isLastApprover =
    mr?.approvals &&
    nextApprover &&
    mr.approvals.findIndex((a: any) => a.status === "pending") ===
      mr.approvals.length - 1;

  // "menyetujui" approver bisa edit isi MR; "mengetahui" hanya bisa lihat + approve
  const nextApproverRole =
    nextApprover?.approval_role ?? nextApprover?.level ?? "menyetujui";
  const isPendingApproverMenyetujui =
    !!isPendingApprover && nextApproverRole === "menyetujui";

  useEffect(() => {
    if (!barangPopoverOpen) {
      setBarangResults([]);
      return;
    }
    const searchBarang = async () => {
      setBarangLoading(true);
      let query = supabase
        .from("barang")
        .select("id, part_number, part_name, part_satuan")
        .is("deleted_at", null)
        .order("part_name")
        .limit(15);
      if (debouncedBarangSearch) {
        query = query.or(
          `part_number.ilike.${orIlikePattern(debouncedBarangSearch)},part_name.ilike.${orIlikePattern(debouncedBarangSearch)}`,
        );
      }
      const { data } = await query;
      setBarangResults(data || []);
      setBarangLoading(false);
    };
    searchBarang();
  }, [debouncedBarangSearch, barangPopoverOpen]);

  const enterEditMode = () => {
    setEditTanggal(mr?.mr_tanggal ? mr.mr_tanggal.substring(0, 10) : "");
    setEditItemsList(
      items.map((i) => ({
        id: i.id,
        part_id: i.part_id,
        part_number: i.part_number,
        part_name: i.part_name,
        satuan: i.satuan,
        qty_request: i.qty_request,
        item_priority: i.item_priority || "P3",
        remarks: i.remarks || "",
      })),
    );
    setDeletedItemIds([]);
    setBarangSearch("");
    setBarangResults([]);
    setEditMode(true);
  };

  const handleSaveEdit = async () => {
    const updatedItems = editItemsList
      .filter((e) => e.id !== undefined)
      .map((e) => ({
        id: e.id!,
        qty_request: e.qty_request,
        remarks: e.remarks || "",
        item_priority: e.item_priority,
      }));
    const newItems = editItemsList
      .filter((e) => e.id === undefined)
      .map((e) => ({
        part_id: e.part_id!,
        part_number: e.part_number,
        part_name: e.part_name,
        satuan: e.satuan,
        qty_request: e.qty_request,
        remarks: e.remarks || undefined,
        item_priority: e.item_priority,
      }));

    setSaving(true);
    const res = await editMrByApprover(Number(mrId), {
      mr_tanggal: editTanggal || undefined,
      updatedItems: updatedItems.length > 0 ? updatedItems : undefined,
      newItems: newItems.length > 0 ? newItems : undefined,
      deletedItemIds: deletedItemIds.length > 0 ? deletedItemIds : undefined,
    });
    if (res.error) {
      toast.error(res.error);
      setSaving(false);
      return;
    }
    toast.success(
      "Perubahan disimpan. Approval diulang dari step awal approver.",
    );
    setEditMode(false);
    fetchDetails();
    setSaving(false);
  };

  const normalizeApprovalStep = (a: any): ModeratorApprovalStep => ({
    userid: a.userid || a.user_id || "",
    nama: a.nama || "",
    email: a.email || "",
    approval_role:
      a.approval_role === "mengetahui" || a.level === "mengetahui"
        ? "mengetahui"
        : "menyetujui",
    status: a.status || "pending",
    processed_at: a.processed_at ?? null,
    signature_url: a.signature_url ?? null,
    notes: a.notes ?? null,
    snapshot: a.snapshot ?? null,
  });

  const enterModEditMode = () => {
    setModCabangId(mr?.cabang_id ? String(mr.cabang_id) : "");
    setEditTanggal(mr?.mr_tanggal ? mr.mr_tanggal.substring(0, 10) : "");
    setModDueDate(mr?.mr_due_date ? String(mr.mr_due_date).slice(0, 10) : "");
    setEditItemsList(
      items.map((i) => ({
        id: i.id,
        part_id: i.part_id,
        part_number: i.part_number,
        part_name: i.part_name,
        satuan: i.satuan,
        qty_request: i.qty_request,
        item_priority: i.item_priority || "P3",
        remarks: i.remarks || "",
      })),
    );
    setDeletedItemIds([]);
    setBarangSearch("");
    setBarangResults([]);
    setModApprovals((mr?.approvals || []).map(normalizeApprovalStep));
    setModRejectionReason(mr?.rejection_reason || "");
    setModEditMode(true);
  };

  const modPreviouslyApprovedLike =
    mr && ["approved", "done", "closed", "completed"].includes(mr.mr_status);
  const modWillBeApproved =
    modApprovals.length > 0 && modApprovals.every((a) => a.status === "approved");
  const showModAllocationForm =
    modEditMode && modWillBeApproved && !modPreviouslyApprovedLike;
  // MR sudah punya jejak distribusi stock kalau sudah ada PR/Delivery yang
  // dibuat dari MR ini, atau item mana pun sudah dialokasikan ke share stock.
  const mrHasDistribution =
    prRecords.length > 0 ||
    deliveryRecords.length > 0 ||
    items.some((i) => Number(i.qty_sharestock_total || 0) > 0);
  const modDowngradeLocked = !!modPreviouslyApprovedLike && mrHasDistribution;
  const modBlockedDowngrade = modEditMode && modDowngradeLocked && !modWillBeApproved;

  const handleModSaveEdit = async () => {
    if (modApprovals.length === 0) {
      toast.error("Jalur approval tidak boleh kosong.");
      return;
    }
    if (modApprovals.some((a) => !a.userid || !a.nama)) {
      toast.error("Setiap tahap approval harus punya approver yang dipilih.");
      return;
    }
    const willReject = modApprovals.some((a) => a.status === "rejected");
    if (willReject && !modRejectionReason.trim()) {
      toast.error("Alasan penolakan wajib diisi.");
      return;
    }
    if (showModAllocationForm) {
      const mrDueDate = modDueDate || "";
      const missingDeadline = allocations.find(
        (a) => Number(a.qty_sharestock_total) > 0 && !a.deadline,
      );
      if (missingDeadline) {
        toast.error(
          `Deadline supply wajib diisi untuk item ${missingDeadline.part_number} (ada alokasi share stock).`,
        );
        return;
      }
      if (mrDueDate) {
        const invalidDeadline = allocations.find(
          (a) =>
            Number(a.qty_sharestock_total) > 0 &&
            a.deadline &&
            String(a.deadline).slice(0, 10) > mrDueDate,
        );
        if (invalidDeadline) {
          toast.error(
            `Deadline supply item ${invalidDeadline.part_number} tidak boleh melewati due date MR (${mrDueDate}).`,
          );
          return;
        }
      }
    }

    const updatedItems = editItemsList
      .filter((e) => e.id !== undefined)
      .map((e) => ({
        id: e.id!,
        qty_request: e.qty_request,
        remarks: e.remarks || "",
        item_priority: e.item_priority,
      }));
    const newItems = editItemsList
      .filter((e) => e.id === undefined)
      .map((e) => ({
        part_id: e.part_id!,
        part_number: e.part_number,
        part_name: e.part_name,
        satuan: e.satuan,
        qty_request: e.qty_request,
        remarks: e.remarks || undefined,
        item_priority: e.item_priority,
      }));

    setModSaving(true);
    const res = await moderatorEditMR(Number(mrId), {
      cabang_id: modCabangId ? Number(modCabangId) : undefined,
      mr_tanggal: editTanggal || undefined,
      mr_due_date: modDueDate || null,
      updatedItems: updatedItems.length > 0 ? updatedItems : undefined,
      newItems: newItems.length > 0 ? newItems : undefined,
      deletedItemIds: deletedItemIds.length > 0 ? deletedItemIds : undefined,
      approvals: modApprovals,
      rejection_reason: willReject ? modRejectionReason : undefined,
      allocations: showModAllocationForm ? allocations : undefined,
    });
    if (res.error) {
      toast.error(res.error);
      setModSaving(false);
      return;
    }
    toast.success("Moderator Edit berhasil disimpan.");
    setModEditMode(false);
    setModLogRefreshKey((k) => k + 1);
    fetchDetails();
    setModSaving(false);
  };

  const deleteEditItem = (index: number) => {
    const item = editItemsList[index];
    if (item.id !== undefined) {
      setDeletedItemIds((prev) => [...prev, item.id!]);
    }
    setEditItemsList((prev) => prev.filter((_, i) => i !== index));
  };

  const addEditItem = (barang: any) => {
    setEditItemsList((prev) => [
      ...prev,
      {
        id: undefined,
        part_id: barang.id,
        part_number: barang.part_number,
        part_name: barang.part_name,
        satuan: barang.part_satuan,
        qty_request: 1,
        item_priority: "P3",
        remarks: "",
      },
    ]);
    setBarangSearch("");
    setBarangResults([]);
    setBarangPopoverOpen(false);
  };

  const updateEditItemQty = (index: number, qty: number) => {
    setEditItemsList((prev) =>
      prev.map((e, i) => (i === index ? { ...e, qty_request: qty } : e)),
    );
  };

  const updateEditItemRemarks = (index: number, remarks: string) => {
    setEditItemsList((prev) =>
      prev.map((e, i) => (i === index ? { ...e, remarks } : e)),
    );
  };

  const updateEditItemPriority = (index: number, item_priority: string) => {
    setEditItemsList((prev) =>
      prev.map((e, i) => (i === index ? { ...e, item_priority } : e)),
    );
  };

  const handleReject = async () => {
    if (!rejectionReason.trim()) {
      toast.error("Alasan penolakan harus diisi");
      return;
    }
    setSubmitting(true);
    try {
      const result = await rejectMR(Number(mrId), rejectionReason);
      if (result.success) {
        toast.success("Material Request berhasil ditolak");
        setIsRejectDialogOpen(false);
        fetchDetails();
      } else {
        toast.error(result.error || "Gagal menolak MR");
      }
    } catch (err) {
      toast.error("Terjadi kesalahan sistem");
    } finally {
      setSubmitting(false);
    }
  };

  // Validasi alokasi Decision Making (Share Stock) sebelum lanjut ke preview
  // atau ke tanda tangan. Dipakai di dua tempat supaya aturan tetap konsisten:
  // saat approver terakhir buka preview dokumen, dan sebagai jaring pengaman
  // terakhir sebelum submit approve yang sebenarnya.
  const getAllocationValidationError = (): string | null => {
    const mrDueDate = mr?.mr_due_date
      ? String(mr.mr_due_date).slice(0, 10)
      : "";
    const missingReason = allocations.find(
      (a) => a.rejected && !String(a.reject_reason || "").trim(),
    );
    if (missingReason) {
      return `Keterangan penolakan item ${missingReason.part_number} wajib diisi.`;
    }
    if (allocations.length > 0 && allocations.every((a) => a.rejected)) {
      return "Semua item ditolak -- gunakan tombol Tolak Request.";
    }
    const missingDeadline = allocations.find(
      (a) => Number(a.qty_sharestock_total) > 0 && !a.deadline,
    );
    if (missingDeadline) {
      return `Deadline supply wajib diisi untuk item ${missingDeadline.part_number} (ada alokasi share stock).`;
    }

    if (mrDueDate) {
      const invalidDeadline = allocations.find(
        (a) =>
          Number(a.qty_sharestock_total) > 0 &&
          a.deadline &&
          String(a.deadline).slice(0, 10) > mrDueDate,
      );
      if (invalidDeadline) {
        return `Deadline supply item ${invalidDeadline.part_number} tidak boleh melewati due date MR (${mrDueDate}).`;
      }
    }
    return null;
  };

  const handleOpenApproveFlow = () => {
    if (isLastApprover) {
      const error = getAllocationValidationError();
      if (error) {
        toast.error(error);
        return;
      }
      setIsDecisionPreviewOpen(true);
    } else {
      setIsSignatureDialogOpen(true);
    }
  };

  const handleApproveConfirm = async (signature: any) => {
    if (isLastApprover) {
      const error = getAllocationValidationError();
      if (error) {
        toast.error(error);
        return;
      }
    }
    setSubmitting(true);
    try {
      const result = await approveMR(
        Number(mrId),
        signature.image_url,
        isLastApprover ? allocations : undefined,
      );
      if (result.success) {
        toast.success("Material Request berhasil disetujui");
        setIsSignatureDialogOpen(false);
        fetchDetails();
      } else {
        toast.error(result.error || "Gagal menyetujui MR");
      }
    } catch (err) {
      toast.error("Terjadi kesalahan sistem");
    } finally {
      setSubmitting(false);
    }
  };

  const updateAllocation = (itemId: number, sharestocks: any[]) => {
    const totalShare = sharestocks.reduce(
      (sum, s) => sum + Number(s.qty || 0),
      0,
    );
    setAllocations((prev) =>
      prev.map((a) => {
        if (a.mr_item_id === itemId) {
          return {
            ...a,
            sharestocks,
            qty_sharestock_total: totalShare,
            qty_pr: Math.max(0, a.qty_request - totalShare),
          };
        }
        return a;
      }),
    );
  };

  // Tolak per item (khusus approver terakhir): item ditolak tidak masuk PR
  // maupun Share Stock, jadi alokasinya dikosongkan.
  const setItemRejected = (itemId: number, rejected: boolean) => {
    setAllocations((prev) =>
      prev.map((a) =>
        a.mr_item_id === itemId
          ? {
              ...a,
              rejected,
              sharestocks: [],
              qty_sharestock_total: 0,
              qty_pr: rejected ? 0 : a.qty_request,
              deadline: "",
            }
          : a,
      ),
    );
  };

  const updateRejectReason = (itemId: number, reject_reason: string) => {
    setAllocations((prev) =>
      prev.map((a) => (a.mr_item_id === itemId ? { ...a, reject_reason } : a)),
    );
  };

  const updateAllocationDeadline = (itemId: number, deadline: string) => {
    const mrDueDate = mr?.mr_due_date
      ? String(mr.mr_due_date).slice(0, 10)
      : "";
    if (mrDueDate && deadline && deadline > mrDueDate) {
      toast.error(
        `Deadline supply tidak boleh melewati due date MR (${mrDueDate}).`,
      );
      return;
    }
    setAllocations((prev) =>
      prev.map((a) => (a.mr_item_id === itemId ? { ...a, deadline } : a)),
    );
  };

  const addShareStockLine = (itemId: number) => {
    const alloc = allocations.find((a) => a.mr_item_id === itemId);
    if (!alloc) return;
    updateAllocation(itemId, [
      ...alloc.sharestocks,
      { source_cabang_id: "", qty: 0 },
    ]);
  };

  const removeShareStockLine = (itemId: number, index: number) => {
    const alloc = allocations.find((a) => a.mr_item_id === itemId);
    if (!alloc) return;
    const newSS = [...alloc.sharestocks];
    newSS.splice(index, 1);
    updateAllocation(itemId, newSS);
  };

  // Stok PN tertentu yang tersedia di sebuah cabang sumber.
  const getAvailableStock = (partId: number, cabangId: any): number => {
    if (!cabangId) return 0;
    return stockByPart[partId]?.[Number(cabangId)] ?? 0;
  };

  const updateShareStockLine = (
    itemId: number,
    index: number,
    field: string,
    value: any,
  ) => {
    const alloc = allocations.find((a) => a.mr_item_id === itemId);
    if (!alloc) return;
    const newSS = [...alloc.sharestocks];
    const line = { ...newSS[index], [field]: value };

    // Clamp qty agar tidak melebihi stok PN di gudang sumber terpilih, dan
    // tidak boleh negatif.
    const cabangId =
      field === "source_cabang_id" ? value : line.source_cabang_id;
    const avail = getAvailableStock(alloc.part_id, cabangId);

    // Clamp juga terhadap sisa qty_request item ini (dikurangi baris LAIN
    // selain baris yang sedang diedit) — supaya total alokasi tidak pernah
    // bisa melebihi qty yang diminta MR.
    const otherRowsTotal = alloc.sharestocks.reduce(
      (sum: number, s: any, i: number) =>
        i === index ? sum : sum + Number(s.qty || 0),
      0,
    );
    const remainingRequest = Math.max(0, alloc.qty_request - otherRowsTotal);

    let q = Number(line.qty) || 0;
    if (q < 0) q = 0;
    if (cabangId && q > avail) q = avail;
    if (q > remainingRequest) q = remainingRequest;
    line.qty = q;

    newSS[index] = line;
    updateAllocation(itemId, newSS);
  };

  if (loading) {
    return (
      <div className="col-span-12 flex items-center justify-center min-h-[60vh]">
        <div className="text-center space-y-4">
          <Loader2 className="h-12 w-12 animate-spin text-primary mx-auto" />
          <p className="text-muted-foreground font-bold uppercase tracking-widest animate-pulse">
            Memuat Transaksi...
          </p>
        </div>
      </div>
    );
  }

  return (
    <>
      <Content>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Link href="/mr">
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 rounded-full"
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </Link>
            <div className="h-10 w-10 bg-primary rounded flex items-center justify-center shadow-sm text-primary-foreground">
              <Package className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold text-foreground tracking-tight">
                  {mr?.mr_kode}
                </h1>
                <StatusBadge status={mr?.mr_status} label={STATUS_LABELS[mr?.mr_status ?? ""]} tone="solid" />
                {mr && mr.mr_status !== "open" && mr.mr_status !== "rejected" && (
                  <MrLevelBadge
                    mrId={mr.id}
                    mrConvertStatus={mr.mr_convert_status}
                    hasPo={hasPo}
                    qtyRequestTotal={items.reduce(
                      (s, i) => s + (i.qty_request || 0),
                      0,
                    )}
                    qtyReceivedTotal={items.reduce(
                      (s, i) => s + (i.qty_received || 0),
                      0,
                    )}
                    manualLevel={mr.manual_level}
                    manualNote={mr.manual_level_note}
                    manualSetByName={mr.manual_level_setter?.nama}
                    manualSetAt={mr.manual_level_set_at}
                    autoRules={mrLevelAutoRules}
                    canEdit={isModerator}
                    onChanged={(patch) =>
                      setMr((prev: any) => ({ ...prev, ...patch }))
                    }
                  />
                )}
                {mr?.is_frozen && (
                  <Badge className="bg-sky-500 text-white border-none font-bold uppercase text-[10px]">
                    Frozen
                  </Badge>
                )}
              </div>
              <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
                Dibuat pada{" "}
                {formatDate(mr?.created_at)}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isPendingApproverMenyetujui && !editMode && !modEditMode && (
              <Button
                size="sm"
                variant="outline"
                className="gap-2 font-semibold border-blue-200 text-blue-600 hover:bg-blue-50"
                onClick={enterEditMode}
              >
                <Pencil className="h-4 w-4" /> Edit Isi MR
              </Button>
            )}
            {editMode && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-2 font-semibold text-muted-foreground"
                  onClick={() => setEditMode(false)}
                  disabled={saving}
                >
                  <RotateCcw className="h-4 w-4" /> Batal
                </Button>
                <Button
                  size="sm"
                  className="gap-2 font-semibold"
                  onClick={handleSaveEdit}
                  disabled={saving}
                >
                  {saving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  Simpan Perubahan
                </Button>
              </>
            )}
            {isModerator && !editMode && !modEditMode && (
              <Button
                size="sm"
                variant="outline"
                className="gap-2 font-semibold border-warning/40 text-warning hover:bg-warning/10"
                onClick={enterModEditMode}
              >
                <ShieldAlert className="h-4 w-4" /> Moderator Edit
              </Button>
            )}
            {isModerator && !editMode && !modEditMode && mr && (
              <Button
                size="sm"
                variant="outline"
                className="gap-2 font-semibold"
                onClick={() => setKodeDialogOpen(true)}
              >
                <Hash className="h-4 w-4" /> Edit No MR
              </Button>
            )}
            {isModerator && !editMode && !modEditMode && mr && (
              <CascadeDeleteDialog
                docType="mr"
                docId={Number(mrId)}
                docLabel={mr.mr_kode}
                triggerLabel="Hapus MR"
                onDeleted={() => router.push("/mr")}
              />
            )}
            {isModerator && !editMode && !modEditMode && modPreviouslyApprovedLike && (
              <Button
                size="sm"
                variant="outline"
                className="gap-2 font-semibold border-warning/40 text-warning hover:bg-warning/10"
                onClick={() => setEditShareStockOpen(true)}
              >
                <ShieldAlert className="h-4 w-4" /> Edit Item Share Stock
              </Button>
            )}
            {modEditMode && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-2 font-semibold text-muted-foreground"
                  onClick={() => setModEditMode(false)}
                  disabled={modSaving}
                >
                  <RotateCcw className="h-4 w-4" /> Batal
                </Button>
                <Button
                  size="sm"
                  className="gap-2 font-semibold bg-warning text-warning-foreground hover:bg-warning/90"
                  onClick={handleModSaveEdit}
                  disabled={modSaving || modBlockedDowngrade}
                  title={
                    modBlockedDowngrade
                      ? "Tidak bisa disimpan: status approval akan turun dari 'approved' padahal MR sudah punya distribusi stock."
                      : undefined
                  }
                >
                  {modSaving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  Simpan Moderator Edit
                </Button>
              </>
            )}
            <Button
              onClick={() => window.open(`/mr/print/${mrId}`, "_blank")}
              variant="outline"
              size="sm"
              className="gap-2 font-semibold"
            >
              <Printer className="h-4 w-4" /> Cetak MR
            </Button>
          </div>
        </div>
      </Content>

      {mr?.is_frozen && (
        <Content>
          <MrFreezePanel
            mrId={Number(mrId)}
            currentUserId={currentUser?.id}
            onChanged={fetchDetails}
          />
        </Content>
      )}

      <div className="col-span-12 grid grid-cols-12 gap-4 md:gap-6 items-start">
        <div className="col-span-12 lg:col-span-8 space-y-4 md:space-y-6">
          <Content title="Informasi Utama">
            {editMode && (
              <div className="mb-5 rounded-lg border border-blue-200 bg-blue-50/50 px-4 py-2.5 dark:bg-blue-900/30 dark:border-blue-800">
                <p className="text-[11px] font-semibold text-blue-700">
                  Mode Edit aktif — ubah field yang diperlukan lalu klik{" "}
                  <strong>Simpan Perubahan</strong>.
                </p>
              </div>
            )}
            {modEditMode && (
              <div className="mb-5 rounded-lg border border-warning/40 bg-warning/10 px-4 py-2.5">
                <p className="text-[11px] font-semibold text-warning">
                  Mode Moderator Edit aktif — semua field (termasuk jalur & status
                  approval) bisa diubah bebas, di luar giliran approval normal.
                  Perubahan tercatat di Riwayat Moderator Edit.
                </p>
              </div>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-5">
              <div className="space-y-1.5">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Pemohon / PIC
                </Label>
                <div className="flex items-center gap-2">
                  <CircleUser className="w-4 h-4 text-muted-foreground" />
                  <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                    {mr?.mr_pic}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Cabang / Lokasi
                </Label>
                <div className="flex items-center gap-2">
                  <Building className="w-4 h-4 text-muted-foreground" />
                  {modEditMode ? (
                    <Select value={modCabangId} onValueChange={setModCabangId}>
                      <SelectTrigger className="h-10 w-full text-sm font-semibold">
                        <SelectValue placeholder="Pilih cabang..." />
                      </SelectTrigger>
                      <SelectContent>
                        {cabangs.map((c) => (
                          <SelectItem key={c.id} value={String(c.id)}>
                            {c.nama_cabang}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                      {mr?.cabang?.nama_cabang}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Tanggal Request
                </Label>
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-muted-foreground" />
                  {editMode || modEditMode ? (
                    <Input
                      type="date"
                      value={editTanggal}
                      onChange={(e) => setEditTanggal(e.target.value)}
                      className="h-10 w-full text-sm font-semibold"
                    />
                  ) : (
                    <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                      {formatDate(mr?.mr_tanggal || mr?.created_at)}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Tanggal Kebutuhan (Due Date)
                </Label>
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-muted-foreground" />
                  {modEditMode ? (
                    <Input
                      type="date"
                      value={modDueDate}
                      onChange={(e) => setModDueDate(e.target.value)}
                      className="h-10 w-full text-sm font-semibold"
                    />
                  ) : mr?.mr_due_date ? (
                    <div
                      className={`flex h-10 w-full items-center rounded-md border px-3 py-2 text-sm font-semibold ${
                        mr.mr_status === "open" &&
                        mr.mr_due_date < businessToday()
                          ? "border-destructive/30 bg-destructive/10 text-destructive"
                          : "border-border bg-muted/40 text-foreground"
                      }`}
                    >
                      {formatDate(mr.mr_due_date)}
                      {mr.mr_status === "open" &&
                        mr.mr_due_date < businessToday() && (
                          <span className="ml-2 text-[10px] font-black uppercase tracking-wide">
                            Lewat Due Date
                          </span>
                        )}
                    </div>
                  ) : (
                    <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-muted-foreground italic">
                      Belum ditentukan
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                  Kategori
                </Label>
                <div className="flex h-10 w-full items-center rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-semibold text-foreground">
                  {mr?.kategori || "-"}
                </div>
              </div>

            </div>
          </Content>

          <Content title="Daftar Kebutuhan Material">
            <div className="rounded-md border border-border">
              <Table containerClassName="max-h-[75vh] overflow-y-auto">
                <TableHeader className="bg-muted/50 [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted [&_th]:shadow-[0_2px_4px_-2px_rgba(0,0,0,0.15)]">
                  <TableRow className="h-12">
                    {(editMode || modEditMode) && (
                      <TableHead className="w-10 text-center text-[10px] font-bold uppercase text-muted-foreground" />
                    )}
                    <TableHead className="w-12 text-center text-[10px] font-bold uppercase text-muted-foreground">
                      No
                    </TableHead>
                    <TableHead className="text-[10px] font-bold uppercase text-muted-foreground">
                      Part Number
                    </TableHead>
                    <TableHead className="text-[10px] font-bold uppercase text-muted-foreground min-w-50">
                      Nama Barang
                    </TableHead>
                    <TableHead className="text-[10px] font-bold uppercase text-muted-foreground text-center">
                      Satuan
                    </TableHead>
                    <TableHead className="text-right text-[10px] font-bold uppercase text-muted-foreground pr-4">
                      Qty Req
                    </TableHead>
                    <TableHead className="text-center text-[10px] font-bold uppercase text-muted-foreground">
                      Prioritas
                    </TableHead>
                    {/* Fulfillment Columns (Only show when approved and not in edit) */}
                    {!editMode &&
                      !modEditMode &&
                      (mr?.mr_status === "approved" ||
                        mr?.mr_status === "done" ||
                        mr?.mr_status === "closed") && (
                        <>
                          <TableHead className="text-[10px] font-bold uppercase text-muted-foreground px-4">
                            Share Stock
                          </TableHead>
                          <TableHead className="text-[10px] font-bold uppercase text-muted-foreground px-4 pr-6">
                            Purchase (PR)
                          </TableHead>
                        </>
                      )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {editMode || modEditMode ? (
                    editItemsList.length === 0 ? (
                      <TableRow>
                        <TableCell
                          colSpan={6}
                          className="text-center text-[11px] text-muted-foreground py-6"
                        >
                          Belum ada barang. Tambahkan di bawah.
                        </TableCell>
                      </TableRow>
                    ) : (
                      editItemsList.map((item, idx) => (
                        <TableRow
                          key={item.id ?? `new-${idx}`}
                          className={`h-14 hover:bg-muted/30 ${item.id === undefined ? "bg-blue-50/30 dark:bg-blue-900/30" : ""}`}
                        >
                          <TableCell className="text-center w-10">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-muted-foreground hover:text-destructive"
                              onClick={() => deleteEditItem(idx)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </TableCell>
                          <TableCell className="text-center text-xs font-bold text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell className="font-mono text-sm font-black text-foreground uppercase tracking-wide">
                            {item.part_number}
                            {item.id === undefined && (
                              <Badge className="ml-1.5 text-[7px] h-3.5 bg-blue-100 text-blue-600 border-none font-black uppercase dark:bg-blue-900/40 dark:text-blue-300">
                                Baru
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <span className="text-sm font-bold text-foreground uppercase">
                              {item.part_name}
                            </span>
                            <Input
                              value={item.remarks || ""}
                              onChange={(e) =>
                                updateEditItemRemarks(idx, e.target.value)
                              }
                              placeholder="Catatan (opsional)..."
                              className="h-7 w-full mt-1 text-[11px] font-medium"
                            />
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className="text-[9px] font-bold text-muted-foreground h-5 uppercase"
                            >
                              {item.satuan}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right pr-4">
                            <Input
                              type="number"
                              min={1}
                              value={item.qty_request}
                              onChange={(e) =>
                                updateEditItemQty(
                                  idx,
                                  Math.max(1, Number(e.target.value)),
                                )
                              }
                              className="h-8 w-24 text-right text-sm font-bold ml-auto"
                            />
                          </TableCell>
                          <TableCell className="text-center">
                            <Select
                              value={item.item_priority}
                              onValueChange={(v) =>
                                updateEditItemPriority(idx, v)
                              }
                            >
                              <SelectTrigger className="h-8 w-28 mx-auto text-xs font-semibold">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="P1">P1 - Emergency</SelectItem>
                                <SelectItem value="P2">P2 - High</SelectItem>
                                <SelectItem value="P3">P3 - Normal</SelectItem>
                                <SelectItem value="P4">P4 - Low</SelectItem>
                              </SelectContent>
                            </Select>
                          </TableCell>
                        </TableRow>
                      ))
                    )
                  ) : (
                    items.map((item, idx) => {
                      const itemPrs = prRecords.filter(
                        (p) => p.part_id === item.part_id,
                      );
                      const itemDeliveries = deliveryRecords.filter(
                        (d) => d.part_id === item.part_id,
                      );

                      return (
                        <TableRow
                          key={item.id}
                          className="h-16 hover:bg-muted/30 group"
                        >
                          <TableCell className="text-center text-xs font-bold text-muted-foreground">
                            {idx + 1}
                          </TableCell>
                          <TableCell className="font-mono text-sm font-black text-foreground uppercase tracking-wide">
                            {item.part_number}
                          </TableCell>
                          <TableCell>
                            <span className="text-sm font-bold text-foreground uppercase">
                              {item.part_name}
                            </span>
                            {item.remarks && (
                              <p className="text-[10px] font-medium text-muted-foreground mt-0.5 italic">
                                {item.remarks}
                              </p>
                            )}
                            {item.item_status === "rejected" && (
                              <div className="mt-1 space-y-0.5">
                                <Badge className="bg-destructive/10 text-destructive border-none text-[8px] h-4 font-black uppercase">
                                  Item Ditolak
                                </Badge>
                                {item.item_reject_reason && (
                                  <p className="text-[10px] font-medium text-destructive">
                                    {item.item_reject_reason}
                                  </p>
                                )}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className="text-[9px] font-bold text-muted-foreground h-5 uppercase"
                            >
                              {item.satuan}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right pr-4">
                            <span className="font-black text-foreground text-base">
                              {item.qty_request}
                            </span>
                          </TableCell>
                          <TableCell className="text-center">
                            {getPriorityBadge(item.item_priority)}
                          </TableCell>

                          {/* Fulfillment Status Visualization */}
                          {(mr?.mr_status === "approved" ||
                            mr?.mr_status === "done" ||
                            mr?.mr_status === "closed") && (
                            <>
                              {/* Share Stock Details */}
                              <TableCell className="px-4">
                                {item.qty_sharestock_total > 0 ? (
                                  <div className="space-y-1.5">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-sm font-black text-success">
                                        {item.qty_sharestock_total}
                                      </span>
                                      {itemDeliveries.length > 0 ? (
                                        <Badge className="bg-success/10 text-success border-none text-[8px] h-3.5 font-black uppercase">
                                          Processed
                                        </Badge>
                                      ) : (
                                        <Badge
                                          variant="outline"
                                          className="text-[8px] h-3.5 text-muted-foreground border-border font-bold uppercase"
                                        >
                                          Pending
                                        </Badge>
                                      )}
                                    </div>
                                    {sourcesByItem[item.id]?.length > 0 && (
                                      <div className="space-y-1">
                                        {sourcesByItem[item.id].map(
                                          (s, i) => (
                                            <div
                                              key={i}
                                              className="flex items-center gap-1.5 text-xs font-bold text-foreground"
                                            >
                                              <Building2 className="h-3.5 w-3.5 text-success shrink-0" />
                                              <span className="uppercase">
                                                {s.nama_cabang}
                                              </span>
                                              <span className="text-muted-foreground font-black">
                                                ({s.qty})
                                              </span>
                                            </div>
                                          ),
                                        )}
                                      </div>
                                    )}
                                    {deadlineByItem[item.id] && (
                                      <div
                                        className={`flex items-center gap-1 text-[9px] font-bold uppercase ${
                                          deadlineByItem[item.id] <
                                          businessToday()
                                            ? "text-destructive"
                                            : "text-muted-foreground"
                                        }`}
                                      >
                                        <Calendar className="h-2.5 w-2.5" />
                                        Deadline: {deadlineByItem[item.id]}
                                        {deadlineByItem[item.id] <
                                          businessToday() && " (lewat)"}
                                      </div>
                                    )}
                                    {itemDeliveries.map((d, i) => (
                                      <div
                                        key={i}
                                        className="flex items-center gap-1 text-[9px] font-bold text-muted-foreground hover:text-primary transition-colors cursor-default"
                                      >
                                        <Truck className="h-2.5 w-2.5" />
                                        {d.deliveries?.dlv_kode} (
                                        {d.qty_on_delivery})
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground/40 text-[10px] font-bold uppercase italic">
                                    -
                                  </span>
                                )}
                              </TableCell>

                              {/* PR Details */}
                              <TableCell className="px-4 pr-6">
                                {item.qty_pr > 0 ? (
                                  <div className="space-y-1.5">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-sm font-black text-primary">
                                        {item.qty_pr}
                                      </span>
                                      {itemPrs.length > 0 ? (
                                        <Badge className="bg-primary/10 text-primary border-none text-[8px] h-3.5 font-black uppercase">
                                          Processed
                                        </Badge>
                                      ) : (
                                        <Badge
                                          variant="outline"
                                          className="text-[8px] h-3.5 text-muted-foreground border-border font-bold uppercase"
                                        >
                                          Pending
                                        </Badge>
                                      )}
                                    </div>
                                    {itemPrs.map((p, i) => (
                                      <div
                                        key={i}
                                        className="flex items-center gap-1 text-[9px] font-bold text-muted-foreground hover:text-primary transition-colors cursor-default"
                                      >
                                        <ShoppingCart className="h-2.5 w-2.5" />
                                        {p.prs?.pr_kode} ({p.qty})
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground/40 text-[10px] font-bold uppercase italic">
                                    -
                                  </span>
                                )}
                              </TableCell>
                            </>
                          )}
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>

            {/* Add barang button — only visible in edit mode */}
            {(editMode || modEditMode) && (
              <div className="mt-3">
                <Popover
                  open={barangPopoverOpen}
                  onOpenChange={setBarangPopoverOpen}
                >
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-2 text-blue-600 border-blue-200 hover:bg-blue-50 font-semibold"
                    >
                      <Plus className="h-4 w-4" /> Tambah Barang
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    className="w-80 p-0 flex flex-col max-h-[220px] overflow-hidden"
                    align="start"
                  >
                    <div className="p-2 border-b border-border shrink-0">
                      <div className="relative">
                        <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                        <Input
                          autoFocus
                          placeholder="Cari part number / nama barang..."
                          className="pl-8 h-9 text-sm"
                          value={barangSearch}
                          onChange={(e) => setBarangSearch(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="overflow-y-auto p-1 flex-1">
                      {barangLoading ? (
                        <div className="flex items-center justify-center py-4">
                          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                        </div>
                      ) : barangResults.length === 0 ? (
                        <p className="text-center text-[11px] text-muted-foreground py-4 italic">
                          Barang tidak ditemukan.
                        </p>
                      ) : (
                        barangResults.map((b) => (
                          <button
                            key={b.id}
                            className="w-full text-left px-2.5 py-1.5 hover:bg-muted/60 rounded-md transition-colors"
                            onClick={() => addEditItem(b)}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-xs font-bold font-mono uppercase text-foreground truncate">
                                  {b.part_number}
                                </p>
                                <p className="text-[10px] text-muted-foreground truncate">
                                  {b.part_name}
                                </p>
                              </div>
                              <Badge
                                variant="outline"
                                className="text-[9px] font-bold h-4 px-1.5 shrink-0 text-muted-foreground uppercase"
                              >
                                {b.part_satuan}
                              </Badge>
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
            )}
          </Content>

          {((!modEditMode && isPendingApprover && isLastApprover) ||
            showModAllocationForm) && (
            <Content title="Perencanaan Pemenuhan (Decision Making)">
              <div className="space-y-6">
                <div className="bg-primary/5 border border-primary/20 rounded-lg p-4 flex items-start gap-4 ring-1 ring-primary/10 mb-4">
                  <div className="h-10 w-10 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                    <Info className="h-5 w-5 text-primary" />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-foreground uppercase tracking-tight">
                      Final Decision Required
                    </h4>
                    <p className="text-xs text-primary leading-relaxed mt-1">
                      {showModAllocationForm
                        ? "Jalur approval yang Anda edit membuat MR ini langsung berstatus approved. Tentukan alokasi barang antara Share Stock dan Purchase Request sebelum menyimpan."
                        : "Sebagai penyetuju terakhir, Anda perlu menentukan alokasi barang antara Share Stock (dari cabang lain) dan Purchase Request (pengadaan baru)."}
                    </p>
                  </div>
                </div>

                {allocations.map((alloc) => (
                  <div
                    key={alloc.mr_item_id}
                    className={`border rounded-xl overflow-hidden bg-background transition-all p-5 space-y-4 shadow-sm ${
                      alloc.rejected
                        ? "border-destructive/40 bg-destructive/5"
                        : "border-border hover:border-primary/50"
                    }`}
                  >
                    <div className="flex flex-col xl:flex-row xl:items-start xl:justify-between gap-4">
                      <div className="min-w-0">
                        <h4 className="text-base font-black text-foreground uppercase tracking-wide font-mono">
                          {alloc.part_number}
                        </h4>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <span className="rounded-md border border-border bg-muted/50 px-2 py-1 text-[10px] font-bold text-muted-foreground uppercase tracking-widest">
                            Req Qty: {alloc.qty_request}
                          </span>
                          {alloc.rejected ? (
                            <span className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-[10px] font-bold text-destructive uppercase tracking-widest">
                              Item Ditolak
                            </span>
                          ) : (
                            <>
                              <span className="rounded-md border border-primary/20 bg-primary/5 px-2 py-1 text-[10px] font-bold text-primary uppercase tracking-widest">
                                PR Plan: {alloc.qty_pr}
                              </span>
                              <span className="rounded-md border border-success/20 bg-success/5 px-2 py-1 text-[10px] font-bold text-success uppercase tracking-widest">
                                Share Plan: {alloc.qty_sharestock_total}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col sm:flex-row gap-2 w-full xl:w-auto">
                        {!alloc.rejected && (
                          <Button
                            size="sm"
                            onClick={() => addShareStockLine(alloc.mr_item_id)}
                            className="h-9 w-full xl:w-auto gap-2 bg-background text-primary border border-primary/30 hover:bg-primary hover:text-primary-foreground font-bold text-xs shadow-sm transition-all"
                          >
                            <PlusCircle className="h-3.5 w-3.5" /> Tambah
                            Alokasi Stok
                          </Button>
                        )}
                        {!showModAllocationForm && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setItemRejected(alloc.mr_item_id, !alloc.rejected)
                            }
                            className={`h-9 w-full xl:w-auto gap-2 font-bold text-xs shadow-sm transition-all ${
                              alloc.rejected
                                ? "border-border text-foreground"
                                : "border-destructive/30 text-destructive hover:bg-destructive hover:text-destructive-foreground"
                            }`}
                          >
                            <ThumbsDown className="h-3.5 w-3.5" />
                            {alloc.rejected ? "Batal Tolak" : "Tolak Item"}
                          </Button>
                        )}
                      </div>
                    </div>

                    {alloc.rejected && (
                      <div className="space-y-1.5">
                        <Label className="text-[10px] font-bold text-destructive uppercase tracking-widest">
                          Keterangan Penolakan *
                        </Label>
                        <Textarea
                          placeholder="Alasan item ini ditolak..."
                          className="min-h-20 text-xs bg-background"
                          value={alloc.reject_reason || ""}
                          onChange={(e) =>
                            updateRejectReason(alloc.mr_item_id, e.target.value)
                          }
                        />
                      </div>
                    )}

                    {alloc.sharestocks.length > 0 && (
                      <div className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border border-warning/30 bg-warning/5 p-2.5">
                        <label className="text-[10px] font-bold text-warning uppercase tracking-widest whitespace-nowrap">
                          Deadline Supply
                        </label>
                        <Input
                          type="date"
                          className="h-9 w-full sm:w-48 text-[11px] font-bold"
                          value={alloc.deadline || ""}
                          min={businessToday()}
                          max={
                            mr?.mr_due_date
                              ? String(mr.mr_due_date).slice(0, 10)
                              : undefined
                          }
                          onChange={(e) =>
                            updateAllocationDeadline(
                              alloc.mr_item_id,
                              e.target.value,
                            )
                          }
                        />
                        <span className="text-[10px] font-medium text-muted-foreground">
                          Target tanggal cabang sumber mengirim stok ini.
                        </span>
                      </div>
                    )}

                    {alloc.sharestocks.length > 0 && (
                      <div className="space-y-2.5 mt-2">
                        {alloc.sharestocks.map((ss: any, idx: number) => {
                          const avail = getAvailableStock(
                            alloc.part_id,
                            ss.source_cabang_id,
                          );
                          const otherRowsTotal = alloc.sharestocks.reduce(
                            (sum: number, s: any, i: number) =>
                              i === idx ? sum : sum + Number(s.qty || 0),
                            0,
                          );
                          const remainingRequest = Math.max(
                            0,
                            alloc.qty_request - otherRowsTotal,
                          );
                          return (
                            <div key={idx} className="space-y-1">
                              <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_110px_44px] gap-2 items-center bg-muted/40 p-2.5 rounded-lg border border-border">
                                <select
                                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-[11px] font-bold uppercase outline-none focus:ring-1 focus:ring-ring"
                                  value={ss.source_cabang_id}
                                  onChange={(e) =>
                                    updateShareStockLine(
                                      alloc.mr_item_id,
                                      idx,
                                      "source_cabang_id",
                                      e.target.value,
                                    )
                                  }
                                >
                                  <option value="">Pilih Sumber...</option>
                                  {cabangs.map((c) => {
                                    const cAvail = getAvailableStock(
                                      alloc.part_id,
                                      c.id,
                                    );
                                    const isDestination = c.id === mr?.cabang_id;
                                    return (
                                      <option
                                        key={c.id}
                                        value={c.id}
                                        disabled={cAvail <= 0 || isDestination}
                                      >
                                        {c.nama_cabang} — {cAvail} stok
                                        {isDestination
                                          ? " (gudang tujuan MR)"
                                          : cAvail <= 0
                                            ? " (kosong)"
                                            : ""}
                                      </option>
                                    );
                                  })}
                                </select>
                                <Input
                                  type="number"
                                  placeholder="Qty"
                                  min="0"
                                  max={Math.min(avail, remainingRequest) || undefined}
                                  className="h-9 w-full text-center font-bold text-[11px]"
                                  value={ss.qty || ""}
                                  onChange={(e) =>
                                    updateShareStockLine(
                                      alloc.mr_item_id,
                                      idx,
                                      "qty",
                                      e.target.value,
                                    )
                                  }
                                />
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8 text-muted-foreground hover:text-destructive rounded-md"
                                  onClick={() =>
                                    removeShareStockLine(alloc.mr_item_id, idx)
                                  }
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                              {ss.source_cabang_id && (
                                <p className="px-1 text-[10px] font-semibold text-muted-foreground">
                                  Stok tersedia di gudang ini:{" "}
                                  <span
                                    className={
                                      avail > 0
                                        ? "text-success"
                                        : "text-destructive"
                                    }
                                  >
                                    {avail}
                                  </span>
                                  {Number(ss.qty) > avail && (
                                    <span className="text-destructive">
                                      {" "}
                                      — qty melebihi stok!
                                    </span>
                                  )}
                                </p>
                              )}
                              <p className="px-1 text-[10px] font-semibold text-muted-foreground">
                                Sisa qty request yang bisa dialokasikan:{" "}
                                <span
                                  className={
                                    remainingRequest > 0
                                      ? "text-success"
                                      : "text-destructive"
                                  }
                                >
                                  {remainingRequest}
                                </span>
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </Content>
          )}
        </div>

        <div className="col-span-12 lg:col-span-4 space-y-4 md:space-y-6">
          {modEditMode ? (
            <Content title="Tindakan">
              <div className="rounded-lg border border-warning/30 bg-warning/5 p-4 text-[11px] font-semibold text-warning">
                Sedang dalam mode Moderator Edit. Tombol approve/reject normal
                disembunyikan sementara — atur status tiap tahap langsung di
                panel Jalur Approval di bawah.
              </div>
            </Content>
          ) : (
          <Content title="Tindakan">
            <div className="space-y-4">
              {isPendingApprover ? (
                <div className="flex flex-col gap-3">
                  <Button
                    className="w-full h-12 gap-2 bg-success hover:bg-success/90 text-success-foreground font-black uppercase text-xs tracking-widest shadow-lg"
                    onClick={handleOpenApproveFlow}
                    disabled={submitting}
                  >
                    {submitting ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ThumbsUp className="h-4 w-4" />
                    )}
                    Setujui & Tandatangan
                  </Button>
                  <Button
                    variant="outline"
                    className="w-full h-12 gap-2 border-border text-foreground hover:bg-destructive/5 hover:text-destructive hover:border-destructive/30 font-bold uppercase text-xs transition-all"
                    onClick={() => setIsRejectDialogOpen(true)}
                    disabled={submitting}
                  >
                    <ThumbsDown className="h-4 w-4" /> Tolak Request
                  </Button>
                </div>
              ) : mr?.mr_status === "rejected" ? (
                <div className="bg-destructive/5 border border-destructive/20 rounded-lg p-4 space-y-2">
                  <div className="flex items-center gap-2 text-destructive">
                    <AlertTriangle className="h-4 w-4" />
                    <span className="text-xs font-black uppercase tracking-tight">
                      Request Ditolak
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground italic font-medium leading-relaxed">
                    "{mr?.rejection_reason}"
                  </p>
                </div>
              ) : (
                <div className="text-center py-6 bg-muted/30 rounded-xl border border-dashed border-border space-y-3">
                  <div className="h-10 w-10 rounded-full bg-background flex items-center justify-center mx-auto shadow-sm">
                    <Clock className="h-5 w-5 text-muted-foreground/40" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-[10px] font-black text-muted-foreground uppercase tracking-widest leading-tight">
                      {mr?.mr_status === "approved"
                        ? "SELURUH PROSES SELESAI"
                        : "MENUNGGU PROSES APPROVAL"}
                    </p>
                    <p className="text-[9px] text-muted-foreground/50 font-bold uppercase">
                      Transaction Closed for Editing
                    </p>
                  </div>
                  {mr?.mr_status === "approved" && (
                    <Link href={`/working-order/create?mr_id=${mr.id}`}>
                      <Button
                        variant="outline"
                        className="gap-2 font-bold text-xs uppercase"
                      >
                        <Factory className="h-4 w-4" /> Buat WO dari MR ini
                      </Button>
                    </Link>
                  )}
                </div>
              )}
            </div>
          </Content>
          )}

          <Content title="Jalur Approval">
            {modEditMode ? (
              <div className="space-y-4">
                {modDowngradeLocked && (
                  <div
                    className={`rounded-lg border px-3 py-2.5 text-[11px] font-semibold leading-relaxed ${
                      modBlockedDowngrade
                        ? "border-destructive/40 bg-destructive/10 text-destructive"
                        : "border-warning/40 bg-warning/10 text-warning"
                    }`}
                  >
                    {modBlockedDowngrade ? (
                      <>
                        Tidak bisa disimpan: MR ini sudah punya distribusi stock
                        (Share Stock/PR/Delivery), tapi jalur approval yang Anda
                        atur sekarang membuat status turun dari <strong>approved</strong>.
                        Kembalikan semua tahap ke approved, atau bereskan dulu
                        distribusi stock-nya sebelum menurunkan status.
                      </>
                    ) : (
                      <>
                        MR ini sudah punya distribusi stock (Share Stock/PR/Delivery).
                        Status approval tidak bisa diturunkan dari <strong>approved</strong>{" "}
                        selama distribusi ini belum dibereskan.
                      </>
                    )}
                  </div>
                )}
                <ApprovalFlowEditor
                  steps={modApprovals}
                  onChange={setModApprovals}
                  templateType="Material Request"
                  templateCabangId={modCabangId ? Number(modCabangId) : (mr?.cabang_id ?? null)}
                  requesterId={mr?.mr_pic_id ?? null}
                />
                {modApprovals.some((a) => a.status === "rejected") && (
                  <div className="space-y-1.5">
                    <Label className="text-[11px] font-bold uppercase text-muted-foreground">
                      Alasan Penolakan
                    </Label>
                    <Textarea
                      value={modRejectionReason}
                      onChange={(e) => setModRejectionReason(e.target.value)}
                      placeholder="Wajib diisi karena ada tahap berstatus rejected..."
                      className="h-24 resize-none text-sm"
                    />
                  </div>
                )}
              </div>
            ) : (
            <div className="space-y-2.5">
              {mr?.approvals
                ?.sort((a: any, b: any) => a.step_order - b.step_order)
                .map((approval: any, idx: number) => {
                  const isApproved = approval.status === "approved";
                  const isPending = approval.status === "pending";

                  return (
                    <div
                      key={idx}
                      className="rounded-lg border border-border bg-muted/20 p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <h5 className="text-[12px] font-black text-foreground uppercase tracking-tight leading-snug">
                          {idx + 1}. {approval.nama}
                        </h5>
                        {isApproved ? (
                          <Badge className="h-3.5 px-1.5 bg-success/10 text-success border-none text-[7px] font-black uppercase shrink-0">
                            Approved
                          </Badge>
                        ) : isPending ? (
                          <Badge
                            variant="outline"
                            className="h-3.5 px-1.5 text-primary border-primary/20 bg-primary/5 text-[7px] font-black uppercase shrink-0"
                          >
                            Current Step
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="h-3.5 px-1.5 text-muted-foreground border-border bg-muted/30 text-[7px] font-black uppercase shrink-0"
                          >
                            Pending
                          </Badge>
                        )}
                      </div>

                      <p className="mt-1 text-[9px] text-muted-foreground font-bold uppercase tracking-widest">
                        {approval.role || "Personnel"}
                      </p>

                      {isApproved ? (
                        <div className="flex items-center gap-1.5 mt-1.5 text-muted-foreground">
                          <Clock className="h-2.5 w-2.5 shrink-0" />
                          <span className="text-[9px] font-black uppercase tracking-tighter">
                            {formatDateTime(approval.processed_at)}
                          </span>
                        </div>
                      ) : (
                        <p className="mt-1.5 text-[9px] font-bold text-muted-foreground italic uppercase">
                          Menunggu giliran approval
                        </p>
                      )}
                      {approval.signature_url && (
                        <Badge
                          variant="outline"
                          className="mt-1.5 h-3.5 px-1.5 text-[7px] text-success border-success/30 bg-success/10 font-black uppercase"
                        >
                          Signed
                        </Badge>
                      )}
                    </div>
                  );
                })}
            </div>
            )}
          </Content>

          <Content>
            <ModeratorEditLogPanel
              docType="mr"
              docId={Number(mrId)}
              refreshKey={modLogRefreshKey}
            />
          </Content>
        </div>
      </div>

      <Dialog open={isRejectDialogOpen} onOpenChange={setIsRejectDialogOpen}>
        <DialogContent className="sm:max-w-106.25 rounded-2xl border-none shadow-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive uppercase font-black text-xl tracking-tight">
              <ThumbsDown className="h-6 w-6" /> Alasan Penolakan
            </DialogTitle>
            <DialogDescription className="font-bold text-muted-foreground text-xs uppercase pt-2">
              Berikan alasan penolakan yang jelas agar pemohon dapat melakukan
              perbaikan.
            </DialogDescription>
          </DialogHeader>
          <div className="py-6 space-y-4">
            <Label
              htmlFor="reason"
              className="text-[10px] font-black uppercase text-muted-foreground tracking-widest"
            >
              Keterangan Penolakan
            </Label>
            <Textarea
              id="reason"
              placeholder="Tulis alasan di sini..."
              className="h-40 resize-none font-bold text-foreground border-2 border-border focus:border-destructive rounded-xl p-4 shadow-inner"
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
            />
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="ghost"
              className="font-bold uppercase text-xs"
              onClick={() => setIsRejectDialogOpen(false)}
              disabled={submitting}
            >
              Batal
            </Button>
            <Button
              variant="destructive"
              className="font-black uppercase text-xs shadow-lg rounded-xl h-12 px-6"
              onClick={handleReject}
              disabled={submitting}
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                "Konfirmasi Tolak"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <MrDecisionPreviewDialog
        open={isDecisionPreviewOpen}
        onOpenChange={setIsDecisionPreviewOpen}
        mr={mr}
        items={items}
        allocations={allocations}
        cabangs={cabangs}
        approverName={nextApprover?.nama}
        onConfirm={() => {
          setIsDecisionPreviewOpen(false);
          setIsSignatureDialogOpen(true);
        }}
      />

      <MRSignatureDialog
        open={isSignatureDialogOpen}
        onOpenChange={setIsSignatureDialogOpen}
        onConfirm={handleApproveConfirm}
      />

      <EditShareStockAllocationDialog
        mrId={Number(mrId)}
        open={editShareStockOpen}
        onOpenChange={setEditShareStockOpen}
        onUpdated={() => {
          fetchDetails();
          setModLogRefreshKey((k) => k + 1);
        }}
      />

      {isModerator && kodeDialogOpen && mr && (
        <EditMrKodeDialog
          open
          onOpenChange={setKodeDialogOpen}
          mrId={Number(mrId)}
          currentKode={mr.mr_kode}
          onSaved={() => {
            setModLogRefreshKey((k) => k + 1);
            fetchDetails();
          }}
        />
      )}
    </>
  );
}
