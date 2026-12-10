"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import {
  BadgeDollarSign,
  Check,
  ChevronsUpDown,
  MapPin,
  Plus,
  Printer,
  ShieldAlert,
  X,
} from "lucide-react";
import { useDebounce } from "use-debounce";
import { toast } from "@/lib/toast";
import { Content } from "@/components/content";
import { useColumnOrder } from "@/hooks/use-column-order";
import { useUrlListState } from "@/hooks/use-url-list-state";
import { useUrlSearchInput } from "@/hooks/use-url-search-input";
import {
  ColumnOrderReset,
  ReorderableHeaderRow,
  ReorderableTableHead,
  type ReorderableColumn,
} from "@/components/reorderable-table-head";
import { StickyHeaderTable } from "@/components/sticky-header-table";
import { TablePaginationFooter } from "@/components/table-pagination-footer";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type ActiveFilter,
  FilterField,
  FilterFields,
  FilterPanel,
  FilterRange,
  FilterRangeFields,
  filterOptionLabel,
  formatFilterDate,
  formatFilterRange,
} from "@/components/filter-panel";
import { MultiSelect } from "@/components/ui/multi-select";
import { ListSearchInput } from "@/components/list-search-input";
import { RowActionsMenu } from "@/components/row-actions-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { DatePickerString } from "@/components/date-picker-string";
import {
  approveSpbInvoice,
  createSpbInvoice,
  getStockOutApprovalTemplates,
  getSpbDoDetailsByDoId,
  getSpbDoOptionsForInvoice,
  getSpbInvoiceList,
  rejectSpbInvoice,
} from "@/services/spb-actions";
import {
  moderatorEditSpbInvoice,
  ModeratorApprovalStep,
} from "@/services/moderator-edit-actions";
import { StockOutModeratorEditDialog } from "@/components/moderator/stock-out-moderator-edit-dialog";
import { cn, formatDate, ymdToLocalStartIso } from "@/lib/utils";
import { createClient } from "@/lib/supabase/client";
import { getSessionUser } from "@/lib/supabase/session-user";

type DoOption = {
  id: number;
  do_no: string;
  po?: {
    po_no?: string;
    spb?: { spb_no?: string } | null;
  } | null;
};

type DoDetailRow = {
  id: number;
  po_detail?: {
    spb_detail?: {
      dtl_spb_part_number: string;
      dtl_spb_part_name: string;
      dtl_spb_qty: number;
      dtl_spb_part_satuan: string;
    } | null;
  } | null;
};

type ApprovalTemplateOption = {
  id: number;
  name: string;
  cabang_id: number | null;
};

// Harus sama dengan kolom yang dicari di service list.
const SPB_INVOICE_SEARCH_FIELDS = ["No Invoice"];

// Kolom sebelum "Aksi". Id kolom yang bisa di-sort = key sort di service.
const SPB_INVOICE_COLUMNS = [
  { id: "spb_no", label: "No SPB" },
  { id: "po_no", label: "No PO" },
  { id: "do_no", label: "No DO" },
  { id: "invoice_no", label: "No Invoice", sortDirection: "asc" },
  { id: "invoice_date", label: "Tanggal Invoice", sortDirection: "desc" },
  { id: "invoice_email_date", label: "Tanggal Email ke Site", sortDirection: "desc" },
  { id: "approval_status", label: "Approval", sortDirection: "asc" },
  { id: "created_at", label: "Created", sortDirection: "desc" },
] as const satisfies readonly ReorderableColumn[];
type SpbInvoiceColumnId = (typeof SPB_INVOICE_COLUMNS)[number]["id"];

const APPROVAL_STATUS_OPTIONS = [
  { label: "Open", value: "open" },
  { label: "Completed", value: "completed" },
  { label: "Rejected", value: "rejected" },
];

const PAYMENT_STATUS_OPTIONS = [
  { label: "Paid", value: "paid" },
  { label: "Unpaid", value: "unpaid" },
];

export default function SpbInvoicePage() {
  const supabase = createClient();
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const columnOrder = useColumnOrder("wms:table-column-order:spb-invoice", SPB_INVOICE_COLUMNS);
  // Filter, sort & halaman disimpan di URL (hooks/use-url-list-state.ts).
  const urlState = useUrlListState();
  const debouncedSearch = urlState.get("search");
  const [search, setSearch, resetSearch] = useUrlSearchInput(
    debouncedSearch,
    (value) => urlState.set({ search: value }, { resetPage: true }),
  );
  const dateFrom = urlState.get("dari");
  const setDateFrom = (v: string) =>
    urlState.set({ dari: v }, { resetPage: true });
  const dateTo = urlState.get("sampai");
  const setDateTo = (v: string) =>
    urlState.set({ sampai: v }, { resetPage: true });
  const emailFrom = urlState.get("email_dari");
  const setEmailFrom = (v: string) =>
    urlState.set({ email_dari: v }, { resetPage: true });
  const emailTo = urlState.get("email_sampai");
  const setEmailTo = (v: string) =>
    urlState.set({ email_sampai: v }, { resetPage: true });
  const locationFilters = urlState.list("lokasi");
  const setLocationFilters = (v: string[]) =>
    urlState.set({ lokasi: v }, { resetPage: true });
  const approvalFilters = urlState.list("approval");
  const setApprovalFilters = (v: string[]) =>
    urlState.set({ approval: v }, { resetPage: true });
  const paymentFilters = urlState.list("payment");
  const setPaymentFilters = (v: string[]) =>
    urlState.set({ payment: v }, { resetPage: true });
  const [availableCabang, setAvailableCabang] = useState<
    { id: number; nama_cabang: string }[]
  >([]);
  const sort = urlState.get("sort", "created_at_desc");
  const setSort = (v: string) =>
    urlState.set({ sort: v === "created_at_desc" ? "" : v });
  const page = urlState.getNumber("page", 1);
  const setPage = (p: number) => urlState.set({ page: p === 1 ? "" : p });
  const limit = urlState.getNumber("limit", 25);
  const setLimit = (n: number) => urlState.set({ limit: n === 25 ? "" : n });
  const [doOptionSearch, setDoOptionSearch] = useState("");
  const [debouncedDoOptionSearch] = useDebounce(doOptionSearch, 300);

  const [doOptions, setDoOptions] = useState<DoOption[]>([]);
  const [selectedDoId, setSelectedDoId] = useState("");
  const [selectedDoLabel, setSelectedDoLabel] = useState("");
  const [openDoCombobox, setOpenDoCombobox] = useState(false);
  const [doDetails, setDoDetails] = useState<DoDetailRow[]>([]);
  const [selectedDetailIds, setSelectedDetailIds] = useState<number[]>([]);

  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [emailDate, setEmailDate] = useState("");
  const [approvalTemplateId, setApprovalTemplateId] = useState("");
  const [approvalTemplates, setApprovalTemplates] = useState<
    ApprovalTemplateOption[]
  >([]);
  const [submitting, setSubmitting] = useState(false);
  const [openCreateModal, setOpenCreateModal] = useState(false);
  const [userId, setUserId] = useState("");

  // Moderator Edit state
  const [isModerator, setIsModerator] = useState(false);
  const [modOpen, setModOpen] = useState(false);
  const [modSaving, setModSaving] = useState(false);
  const [modRow, setModRow] = useState<any>(null);
  const [modInvoiceDate, setModInvoiceDate] = useState("");
  const [modInvoiceEmailDate, setModInvoiceEmailDate] = useState("");
  const [modApprovals, setModApprovals] = useState<ModeratorApprovalStep[]>([]);
  const [modRejectionReason, setModRejectionReason] = useState("");
  const [modTemplateId, setModTemplateId] = useState<number | null>(null);

  const selectedDo = useMemo(
    () => doOptions.find((s) => String(s.id) === selectedDoId),
    [doOptions, selectedDoId],
  );

  const fetchList = async () => {
    setLoading(true);
    const res = await getSpbInvoiceList({
      search: debouncedSearch || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      emailFrom: emailFrom || undefined,
      emailTo: emailTo || undefined,
      cabangIds:
        locationFilters.length > 0 ? locationFilters.map(Number) : undefined,
      approvalStatus: approvalFilters.length > 0 ? approvalFilters : undefined,
      paymentStatus: paymentFilters.length > 0 ? paymentFilters : undefined,
      sort,
      page,
      limit,
    });
    if (res.error) {
      toast.error(res.error);
      setRows([]);
      setTotal(0);
    } else {
      setRows(res.data || []);
      setTotal(res.count || 0);
    }
    setLoading(false);
  };

  const fetchDoOptions = async () => {
    const res = await getSpbDoOptionsForInvoice({
      search: debouncedDoOptionSearch || undefined,
      limit: 15,
    });
    if (res.error) return;
    setDoOptions((res.data || []) as DoOption[]);
  };

  useEffect(() => {
    fetchList();
  }, [
    debouncedSearch,
    dateFrom,
    dateTo,
    emailFrom,
    emailTo,
    locationFilters,
    approvalFilters,
    paymentFilters,
    sort,
    page,
    limit,
  ]);

  useEffect(() => {
    supabase
      .from("cabang")
      .select("id, nama_cabang")
      .eq("is_active", true)
      .order("nama_cabang")
      .then(({ data }) => setAvailableCabang(data || []));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetFilters = () => {
    resetSearch();
    urlState.reset();
  };

  const locationOptions = availableCabang.map((c) => ({
    label: c.nama_cabang,
    value: c.id.toString(),
  }));
  const optionLabels = (
    options: { label: string; value: string }[],
    values: string[],
  ) => values.map((v) => filterOptionLabel(options, v)).join(", ");

  // Chip filter aktif di FilterPanel (tetap tampil walau panel tertutup).
  const activeFilters: ActiveFilter[] = [];
  if (locationFilters.length > 0)
    activeFilters.push({
      key: "lokasi",
      label: "Lokasi",
      value: optionLabels(locationOptions, locationFilters),
      onRemove: () => setLocationFilters([]),
    });
  if (approvalFilters.length > 0)
    activeFilters.push({
      key: "approval",
      label: "Approval",
      value: optionLabels(APPROVAL_STATUS_OPTIONS, approvalFilters),
      onRemove: () => setApprovalFilters([]),
    });
  if (paymentFilters.length > 0)
    activeFilters.push({
      key: "payment",
      label: "Payment",
      value: optionLabels(PAYMENT_STATUS_OPTIONS, paymentFilters),
      onRemove: () => setPaymentFilters([]),
    });
  if (emailFrom || emailTo)
    activeFilters.push({
      key: "email",
      label: "Tgl Email",
      value: formatFilterRange(emailFrom, emailTo, formatFilterDate),
      onRemove: () =>
        urlState.set({ email_dari: "", email_sampai: "" }, { resetPage: true }),
    });
  if (dateFrom || dateTo)
    activeFilters.push({
      key: "tanggal",
      label: "Tanggal",
      value: formatFilterRange(dateFrom, dateTo, formatFilterDate),
      onRemove: () => urlState.set({ dari: "", sampai: "" }, { resetPage: true }),
    });

  const handleSortChange = (nextSort: string) => {
    setSort(nextSort);
    setPage(1);
  };

  useEffect(() => {
    const loadUser = async () => {
      const {
        data: { user },
      } = await getSessionUser(supabase);
      if (user?.id) {
        setUserId(user.id);
        const { data: roleRows } = await supabase
          .from("user_roles")
          .select("roles(name)")
          .eq("user_id", user.id);
        setIsModerator(
          (roleRows || []).some((r: any) => r.roles?.name === "moderator"),
        );
      }
    };
    loadUser();
  }, [supabase]);

  useEffect(() => {
    if (!openCreateModal) return;
    fetchDoOptions();
  }, [openCreateModal, debouncedDoOptionSearch]);

  useEffect(() => {
    const loadTemplates = async () => {
      if (!openCreateModal) return;
      const res = await getStockOutApprovalTemplates("spb_invoice");
      if (!res.error) {
        setApprovalTemplates((res.data || []) as ApprovalTemplateOption[]);
      }
    };

    loadTemplates();
  }, [openCreateModal]);

  useEffect(() => {
    const loadDetails = async () => {
      if (!selectedDoId) {
        setDoDetails([]);
        setSelectedDetailIds([]);
        return;
      }
      const res = await getSpbDoDetailsByDoId(Number(selectedDoId));
      if (res.error) {
        toast.error(res.error);
        setDoDetails([]);
        return;
      }
      setDoDetails((res.data || []) as DoDetailRow[]);
      setSelectedDetailIds([]);
    };

    loadDetails();
  }, [selectedDoId]);

  const toggleDetail = (id: number, checked: boolean) => {
    setSelectedDetailIds((prev) =>
      checked ? [...prev, id] : prev.filter((v) => v !== id),
    );
  };

  const submit = async () => {
    if (!selectedDoId) return toast.error("Pilih SPB-DO.");
    if (!invoiceNo.trim()) return toast.error("No Invoice wajib diisi.");
    if (!approvalTemplateId)
      return toast.error("Template approval wajib dipilih.");
    if (!selectedDetailIds.length) return toast.error("Pilih minimal 1 item.");

    setSubmitting(true);
    const res = await createSpbInvoice({
      spb_do_id: Number(selectedDoId),
      invoice_no: invoiceNo,
      invoice_date: invoiceDate ? ymdToLocalStartIso(invoiceDate) : undefined,
      invoice_email_date: emailDate ? ymdToLocalStartIso(emailDate) : undefined,
      approval_template_id: Number(approvalTemplateId),
      details: selectedDetailIds.map((id) => ({ spb_do_dtl_id: id })),
    });
    setSubmitting(false);

    if (res.error) {
      toast.error(res.error);
      return;
    }

    toast.success("Invoice SPB berhasil dibuat.");
    resetCreateForm();
    setOpenCreateModal(false);
    fetchList();
  };

  const resetCreateForm = () => {
    setInvoiceNo("");
    setInvoiceDate("");
    setEmailDate("");
    setApprovalTemplateId("");
    setSelectedDoId("");
    setSelectedDoLabel("");
    setDoOptionSearch("");
    setOpenDoCombobox(false);
    setDoDetails([]);
    setSelectedDetailIds([]);
  };

  const handleOpenCreateModal = (open: boolean) => {
    setOpenCreateModal(open);
    if (!open) {
      resetCreateForm();
    }
  };

  const onApprove = async (id: number) => {
    const res = await approveSpbInvoice(id);
    if (res.error) return toast.error(res.error);
    toast.success("Approval invoice berhasil diproses.");
    fetchList();
  };

  const onReject = async (id: number) => {
    const reason = window.prompt("Alasan reject Invoice SPB:");
    if (!reason) return;
    const res = await rejectSpbInvoice(id, reason);
    if (res.error) return toast.error(res.error);
    toast.success("Invoice SPB berhasil direject.");
    fetchList();
  };

  const isMyApprovalTurn = (row: any) => {
    return (row.approvals || []).some(
      (a: any) => a.userid === userId && a.status === "pending",
    );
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
    position: a.position ?? null,
  });

  const openModEdit = (row: any) => {
    setModRow(row);
    setModInvoiceDate(row.invoice_date ? String(row.invoice_date).slice(0, 10) : "");
    setModInvoiceEmailDate(
      row.invoice_email_date ? String(row.invoice_email_date).slice(0, 10) : "",
    );
    setModApprovals((row.approvals || []).map(normalizeApprovalStep));
    setModRejectionReason("");
    setModTemplateId(row.approval_template_id ?? null);
    setModOpen(true);
  };

  const handleModSave = async () => {
    if (!modRow) return;
    setModSaving(true);
    const res = await moderatorEditSpbInvoice(modRow.id, {
      invoice_date: modInvoiceDate ? ymdToLocalStartIso(modInvoiceDate) : null,
      invoice_email_date: modInvoiceEmailDate ? ymdToLocalStartIso(modInvoiceEmailDate) : null,
      approval_template_id: modTemplateId ?? undefined,
      approvals: modApprovals,
      rejection_reason: modRejectionReason,
    });
    if (res.error) {
      toast.error(res.error);
      setModSaving(false);
      return;
    }
    toast.success("Moderator Edit berhasil disimpan.");
    setModOpen(false);
    setModSaving(false);
    fetchList();
  };

  // Satu sel per id kolom; urutannya diatur useColumnOrder.
  const renderCell = (row: any, id: SpbInvoiceColumnId) => {
    switch (id) {
      case "spb_no":
        return (
          <TableCell>{row.do?.po?.spb?.spb_no || "-"}</TableCell>
        );
      case "po_no":
        return (
          <TableCell>{row.do?.po?.po_no || "-"}</TableCell>
        );
      case "do_no":
        return (
          <TableCell>{row.do?.do_no || "-"}</TableCell>
        );
      case "invoice_no":
        return (
          <TableCell className="font-medium">
            {row.invoice_no}
          </TableCell>
        );
      case "invoice_date":
        return (
          <TableCell>
            {row.invoice_date ? formatDate(row.invoice_date) : "-"}
          </TableCell>
        );
      case "invoice_email_date":
        return (
          <TableCell>
            {row.invoice_email_date
              ? formatDate(row.invoice_email_date)
              : "-"}
          </TableCell>
        );
      case "approval_status":
        return (
          <TableCell>{row.approval_status || "open"}</TableCell>
        );
      case "created_at":
        return (
          <TableCell>{formatDate(row.created_at)}</TableCell>
        );
    }
  };

  return (
    <>
      <Content>
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-center">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded bg-primary text-primary-foreground shadow-sm flex items-center justify-center">
              <BadgeDollarSign className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-foreground">
                INVOICE (SPB)
              </h1>
              <p className="mt-1 text-[10px] font-bold uppercase text-muted-foreground">
                Attach Invoice ke SPB-DO
              </p>
            </div>
          </div>

          <Button
            className="h-9 shrink-0 gap-2 rounded-md px-4 text-xs font-bold uppercase shadow-sm"
            onClick={() => setOpenCreateModal(true)}
          >
            <Plus className="h-4 w-4" /> BUAT INVOICE
          </Button>
        </div>
      </Content>

      <Content>
        <div className="space-y-3">
          <ListSearchInput
            placeholder="Cari No Invoice"
            value={search}
            onChange={setSearch}
            searchableFields={SPB_INVOICE_SEARCH_FIELDS}
          />

          <FilterPanel activeFilters={activeFilters} onReset={resetFilters}>
            <FilterFields>
              <FilterField label="Lokasi">
                <MultiSelect
                  placeholder="Semua Lokasi"
                  icon={<MapPin className="h-3 w-3 text-muted-foreground" />}
                  searchable
                  selected={locationFilters}
                  onChange={setLocationFilters}
                  options={locationOptions}
                />
              </FilterField>
              <FilterField label="Approval">
                <MultiSelect
                  placeholder="Semua Approval"
                  selected={approvalFilters}
                  onChange={setApprovalFilters}
                  options={APPROVAL_STATUS_OPTIONS}
                />
              </FilterField>
              <FilterField label="Status Payment">
                <MultiSelect
                  placeholder="Semua"
                  selected={paymentFilters}
                  onChange={setPaymentFilters}
                  options={PAYMENT_STATUS_OPTIONS}
                />
              </FilterField>
            </FilterFields>
            <FilterRangeFields>
              <FilterField label="Tanggal Invoice">
                <FilterRange
                  from={
                    <DatePickerString
                      value={dateFrom}
                      onChange={setDateFrom}
                      placeholder="Dari"
                      className="h-9 w-full text-xs font-medium"
                    />
                  }
                  to={
                    <DatePickerString
                      value={dateTo}
                      onChange={setDateTo}
                      placeholder="Sampai"
                      className="h-9 w-full text-xs font-medium"
                    />
                  }
                />
              </FilterField>
              <FilterField label="Tanggal Email ke Site">
                <FilterRange
                  from={
                    <DatePickerString
                      value={emailFrom}
                      onChange={setEmailFrom}
                      placeholder="Dari"
                      className="h-9 w-full text-xs font-medium"
                    />
                  }
                  to={
                    <DatePickerString
                      value={emailTo}
                      onChange={setEmailTo}
                      placeholder="Sampai"
                      className="h-9 w-full text-xs font-medium"
                    />
                  }
                />
              </FilterField>
            </FilterRangeFields>
          </FilterPanel>
        </div>
      </Content>

      <Content>
        {columnOrder.isCustomOrder && (
          <ColumnOrderReset onReset={columnOrder.resetOrder} />
        )}
        <StickyHeaderTable
          className="min-w-[1300px]"
          containerClassName="rounded-md border"
          header={
            <ReorderableHeaderRow
              order={columnOrder.order}
              onMove={columnOrder.moveColumn}
            >
              {columnOrder.orderedColumns.map((column) => (
                <ReorderableTableHead
                  key={column.id}
                  column={column}
                  sort={{ currentSort: sort, onSort: handleSortChange }}
                />
              ))}
              <TableHead className="w-20 text-right pr-4">Aksi</TableHead>
            </ReorderableHeaderRow>
          }
        >
          <TableBody>
            {loading ? (
              Array.from({ length: limit }, (_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={9}>
                    <Skeleton className="h-8 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : rows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={9}
                  className="h-24 text-center text-muted-foreground"
                >
                  Belum ada data invoice.
                </TableCell>
              </TableRow>
            ) : (
              rows.map((row) => (
                <TableRow key={row.id}>
                  {columnOrder.order.map((id) => (
                    <Fragment key={id}>{renderCell(row, id)}</Fragment>
                  ))}
                  <TableCell className="text-right pr-4">
                    <RowActionsMenu>
                      <DropdownMenuItem
                        onSelect={() => window.open(`/spb/invoice/print/${row.id}`, "_blank")}
                      >
                        <Printer className="mr-2 h-4 w-4" /> Cetak
                      </DropdownMenuItem>
                      {row.approval_status === "open" && isMyApprovalTurn(row) && (
                        <>
                          <DropdownMenuItem
                            onSelect={() => onApprove(row.id)}
                          >
                            <Check className="mr-2 h-4 w-4" /> Approve
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="text-destructive focus:text-destructive"
                            onSelect={() => onReject(row.id)}
                          >
                            <X className="mr-2 h-4 w-4" /> Reject
                          </DropdownMenuItem>
                        </>
                      )}
                      {isModerator && (
                        <DropdownMenuItem
                          className="text-amber-600 focus:text-amber-600"
                          onSelect={() => openModEdit(row)}
                        >
                          <ShieldAlert className="mr-2 h-4 w-4" /> Moderator Edit
                        </DropdownMenuItem>
                      )}
                    </RowActionsMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </StickyHeaderTable>

        <TablePaginationFooter
          currentPage={page}
          totalItems={total}
          limit={limit}
          itemLabel="Invoice SPB"
          onPageChange={setPage}
          onLimitChange={(v) => {
            setLimit(Number(v));
            setPage(1);
          }}
          className="mt-6"
        />
      </Content>

      <Dialog open={openCreateModal} onOpenChange={handleOpenCreateModal}>
        <DialogContent className="sm:max-w-5xl">
          <DialogHeader>
            <DialogTitle>Buat Invoice SPB</DialogTitle>
            <DialogDescription>
              Pilih SPB-DO, isi data invoice, lalu pilih item detail DO.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-2 md:col-span-2">
                <Label>Pilih SPB-DO</Label>
                <Popover open={openDoCombobox} onOpenChange={setOpenDoCombobox}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      role="combobox"
                      aria-expanded={openDoCombobox}
                      className="w-full justify-between font-normal"
                    >
                      <span className="truncate">
                        {selectedDo
                          ? `${selectedDo.do_no} · No SPB: ${selectedDo.po?.spb?.spb_no || "-"}`
                          : selectedDoLabel || "Pilih DO..."}
                      </span>
                      <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    className="w-(--radix-popover-trigger-width) p-0"
                    align="start"
                  >
                    <Command shouldFilter={false}>
                      <CommandInput
                        placeholder="Cari No DO..."
                        value={doOptionSearch}
                        onValueChange={setDoOptionSearch}
                      />
                      <CommandList>
                        <CommandEmpty>Tidak ada DO ditemukan.</CommandEmpty>
                        <CommandGroup>
                          {doOptions.map((item) => {
                            const value = String(item.id);
                            const label = `${item.do_no} - ${item.po?.spb?.spb_no || "-"}`;

                            return (
                              <CommandItem
                                key={item.id}
                                value={label}
                                onSelect={() => {
                                  setSelectedDoId(value);
                                  setSelectedDoLabel(label);
                                  setOpenDoCombobox(false);
                                }}
                                className="items-start gap-2"
                              >
                                <div className="flex min-w-0 flex-1 flex-col">
                                  <span className="font-semibold truncate">
                                    {item.do_no}
                                  </span>
                                  <span className="text-xs text-muted-foreground truncate">
                                    No SPB: {item.po?.spb?.spb_no || "-"}
                                  </span>
                                </div>
                                <Check
                                  className={cn(
                                    "mt-0.5 shrink-0",
                                    selectedDoId === value
                                      ? "opacity-100"
                                      : "opacity-0",
                                  )}
                                />
                              </CommandItem>
                            );
                          })}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              </div>

              <div className="space-y-2">
                <Label>Tanggal Invoice</Label>
                <DatePickerString
                  value={invoiceDate}
                  onChange={setInvoiceDate}
                />
              </div>

              <div className="space-y-2">
                <Label>No Invoice</Label>
                <Input
                  value={invoiceNo}
                  onChange={(e) => setInvoiceNo(e.target.value)}
                />
              </div>

              <div className="space-y-2">
                <Label>Tanggal Email ke Site</Label>
                <DatePickerString value={emailDate} onChange={setEmailDate} />
              </div>

              <div className="space-y-2">
                <Label>Template Approval</Label>
                <Select
                  value={approvalTemplateId}
                  onValueChange={setApprovalTemplateId}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Pilih template approval" />
                  </SelectTrigger>
                  <SelectContent>
                    {approvalTemplates.map((tpl) => (
                      <SelectItem key={tpl.id} value={String(tpl.id)}>
                        {tpl.name}
                        {tpl.cabang_id ? " (Site)" : " (Global)"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {selectedDoId && (
              <div className="rounded-md border">
                <Table
                  className="table-fixed"
                  containerClassName="max-h-[55vh] overflow-y-auto"
                >
                  <TableHeader className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-background [&_th]:shadow-[0_2px_4px_-2px_rgba(0,0,0,0.15)]">
                    <TableRow>
                      <TableHead className="w-10">Pilih</TableHead>
                      <TableHead className="w-32">Part Number</TableHead>
                      <TableHead>Part Name</TableHead>
                      <TableHead className="w-16">Qty</TableHead>
                      <TableHead className="w-20">Satuan</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {doDetails.length === 0 ? (
                      <TableRow>
                        <TableCell
                          colSpan={5}
                          className="text-center text-muted-foreground"
                        >
                          Tidak ada detail item.
                        </TableCell>
                      </TableRow>
                    ) : (
                      doDetails.map((item) => (
                        <TableRow key={item.id}>
                          <TableCell>
                            <input
                              type="checkbox"
                              checked={selectedDetailIds.includes(item.id)}
                              onChange={(e) =>
                                toggleDetail(item.id, e.target.checked)
                              }
                            />
                          </TableCell>
                          <TableCell
                            className="truncate"
                            title={
                              item.po_detail?.spb_detail?.dtl_spb_part_number ||
                              "-"
                            }
                          >
                            {item.po_detail?.spb_detail?.dtl_spb_part_number ||
                              "-"}
                          </TableCell>
                          <TableCell
                            className="truncate"
                            title={
                              item.po_detail?.spb_detail?.dtl_spb_part_name ||
                              "-"
                            }
                          >
                            {item.po_detail?.spb_detail?.dtl_spb_part_name ||
                              "-"}
                          </TableCell>
                          <TableCell>
                            {item.po_detail?.spb_detail?.dtl_spb_qty || 0}
                          </TableCell>
                          <TableCell>
                            {item.po_detail?.spb_detail?.dtl_spb_part_satuan ||
                              "-"}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => handleOpenCreateModal(false)}
              disabled={submitting}
            >
              Batal
            </Button>
            <Button onClick={submit} disabled={submitting}>
              {submitting ? "Menyimpan..." : "Simpan Invoice"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {modRow && (
        <StockOutModeratorEditDialog
          open={modOpen}
          onOpenChange={setModOpen}
          title={`Moderator Edit — SPB Invoice ${modRow.invoice_no}`}
          docType="spb_invoice"
          docId={modRow.id}
          fields={[
            {
              key: "invoice_date",
              label: "Tanggal Invoice",
              type: "date",
              value: modInvoiceDate,
              onChange: setModInvoiceDate,
            },
            {
              key: "invoice_email_date",
              label: "Tanggal Email ke Site",
              type: "date",
              value: modInvoiceEmailDate,
              onChange: setModInvoiceEmailDate,
            },
          ]}
          approvals={modApprovals}
          onApprovalsChange={setModApprovals}
          rejectionReason={modRejectionReason}
          onRejectionReasonChange={setModRejectionReason}
          downgradeLocked={false}
          downgradeLockedMessage=""
          blockedDowngrade={false}
          saving={modSaving}
          onSave={handleModSave}
          currentTemplateId={modTemplateId}
          onTemplateIdChange={setModTemplateId}
        />
      )}
    </>
  );
}
